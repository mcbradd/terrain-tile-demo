"""Model a civilian generator with a packed 256px UV atlas and authored LODs."""

import argparse
import math
import sys
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory

import bmesh
import bpy
import numpy as np
from mathutils import Matrix

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "blender"))
from tilepipe.png import write_png
from tilepipe_tools.packed_images import set_relative_path

ENTITY = "ent_generator_portable_a"
ATLAS_SIZE = 256
GRID = 4

# Palette in sRGB; roughness and metalness are linear values.
PALETTE = (
    ((222, 222, 214), 0.48, 0.12),    # pale mineral coated panels
    ((35, 43, 45), 0.72, 0.03),       # panel and trim
    ((145, 157, 156), 0.34, 0.70),    # bright hardware
    ((205, 147, 49), 0.57, 0.03),     # service controls
    ((28, 33, 33), 0.88, 0.00),       # wheels and feet
    ((127, 137, 130), 0.46, 0.18),    # cage
    ((63, 72, 68), 0.59, 0.35),       # vents
    ((224, 218, 185), 0.71, 0.00),    # unmarked service stripe
)


@dataclass
class Part:
    center: tuple
    size: tuple
    region: int
    axis: str = ""


def parts(level: int) -> list[Part]:
    out = [
        Part((0, 0, .45), (.51, .65, .39), 0),
        Part((0, .045, .67), (.46, .56, .13), 0),
        Part((0, -.326, .49), (.45, .033, .25), 1),
        Part((0, -.346, .60), (.43, .008, .028), 7),
        Part((0, .095, .20), (.47, .57, .13), 1),
        Part((.125, .130, .75), (.087, .087, .033), 3, "Z"),
        Part((-.134, -.352, .51), (.078, .042, .078), 3, "Y"),
        Part((.134, -.351, .52), (.087, .020, .062), 2),
    ]
    for sign in (-1, 1):
        x = sign * .306
        out.extend([
            Part((x, 0, .83), (.042, .90, .06), 5, "Y"),
            Part((x, 0, .10), (.042, .90, .06), 5, "Y"),
            Part((x, -.419, .46), (.042, .042, .73), 5, "Z"),
            Part((x, .419, .46), (.042, .042, .73), 5, "Z"),
            Part((sign * .32, .275, .13), (.08, .26, .26), 4, "X"),
            Part((sign * .355, .275, .13), (.01, .106, .106), 2, "X"),
            Part((sign * .246, -.35, .043), (.106, .148, .086), 4),
        ])
    for y in (-.42, .42):
        out.extend([Part((0, y, .83), (.64, .05, .06), 5, "X"),
                    Part((0, y, .10), (.64, .05, .06), 5, "X")])
    if level < 2:
        for z in (.35, .39, .43, .47, .51, .55):
            out.append(Part((.261, .067, z), (.025, .27, .018), 6))
        out.extend([Part((.13, -.365, .52), (.062, .02, .034), 1),
                    Part((0, -.354, .43), (.075, .024, .047), 7)])
    if level <= 0:
        for x in (-.184, .184):
            for z in (.39, .575):
                out.append(Part((x, -.348, z), (.024, .022, .024), 2, "Y"))
        for y in (-.14, -.07, 0, .07, .14):
            out.append(Part((-.264, y, .49), (.025, .031, .078), 6))
    if level < 0:
        for x in (-.165, -.115, -.065, -.015, .035, .085, .135, .185):
            out.append(Part((x, .354, .52), (.018, .028, .115), 6))
        for sign in (-1, 1):
            for z in (.29, .58, .65):
                out.append(Part((sign * .27, -.126, z), (.048, .025, .025), 2, "X"))
    return out


