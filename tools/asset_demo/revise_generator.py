"""Apply a muted green finish to the current generator's packed color atlas."""

from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "blender"))
from tilepipe_tools.packed_images import set_relative_path


def revise(source: Path, destination: Path) -> None:
    bpy.ops.wm.open_mainfile(filepath=str(source.resolve()))
    material = bpy.data.objects[f"{source.stem}_LOD0"].active_material
    shader = next(node for node in material.node_tree.nodes if node.type == "BSDF_PRINCIPLED")
    base = shader.inputs["Base Color"]
    texture = base.links[0].from_node
    original = texture.image
    width, height = original.size
    pixels = np.empty(width * height * 4, dtype=np.float32)
    original.pixels.foreach_get(pixels)
    rgba = pixels.reshape(-1, 4)
    # The paint treatment preserves existing texture detail and the original alpha.
    rgba[:, :3] *= (0.74, 0.91, 0.78)
    name = original.name
    with TemporaryDirectory(prefix="generator-color-") as temp:
        path = Path(temp) / "GeneratorColor.png"
        painted = bpy.data.images.new("Generator revision paint", width, height, alpha=True, float_buffer=False)
        painted.colorspace_settings.name = "sRGB"
        painted.pixels.foreach_set(pixels)
        painted.file_format = "PNG"
        painted.filepath_raw = str(path)
        painted.save()
        bpy.data.images.remove(painted)
        revised = bpy.data.images.load(str(path))
        revised.colorspace_settings.name = "sRGB"
        revised.pack()
        set_relative_path(revised, "//GeneratorColor.png")
    texture.image = revised
    bpy.data.images.remove(original)
    revised.name = name
    r, g, b, a = base.default_value
    base.default_value = (r * 0.74, g * 0.91, b * 0.78, a)
    bpy.ops.wm.save_as_mainfile(filepath=str(destination.resolve()), relative_remap=False)


if __name__ == "__main__":
    revise(*map(Path, sys.argv[sys.argv.index("--") + 1:]))
