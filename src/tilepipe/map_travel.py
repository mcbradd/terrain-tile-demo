"""Convert cached WGS84 travel lines to the north-first local terrain frame."""

import json
import math
from pathlib import Path

from rasterio.warp import transform

from tilepipe.geo import TILE_M
from tilepipe.hashing import sha256_file

TRAVEL_FILE = "travel.json"
KINDS = ("road", "rail", "trail")
SIMPLIFICATION_M = 3
POINT_DECIMALS = 1
ANCHOR_DECIMALS = 3
Point = tuple[float, float]


def _clip_segment(start: Point, end: Point) -> tuple[Point, Point] | None:
    """Restrict the segment parameter to the square using Liang–Barsky clipping."""
    x, z = start
    dx, dz = end[0] - x, end[1] - z
    entry, exit = 0.0, 1.0
    for direction, distance in ((-dx, x), (dx, TILE_M - x), (-dz, z), (dz, TILE_M - z)):
        if direction == 0:
            if distance < 0:
                return None
            continue
        boundary = distance / direction
        if direction < 0:
            entry = max(entry, boundary)
        else:
            exit = min(exit, boundary)
        if entry > exit:
            return None

    def at(t: float) -> Point:
        return max(0., min(TILE_M, x + t * dx)), max(0., min(TILE_M, z + t * dz))

    return (start if entry == 0 else at(entry), end if exit == 1 else at(exit))


def _clipped_parts(points: list[Point]) -> list[list[Point]]:
    parts: list[list[Point]] = []
    part: list[Point] = []
    for start, end in zip(points, points[1:]):
        if start == end:
            continue
        segment = _clip_segment(start, end)
        if segment is None or segment[0] == segment[1]:
            if part:
                parts.append(part)
                part = []
            continue
        entry, exit = segment
        if part and part[-1] == entry:
            part.append(exit)
        else:
            if part:
                parts.append(part)
            part = [entry, exit]
        if exit != end:
            parts.append(part)
            part = []
    if part:
        parts.append(part)
    return parts


def _distance_squared(point: Point, start: Point, end: Point) -> float:
    dx, dz = end[0] - start[0], end[1] - start[1]
    length_squared = dx * dx + dz * dz
    x, z = point[0] - start[0], point[1] - start[1]
    fraction = (x * dx + z * dz) / length_squared if length_squared else 0.0
    t = max(0., min(1., fraction))
    return (x - t * dx) ** 2 + (z - t * dz) ** 2


def _simplify(points: list[Point]) -> list[Point]:
    """Ramer–Douglas–Peucker simplification with a 3 m point-to-segment tolerance."""
    retained = {0, len(points) - 1}
    pending = [(0, len(points) - 1)]
    while pending:
        first, last = pending.pop()
        farthest = None
        limit = SIMPLIFICATION_M ** 2
        for index in range(first + 1, last):
            distance = _distance_squared(points[index], points[first], points[last])
            if distance > limit:
                farthest = index
                limit = distance
        if farthest is not None:
            retained.add(farthest)
            pending.extend(((first, farthest), (farthest, last)))
    # Keep small closed lines that would otherwise collapse to a single point.
    if len(retained) == 2 and points[0] == points[-1]:
        return points
    return [points[index] for index in sorted(retained)]


def _round_point(x: float, z: float, decimals: int) -> Point:
    x, z = round(x, decimals), round(z, decimals)
    # Whole meters need no fractional digits on the wire.
    return int(x) if x == int(x) else x, int(z) if z == int(z) else z


def _wire_part(points: list[Point]) -> tuple[Point, ...]:
    # Choose orientation before simplification so reversed duplicate lines agree.
    points = min(points, points[::-1])
    rounded = []
    for x, z in _simplify(points):
        point = _round_point(x, z, POINT_DECIMALS)
        if not rounded or rounded[-1] != point:
            rounded.append(point)
    return tuple(min(rounded, rounded[::-1]))


def _interior(point: Point) -> bool:
    return all(0 < coordinate < TILE_M for coordinate in point)


def _along(start: Point, end: Point, fraction: float) -> Point:
    return _round_point(
        start[0] + (end[0] - start[0]) * fraction,
        start[1] + (end[1] - start[1]) * fraction,
        ANCHOR_DECIMALS,
    )


def _label_anchor(parts: list[tuple[Point, ...]]) -> Point | None:
    candidates = []
    for part in parts:
        segments = [(math.dist(start, end), start, end) for start, end in zip(part, part[1:])]
        length = sum(distance for distance, _, _ in segments)
        interior_segments = [segment for segment in segments if _interior(_along(*segment[1:], 0.5))]
        if interior_segments:
            candidates.append((length, segments, interior_segments))
    if not candidates:
        return None

    length, segments, interior_segments = max(candidates, key=lambda item: item[0])
    remaining = length / 2
    for distance, start, end in segments:
        if remaining <= distance:
            midpoint = _along(start, end, remaining / distance)
            if _interior(midpoint):
                return midpoint
            break
        remaining -= distance
    _, start, end = max(interior_segments, key=lambda segment: segment[0])
    return _along(start, end, 0.5)


