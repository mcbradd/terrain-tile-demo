"""Map layers on the tile (Deviation D-26): one vector layer and one replayed moving-data layer.

`fetch_streams` runs only inside `tilepipe fetch`. It queries the USGS National Hydrography Dataset (NHD) flowlines
that touch the source window and writes the committed, pinned files `data/source/<aoi>_streams.geojson` and
`data/source/<aoi>_streams.json` (query URL, layer, SHA-256). Every other step reads only those files.

Stage `layers` (between scatter and manifest) projects both layers into the tile-local frame (6.1) with the same
PROJ transforms as the DEM and writes `D/layer_streams.u16.bin`, `D/layer_track.f32.bin`, `B/track_wgs84.json`,
and `B/layers.json`, which the manifest merges into tile.json as the optional `layers` block. The track is a
synthetic, generic position log generated from the seed of 6.7. It is labeled synthetic wherever it is shown.
"""
import hashlib
import json
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import mgrs
import numpy as np
from rasterio.warp import transform as warp_transform

from tilepipe import config, fetch as dem_fetch, geo

NHD_SERVICE = "https://hydro.nationalmap.gov/arcgis/rest/services/nhd/MapServer"
NHD_LAYER_NAME = "Flowline - Large Scale"
NHD_CREDIT = "Streams: U.S. Geological Survey, National Hydrography Dataset. Public domain."
PAGE = 1000
HTTP_TIMEOUT_S = 180
_UA = {"User-Agent": "tilepipe"}


def _get_raw(url: str, params: dict | None = None) -> tuple[dict, bytes]:
    """(parsed document, response bytes as received)."""
    full = url + ("?" + urllib.parse.urlencode(params) if params else "")
    with urllib.request.urlopen(urllib.request.Request(full, headers=_UA), timeout=HTTP_TIMEOUT_S) as r:
        raw = r.read()
    doc = json.loads(raw.decode("utf-8"))
    if isinstance(doc, dict) and "error" in doc:
        raise config.EnvError(f"NHD service error at {full}: {doc['error']}")
    return doc, raw


def _get_json(url: str, params: dict | None = None) -> dict:
    return _get_raw(url, params)[0]


def _layer(service: str) -> dict:
    """The flowline layer's metadata, found by name so a renumbered service does not pick the wrong layer."""
    for lyr in _get_json(service, {"f": "json"}).get("layers", []):
        if lyr.get("name") == NHD_LAYER_NAME:
            return {**_get_json(f"{service}/{lyr['id']}", {"f": "json"}), "id": lyr["id"]}
    raise config.EnvError(f"NHD service {service} has no layer named {NHD_LAYER_NAME!r}")


def streams_paths(root: Path, aoi: str) -> tuple[Path, Path]:
    d = Path(root) / "data" / "source"
    return d / f"{aoi}_streams.geojson", d / f"{aoi}_streams.json"


