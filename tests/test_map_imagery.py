import hashlib
import json
from pathlib import Path

import mgrs
import numpy as np
import pytest
import rasterio
from rasterio.errors import NotGeoreferencedWarning
from rasterio.transform import from_bounds

from tilepipe import config, geo, map_imagery
from tilepipe.map_imagery import MAX_JPEG_BYTES, build_imagery

ROOT = Path(__file__).resolve().parents[1]
EPSG = 32611
BOUNDS = (493000, 3695800, 503240, 3706040)
PALETTE = [(189, 55, 78), (34, 150, 181), (73, 123, 55), (231, 193, 77), (103, 73, 171)]


def _source(path, bounds, pixels, *, epsg=EPSG, nodata=None):
    count, height, width = pixels.shape
    with rasterio.open(path, "w", driver="GTiff", width=width, height=height, count=count,
                       dtype="uint8", crs=f"EPSG:{epsg}", transform=from_bounds(*bounds, width, height),
                       nodata=nodata) as source:
        source.write(pixels)
    source_bytes = path.read_bytes()
    path.with_suffix(".provenance.json").write_text(json.dumps({
        "schema_version": 1,
        "bytes": len(source_bytes),
        "sha256": hashlib.sha256(source_bytes).hexdigest(),
        "source_crs": f"EPSG:{epsg}",
        "bounds": list(bounds),
        "width": width,
        "height": height,
        "provider": "USGS",
        "product": "Fixture orthophotography",
        "attribution": "USGS fixture",
        "license": "Public domain",
        "license_url": "https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits",
        "acquisition_type": "aerial",
        "acquisition_year": 2024,
        "acquisition_dates": ["2024-06-15"],
        "native_resolution_m": 0.6,
        "retrieved_at": "2026-12-04T12:00:00Z",
    }), encoding="utf-8")
    return path


def _read_image(directory, descriptor):
    with pytest.warns(NotGeoreferencedWarning):
        with rasterio.open(directory / descriptor["url"]) as image:
            assert image.driver == "JPEG"
            assert image.crs is None and image.tags() == {}
            return image.read()


def _assert_rgb(pixels, row, column, expected):
    assert pixels[:, row, column].tolist() == pytest.approx(expected, abs=4)


def test_north_first_asymmetric_corners_and_center(tmp_path):
    # Larger southern and eastern fields make transposes and mirrored axes observable.
    field = np.full((2048, 2048), 3)
    field[:640, :1120] = 0
    field[:640, 1120:] = 1
    field[640:, :1120] = 2
    field[960:1136, 960:1088] = 4
    source = _source(tmp_path / "crop.tif", BOUNDS, np.asarray(PALETTE, dtype=np.uint8)[field].transpose(2, 0, 1))

    first_dir, second_dir = tmp_path / "first", tmp_path / "second"
    first = build_imagery(source, first_dir, epsg=EPSG, bounds=BOUNDS)
    second = build_imagery(source, second_dir, epsg=EPSG, bounds=BOUNDS)
    assert first == second
    jpeg = (first_dir / first["url"]).read_bytes()
    assert jpeg == (second_dir / second["url"]).read_bytes()
    assert first["sha256"] == hashlib.sha256(jpeg).hexdigest()
    assert first["bytes"] == len(jpeg) <= MAX_JPEG_BYTES
    assert (first["width"], first["height"], first["resolution_m"], first["bounds"], first["epsg"]) == (
        1024, 1024, 10, list(BOUNDS), EPSG,
    )
    assert first["source"]["native_resolution_m"] == 0.6
    assert first["source"]["acquisition_type"] == "aerial"
    assert first["source"]["acquisition_year"] == 2024
    assert first["source"]["acquisition_dates"] == ["2024-06-15"]
    assert "retrieved_at" not in first["source"]
    pixels = _read_image(first_dir, first)
    for (row, column), color in zip([(0, 0), (0, 1023), (1023, 0), (1023, 1023), (512, 512)], PALETTE):
        _assert_rgb(pixels, row, column, color)


def test_texture_pixel_centers_are_half_a_cell_inside_outer_bounds(tmp_path):
    # Step edges land between target pixels and on JPEG block boundaries. A
    # half-texel shift mixes neighboring source values into either side of an edge.
    field = np.full((2048, 2048), 10, dtype=np.uint8)
    field[768:, :] += 60
    field[:, 1280:] += 120
    source = _source(tmp_path / "crop.tif", BOUNDS, np.stack([field] * 3))
    result = build_imagery(source, tmp_path, epsg=EPSG, bounds=BOUNDS)
    pixels = _read_image(tmp_path, result)
    for row, column, value in [(383, 639, 10), (383, 640, 130), (384, 639, 70), (384, 640, 190)]:
        _assert_rgb(pixels, row, column, [value] * 3)


