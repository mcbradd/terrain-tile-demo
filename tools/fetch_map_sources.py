"""Acquire and validate the pinned public imagery and travel inputs."""

import argparse
import hashlib
import json
import math
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from rasterio.errors import RasterioError
from rasterio.io import MemoryFile
from rasterio.transform import from_bounds

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from tilepipe import config, geo, offline

NAIP_CATALOG = "https://catalog.data.gov/dataset/national-agriculture-imagery-program-naip-imagery"
NAIP_CA = "https://apps.geo.fpac.usda.gov/geo-imagery/rest/services/naip/conus_naip/ImageServer"
NAIP_WA = "https://imagery.geoplatform.gov/iipp/rest/services/NAIP/NAIP2023_CONUS/ImageServer"
IMAGERY = {
    "anza_borrego_01": (NAIP_CA, "CA", 2024, "ST", "year_ts", "Name"),
    "st_helens_01": (NAIP_WA, "WA", 2023, "state", "year", "name"),
}
NAIP_STANDARD = "https://www.fsa.usda.gov/sites/default/files/documents/naip_infosheet_2016.pdf"
TRAVEL_SERVICE = "https://cartowfs.nationalmap.gov/arcgis/rest/services/transportation/MapServer"
TRAVEL_CATALOG = "https://data.usgs.gov/datacatalog/data/USGS%3Aad3d631d-f51f-4b6a-91a3-e617d6a58b4e"
TRAVEL_LAYERS = {"Interstate": "road", "US Route": "road", "State Route": "road",
                 "Local Road": "road", "US Railroad": "rail", "Trails": "trail"}
TRAVEL_FIELDS = {
    "road": "objectid,permanent_identifier,name,interstate,us_route,state_route,county_route,federal_lands_route,tnmfrc,source_originator",
    "rail": "objectid,permanent_identifier,name,railsubdivision,railusage,source_originator",
    "trail": "objectid,permanentidentifier,maplabel,name,trailnumber,trailtype,hikerpedestrian,bicycle,sourceoriginator",
}
NAME_FIELDS = {
    "road": ("name", "interstate", "us_route", "state_route", "county_route", "federal_lands_route"),
    "rail": ("name", "railsubdivision"),
    "trail": ("maplabel", "name", "trailnumber"),
}
LICENSE = "Public domain"
LICENSE_URL = "https://www.usa.gov/publicdomain/label/1.0/"
IMAGERY_SIZE = 2048
MAX_RESPONSE_BYTES = 32 * 1024 * 1024
PAGE_SIZE = 500
TILE_ID = re.compile(r"^m_\d+_[a-z]+_\d+_(\d{3})_(\d{8})(?:_\d{8})?$")


def encode_json(doc):
    return (json.dumps(doc, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")


def fingerprint(raw):
    return {"bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}


def request(url, params=None):
    if params:
        url += "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": "Terrain Workbench map source acquisition"})
    try:
        with urllib.request.urlopen(req, timeout=90) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1)
    except urllib.error.URLError as error:
        raise ValueError(f"{error} at {url}") from error
    if len(raw) > MAX_RESPONSE_BYTES:
        raise ValueError(f"Response exceeds {MAX_RESPONSE_BYTES:,} bytes at {url}")
    return raw, {"url": url, **fingerprint(raw)}


def query(url, params=None):
    raw, evidence = request(url, {"f": "json", **(params or {})})
    doc = json.loads(raw)
    if not isinstance(doc, dict) or "error" in doc:
        raise ValueError(f"Invalid ArcGIS response at {evidence['url']}: {doc}")
    return doc, evidence


def spatial_query(epsg, bounds):
    return {"geometry": ",".join(map(str, bounds)), "geometryType": "esriGeometryEnvelope",
            "inSR": epsg, "spatialRel": "esriSpatialRelIntersects"}


def validate_imagery(raw, epsg, bounds):
    with MemoryFile(raw) as mem, mem.open() as raster:
        expected_shape = (IMAGERY_SIZE, IMAGERY_SIZE)
        expected_transform = from_bounds(*bounds, *expected_shape)
        if (raster.driver != "GTiff" or raster.crs is None or raster.crs.to_epsg() != epsg
                or raster.shape != expected_shape or raster.transform != expected_transform
                or raster.tags().get("AREA_OR_POINT") != "Area"
                or raster.dtypes != ("uint8", "uint8", "uint8")):
            raise ValueError("Source imagery does not match the declared UTM RGB pixel grid")
        pixels = raster.read(masked=True)
        if np.ma.getmaskarray(pixels).any() or np.any(np.all(pixels.data == 0, axis=0)):
            raise ValueError("Source imagery has masked or all-zero pixels inside the terrain square")