def fetch_streams(root: Path, aoi: str, refresh: bool = False) -> None:
    gj, meta = streams_paths(root, aoi)
    if gj.exists() and meta.exists() and not refresh:
        print(f"fetch: {gj.relative_to(root).as_posix()} exists; nothing to do")
        return
    geometry = geo.tile_geometry(config.load_aoi(root, aoi))
    w, s, e, n = dem_fetch.source_window(geometry, "EPSG:4269")   # same window as the DEM crop, NAD83 degrees
    lyr = _layer(NHD_SERVICE)
    oid = lyr.get("objectIdField") or next(f["name"] for f in lyr["fields"] if f["type"] == "esriFieldTypeOID")
    url = f"{NHD_SERVICE}/{lyr['id']}/query"
    base = {"where": "1=1", "geometry": f"{w:.6f},{s:.6f},{e:.6f},{n:.6f}", "geometryType": "esriGeometryEnvelope",
            "inSR": "4269", "spatialRel": "esriSpatialRelIntersects", "outSR": "4269", "geometryPrecision": "7",
            "outFields": oid, "orderByFields": oid, "returnGeometry": "true", "f": "geojson"}
    feats, offset, responses = [], 0, []
    cache = Path(root) / "data" / "cache"
    cache.mkdir(parents=True, exist_ok=True)
    while True:
        page, raw = _get_raw(url, {**base, "resultOffset": str(offset), "resultRecordCount": str(PAGE)})
        # the response as received, kept in the gitignored cache so its checksum can be checked
        (cache / f"{aoi}_streams_response_{len(responses):03d}.geojson").write_bytes(raw)
        responses.append({"result_offset": offset, "bytes": len(raw), "sha256": _sha(raw)})
        got = page.get("features", [])
        feats += got
        offset += len(got)
        if not got or not (page.get("exceededTransferLimit") or page.get("properties", {}).get("exceededTransferLimit")):
            break
    lines = []
    for f in feats:
        g = f.get("geometry") or {}
        if g.get("type") in ("LineString", "MultiLineString"):
            lines.append({"type": "Feature", "id": int((f.get("properties") or {}).get(oid, f.get("id"))),
                          "geometry": g})
    lines.sort(key=lambda f: f["id"])
    out = crop_to_tile(lines, geometry, float(geo.TILE_M))
    if not out:
        raise config.EnvError(f"NHD returned no flowlines in the tile for {aoi}; no stable artifact to pin (D-26)")
    gj.parent.mkdir(parents=True, exist_ok=True)
    gj.write_bytes(dumps_features(out))
    config.write_json(meta, {
        "credit": NHD_CREDIT,
        "crop": CROP_NOTE,
        "features": len(out),
        "features_served": len(lines),
        "layer": {"id": lyr["id"], "name": lyr.get("name")},
        "query": url + "?" + urllib.parse.urlencode(base),
        "responses": responses,
        "retrieved_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "sha256": _sha(gj.read_bytes()),
        "source_crs": "EPSG:4269",
    })
    print(f"fetch: wrote {gj.relative_to(root).as_posix()} ({len(out)} of {len(lines)} flowlines touch the tile)")


CROP_NOTE = ("Flowlines clipped to the tile footprint: per line, only the runs of segments that touch the tile, "
             "with every vertex exactly as served. Properties are dropped; stage layers reads only the geometry. "
             "One feature per line, keys sorted, no float rounding. The responses are the pages as received.")


def _parts(geom: dict) -> list:
    return [geom["coordinates"]] if geom["type"] == "LineString" else geom["coordinates"]


def crop_to_tile(features: list[dict], g: dict, extent: float) -> list[dict]:
    """Keep, per line, the runs of segments that touch the tile square [0, extent]^2 in TL, vertices untouched.
    Every segment clip_polyline keeps is kept with both vertices, so stage layers clips the crop to the same pieces
    as the whole lines. Features with no such segment are dropped."""
    out = []
    for f in features:
        runs = []
        for c in _parts(f["geometry"]):
            a = np.array([pt[:2] for pt in c], dtype=np.float64)
            tl = _to_tl(g, *_project("EPSG:4269", g["epsg"], a[:, 0], a[:, 1]))
            start = None
            for i in range(len(c) - 1):
                t0, t1 = _clip_t(tl[i], tl[i + 1] - tl[i], 0.0, extent)
                if t0 <= t1:
                    start = i if start is None else start
                elif start is not None:
                    runs.append(c[start:i + 1])
                    start = None
            if start is not None:
                runs.append(c[start:])
        if runs:
            out.append({"type": "Feature", "id": f["id"], "properties": {},
                        "geometry": {"type": "MultiLineString", "coordinates": runs}})
    return out


def dumps_features(features: list[dict]) -> bytes:
    """A FeatureCollection, one compact feature per line, keys sorted. Floats are not rounded: coordinates stay
    as served (Python's float repr round-trips the served decimals)."""
    body = ",\n".join(json.dumps(f, sort_keys=True, separators=(",", ":"), allow_nan=False) for f in features)
    return ('{"features":[\n' + body + '\n],"type":"FeatureCollection"}\n').encode("utf-8")


