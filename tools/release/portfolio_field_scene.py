"""Build civilian field scenes for the public portfolio from the terrain's USGS inputs."""
import json

import numpy as np

COUNT = 10
EXTENT = 10240
ASSETS = {
    "truck": "ent_vehicle_wheeled_a",
    "quad": "ent_uas_quad_a",
    "mast": "ent_mast_comms_a",
    "tank": "ent_tank_water_a",
    "canopy": "ent_canopy_shade_a",
    "generator": "ent_generator_portable_a",
    "fence": "ent_fence_segment_a",
}


def heading(a, b):
    dx, dz = np.subtract(b, a)
    return round(float(np.degrees(np.arctan2(dx, -dz)) % 360), 2) % 360


def segments(parts):
    for part in parts:
        for a, b in zip(part, part[1:]):
            a, b = np.array(a), np.array(b)
            length = np.linalg.norm(b - a)
            if length:
                yield a, b, length


def samples(parts, spacing):
    return np.concatenate([np.linspace(a, b, int(np.ceil(length / spacing)) + 1)
                           for a, b, length in segments(parts)])


def stream_parts(path):
    rows = np.fromfile(path, dtype="<u2").reshape(-1, 2)
    start = 0
    for end in np.flatnonzero(rows[:, 0] == 65535):
        yield rows[start:end] * (EXTENT / 65534)
        start = end + 1


def read_scene(root, data, aoi):
    tile_dir = data / aoi
    travel = json.loads((tile_dir / "travel.json").read_text(encoding="utf-8"))
    parts = {kind: [(f["sourceId"], part) for f in travel["features"] if f["kind"] == kind
                    for part in f["parts"]] for kind in ("road", "trail")}
    roads = samples([part for _, part in parts["road"]], 15)
    streams = samples(stream_parts(tile_dir / "layer_streams.u16.bin"), 15)
    height = np.load(root / "build" / aoi / "h_full.npy")[64:1088, 64:1088]
    dz, dx = np.gradient(height, 10)
    slope = np.hypot(dx, dz)
    output = []

    def add(asset, point, yaw, label, **extra):
        x, z = (round(float(v), 2) for v in point)
        output.append(dict(entity=ASSETS[asset], x=x, z=z, heading_deg=yaw,
                           cell=[min(1023, int(z // 10)), min(1023, int(x // 10))], placement_label=label,
                           hover_table_m=0, **extra))

    for asset, kind, limit, speed, clearance in (
        ("truck", "road", 180, 11, 0),
        ("quad", "trail", 180, 9, 28),
    ):
        routes = []
        for source, part in parts[kind]:
            edges = list(segments([part]))
            length = sum(edge[2] for edge in edges)
            if length >= limit and edges:
                routes.append((length, source, [edges[0][0].tolist(), *[b.tolist() for _, b, _ in edges]]))
        chosen = []
        for _, source, path in sorted(routes, key=lambda row: -row[0]):
            if source in chosen:
                continue
            chosen.append(source)
            index = len(chosen) - 1
            a, b = path[:2]
            add(asset, a, heading(a, b), f"Simulated {'maintenance shuttle' if asset == 'truck' else 'trail condition survey'} / USGS {kind}",
                route=dict(points=path, speed_mps=speed, clearance_m=clearance,
                           phase=index * 0.61803398875 % 1, source_id=source))
            if len(chosen) == COUNT:
                break
        if len(chosen) != COUNT:
            raise ValueError(f"{aoi} has only {len(chosen)} eligible {kind} routes")

    # Screen broad, gently sloping pads along roads. Keep the pads off mapped
    # travel lines and channels, and reserve room for the four pieces of equipment.
    candidates = np.unique((roads // 10).astype(int), axis=0)
    offsets = np.array([[-7, 0], [7, 0], [0, -7], [0, 7], [-5, -5], [5, 5], [-5, 5], [5, -5]])
    offsets = np.concatenate([offsets * scale for scale in (1, 2, 3, 4)])
    sites = np.unique((candidates[:, None, :] + offsets).reshape(-1, 2), axis=0)
    sites = sites[((sites >= 11) & (sites < 1013)).all(axis=1)]
    x, z = sites.T
    grade = np.maximum.reduce([slope[z + j, x + i] for i in (-2, 0, 2) for j in (-2, 0, 2)])
    hubs = []
    for i in np.argsort(grade, kind="stable"):
        if grade[i] > np.tan(np.deg2rad(10)):
            break
        point = sites[i] * 10 + 5
        if any(np.linalg.norm(point - hub) < 300 for hub in hubs):
            continue
        nearest = roads[np.argmin(np.sum((roads - point) ** 2, axis=1))]
        if np.linalg.norm(nearest - point) < 50 or np.min(np.linalg.norm(streams - point, axis=1)) < 85:
            continue
        hubs.append(point)
        front = (nearest - point) / np.linalg.norm(nearest - point)
        side = np.array([front[1], -front[0]])
        yaw = heading(point, point + front)
        add("canopy", point, yaw, "Simulated field station / low-grade road-accessible pad")
        add("generator", point - 18 * front + 15 * side, yaw, "Simulated station power / behind the work area")
        add("tank", point - 12 * front - 16 * side, yaw, "Simulated delivered-water tank / setback from mapped streams")
        add("fence", point + 15 * side, yaw, "Simulated pedestrian barrier / beside the work area")
        if len(hubs) == COUNT:
            break
    if len(hubs) != COUNT:
        raise ValueError(f"{aoi} has only {len(hubs)} eligible field stations")

    # Select locally high shoulders independently in ten broad map regions.
    for z_region, rows in enumerate(np.array_split(np.arange(30, 994), 2)):
        for x_region, cols in enumerate(np.array_split(np.arange(30, 994), 5)):
            grid = np.ix_(rows, cols)
            score = np.where(slope[grid] <= np.tan(np.deg2rad(18)), height[grid], -np.inf)
            if not np.isfinite(score).any():
                raise ValueError(f"{aoi} has no mast candidate in region {z_region}, {x_region}")
            r, c = np.unravel_index(score.argmax(), score.shape)
            add("mast", (cols[c] * 10 + 5, rows[r] * 10 + 5), 0,
                "Simulated field radio mast / elevated USGS terrain candidate")
    return dict(schema=1, aoi=aoi, instances=output)


def stage(root, data, aois):
    for aoi in aois:
        scene = read_scene(root, data, aoi)
        path = data / aoi / "field-scene.json"
        path.write_text(json.dumps(scene, separators=(",", ":"), allow_nan=False) + "\n",
                        encoding="utf-8", newline="\n")
