"""Publish the exact prepared DEM bytes named by the terrain surface manifest."""
import math
import shutil
from pathlib import Path

import numpy as np

from tilepipe import config, hashing, prep
from tilepipe.terrain_refinement import prepared_surface

DESCRIPTOR = "source-grid.json"
PAYLOAD = "source-grid.npy"


def publish(root: Path, aoi: str, tile: dict, destination: Path) -> dict | None:
    geometry = tile.get("terrain_geometry")
    if not geometry:
        return None
    source_file = config.build_dir(root, aoi) / "h_full.npy"
    if not source_file.is_file():
        raise config.UsageError(f"Prepared source grid missing for {aoi}; run the terrain build before site assembly")
    digest = hashing.sha256_file(source_file)
    if tile.get("tile_id") != aoi or geometry.get("grid_sha256") != digest:
        raise config.RuleFailure(f"Canonical source grid does not match the published terrain for {aoi}")
    values = np.load(source_file, allow_pickle=False, mmap_mode="r")
    if values.shape != (prep.SIZE, prep.SIZE) or values.dtype.str != "<f4" or not values.flags.c_contiguous:
        raise config.RuleFailure(f"Unexpected prepared grid storage for {aoi}")
    grid = prepared_surface(values)
    origin = [grid.x0, grid.z0]
    if (geometry.get("grid_origin_xz_m") != origin or geometry.get("cell_m") != grid.cell
            or geometry.get("diagonal") != grid.diagonal or tile["crs"]["vertical_datum"] != "NAVD88"):
        raise config.RuleFailure(f"Prepared grid reference mismatch for {aoi}")
    source = tile["source"]
    uncertainty = source.get("vertical_uncertainty_m")
    documented = source.get("vertical_uncertainty_basis")
    if (not isinstance(uncertainty, (int, float)) or isinstance(uncertainty, bool)
            or not math.isfinite(uncertainty) or uncertainty < 0 or not documented):
        uncertainty, documented = None, None
    extent = tile["extent_m"]
    result = {
        "schema": 1,
        "kind": "canonical-source-grid",
        "aoi": aoi,
        "file": PAYLOAD,
        "bytes": source_file.stat().st_size,
        "sha256": digest,
        "format": "npy-float32le-row-major",
        "shape": list(values.shape),
        "origin_center_xz_m": origin,
        "cell_m": grid.cell,
        "diagonal": grid.diagonal,
        "bounds_xz_m": [0, 0, extent, extent],
        "crs": {"epsg": tile["crs"]["epsg"], "horizontal_units": "m",
                "vertical_datum": "NAVD88", "vertical_units": "m"},
        "registration": {"easting_at_x0": tile["origin"]["E0"], "northing_at_z0": tile["origin"]["N_top"],
                         "row_direction": "south", "column_direction": "east"},
        "source": {"product": source["product"], "retrieved_utc": source["retrieved_utc"],
                   "crop_sha256": source["crop_sha256"], "credit": source["credit"],
                   "vertical_uncertainty_m": uncertainty, "vertical_uncertainty_basis": documented},
        "transforms": ["Bilinear reprojection of source DEM into local UTM", "10 m pixel-centred grid",
                       "Piecewise-linear triangles with a northeast-to-southwest diagonal"],
        "nodata": {"encoding": "NaN", "analysis": "indeterminate across any missing source triangle"},
    }
    destination.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source_file, destination / PAYLOAD)
    config.write_json(destination / DESCRIPTOR, result)
    return result
