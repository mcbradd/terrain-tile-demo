"""Save an uncompressed Blender review copy with only packed asset inputs."""

import argparse
from pathlib import Path
import re
import sys

import bpy

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "blender"))
from tilepipe_tools.packed_images import set_relative_path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:])
    source, output = args.source.resolve(), args.out.resolve()
    if source == output or output.exists():
        raise ValueError("choose a fresh review-copy path")
    bpy.ops.wm.open_mainfile(filepath=str(source), use_scripts=False)
    if bpy.data.libraries:
        raise ValueError("source review copy requires self-contained asset data")
    for image in bpy.data.images:
        if not image.filepath:
            continue
        if not image.packed_file:
            raise ValueError("source review copy requires packed texture inputs")
        name = re.sub(r"[^A-Za-z0-9_.-]", "-", Path(image.filepath).name)
        set_relative_path(image, "//textures/" + name)
    if any(not path.startswith("//textures/") for path in bpy.utils.blend_paths(packed=True)):
        raise ValueError("source review copy contains an external path")
    output.parent.mkdir(parents=True, exist_ok=True)
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(output), check_existing=False, compress=False, relative_remap=False)


if __name__ == "__main__":
    main()
