import hashlib
import json
from math import dist

import pytest
from rasterio.warp import transform

from tilepipe.map_travel import build_travel

EPSG = 32631
BOUNDS = (495_000, -4_240, 505_240, 6_000)


def _wgs84(points):
    eastings = [BOUNDS[0] + x for x, _ in points]
    northings = [BOUNDS[3] - z for _, z in points]
    return list(zip(*transform(f"EPSG:{EPSG}", "EPSG:4326", eastings, northings)))


def _feature(source_id, points, kind="road", name=None):
    return {
        "type": "Feature",
        "properties": {"source_id": source_id, "kind": kind, "name": name},
        "geometry": {"type": "LineString", "coordinates": _wgs84(points)},
    }


def _build(tmp_path, features, directory="dist"):
    source = tmp_path / "input.geojson"
    source.write_text(json.dumps({"type": "FeatureCollection", "features": features}), encoding="utf-8")
    output = tmp_path / directory
    descriptor = build_travel(source, output, epsg=EPSG, bounds=BOUNDS)
    payload = (output / descriptor["url"]).read_bytes()
    return descriptor, payload, json.loads(payload)


def test_wgs84_registration_and_simplification(tmp_path):
    projected = [(5000, 6000), (5220.6, 5791.3), (5340, 5731), (5450, 5674)]
    route = _feature("N-1", projected, name="Cañón de l'Église")
    # Zone 31's central meridian at the equator has easting 500000 and northing 0.
    route["geometry"]["coordinates"][0] = [3.0, 0.0]
    descriptor, payload, document = _build(tmp_path, [route])

    assert document["schemaVersion"] == 1
    feature = document["features"][0]
    assert feature["name"] == "Cañón de l'Église"
    assert feature["sourceId"] == "N-1"
    assert feature["parts"] == [[[5000, 6000], [5220.6, 5791.3], [5450, 5674]]]
    assert descriptor == {
        "url": "travel.json",
        "sha256": hashlib.sha256(payload).hexdigest(),
        "bytes": len(payload),
        "counts": {"road": 1, "rail": 0, "trail": 0},
        "epsg": EPSG,
        "bounds": list(BOUNDS),
        "simplificationToleranceM": 3,
    }
    assert "Cañón".encode("utf-8") in payload


def test_crossings_clip_each_edge_and_outside_geometry_cannot_reconnect(tmp_path):
    horizontal = _feature("horizontal", [(-300, 1240), (10800, 1240)], name="County Road")
    vertical = _feature("vertical", [(4730, -1000), (4730, 11800)], kind="rail", name="Central Railway")
    excursion = _feature("excursion", [(410, 330), (-120, 330), (-120, 510), (410, 510)], kind="trail")
    outside = _feature("outside", [(-100, 200), (-100, 500)], name="Outside")
    corner_touch = _feature("touch", [(-50, 50), (50, -50)], name="Corner")
    descriptor, _, document = _build(tmp_path, [horizontal, vertical, excursion, outside, corner_touch])
    by_id = {feature["sourceId"]: feature for feature in document["features"]}

    assert descriptor["counts"] == {"road": 1, "rail": 1, "trail": 1}
    assert by_id["horizontal"]["parts"] == [[[0, 1240], [10240, 1240]]]
    assert by_id["horizontal"]["labelAnchor"] == [5120, 1240]
    assert by_id["vertical"]["parts"] == [[[4730, 0], [4730, 10240]]]
    assert by_id["vertical"]["labelAnchor"] == [4730, 5120]
    assert by_id["excursion"]["parts"] == [[[0, 330], [410, 330]], [[0, 510], [410, 510]]]
    assert by_id["excursion"]["labelAnchor"] is None


def test_multiline_duplicates_degenerate_positions_and_longest_part_anchor(tmp_path):
    source = _feature("trail-1", [(140, 240), (140, 240), (330, 240)], kind="trail", name="  Lakes Trail  ")
    coordinates = source["geometry"]["coordinates"]
    source["geometry"] = {
        "type": "MultiLineString",
        "coordinates": [coordinates, _wgs84([(455, 500), (750, 500), (750, 900)])],
    }
    reverse_duplicate = _feature("trail-1", [(330, 240), (140, 240)], kind="trail")
    unnamed = _feature("road-1", [(2100, 3100), (2200, 3100)], name=" \t")
    degenerate = _feature("ignored", [(800, 1000), (800, 1000)], name="Repeated Point")
    degenerate["geometry"] = {
        "type": "MultiLineString",
        "coordinates": [degenerate["geometry"]["coordinates"], _wgs84([(100, 400)]), []],
    }
    features = [source, reverse_duplicate, unnamed, degenerate]
    descriptor, payload, document = _build(tmp_path, features)

    unnamed_wire, trail = document["features"]
    assert unnamed_wire["name"] is None and unnamed_wire["labelAnchor"] is None
    assert trail["name"] == "  Lakes Trail  "
    assert trail["parts"] == [[[140, 240], [330, 240]], [[455, 500], [750, 500], [750, 900]]]
    assert trail["labelAnchor"] == [750, 552.5]
    source["geometry"]["coordinates"].reverse()
    remade = _build(tmp_path, features[::-1], "other-dist")
    assert remade == (descriptor, payload, document)


def test_preserves_a_small_loop_and_anchors_on_visible_geometry(tmp_path):
    loop = _feature("loop", [(100, 110), (101, 111), (101, 109), (100, 110)], name="Loop")
    descriptor, _, document = _build(tmp_path, [loop])

    assert descriptor["counts"]["road"] == 1
    wire = document["features"][0]
    assert wire["parts"] == [[[100, 110], [101, 109], [101, 111], [100, 110]]]
    assert dist(wire["labelAnchor"], [101, 110]) < 0.001


def test_boundary_only_part_has_no_label_and_boundary_midpoint_uses_interior(tmp_path):
    boundary = _feature("boundary", [(200, 0.02), (9000, 0.02)], name="Boundary Road")
    entering = _feature("entering", [(200, 0.02), (9800, 0.02), (9800, 400)], name="Entering Road")
    _, _, document = _build(tmp_path, [boundary, entering])

    edge, interior = document["features"]
    assert edge["parts"] == [[[200, 0], [9000, 0]]]
    assert edge["labelAnchor"] is None
    assert interior["labelAnchor"] == [9800, 200]


def test_empty_source_emits_empty_counts_and_features(tmp_path):
    descriptor, _, document = _build(tmp_path, [])
    assert descriptor["counts"] == {"road": 0, "rail": 0, "trail": 0}
    assert document == {"schemaVersion": 1, "features": []}


def test_invalid_geometry_fails_without_emitting_file(tmp_path):
    invalid = _feature("broken", [(100, 80), (200, 80)])
    invalid["geometry"]["coordinates"][1] = [181, 0]
    with pytest.raises(ValueError, match="invalid WGS84 travel position"):
        _build(tmp_path, [invalid])
    assert not (tmp_path / "dist" / "travel.json").exists()