def texture_images(directory: Path) -> list:
    row, col = np.indices((ATLAS_SIZE, ATLAS_SIZE))
    out = [np.zeros((ATLAS_SIZE, ATLAS_SIZE, 4), dtype=np.uint8) for _ in range(3)]
    for data in out:
        data[..., 3] = 255
    cell = ATLAS_SIZE // GRID
    for color_index, (color, roughness, metalness) in enumerate(PALETTE):
        matches = ((ATLAS_SIZE - 1 - row) // cell) * GRID + col // cell == color_index
        u, v = col[matches] % cell, row[matches] % cell
        variation = 3 * np.sin(u * .71 + v) + 2 * np.cos(u * .21 - v * .68)
        out[0][matches, :3] = np.clip(np.asarray(color) + variation[:, None], 0, 255).astype(np.uint8)
        out[1][matches, 0] = (128 + 5 * np.sin(u * .51) * np.cos(v * .31)).astype(np.uint8)
        out[1][matches, 1] = (128 + 4 * np.cos(v * .43)).astype(np.uint8)
        out[1][matches, 2] = 255
        out[2][matches, 0] = 255
        out[2][matches, 1] = np.clip(roughness * 255 + variation * 1.4, 0, 255).astype(np.uint8)
        out[2][matches, 2] = round(metalness * 255)
    images = []
    for tag, pixels, space in zip(("BaseColor", "NormalGL", "MetallicRoughness"), out,
                                  ("sRGB", "Non-Color", "Non-Color")):
        path = directory / f"Generator_{tag}.png"
        write_png(path, pixels)
        image = bpy.data.images.load(str(path.resolve()))
        image.colorspace_settings.name = space
        image.pack()
        set_relative_path(image, "//" + path.name)
        images.append(image)
    return images


def atlas_material(name: str, images: list, color: tuple = (.73, .73, .67, 1)):
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    material.diffuse_color = color
    nodes, links = material.node_tree.nodes, material.node_tree.links
    shader = nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = color
    color_node, normal_node, packed_node = [nodes.new("ShaderNodeTexImage") for _ in images]
    for node, image, y in zip((color_node, normal_node, packed_node), images, (420, 80, -260)):
        node.image, node.label, node.location = image, image.name, (-660, y)
        node.extension, node.interpolation = "REPEAT", "Linear"
    normal, split = nodes.new("ShaderNodeNormalMap"), nodes.new("ShaderNodeSeparateColor")
    normal.location, split.location = (-330, 40), (-330, -220)
    links.new(color_node.outputs["Color"], shader.inputs["Base Color"])
    links.new(normal_node.outputs["Color"], normal.inputs["Color"])
    links.new(normal.outputs["Normal"], shader.inputs["Normal"])
    links.new(packed_node.outputs["Color"], split.inputs["Color"])
    links.new(split.outputs["Green"], shader.inputs["Roughness"])
    links.new(split.outputs["Blue"], shader.inputs["Metallic"])
    nodes.active = color_node
    return material


def build_mesh(name: str, coll, material, level: int):
    bm = bmesh.new()
    uv = bm.loops.layers.uv.new("Atlas")
    rotations = {"X": Matrix.Rotation(math.pi / 2, 4, "Y"), "Y": Matrix.Rotation(math.pi / 2, 4, "X"),
                 "Z": Matrix.Identity(4)}
    for part in parts(level):
        old_faces = set(bm.faces)
        if part.axis:
            axis = "XYZ".index(part.axis)
            across = [size for i, size in enumerate(part.size) if i != axis]
            transform = Matrix.Translation(part.center) @ rotations[part.axis]
            transform = transform @ Matrix.Diagonal((across[0], across[1], part.size[axis], 1))
            segments = (40 if level < 0 else {0: 20, 1: 10, 2: 6 if part.region == 4 else 4}[level])
            bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=True, segments=segments, radius1=.5, radius2=.5,
                                  depth=1, matrix=transform)
        else:
            old_edges = set(bm.edges)
            transform = Matrix.Translation(part.center) @ Matrix.Diagonal((*part.size, 1))
            bmesh.ops.create_cube(bm, size=1, matrix=transform)
            if level <= 0:
                bmesh.ops.bevel(bm, geom=[edge for edge in bm.edges if edge not in old_edges],
                               offset=min(.014, min(part.size) * .18), segments=2 if level < 0 else 1,
                               affect="EDGES", clamp_overlap=True)
        new_faces = [face for face in bm.faces if face not in old_faces]
        bmesh.ops.triangulate(bm, faces=new_faces)
        bm.normal_update()
        for face in (face for face in bm.faces if face not in old_faces):
            dominant = max(range(3), key=lambda index: abs(face.normal[index]))
            ia, ib = (index for index in range(3) if index != dominant)
            if part.axis:
                face.smooth = abs(face.normal["XYZ".index(part.axis)]) < .9
            for loop in face.loops:
                local_u = (loop.vert.co[ia] - part.center[ia]) / part.size[ia] + .5
                local_v = (loop.vert.co[ib] - part.center[ib]) / part.size[ib] + .5
                loop[uv].uv = ((part.region % GRID + .085 + .83 * local_u) / GRID,
                               (part.region // GRID + .085 + .83 * local_v) / GRID)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    mesh.materials.append(material)
    obj = bpy.data.objects.new(name, mesh)
    coll.objects.link(obj)
    mesh.calc_loop_triangles()
    print(f"{name}: {len(mesh.loop_triangles)} triangles")
    return obj


def build_generator(out: Path) -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 1
    collection = bpy.data.collections.new(ENTITY)
    scene.collection.children.link(collection)
    reference = bpy.data.collections.new("Authoring_reference")
    scene.collection.children.link(reference)
    with TemporaryDirectory() as directory:
        material = atlas_material(f"M_{ENTITY}", texture_images(Path(directory)))
        for n in range(3):
            obj = build_mesh(f"{ENTITY}_LOD{n}", collection, material, n)
            obj.hide_set(n != 0)
            obj.hide_render = n != 0
        build_mesh("Generator_high_detail", reference, material, -1)
    reference.hide_viewport = reference.hide_render = True
    bpy.context.view_layer.objects.active = bpy.data.objects[f"{ENTITY}_LOD0"]
    bpy.data.objects[f"{ENTITY}_LOD0"].select_set(True)
    out.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(out.resolve()), check_existing=False, compress=False)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=ROOT / "assets" / "entities" / ENTITY / f"{ENTITY}.blend")
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:])
    build_generator(args.out)


if __name__ == "__main__":
    main()
