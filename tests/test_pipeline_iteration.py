from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools/capture"))

from pipeline_iteration import aggregate, mutate_dem, sha256, verify_outputs, write_json


def test_output_verification_rejects_wrong_or_extra_bytes(tmp_path):
    (tmp_path / "tile.json").write_bytes(b"reference payload")
    (tmp_path / "validation.json").write_bytes(b"dynamic validation output")
    good = "9fe9d10b73e09c190774e8fcf0d2beae7fd9e606f231262a7516f34c60a39bf4"
    (tmp_path / "outputs.sha256").write_text(f"{good}  tile.json\n", encoding="ascii")
    with pytest.raises(ValueError, match="tile.json"):
        verify_outputs(tmp_path)
    expected = sha256(tmp_path / "tile.json")
    (tmp_path / "outputs.sha256").write_text(f"{expected}  tile.json\n", encoding="ascii")
    assert verify_outputs(tmp_path)[1] == {"tile.json": expected}
    (tmp_path / "unexpected.glb").write_bytes(b"untracked")
    with pytest.raises(ValueError, match="unexpected.glb"):
        verify_outputs(tmp_path)
    (tmp_path / "outputs.sha256").write_text(f"{expected}  ../tile.json\n", encoding="ascii")
    with pytest.raises(ValueError, match="Malformed output checksum ledger"):
        verify_outputs(tmp_path)


def test_pair_summary_retains_variance_and_compares_each_run():
    def sample(build, validate, prep):
        return {"build": {"wall_seconds": build}, "validation": {"wall_seconds": validate},
                "recorded_stage_seconds": {"prep": prep}, "recorded_stage_sum_seconds": prep}

    summary = aggregate([
        {"cold": sample(10, 3, 8), "warm": sample(9, 2, 7)},
        {"cold": sample(12, 5, 9), "warm": sample(6, 4, 4)},
        {"cold": sample(11, 4, 10), "warm": sample(9, 3, 8)},
    ])
    assert summary["cold"]["build_wall_seconds"]["sample_variance_s2"] == 1
    assert summary["warm"]["stage_seconds"]["prep"]["median"] == 7
    assert summary["paired_warm_minus_cold_build_wall_seconds"]["median"] == -2
    assert summary["paired_warm_minus_cold_build_wall_seconds"]["samples"] == 3


def test_source_mutation_preserves_nodata_and_rebinds_provenance(tmp_path):
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    source = tmp_path / "data/source"
    source.mkdir(parents=True)
    raster = source / "fixture_src.tif"
    with rasterio.open(raster, "w", driver="GTiff", width=2, height=2, count=1, dtype="float32",
                       nodata=-9999, transform=from_origin(1, 1, 0.1, 0.1)) as grid:
        grid.write(np.array([[23, 41], [-9999, 62]], dtype="float32"), 1)
    before = sha256(raster)
    write_json(raster.with_suffix(".json"), {"crop_sha256": before})
    change = mutate_dem(tmp_path, "fixture")
    with rasterio.open(raster) as grid:
        assert grid.read(1).tolist() == [[24, 42], [-9999, 63]]
    assert change["before_sha256"] == before
    assert change["after_sha256"] != before
    assert change["after_sha256"] in raster.with_suffix(".json").read_text(encoding="utf-8")
    assert change["changed_samples"] == 3
