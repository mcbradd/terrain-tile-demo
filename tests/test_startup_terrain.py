"""C13 texture derivation and complete packaged first-frame inventory."""
import hashlib
import json

import numpy as np
import pytest

from tilepipe import bake, terrain_startup as startup


def test_overview_height_averages_metres_before_packing():
    raw = np.zeros((1024, 1024), dtype=np.float32)
    raw[:4, :4] = np.arange(16).reshape(4, 4)
    data = startup.overview_height(raw, 0, 100)
    assert len(data) == 256 * 256 * 2
    pixels = np.frombuffer(data, dtype=np.uint8).reshape(256, 256, 2)
    assert bake.decode_height(pixels, 0, 100)[0, 0] == pytest.approx(7.5, abs=100/65535)
    assert not pixels[1:, :, :].any()


def test_overview_nao_reuses_canonical_mips_from_256_to_1():
    mips = [bytes([level]) * (4 * (1024 >> level) ** 2) for level in range(11)]
    canonical = b"".join(mips)
    assert startup.overview_nao(canonical) == b"".join(mips[2:])
    with pytest.raises(ValueError, match="complete mip chain"):
        startup.overview_nao(canonical[:-1])


def _pack(site, aoi):
    base = site / "data" / aoi
    base.mkdir(parents=True)
    (base / "startup.glb").write_bytes(b"mesh")
    descriptor = {"schema": startup.VERSION, "aoi": aoi, "state": "coarse", "source_grid": {"sha256": "grid"},
                  "batches": [{"file": "startup.glb", "bytes": 4, "sha256": hashlib.sha256(b"mesh").hexdigest()}],
                  "textures": [], "assets_bytes": 4}
    (base / "startup.json").write_text(json.dumps(descriptor), encoding="utf-8")
    for path in ("index.html", "config.json", "app.js", "styles.css", "workbench.css", "look/opaque.json", "look/additive.json", "font.woff2",
                 f"data/{aoi}/tile.json", f"data/{aoi}/scene.json"):
        (site / path).parent.mkdir(parents=True, exist_ok=True)
        (site / path).write_bytes(b"123")
    return base


def test_first_frame_inventory_counts_shell_scene_and_explicit_dependencies(tmp_path):
    base = _pack(tmp_path, "test_aoi")
    inventory = startup.site_inventory(tmp_path, "test_aoi", ("font.woff2",))
    assert inventory["within_limit"]
    assert set(inventory["files"]) == {"index.html", "config.json", "app.js", "styles.css", "workbench.css", "look/opaque.json", "look/additive.json", "font.woff2",
                                      "data/test_aoi/tile.json", "data/test_aoi/scene.json",
                                      "data/test_aoi/startup.json", "data/test_aoi/startup.glb"}
    assert inventory["bytes"] == 34 + (base / "startup.json").stat().st_size
    (tmp_path / "app.js").write_bytes(b"x" * startup.FIRST_FRAME_LIMIT_BYTES)
    assert not startup.site_inventory(tmp_path, "test_aoi")["within_limit"]


def test_reject_wrong_aoi_source_and_tampered_startup_file(tmp_path):
    base = _pack(tmp_path, "test_aoi")
    with pytest.raises(ValueError, match="AOI/source grid"):
        startup.validate_assets(base, "other_aoi")
    with pytest.raises(ValueError, match="AOI/source grid"):
        startup.validate_assets(base, "test_aoi", "other grid")
    (base / "startup.glb").write_bytes(b"fake")
    with pytest.raises(ValueError, match="checksum"):
        startup.validate_assets(base, "test_aoi", "grid")
