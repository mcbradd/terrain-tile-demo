"""Regenerate LOD1 from the source LOD0, preserving the endpoint exports.

Run with Blender --background --python-exit-code 1 --python this_file.
Half-triangle midpoints round down; closed meshes use the nearest lower even
count when an odd target cannot preserve closure. No holes are cut to force counts.
"""
import hashlib
import json
from pathlib import Path
import re
import sys
import tomllib

import bpy
import bmesh

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "blender"))
sys.path.insert(0, str(ROOT / "src"))
from tilepipe_tools import pipeline, rules
from tilepipe_tools.lodgen import tris, error_m
from tilepipe import glb, portable_pbr


def rebuild(source, target, collection):
    probe = bpy.data.objects.new("midpoint_probe", source.data.copy())
    collection.objects.link(probe)
    low, high = 0.0, 1.0
    best = None
    try:
        for _ in range(50):
            ratio = (low + high) / 2
            mod = probe.modifiers.new("midpoint", "DECIMATE")
            mod.ratio = ratio
            mod.use_collapse_triangulate = True
            bpy.context.view_layer.update()
            mesh = bpy.data.meshes.new_from_object(probe.evaluated_get(bpy.context.evaluated_depsgraph_get()))
            probe.modifiers.remove(mod)
            bm = bmesh.new()
            bm.from_mesh(mesh)
            bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=0.0000001)
            bmesh.ops.delete(bm, geom=[e for e in bm.edges if not e.link_faces], context='EDGES')
            bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context='VERTS')
            bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
            bm.to_mesh(mesh)
            bm.free()
            mesh.validate()
            mesh.update()
            count = tris(mesh)
            if count == target:
                if best is not None:
                    bpy.data.meshes.remove(best)
                return mesh
            if count < target and (best is None or count > tris(best)):
                if best is not None:
                    bpy.data.meshes.remove(best)
                best = mesh.copy()
            bpy.data.meshes.remove(mesh)
            if count < target:
                low = ratio
            else:
                high = ratio
        if best is None:
            raise RuntimeError(f"Cannot reach target {target}")
        # Collapse can skip integer counts. Split existing surface edges to fill
        # the small remainder without holes or changes to the surface shape.
        bm = bmesh.new()
        bm.from_mesh(best)
        while len(bm.faces) < target:
            remaining = target - len(bm.faces)
            edge = next((e for e in bm.edges if 0 < len(e.link_faces) <= remaining), None)
            if edge is None:
                # Closed triangulated surfaces have an even face count.
                assert remaining == 1 and all(len(e.link_faces) == 2 for e in bm.edges)
                target -= 1
                break
            bmesh.ops.subdivide_edges(bm, edges=[edge], cuts=1, use_grid_fill=False)
            bmesh.ops.triangulate(bm, faces=[f for f in bm.faces if len(f.verts) > 3])
        bm.to_mesh(best)
        bm.free()
        best.validate()
        assert tris(best) == target
        return best
    finally:
        probe_mesh = probe.data
        bpy.data.objects.remove(probe)
        bpy.data.meshes.remove(probe_mesh)


def main():
    config_path = ROOT / "entity_lods.toml"
    config_text = config_path.read_text()
    config = tomllib.loads(config_text)
    report = []
    # These published assets use different LOD0 inputs. Regenerate those with
    # midpoint_tripo_lod1.py, which reads the exact original GLBs.
    originals = {e['id'] for e in json.loads((ROOT / 'assets/tripo/exports.json').read_text())['exports']}
    for directory in sorted((ROOT / "assets/entities").glob("ent_*")):
        if directory.name in originals:
            continue
        if "--entity" in sys.argv and directory.name != sys.argv[sys.argv.index("--entity") + 1]:
            continue
        descriptor = directory / "export/entity.json"
        doc = json.loads(descriptor.read_text())
        counts = [lod["tris"] for lod in doc["lods"]]
        target = (counts[0] + counts[2]) // 2
        blend = directory / f"{directory.name}.blend"
        bpy.ops.wm.open_mainfile(filepath=str(blend))
        coll = bpy.data.collections[directory.name]
        source = bpy.data.objects[f"{directory.name}_LOD0"]
        assert tris(source.data) == counts[0], "Source LOD0 differs from exported endpoint"
        mesh = rebuild(source, target, coll)
        target = tris(mesh)
        old = bpy.data.objects[f"{directory.name}_LOD1"]
        previous_mesh = old.data
        old.data = mesh
        bpy.data.meshes.remove(previous_mesh)
        mesh.name = old.name
        bm = bmesh.new()
        bm.from_mesh(mesh)
        bmesh.ops.delete(bm, geom=[e for e in bm.edges if not e.link_faces], context='EDGES')
        bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context='VERTS')
        bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
        bm.to_mesh(mesh)
        bm.free()
        lo, hi = rules.bounds(mesh)
        source_lo, source_hi = rules.bounds(source.data)
        for v in mesh.vertices:
            for axis in range(3):
                v.co[axis] = source_lo[axis] + (v.co[axis] - lo[axis]) * (source_hi[axis] - source_lo[axis]) / (hi[axis] - lo[axis])
        settings_path = directory / "asset.json"
        print("GEOMETRIC_ERROR_M", error_m(source.data, mesh), flush=True)
        settings = json.loads(settings_path.read_text())
        revision = max(settings["revision"], *[int(n) for n in config.get("asset_budgets", {}).get(directory.name, {})], 0) + 1
        settings["revision"] = revision
        settings_path.write_text(json.dumps(settings, indent=2) + "\n")
        section = f"[asset_budgets.{directory.name}]"
        budget = f'"{revision}" = [{counts[0]}, {target}, {counts[2]}]'
        if section in config_text:
            config_text = config_text.replace(section, section + "\n" + budget)
        else:
            config_text += "\n" + section + "\n" + budget + "\n"
        config_text = re.sub(r'(\[library\.' + re.escape(directory.name) + r'\]\s+name = [^\n]+\s+version = )\d+', lambda m: m[1] + str(revision), config_text)
        config_path.write_text(config_text)
        failures = [r for r in pipeline.gate(bpy.context.scene, coll, ROOT, f"entity:{directory.name}") if r["status"] == "FAIL"]
        assert not failures, failures
        bpy.context.preferences.filepaths.save_version = 0
        bpy.ops.wm.save_as_mainfile(filepath=str(blend), relative_remap=False)
        lod = doc["lods"][1]
        path = directory / "export" / lod["file"]
        pipeline._export_glb(old, path, textured=True)
        data = path.read_bytes()
        layout, binary = glb.parse_glb(data)
        primitive = layout["meshes"][0]["primitives"][0]
        actual = layout["accessors"][primitive["indices"]]["count"] // 3
        assert actual == target, (actual, target)
        assert portable_pbr.extract_material(layout, binary) == doc["material"]
        lod.update(tris=actual, vertices=layout["accessors"][primitive["attributes"]["POSITION"]]["count"], bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        doc.update(revision=revision, source_blend_sha256=hashlib.sha256(blend.read_bytes()).hexdigest())
        descriptor.write_text(json.dumps(doc, indent=2, sort_keys=True) + "\n")
        report.append({"id": directory.name, "revision": revision, "lod0": counts[0], "lod1": actual, "lod2": counts[2]})
        print("MIDPOINT", report[-1], flush=True)
    report_path = ROOT / "build/lod1-midpoints.json"
    if "--entity" in sys.argv and report_path.exists():
        report = [r for r in json.loads(report_path.read_text()) if r['id'] not in {n['id'] for n in report}] + report
    report_path.write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
