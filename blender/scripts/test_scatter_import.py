"""Headless test of the Import Scatter operator (Deviation D-23): one object per scatter mesh, the profile's
instance and triangle counts, every instance inside the tile and resting on the terrain from Import Tile, and
dist/ left untouched.

blender --background --factory-startup --offline-mode --python-exit-code 1 --python blender/scripts/test_scatter_import.py -- --repo-root <dir>
"""
import argparse
import json
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))   # the extension source directory
import tilepipe_tools  # noqa: E402


def snapshot(d: Path) -> dict:
    return {str(p): (p.stat().st_size, p.stat().st_mtime_ns) for p in d.rglob("*") if p.is_file()}


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo-root", required=True)
    root = Path(ap.parse_args(argv).repo_root).resolve()
    tilepipe_tools.register()
    aoi = tilepipe_tools.tile_import.list_aois(root)[0]
    dist = root / "dist" / aoi
    tile = json.loads((dist / "tile.json").read_text(encoding="utf-8"))
    profile = bpy.context.scene.tilepipe.profile
    before = snapshot(root / "dist")

    assert bpy.ops.tilepipe.import_tile(repo_root=str(root), entities=False) == {"FINISHED"}
    assert bpy.ops.tilepipe.import_scatter(repo_root=str(root)) == {"FINISHED"}
    assert snapshot(root / "dist") == before, "import modified dist/"

    terrain = [o for o in bpy.data.collections[f"{aoi}_{profile}"].objects if o.type == "MESH"]
    coll = bpy.data.collections[f"{aoi}_{profile}_scatter"]
    want = tile["profiles"][profile]["scatter"]["instances"]
    meshes = tile["scatter"]["meshes"]
    assert sorted(o.name for o in coll.objects) == sorted(f"scatter_{m['id']}" for m in meshes)
    ext, slack = tile["extent_m"], max(p["e_star_m"] for p in tile["profiles"].values()) + 1.0
    total = 0
    for m in meshes:
        o = coll.objects[f"scatter_{m['id']}"]
        n = want[m["id"]]
        assert len(o.data.polygons) == n * m["tris"] and len(o.data.vertices) == n * m["vertices"], o.name
        assert o.data.materials[0].name == f"M_scatter_{m['id']}"
        inst = np.frombuffer((dist / m["instances_file"]).read_bytes(), dtype="<f4").reshape(-1, 5)[:n]
        pts = np.array([v.co[:] for v in o.data.vertices]).reshape(n, m["vertices"], 3)
        base = pts[:, :, 2].min(axis=1)
        assert np.allclose(base, inst[:, 1], atol=1e-2), "instance bases are not at their stored height"
        cx = (pts[:, :, 0].max(axis=1) + pts[:, :, 0].min(axis=1)) / 2
        assert (cx > -10).all() and (cx < ext + 10).all(), "instance outside the tile"
        for x, y, z in inst[:: max(1, n // 20), :3]:       # sample: base within the LOD error of Import Tile's terrain
            hit = None
            for t in terrain:
                inv = t.matrix_world.inverted()
                ok, loc, _n, _i = t.ray_cast(inv @ Vector((float(x), float(-z), 1e5)), Vector((0, 0, -1)))
                if ok:
                    hit = (t.matrix_world @ loc).z
            assert hit is not None and abs(hit - float(y)) <= slack, (m["id"], x, z, hit, y)
        total += n
    print(f"OK {aoi}/{profile}: {len(meshes)} scatter objects, {total} instances")
    return 0


if __name__ == "__main__":
    try:
        code = main(sys.argv[sys.argv.index("--") + 1:])
    except AssertionError as e:
        print("FAIL", e)
        code = 1
    sys.exit(code)