# ---------------------------------------------------------------- stage `layers`: both layers in the tile-local frame

SEED = 20261113                 # the one seed of 6.7
STREAMS_FILE = "layer_streams.u16.bin"
TRACK_FILE = "layer_track.f32.bin"
Q_MAX, BREAK = 65534, 65535     # uint16 quantization of TL x and z over the extent; 65535 ends a polyline
MIN_STEP_M = 10.0               # stream vertices closer than one cell (one overlay texel) to the last kept one are dropped
TRAVEL_MASK_TEXELS = 1792  # viewer/src/travel_render.js


def mask_texture_bytes(size: int, channels: int) -> int:
    """Resident bytes for a square mask with a complete mip chain."""
    total = 0
    while size > 0:
        total += size * size * channels
        size //= 2
    return total


MASK_TEXELS = 1024              # overlay texture the viewer draws both layers into: RG8, one texel per cell
TRACK_STEP_S, TRACK_SPEED_M_S, TRACK_RADIUS_M = 10.0, 1.5, 3500.0
TRACK_LABEL = "Synthetic track: a generic replayed path generated from a fixed seed. It is not a real trip."
INSIDE_M = 100.0                # track points and registration samples stay this far inside the tile edge
STREAMS_LAYOUT = "uint16 LE pairs (x, z) = TL meters * 65534 / extent; the pair (65535, 65535) ends a polyline"
TRACK_LAYOUT = "float32 LE, 3 per point: t_s, x, z (TL meters)"
MARKER_TRIS = 0                 # the viewer's track marker is one point primitive: one draw, no triangles


def _project(src_crs: str, epsg: int, lon, lat) -> tuple[np.ndarray, np.ndarray]:
    xs, ys = warp_transform(src_crs, f"EPSG:{epsg}", list(lon), list(lat))
    return np.asarray(xs, dtype=np.float64), np.asarray(ys, dtype=np.float64)


def _to_tl(g: dict, e: np.ndarray, n: np.ndarray) -> np.ndarray:
    """UTM -> TL (6.1): x = E - E0, z = N_top - N. (n, 2) array of (x, z)."""
    return np.column_stack([e - g["E0"], g["N_top"] - n])


def _clip_t(a: np.ndarray, d: np.ndarray, lo: float, hi: float) -> tuple[float, float]:
    """Liang-Barsky parameters of segment a + t d, t in [0, 1], inside the square [lo, hi]^2; t0 > t1 if outside."""
    t0, t1 = 0.0, 1.0
    for k in (0, 1):
        for q, r in ((-d[k], a[k] - lo), (d[k], hi - a[k])):
            if q == 0:
                if r < 0:
                    t0, t1 = 1.0, 0.0
            elif q < 0:
                t0 = max(t0, r / q)
            else:
                t1 = min(t1, r / q)
    return t0, t1


def clip_polyline(p: np.ndarray, lo: float, hi: float) -> list[np.ndarray]:
    """Liang-Barsky clip of each segment of `p` (n, 2) to the square [lo, hi]^2; contiguous pieces are rejoined."""
    out, cur = [], []
    for a, b in zip(p[:-1], p[1:]):
        d = b - a
        t0, t1 = _clip_t(a, d, lo, hi)
        if t0 > t1:
            if len(cur) > 1:
                out.append(np.array(cur))
            cur = []
            continue
        if t0 > 0 or not cur:
            if len(cur) > 1:
                out.append(np.array(cur))
            cur = [a + t0 * d]
        cur.append(a + t1 * d)
        if t1 < 1:
            out.append(np.array(cur))
            cur = []
    if len(cur) > 1:
        out.append(np.array(cur))
    return out


def thin(p: np.ndarray, step: float = MIN_STEP_M) -> np.ndarray:
    """Drop vertices closer than `step` to the last kept one; the end vertex always stays."""
    keep = [p[0]]
    for v in p[1:-1]:
        if np.hypot(*(v - keep[-1])) >= step:
            keep.append(v)
    keep.append(p[-1])
    return np.array(keep)