def fetch_imagery(aoi, epsg, bounds):
    service, state, year, state_field, year_field, name_field = IMAGERY[aoi]
    catalog, catalog_request = query(service + "/query", {
        **spatial_query(epsg, bounds), "where": "1=1", "returnGeometry": "false",
        "outFields": f"{name_field},{state_field},{year_field}",
    })
    records = [row["attributes"] for row in catalog.get("features", [])]
    source_tiles = sorted({row[name_field] for row in records
                           if row[state_field] == state and row[year_field] == year
                           and row[name_field].startswith("m_")})
    matches = [TILE_ID.fullmatch(tile) for tile in source_tiles]
    if not matches or any(match is None for match in matches) or catalog.get("exceededTransferLimit"):
        raise ValueError(f"Expected a complete catalog of named NAIP quarter quads for {aoi}")
    dates = sorted({datetime.strptime(match[2], "%Y%m%d").date().isoformat() for match in matches})
    resolutions = {int(match[1]) / 100 for match in matches}
    if len(resolutions) != 1 or any(not date.startswith(f"{year}-") for date in dates):
        raise ValueError(f"Unexpected resolution or acquisition year in the NAIP catalog for {aoi}")
    params = {
        "f": "image", "bbox": ",".join(map(str, bounds)), "bboxSR": epsg, "imageSR": epsg,
        "adjustAspectRatio": "false", "size": f"{IMAGERY_SIZE},{IMAGERY_SIZE}", "format": "tiff",
        "interpolation": "RSP_BilinearInterpolation", "bandIds": "0,1,2", "compression": "LZ77",
    }
    if service == NAIP_CA:
        where = f"{state_field}='{state}' AND {year_field}={year}"
        params["mosaicRule"] = json.dumps({"where": where}, separators=(",", ":"))
    raw, export_request = request(service + "/exportImage", params)
    validate_imagery(raw, epsg, bounds)
    return raw, {
        "provider": "USDA Farm Production and Conservation Business Center",
        "product": "National Agriculture Imagery Program (NAIP)",
        "attribution": "Aerial imagery: USDA National Agriculture Imagery Program (NAIP). Public domain.",
        "source_crs": f"EPSG:{epsg}", "bounds": bounds, "catalog_url": NAIP_CATALOG,
        "acquisition_type": "aerial", "acquisition_year": year, "acquisition_dates": dates,
        "native_resolution_m": resolutions.pop(), "width": IMAGERY_SIZE, "height": IMAGERY_SIZE,
        "pixel_size_m": geo.TILE_M / IMAGERY_SIZE, "pixel_registration": "PixelIsArea",
        "source_tiles": source_tiles, "requests": [catalog_request, export_request],
        "accuracy_reference_url": NAIP_STANDARD,
        "precision_note": "Native sampling and crop pixel size do not measure positional accuracy.",
    }


def travel_feature(row, kind, layer_id):
    properties = {key.lower(): value for key, value in row["attributes"].items()}
    object_id = properties["objectid"]
    identifier = properties.pop("permanent_identifier", None) or properties.pop("permanentidentifier", None)
    source_id = f"{layer_id}:{identifier or object_id}"
    paths = row["geometry"]["paths"]
    if not paths or any(len(line) < 2 or any(
            len(point) != 2 or any(not math.isfinite(value) for value in point)
            or not (-180 <= point[0] <= 180 and -90 <= point[1] <= 90) for point in line)
            for line in paths):
        raise ValueError(f"Invalid WGS84 transportation geometry for {source_id}")
    name = next((properties[field].strip() for field in NAME_FIELDS[kind]
                 if isinstance(properties.get(field), str) and properties[field].strip()), None)
    return {"type": "Feature", "id": source_id,
            "properties": {**properties, "kind": kind, "name": name, "source_id": source_id},
            "geometry": {"type": "LineString" if len(paths) == 1 else "MultiLineString",
                         "coordinates": paths[0] if len(paths) == 1 else paths}}