def _project(line: list, epsg: int, west: float, north: float) -> list[Point]:
    lon, lat = [], []
    for position in line:
        if not isinstance(position, list) or len(position) < 2:
            raise ValueError("invalid travel position")
        x, y = position[:2]
        if (type(x) not in (int, float) or type(y) not in (int, float)
                or not -180 <= x <= 180 or not -90 <= y <= 90):
            raise ValueError("invalid WGS84 travel position")
        lon.append(x)
        lat.append(y)
    if len(lon) < 2:
        return []
    eastings, northings = transform("EPSG:4326", f"EPSG:{epsg}", lon, lat)
    points = [(east - west, north - projected_north) for east, projected_north in zip(eastings, northings)]
    if any(not (math.isfinite(x) and math.isfinite(z)) for x, z in points):
        raise ValueError("nonfinite projected travel position")
    return points


def build_travel(
    source_path: Path, output_dir: Path, *, epsg: int, bounds: tuple[float, float, float, float],
) -> dict:
    """Write deterministic travel.json and return its manifest descriptor.

    Bounds are projected (west, south, east, north). Output x/z measure east
    and south from the northwest corner. Clip before simplifying, then round
    geometry to 0.1 m. Names and stable IDs come directly from the input.
    """
    west, south, east, north = bounds
    if not all(math.isfinite(value) for value in bounds) or east - west != TILE_M or north - south != TILE_M:
        raise ValueError(f"travel bounds must describe a {TILE_M} m projected square")
    source = json.loads(source_path.read_text(encoding="utf-8"))
    if (not isinstance(source, dict) or source.get("type") != "FeatureCollection"
            or not isinstance(source.get("features"), list)):
        raise ValueError("expected a WGS84 travel FeatureCollection")

    grouped: dict[tuple[str, str], tuple[str | None, set[tuple[Point, ...]]]] = {}
    for feature in source["features"]:
        if not isinstance(feature, dict) or feature.get("type") != "Feature" or "geometry" not in feature:
            raise ValueError("invalid travel feature")
        properties = feature.get("properties")
        if not isinstance(properties, dict):
            raise ValueError("invalid travel feature properties")
        kind, source_id, name = (properties.get(key) for key in ("kind", "source_id", "name"))
        if kind not in KINDS or not isinstance(source_id, str) or not source_id.strip():
            raise ValueError("travel features require a supported kind and an original source_id")
        if name is not None and not isinstance(name, str):
            raise ValueError("travel feature name must be text or null")
        if name is not None and not name.strip():
            name = None

        geometry = feature["geometry"]
        if geometry is None:
            continue
        if (not isinstance(geometry, dict) or geometry.get("type") not in ("LineString", "MultiLineString")
                or not isinstance(geometry.get("coordinates"), list)):
            raise ValueError("travel geometry must be a LineString or MultiLineString")
        coordinates = geometry["coordinates"]
        lines = [coordinates] if geometry["type"] == "LineString" else coordinates
        key = (kind, source_id)
        previous_name, parts = grouped.get(key, (None, set()))
        if previous_name is not None and name is not None and previous_name != name:
            raise ValueError(f"conflicting names for travel source_id {source_id!r}")
        for line in lines:
            if not isinstance(line, list):
                raise ValueError("invalid travel line coordinates")
            points = _project(line, epsg, west, north)
            for clipped in _clipped_parts(min(points, points[::-1])):
                wire = _wire_part(clipped)
                if len(wire) >= 2:
                    parts.add(wire)
        grouped[key] = (name if name is not None else previous_name, parts)

    counts = dict.fromkeys(KINDS, 0)
    features = []
    for (kind, source_id), (name, parts) in sorted(grouped.items()):
        if not parts:
            continue
        ordered = sorted(parts)
        features.append({
            "sourceId": source_id,
            "kind": kind,
            "name": name,
            "parts": ordered,
            "labelAnchor": _label_anchor(ordered) if name is not None else None,
        })
        counts[kind] += 1

    payload = json.dumps({"schemaVersion": 1, "features": features}, ensure_ascii=False,
                         allow_nan=False, separators=(",", ":")).encode("utf-8")
    output_dir.mkdir(parents=True, exist_ok=True)
    path = output_dir / TRAVEL_FILE
    path.write_bytes(payload)
    return {
        "url": TRAVEL_FILE,
        "bytes": len(payload),
        "sha256": sha256_file(path),
        "counts": counts,
        "epsg": epsg,
        "bounds": list(bounds),
        "simplificationToleranceM": SIMPLIFICATION_M,
    }
