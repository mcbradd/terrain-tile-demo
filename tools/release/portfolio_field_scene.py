"""Build civilian field scenes for the public portfolio from the terrain's USGS inputs."""
import json

import numpy as np

COUNT = 10
STATION_COUNT = COUNT // 2
MAX_DISPLAY_SCALE = 80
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
    travel_parts = [part for feature in travel["features"] for part in feature["parts"]]
    travel_points = samples(travel_parts, 10)
    road_edges = [(source, a, (b - a) / length, length)
                  for source, part in parts["road"] for a, b, length in segments([part])
                  if length >= 56 and ((np.array([a, b]) >= 10) & (np.array([a, b]) <= EXTENT - 10)).all()]
    road_origins = np.array([row[1] for row in road_edges])
    road_units = np.array([row[2] for row in road_edges])
    road_lengths = np.array([row[3] for row in road_edges])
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
        count = COUNT - STATION_COUNT if asset == "truck" else COUNT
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
                                      driving=asset == "truck",
                           phase=index * 0.61803398875 % 1, source_id=source))
            if len(chosen) == count:
                break
        if len(chosen) != count:
            raise ValueError(f"{aoi} has only {len(chosen)} eligible {kind} routes")

    # Screen broad, gently sloping pads along roads. Keep the pads off mapped
    # travel lines and channels, and reserve room for the four pieces of equipment.
    # Reserve the larger sites first, then fit the compact shelter into the
    # remaining terrain. Equipment stands outside each site's central aisle.
    layouts = [
        (5.15, 5.7, 3, 3, 3),
        (5.0, 5.35, 2, 3, 3),
        (4.75, 4.9, 2, 2, 2),
        (4.9, 4.65, 2, 2, 2),
        (4.2, 4.2, 1, 0, 0),
    ]
    sites = np.stack(np.meshgrid(np.arange(45, 980, 5), np.arange(45, 980, 5)), axis=-1).reshape(-1, 2)
    x, z = sites.T
    grade = np.maximum.reduce([slope[z + j, x + i] for i in (-2, 0, 2) for j in (-2, 0, 2)])
    hubs = []
    ordered_sites = np.argsort(grade, kind="stable")
    ordered_sites = ordered_sites[grade[ordered_sites] <= np.tan(np.deg2rad(10))]

    def choose_site(width, depth):
        for scale in (MAX_DISPLAY_SCALE, 60, 45, 30):
            box = np.array([width, depth]) * scale + 15
            radius_m = np.linalg.norm(box)
            radius_cells = int(np.ceil(radius_m / 10))
            for i in ordered_sites:
                point = sites[i] * 10 + 5
                if any(np.linalg.norm(point - hub) < radius_m + radius for hub, radius in hubs):
                    continue
                if np.min(np.linalg.norm(streams - point, axis=1)) < 85:
                    continue
                road_offsets = np.clip(np.sum((point - road_origins) * road_units, axis=1),
                                       24, road_lengths - 24)
                junctions = road_origins + road_offsets[:, None] * road_units
                edge = np.argmin(np.sum((junctions - point) ** 2, axis=1))
                delta = junctions[edge] - point
                road_distance = np.linalg.norm(delta)
                if not ((depth + 0.8) * scale + 28 <= road_distance <= 2400):
                    continue
                front = delta / road_distance
                side = np.array([front[1], -front[0]])
                axes = np.array([side, front]).T
                bounds = np.abs(axes) @ box
                if ((point - bounds < 0) | (point + bounds >= EXTENT)).any():
                    continue
                # Every smaller footprint fits inside this one. The 15 m
                # buffer covers fence thickness and the travel sample interval.
                nearby = travel_points[np.linalg.norm(travel_points - point, axis=1) <= radius_m]
                if np.any((np.abs((nearby - point) @ axes) <= box).all(axis=1)):
                    continue
                cols = np.arange(max(0, x[i] - radius_cells), min(1024, x[i] + radius_cells + 1))
                rows = np.arange(max(0, z[i] - radius_cells), min(1024, z[i] + radius_cells + 1))
                grid = np.stack(np.meshgrid(cols, rows), axis=-1) * 10 + 5
                footprint = (np.abs((grid - point) @ axes) <= box).all(axis=-1)
                if np.any(slope[np.ix_(rows, cols)][footprint] > np.tan(np.deg2rad(28))):
                    continue
                hubs.append((point, radius_m))
                return point, front, side, junctions[edge], edge, scale
        raise ValueError(f"{aoi} has no suitable remaining site for the {width*2:g} m station")

    for index, (width, depth, canopies, generators, tanks) in enumerate(layouts):
        point, front, side, nearest, edge, scale = choose_site(width, depth)
        yaw = heading(point, point + front)
        mirror = -1 if index % 2 else 1
        anchor = point.tolist()
        placement = dict(field_anchor=anchor, field_scale_limit=scale)

        def world(across, forward):
            return point + across * side + forward * front

        # Vary the order along each side while reserving a clear central drive aisle.
        quantities = dict(canopy=canopies, generator=generators, tank=tanks)
        equipment = [asset for row in range(3) for asset in quantities if row < quantities[asset]]
        shift = index % len(equipment)
        equipment = equipment[shift:] + equipment[:shift]
        for bank, assets in zip((-mirror, mirror), (equipment[::2], equipment[1::2])):
            positions = np.linspace(-depth + 1.4, depth - 1.4, len(assets)) if len(assets) > 1 else [1.9]
            for row, (asset, forward) in enumerate(zip(assets, positions)):
                stagger = ((index + row * 2 + (bank == 1)) % 5 - 2) * 0.035
                equipment_yaw = (yaw + (90 if bank == 1 else 270) + 15 * stagger) % 360
                inset = 1.22 if asset == "canopy" else 1.48
                add(asset, world(bank * (width - inset), forward + stagger), equipment_yaw,
                    "Simulated field station / equipment beside the service aisle", **placement)

        # Three full sides and a partial frontage define a vehicle opening.
        opening_edge = 2.6
        fences = [
            (0, -depth, 0, 2 * width),
            (-width, 0, 90, 2 * depth),
            (width, 0, 90, 2 * depth),
        ]
        if generators:
            fences.append((mirror * (width + opening_edge) / 2, depth, 0, width - opening_edge))
        for across, forward, turn, span in fences:
            add("fence", world(across, forward), (yaw + turn) % 360,
                "Simulated field station / fence with an open vehicle entrance",
                span_m=span, **placement)

        source, _, unit, _ = road_edges[edge]
        road = [(nearest + distance * unit).tolist() for distance in (-22, -9, 9, 22)]
        add("truck", road[0], heading(road[0], road[1]), "Simulated service truck / USGS road and station driveway",
            route=dict(station=dict(anchor=anchor, front=front.tolist(), depth=depth,
                                    road=road, radius=1.25 if generators else 1.05),
                       speed_mps=11, clearance_m=0, phase=0.025 * index, source_id=source),
            **placement)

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
