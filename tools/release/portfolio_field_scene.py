"""Build civilian field scenes for the public portfolio from the terrain's USGS inputs."""
import json

import numpy as np
from portfolio_road_network import RoadNetwork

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


def camp_payload(camp):
    return {key: camp[key] for key in ("junction", "anchor", "front", "width", "depth", "scale_limit", "radius")}


def add_survey_quadrotors(add, trails, camps, origin, aoi):
    def square(point):
        return (int((origin["E0"] + point[0]) // 1000), int((origin["N_top"] - point[1]) // 1000))

    candidates = []
    for source, part in trails:
        edges = list(segments([part]))
        if edges:
            path = [edges[0][0].tolist(), *[b.tolist() for _, b, _ in edges]]
            interior = [i for i, (x,z) in enumerate(path) if min(x,z,EXTENT-x,EXTENT-z) >= 46]
            if len(interior) < 2:
                continue
            path = path[interior[0]:interior[-1] + 1]
            length = sum(np.linalg.norm(np.subtract(b,a)) for a,b in zip(path,path[1:]))
            if length < 180:
                continue
            candidates.append((square(path[0]) == square(path[-1]), -length, source, path))
    chosen = {}
    for _, _, source, path in sorted(candidates):
        chosen.setdefault(source, path)
        if len(chosen) == COUNT:
            break
    if len(chosen) != COUNT:
        raise ValueError(f"{aoi} has only {len(chosen)} eligible survey trails")

    chargers = {}
    for camp in (camp for camp in camps if camp["generators"]):
        choices = [(float(np.linalg.norm(np.subtract(point, camp["anchor"]))), source, index)
                   for source, path in chosen.items() if source not in chargers
                   for index, point in enumerate(path[1:-2], start=1)]
        if choices:
            distance, source, index = min(choices)
            if distance <= 4000:
                chargers[source] = dict(site=camp_payload(camp), split=index)

    for index, (source, path) in enumerate(chosen.items()):
        a, b = path[:2]
        recharge = chargers.get(source)
        label = "Simulated trail survey / generator recharge when the station is empty" if recharge else "Simulated trail survey / USGS trail"
        add("quad", a, heading(a,b), label,
            route=dict(points=path, source_id=source, speed_mps=12, clearance_m=28,
                       phase=index * 0.097, survey=True, recharge=recharge))


def read_scene(root, data, aoi):
    tile_dir = data / aoi
    travel = json.loads((tile_dir / "travel.json").read_text(encoding="utf-8"))
    parts = {kind: [(f["sourceId"], part) for f in travel["features"] if f["kind"] == kind
                    for part in f["parts"]] for kind in ("road", "trail")}
    travel_parts = [part for feature in travel["features"] for part in feature["parts"]]
    travel_points = samples(travel_parts, 10)
    origin = json.loads((tile_dir / "tile.json").read_text(encoding="utf-8"))["origin"]
    network = RoadNetwork(parts["road"], origin)
    road_edges = []
    for source, a, b in network.links:
        length = float(np.linalg.norm(np.subtract(b, a)))
        group = network.labels[a]
        if length >= 48 and len(network.spans[group]) > 1 and (
            network.destinations[group] or group in network.long_links
        ):
            road_edges.append((source, a, np.subtract(b, a) / length, length, b, group))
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
    camps = []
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
                                       8, road_lengths - 8)
                junctions = road_origins + road_offsets[:, None] * road_units
                eligible = np.ones(len(junctions), dtype=bool)
                for camp in camps:
                    eligible &= np.linalg.norm(junctions - camp["junction"], axis=1) >= 24
                lone_groups = [camp["group"] for camp in camps
                               if not network.destinations[camp["group"]]
                               and sum(other["group"] == camp["group"] for other in camps) == 1]
                if len(camps) == STATION_COUNT - 1 and lone_groups:
                    eligible &= np.array([row[-1] in lone_groups for row in road_edges])
                if not eligible.any():
                    continue
                edge = np.argmin(np.where(eligible, np.sum((junctions - point) ** 2, axis=1), np.inf))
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

        source, a, _, _, b, group = road_edges[edge]
        camps.append(dict(junction=nearest.tolist(), edge=(a,b), source=source, group=group,
                          anchor=anchor, front=front.tolist(), width=width, depth=depth,
                          scale_limit=scale, radius=1.25 if generators else 1.05, generators=generators))

    network.install_junctions(camps)
    for index, (reverses, _, outward, homeward) in enumerate(network.road_trips(COUNT - STATION_COUNT)):
        a, b = outward[:2]
        add("truck", a, heading(a,b), "Simulated traffic trip / mapped intersection in another grid square",
            route=dict(driving=True, outward=outward, homeward=homeward, reverses=reverses,
                       destination="intersection", speed_mps=11, phase=index * 0.183))

    for index, camp in enumerate(camps):
        outward, target = network.service_trip(camp,camps)
        home = camp_payload(camp)
        a, b = outward[:2]
        add("truck", a, heading(a,b), "Simulated service trip / mapped roads between destinations",
            field_anchor=home["anchor"], field_scale_limit=home["scale_limit"],
            route=dict(driving=True, station=home, target=camp_payload(target) if target else None,
                       outward=outward, homeward=outward[::-1], reverses=target is None,
                       destination="encampment" if target else "intersection", speed_mps=10, phase=0.071 * index))

    add_survey_quadrotors(add, parts["trail"], camps, origin, aoi)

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