def stream_lines(root: Path, aoi: str, g: dict, extent: float) -> list[np.ndarray]:
    """The committed NHD flowlines in TL meters, clipped to the tile and thinned. NHD coordinates are NAD83
    (EPSG:4269), the DEM's source CRS, so both pass through the same PROJ transform to the tile's UTM zone."""
    gj, _ = streams_paths(root, aoi)
    if not gj.exists():
        raise config.UsageError(f"{gj.relative_to(root).as_posix()} missing: run `tilepipe fetch --aoi {aoi}`")
    parts = []
    for f in json.loads(gj.read_text(encoding="utf-8"))["features"]:
        geom = f["geometry"]
        parts += [geom["coordinates"]] if geom["type"] == "LineString" else geom["coordinates"]
    sizes = [len(c) for c in parts]
    if not sum(sizes):
        return []
    flat = np.array([pt[:2] for c in parts for pt in c], dtype=np.float64)
    tl = _to_tl(g, *_project("EPSG:4269", g["epsg"], flat[:, 0], flat[:, 1]))
    lines = []
    for p in np.split(tl, np.cumsum(sizes)[:-1]):
        lines += [thin(c) for c in clip_polyline(p, 0.0, extent)]
    return [p for p in lines if len(p) > 1]


def encode_streams(lines: list[np.ndarray], extent: float) -> bytes:
    q = [np.vstack([np.rint(p * Q_MAX / extent), [[BREAK, BREAK]]]) for p in lines]
    return np.vstack(q).astype("<u2").tobytes() if q else b""


def decode_streams(data: bytes, extent: float) -> list[np.ndarray]:
    a = np.frombuffer(data, dtype="<u2").reshape(-1, 2)
    ends = np.flatnonzero(a[:, 0] == BREAK)
    return [a[s:e].astype(np.float64) * extent / Q_MAX for s, e in zip(np.r_[0, ends[:-1] + 1], ends)]


def make_track(g: dict, extent: float, rng: np.random.Generator) -> dict:
    """A generic replayed position log: one fix every TRACK_STEP_S seconds at walking pace along a closed, seeded
    loop around the tile center. Made in TL meters, then written as WGS84 latitude and longitude, so the stage
    ingests it like any GPS log, through the projection."""
    th = np.linspace(0.0, 2 * np.pi, 20001)
    r = np.ones_like(th)
    for k in (2, 3, 4):
        r += rng.uniform(0.02, 0.08) * np.cos(k * th + rng.uniform(0.0, 2 * np.pi))
    x, z = extent / 2 + TRACK_RADIUS_M * r * np.cos(th), extent / 2 + TRACK_RADIUS_M * r * np.sin(th)
    s = np.r_[0.0, np.cumsum(np.hypot(np.diff(x), np.diff(z)))]
    si = np.arange(0.0, s[-1], TRACK_SPEED_M_S * TRACK_STEP_S)
    xi, zi = np.interp(si, s, x), np.interp(si, s, z)
    lonlat = geo.to_lonlat(g["epsg"], list(zip(g["E0"] + xi, g["N_top"] - zi)))
    return {"schema": 1, "synthetic": True, "label": TRACK_LABEL, "seed": SEED, "crs": "EPSG:4326",
            "points": [{"t_s": float(i * TRACK_STEP_S), "lat": float(lat), "lon": float(lon)}
                       for i, (lon, lat) in enumerate(lonlat)]}


def project_track(doc: dict, g: dict) -> np.ndarray:
    """(n, 3) float64 rows of t_s, x, z in TL meters."""
    pts = doc["points"]
    tl = _to_tl(g, *_project(doc["crs"], g["epsg"], [p["lon"] for p in pts], [p["lat"] for p in pts]))
    return np.column_stack([[float(p["t_s"]) for p in pts], tl])