def test_reprojects_geographic_crop_into_utm(tmp_path):
    # Place source markers with the separate MGRS library. No warp calculation
    # from the imagery implementation is involved in defining the expected samples.
    bounds = (-117.12, 33.35, -116.93, 33.53)
    width, height = 768, 832
    field = np.full((3, height, width), 220, dtype=np.uint8)
    converter = mgrs.MGRS()
    samples = [(47, 80), (85, 970), (957, 65), (963, 908), (539, 493)]
    for (row, column), color in zip(samples, PALETTE):
        easting = BOUNDS[0] + (column + 0.5) * 10
        northing = BOUNDS[3] - (row + 0.5) * 10
        latitude, longitude = converter.toLatLon(converter.UTMToMGRS(11, "N", easting, northing))
        src_row = int((bounds[3] - latitude) * height / (bounds[3] - bounds[1]))
        src_column = int((longitude - bounds[0]) * width / (bounds[2] - bounds[0]))
        field[:, src_row - 10:src_row + 11, src_column - 10:src_column + 11] = np.array(color)[:, None, None]
    source = _source(tmp_path / "crop.tif", bounds, field, epsg=4326)
    result = build_imagery(source, tmp_path, epsg=EPSG, bounds=BOUNDS)
    pixels = _read_image(tmp_path, result)
    for (row, column), color in zip(samples, PALETTE):
        _assert_rgb(pixels, row, column, color)
    _assert_rgb(pixels, 300, 800, [220] * 3)


def test_rejects_nodata_and_subpixel_uncovered_outer_edge(tmp_path):
    rgb = np.full((3, 128, 128), 150, dtype=np.uint8)
    rgb[1, 13, 11] = 0
    source = _source(tmp_path / "nodata.tif", BOUNDS, rgb, nodata=0)
    with pytest.raises(config.RuleFailure, match="nodata"):
        build_imagery(source, tmp_path, epsg=EPSG, bounds=BOUNDS)
    # The shortfall is smaller than the distance to the westmost pixel center.
    short = (BOUNDS[0] + 1, *BOUNDS[1:])
    source = _source(tmp_path / "short.tif", short, rgb)
    with pytest.raises(config.RuleFailure, match="does not cover"):
        build_imagery(source, tmp_path, epsg=EPSG, bounds=BOUNDS)
    assert not (tmp_path / "imagery.jpg").exists()


def test_rejects_invalid_bounds_and_changed_inputs(tmp_path):
    missing = tmp_path / "missing.tif"
    with pytest.raises(config.UsageError, match="finite UTM square"):
        build_imagery(missing, tmp_path, epsg=EPSG, bounds=(1, 2, 0, 2))
    with pytest.raises(config.UsageError, match="finite UTM square"):
        build_imagery(missing, tmp_path, epsg=EPSG, bounds=(0, 0, float("nan"), 1))
    with pytest.raises(config.UsageError, match="WGS84 UTM north"):
        build_imagery(missing, tmp_path, epsg=4326, bounds=BOUNDS)
    with pytest.raises(config.UsageError, match="Missing imagery source"):
        build_imagery(missing, tmp_path, epsg=EPSG, bounds=BOUNDS)

    source = _source(tmp_path / "crop.tif", BOUNDS, np.full((3, 128, 128), 200, dtype=np.uint8))
    descriptor = build_imagery(source, tmp_path, epsg=EPSG, bounds=BOUNDS)
    jpeg = (tmp_path / descriptor["url"]).read_bytes()
    source.write_bytes(source.read_bytes() + b"changed")
    with pytest.raises(config.RuleFailure, match="does not match its provenance"):
        build_imagery(source, tmp_path, epsg=EPSG, bounds=BOUNDS)
    assert (tmp_path / descriptor["url"]).read_bytes() == jpeg


def test_rejects_over_budget_jpeg_before_writing(tmp_path, monkeypatch):
    source = _source(tmp_path / "crop.tif", BOUNDS, np.full((3, 128, 128), 200, dtype=np.uint8))
    output = tmp_path / "output"
    monkeypatch.setattr(map_imagery, "MAX_JPEG_BYTES", 1024)
    with pytest.raises(config.RuleFailure, match="Imagery JPEG uses"):
        build_imagery(source, output, epsg=EPSG, bounds=BOUNDS)
    assert not output.exists()


@pytest.mark.parametrize("aoi", config.load_aois(ROOT))
def test_real_crops(aoi, tmp_path):
    geometry = geo.tile_geometry(config.load_aoi(ROOT, aoi))
    west, south, north = geometry["E0"], geometry["N0"], geometry["N_top"]
    bounds = (west, south, west + geo.TILE_M, north)
    source = ROOT / "data" / "source" / f"{aoi}_imagery.tif"
    result = build_imagery(source, tmp_path, epsg=geometry["epsg"], bounds=bounds)
    assert result["resolution_m"] == 10
    assert result["source"]["acquisition_type"] == "aerial"
    assert result["source"]["native_resolution_m"] == 0.6
    jpeg = (tmp_path / result["url"]).read_bytes()
    assert len(jpeg) == result["bytes"] <= MAX_JPEG_BYTES
    assert hashlib.sha256(jpeg).hexdigest() == result["sha256"]
    pixels = _read_image(tmp_path, result)
    assert pixels.shape == (3, 1024, 1024)
    with rasterio.open(source) as crop:
        source_rgb = crop.read()
    assert source_rgb.shape == (3, 2048, 2048)
    for row, column in [(0, 0), (0, 1016), (1016, 0), (1016, 1016), (512, 512)]:
        source_patch = source_rgb[:, 2 * row:2 * row + 16, 2 * column:2 * column + 16]
        image_patch = pixels[:, row:row + 8, column:column + 8]
        assert image_patch.mean(axis=(1, 2)) == pytest.approx(source_patch.mean(axis=(1, 2)), abs=5)
    assert build_imagery(source, tmp_path, epsg=geometry["epsg"], bounds=bounds) == result