def fetch_travel(epsg, bounds):
    service, service_request = query(TRAVEL_SERVICE)
    layers = {layer["name"]: layer["id"] for layer in service["layers"]
              if layer.get("geometryType") == "esriGeometryPolyline"}
    features, source_layers = [], []
    counts = dict.fromkeys(TRAVEL_FIELDS, 0)
    for layer_name, kind in TRAVEL_LAYERS.items():
        layer_id = layers[layer_name]
        url = f"{TRAVEL_SERVICE}/{layer_id}/query"
        base = {**spatial_query(epsg, bounds), "where": "1=1"}
        count_doc, count_request = query(url, {**base, "returnCountOnly": "true"})
        count = count_doc["count"]
        pages = []
        for offset in range(0, count, PAGE_SIZE):
            page, evidence = query(url, {**base, "outSR": 4326, "outFields": TRAVEL_FIELDS[kind],
                                         "returnGeometry": "true", "orderByFields": "objectid",
                                         "resultOffset": offset, "resultRecordCount": PAGE_SIZE})
            if (page["spatialReference"]["wkid"] != 4326
                    or len(page["features"]) != min(PAGE_SIZE, count - offset)):
                raise ValueError(f"Incomplete or non-WGS84 response from transportation layer {layer_name}")
            features.extend(travel_feature(row, kind, layer_id) for row in page["features"])
            pages.append(evidence)
        counts[kind] += count
        source_layers.append({"id": layer_id, "name": layer_name, "kind": kind, "count": count,
                              "requests": [count_request, *pages]})
    if not counts["road"] or not counts["trail"] or len({item["id"] for item in features}) != len(features):
        raise ValueError("Expected uniquely identified road and trail records in the terrain square")
    raw = encode_json({"type": "FeatureCollection", "features": sorted(features, key=lambda item: item["id"])})
    return raw, {
        "provider": "U.S. Geological Survey",
        "product": "The National Map National Transportation Dataset",
        "attribution": "Transportation: U.S. Geological Survey, National Transportation Dataset. Public domain.",
        "source_crs": "EPSG:4326", "bounds": bounds, "bounds_crs": f"EPSG:{epsg}",
        "catalog_url": TRAVEL_CATALOG, "service_description": service["copyrightText"],
        "feature_counts": counts, "service_request": service_request, "source_layers": source_layers,
        "precision_note": "Source records intersect the UTM terrain square. Geometry may continue past the edge. Coverage and positional accuracy vary. Records do not verify public access or current conditions.",
    }


def pinned_source(aoi, kind):
    directory = ROOT / "data" / "source"
    stem = f"{aoi}_{kind}"
    return (directory / (stem + (".tif" if kind == "imagery" else ".geojson")),
            directory / (stem + ".provenance.json"))


def verify_pair(source, sidecar, kind, epsg, bounds):
    raw = source.read_bytes()
    meta = json.loads(sidecar.read_bytes())
    if any(meta.get(field) != expected for field, expected in fingerprint(raw).items()):
        raise ValueError(f"Pinned provenance does not match {source.name}")
    if meta["bounds"] != list(bounds):
        raise ValueError(f"Pinned bounds do not match {source.name}")
    if kind == "imagery":
        validate_imagery(raw, epsg, bounds)
    else:
        collection = json.loads(raw)
        features = collection["features"]
        counts = dict.fromkeys(TRAVEL_FIELDS, 0)
        for feature in features:
            counts[feature["properties"]["kind"]] += 1
        if collection["type"] != "FeatureCollection" or counts != meta["feature_counts"]:
            raise ValueError(f"Pinned feature counts do not match {source.name}")


def fetch_sources(aoi, refresh=False):
    geometry = geo.tile_geometry(config.load_aoi(ROOT, aoi))
    epsg = geometry["epsg"]
    bounds = (geometry["E0"], geometry["N0"], geometry["E0"] + geo.TILE_M, geometry["N_top"])
    pending = []
    for kind, acquire in (("imagery", lambda: fetch_imagery(aoi, epsg, bounds)),
                          ("travel", lambda: fetch_travel(epsg, bounds))):
        source, sidecar = pinned_source(aoi, kind)
        if not refresh and (source.exists() or sidecar.exists()):
            verify_pair(source, sidecar, kind, epsg, bounds)
            print(f"Verified cached {source.name}")
            continue
        raw, provenance = acquire()
        meta = {"schema_version": 1, **provenance, **fingerprint(raw), "license": LICENSE,
                "license_url": LICENSE_URL, "retrieved_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        pending.append((kind, source, sidecar, raw, encode_json(meta)))
    if pending:
        with TemporaryDirectory(dir=ROOT / "data" / "source") as temporary:
            temporary = Path(temporary)
            replacements = []
            for kind, source, sidecar, raw, meta in pending:
                staged_source, staged_sidecar = temporary / source.name, temporary / sidecar.name
                staged_source.write_bytes(raw)
                staged_sidecar.write_bytes(meta)
                verify_pair(staged_source, staged_sidecar, kind, epsg, bounds)
                replacements.extend(((staged_source, source), (staged_sidecar, sidecar)))
            for staged, target in replacements:
                staged.replace(target)
                print(f"Pinned {target.name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--aoi", choices=IMAGERY, action="append", help="Area to fetch. Defaults to both areas.")
    parser.add_argument("--refresh", action="store_true", help="Replace verified snapshots with new endpoint responses.")
    args = parser.parse_args()
    offline.install()
    try:
        for aoi in args.aoi or IMAGERY:
            fetch_sources(aoi, args.refresh)
    except (KeyError, OSError, ValueError, RasterioError, offline.OfflineError) as error:
        parser.exit(1, f"Map source acquisition failed: {error}\n")


if __name__ == "__main__":
    main()
