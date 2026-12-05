"""Scene-only texture filtering preserves portable geometry and source files."""
import warnings
from pathlib import Path

import numpy as np
from rasterio.errors import NotGeoreferencedWarning
from rasterio.io import MemoryFile

from tilepipe import glb, png, scene_texture_alias, tripo_originals

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "assets/tripo/lod1/ent_generator_portable_a_LOD1.glb"


def decode(data):
    with warnings.catch_warnings(), MemoryFile(data) as memory:
        warnings.simplefilter("ignore", NotGeoreferencedWarning)
        with memory.open() as image:
            return image.read().transpose(1, 2, 0)


def test_color_reduction_averages_in_linear_light_and_preserves_alpha():
    colors = np.asarray([[[0, 0, 0, 80], [255, 255, 255, 120]],
                         [[255, 255, 255, 80], [0, 0, 0, 120]]], dtype=np.uint8)
    image = scene_texture_alias.filter_image(png.encode_png(colors), "base_color", limit=1)
    assert decode(image).tolist() == [[[188, 188, 188, 100]]]
    assert scene_texture_alias.filter_image(image, "base_color", limit=1) is None


def test_normals_recover_unit_length_and_roughness_remains_linear():
    vectors = np.asarray([[[255, 128, 128], [128, 128, 255]],
                          [[255, 128, 128], [128, 128, 255]]], dtype=np.uint8)
    normal_map = scene_texture_alias.filter_image(png.encode_png(vectors), "normal", limit=1)
    norm = decode(normal_map).astype(np.float64) / 127.5 - 1
    assert abs(np.linalg.norm(norm) - 1) < 0.006
    assert abs(norm[0, 0, 0] - np.sqrt(0.5)) < 0.006
    roughness_map = scene_texture_alias.filter_image(png.encode_png(vectors), "metallic_roughness", limit=1)
    assert decode(roughness_map).tolist() == [[[192, 128, 192]]]


def test_real_alias_preserves_geometry_views_material_layout_and_original_digest():
    original = SOURCE.read_bytes()
    alias = scene_texture_alias.build(original)
    assert alias == scene_texture_alias.build(original)
    assert len(alias) < len(original)
    before, source_data = glb.parse_glb(original)
    after, alias_data = glb.parse_glb(alias)
    for key in set(before) - {"buffers", "bufferViews", "images"}:
        assert after[key] == before[key], key
    roles = scene_texture_alias.embedded_views(before)
    assert roles == scene_texture_alias.embedded_views(after)
    for i, (old, new) in enumerate(zip(before["bufferViews"], after["bufferViews"], strict=True)):
        if i in roles:
            start = new["byteOffset"]
            assert tripo_originals.image_size(alias_data[start:start + new["byteLength"]]) == (1024, 1024)
        else:
            old_start, new_start = old.get("byteOffset", 0), new.get("byteOffset", 0)
            assert old["byteLength"] == new["byteLength"]
            assert source_data[old_start:old_start + old["byteLength"]] == alias_data[new_start:new_start + new["byteLength"]]
    assert SOURCE.read_bytes() == original
