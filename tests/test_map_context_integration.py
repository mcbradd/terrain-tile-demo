"""Independent registration checks against the actual pinned public crops."""
import hashlib
import json
import math
import shutil
import warnings
from pathlib import Path

import numpy as np
import pytest
import rasterio
from rasterio.errors import NotGeoreferencedWarning
from rasterio.warp import transform
from rasterio.windows import Window

from tilepipe import config, geo, map_context, offline

ROOT = Path(__file__).resolve().parents[1]
PLACES = {
    "anza_borrego_01": {"road": "Palm Canyon Dr", "trail": None},
    "st_helens_01": {"road": "CLIMBER'S BIVOUAC", "trail": None},
}
CHECKPOINTS = [(x, z) for x in (95, 207, 445, 609, 783, 897)
               for z in (102, 281, 421, 542, 713, 844, 918)]


@pytest.fixture(scope="module", params=PLACES)
def crop(request, tmp_path_factory):
    aoi = request.param
    output = tmp_path_factory.mktemp(aoi)
    shutil.copy2(ROOT / "aois.toml", output)
    frame = geo.tile_geometry(config.load_aoi(output, aoi))
    config.write_json(config.build_dir(output, aoi) / "geo.json", frame)
    sources = map_context.source_paths(ROOT, aoi)
    for source in sources.values():
        target = output / source.relative_to(ROOT)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        shutil.copy2(source.with_suffix(".provenance.json"), target.with_suffix(".provenance.json"))
    with offline.offline():
        map_context.run(output, aoi)
        block_path = config.build_dir(output, aoi) / "map_context.json"
        first = block_path.read_bytes()
        map_context.run(output, aoi)
        assert block_path.read_bytes() == first
    return aoi, frame, sources, config.dist_dir(output, aoi), json.loads(first)


def registration_error(image, expected):
    actual = [image[:, z-6:z+7, x-6:x+7].mean(axis=(1, 2))
              for x, z in CHECKPOINTS]
    return np.abs(np.array(actual) - expected).mean()


def test_photo_registration_uses_independent_projected_source_windows(crop):
    _, frame, sources, dist, block = crop
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", NotGeoreferencedWarning)
        with rasterio.open(dist / "imagery.jpg") as raster:
            image = raster.read()
    # Sample native source windows by independently projecting checkpoint centers.
    # Thirteen output pixels span 130 m, inclusive of the center pixel.
    with rasterio.open(sources["imagery"]) as source:
        east = [frame["E0"] + 10 * (x + .5) for x, _ in CHECKPOINTS]
        north = [frame["N_top"] - 10 * (z + .5) for _, z in CHECKPOINTS]
        xs, ys = transform(f"EPSG:{frame['epsg']}", source.crs, east, north)
        factors = [abs(source.transform.a), abs(source.transform.e)]
        widths = [max(1, round(130 / factor)) for factor in factors]
        expected = []
        for x, y in zip(xs, ys):
            col, row = (~source.transform) @ (x, y)
            window = Window(round(col - widths[0] / 2), round(row - widths[1] / 2), *widths)
            expected.append(source.read(window=window).mean(axis=(1, 2)))
    error = registration_error(image, expected)
    assert error < 5, error
    assert registration_error(image[:, ::-1, :], expected) > 2 * error + 5
    assert registration_error(np.roll(image, 43, axis=2), expected) > 2 * error + 5
    assert image.shape == (3, 1024, 1024)
    assert block["imagery"]["source"]["acquisition_type"] == "aerial"


def distance_to_segment(point, start, end):
    dx, dz = end[0] - start[0], end[1] - start[1]
    fraction = ((point[0] - start[0]) * dx + (point[1] - start[1]) * dz) / (dx * dx + dz * dz)
    fraction = max(0, min(1, fraction))
    return math.dist(point, (start[0] + fraction * dx, start[1] + fraction * dz))


def test_travel_checkpoints_follow_public_source_geometry(crop):
    aoi, frame, sources, dist, block = crop
    originals = json.loads(sources["travel"].read_bytes())["features"]
    originals = {feature["properties"]["source_id"]: feature for feature in originals}
    features = json.loads((dist / "travel.json").read_bytes())["features"]
    assert block["travel"]["counts"]["rail"] == 0
    for kind, known_name in PLACES[aoi].items():
        candidates = [feature for feature in features if feature["kind"] == kind and feature.get("labelAnchor")
                      and (known_name is None or feature["name"] == known_name)]
        assert candidates, (aoi, kind)
        for feature in candidates[:6]:
            original = originals[feature["sourceId"]]
            assert feature["name"] == original["properties"]["name"]
            assert feature["kind"] == original["properties"]["kind"]
            geometry = original["geometry"]
            lines = geometry["coordinates"] if geometry["type"] == "MultiLineString" else [geometry["coordinates"]]
            for line in lines:
                east, north = transform("EPSG:4326", f"EPSG:{frame['epsg']}", *zip(*(point[:2] for point in line)))
                projected = [(e - frame["E0"], frame["N_top"] - n) for e, n in zip(east, north)]
                distances = [distance_to_segment(feature["labelAnchor"], start, end)
                             for start, end in zip(projected, projected[1:]) if start != end]
                if distances and min(distances) <= 3.2:
                    break
            else:
                pytest.fail(f"{feature['name']} label is more than 3.2 m from the source route")
    for kind, source in sources.items():
        assert hashlib.sha256(source.read_bytes()).hexdigest() == block[kind]["source"]["sha256"]
    assert sum(block[kind]["bytes"] for kind in sources) <= 750 * 1024
