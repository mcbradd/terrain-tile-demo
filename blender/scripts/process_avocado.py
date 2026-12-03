"""Clean and decimate the verified, staged ambientCG scan in Blender."""

import argparse
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "blender"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from tilepipe_tools import lodgen, rules
from make_portable_generator import atlas_material, write_png

PREFIX = "3DAvocado001_HQ-1K-PNG"
ENTITY = "ent_scan_avocado_a"
ATLAS_SIZE = 256


def _read_map(path: Path) -> np.ndarray:
    image = bpy.data.images.load(str(path.resolve()))
    image.colorspace_settings.name = "Non-Color"
    image.scale(ATLAS_SIZE, ATLAS_SIZE)
    values = np.empty(ATLAS_SIZE * ATLAS_SIZE * 4, dtype=np.float32)
    image.pixels.foreach_get(values)
    bpy.data.images.remove(image)
    return np.flip(values.reshape(ATLAS_SIZE, ATLAS_SIZE, 4), axis=0)


def scan_images(source: Path, output: Path) -> list:
    base = _read_map(source / f"{PREFIX}_Color.png")
    normal = _read_map(source / f"{PREFIX}_NormalGL.png")
    occ = _read_map(source / f"{PREFIX}_AmbientOcclusion.png")
    direction = normal[..., :3] * 2 - 1
    lengths = np.linalg.norm(direction, axis=-1, keepdims=True)
    fallback = np.broadcast_to([0., 0., 1.], direction.shape).copy()
    normal[..., :3] = np.divide(direction, lengths, where=lengths > .0001, out=fallback) * .5 + .5
    packed = np.zeros_like(occ)
    packed[..., 0] = occ[..., 0]
    packed[..., 1] = .68 + .16 * (1 - occ[..., 0])
    base[..., 3] = normal[..., 3] = packed[..., 3] = 1
    images = []
    for suffix, data, space in zip(("BaseColor", "NormalGL", "MetallicRoughness"), (base, normal, packed),
                                    ("sRGB", "Non-Color", "Non-Color")):
        path = output / f"Avocado_{suffix}.png"
        write_png(path, np.rint(np.clip(data, 0, 1) * 255).astype(np.uint8))
        image = bpy.data.images.load(str(path.resolve()))
        image.colorspace_settings.name = space
        image.pack()
        image.filepath = "//" + path.name
        for packed in image.packed_files:
            packed.filepath = image.filepath
        images.append(image)
    return images


def clean(obj) -> None:
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=.000001)
    bmesh.ops.dissolve_degenerate(bm, edges=list(bm.edges), dist=.00002)
    bmesh.ops.triangulate(bm, faces=list(bm.faces))
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()


def align_bounds(obj, desired) -> None:
    lo, hi = (Vector(row) for row in rules.bounds(obj.data))
    wanted_lo, wanted_hi = desired
    scale = [(wanted_hi[i] - wanted_lo[i]) / (hi[i] - lo[i]) for i in range(3)]
    obj.data.transform(Matrix.Translation(wanted_lo) @ Matrix.Diagonal((*scale, 1)) @ Matrix.Translation(-lo))
    obj.data.update()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:])
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.unit_settings.system, scene.unit_settings.scale_length = "METRIC", 1.0
    bpy.ops.wm.obj_import(filepath=str((args.source / f"{PREFIX}.obj").resolve()), forward_axis="NEGATIVE_Z", up_axis="Y")
    source = bpy.context.selected_objects[0]
    source.data.transform(source.matrix_world)
    source.matrix_world = Matrix.Identity(4)
    before = lodgen.tris(source.data)
    clean(source)
    lo, hi = (Vector(row) for row in rules.bounds(source.data))
    size = hi - lo
    if not .117 <= max(size) <= .119 or size.y <= size.z:
        raise ValueError("scan orientation or object size disagrees with the source audit")
    bounds = Vector((-size.x / 2, -size.y / 2, 0)), Vector((size.x / 2, size.y / 2, size.z))
    align_bounds(source, bounds)
    reference = bpy.data.collections.new("Scan_reference")
    scene.collection.children.link(reference)
    for used in list(source.users_collection):
        used.objects.unlink(source)
    reference.objects.link(source)
    source.name = "Avocado_cleaned_scan"
    coll = bpy.data.collections.new(ENTITY)
    scene.collection.children.link(coll)
    source.data.materials.clear()
    for old in list(bpy.data.materials):
        if old.users == 0:
            bpy.data.materials.remove(old)
    for old in list(bpy.data.images):
        if old.users == 0:
            bpy.data.images.remove(old)
    with TemporaryDirectory() as directory:
        material = atlas_material(f"M_{ENTITY}", scan_images(args.source, Path(directory)))
    source.data.materials.append(material)
    limits = rules.tris_limits(rules.load_entity_lods(ROOT))
    lodgen.decimate(source, f"{ENTITY}_LOD0", limits[0], coll)
    lodgen.generate(coll, limits)
    for n in range(3):
        obj = bpy.data.objects[f"{ENTITY}_LOD{n}"]
        clean(obj)
        align_bounds(obj, bounds)
        obj.hide_set(n != 0)
        obj.hide_render = n != 0
        print(f"{obj.name}: {lodgen.tris(obj.data)} triangles")
    print(f"Original indexed scan: {before} triangles; cleaned reference: {lodgen.tris(source.data)}")
    reference.hide_viewport = reference.hide_render = True
    bpy.context.view_layer.objects.active = bpy.data.objects[f"{ENTITY}_LOD0"]
    bpy.data.objects[f"{ENTITY}_LOD0"].select_set(True)
    bpy.ops.wm.save_as_mainfile(filepath=str(args.out.resolve()), check_existing=False, compress=False)


if __name__ == "__main__":
    main()