def track_problems(doc: dict, extent: float, g: dict) -> list[str]:
    """Schema, strictly increasing time, and every projected point at least INSIDE_M inside the tile."""
    bad = config.schema_errors(doc, "track")
    if bad:
        return bad
    rows = project_track(doc, g)
    t = rows[:, 0]
    bad += [f"time {t[i + 1]:g} s does not follow {t[i]:g} s" for i in np.flatnonzero(np.diff(t) <= 0)]
    out = (rows[:, 1:] < INSIDE_M) | (rows[:, 1:] > extent - INSIDE_M)
    bad += [f"point {i} at TL ({rows[i, 1]:.1f}, {rows[i, 2]:.1f}) is not {INSIDE_M:g} m inside the tile"
            for i in np.flatnonzero(out.any(axis=1))]
    return bad


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def generate(root: Path, aoi: str) -> tuple[dict[str, bytes], dict, dict]:
    """(dist files, tile.json `layers` block, WGS84 track document). Reads B/geo.json and the committed streams."""
    try:
        g = json.loads((config.build_dir(root, aoi) / "geo.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise config.UsageError("stage layers needs build/<aoi>/geo.json: run `tilepipe build`") from None
    extent = float(geo.TILE_M)
    lines = stream_lines(root, aoi, g, extent)
    streams = encode_streams(lines, extent)
    doc = make_track(g, extent, np.random.default_rng(SEED))
    bad = track_problems(doc, extent, g)
    if bad:
        raise config.RuleFailure(f"generated track is invalid: {bad[0]}")
    rows = project_track(doc, g)
    track = rows.astype("<f4").tobytes()
    p0 = doc["points"][0]
    smeta = json.loads(streams_paths(root, aoi)[1].read_text(encoding="utf-8"))
    block = {
        "streams": {"file": STREAMS_FILE, "layout": STREAMS_LAYOUT, "bytes": len(streams), "sha256": _sha(streams),
                    "polylines": len(lines), "vertices": int(sum(len(p) for p in lines)),
                    "length_m": float(sum(np.hypot(*np.diff(p, axis=0).T).sum() for p in lines)),
                    "credit": smeta["credit"], "layer": smeta["layer"]["name"], "source_sha256": smeta["sha256"],
                    "source_crs": "EPSG:4269"},
        "track": {"file": TRACK_FILE, "layout": TRACK_LAYOUT, "bytes": len(track), "sha256": _sha(track),
                  "points": len(rows), "duration_s": float(rows[-1, 0]), "synthetic": True, "label": TRACK_LABEL,
                  "seed": SEED, "source_crs": doc["crs"],
                  "start": {"lat": p0["lat"], "lon": p0["lon"], "E": float(g["E0"] + rows[0, 1]),
                            "N": float(g["N_top"] - rows[0, 2]),
                            "mgrs": mgrs.MGRS().toMGRS(p0["lat"], p0["lon"], MGRSPrecision=5)}},
        # drawn by the viewer: both layers go into one RG8 overlay texture read by the existing terrain batches
        "overlay": {"format": "RG8_UNORM", "width": MASK_TEXELS, "height": MASK_TEXELS,
                    "bytes": MASK_TEXELS * MASK_TEXELS * 2, "tex_samples": 1},
        "draws": 1,   # the track marker; the streams and the route are drawn by the terrain batches
        "marker_tris": MARKER_TRIS,
    }
    return {STREAMS_FILE: streams, TRACK_FILE: track}, block, doc


def run(root: Path, aoi: str) -> None:
    """Writes D/layer_streams.u16.bin, D/layer_track.f32.bin, B/track_wgs84.json, and B/layers.json."""
    files, block, doc = generate(root, aoi)
    d, b = config.dist_dir(root, aoi), config.build_dir(root, aoi)
    d.mkdir(parents=True, exist_ok=True)
    for name, data in files.items():
        (d / name).write_bytes(data)
    config.write_json(b / "track_wgs84.json", doc)
    config.write_json(b / "layers.json", block)
