"""Scatter rules (Deviation D-23): SCT-01 to SCT-05, for the extension stage `scatter`."""
import json
import math
from fractions import Fraction

import numpy as np

from tilepipe import bake, config, scatter
from tilepipe.validate import common
from tilepipe.validate.registry import check_result, implements
from tilepipe.validate.rules_scene import static_counts


def _name(scope: str) -> str:
    return scope.split(":", 1)[1]


def _block(ctx) -> dict:
    """tile.json `scatter`. A tile built without the stage raises KeyError, which the runner records as a FAIL."""
    return common.tile(ctx)["scatter"]


def scatter_tris(ctx, name: str) -> tuple[int, int]:
    """(triangles, draws) of the scatter one profile draws, recomputed from the mesh table and its counts."""
    counts = common.tile(ctx)["profiles"][name]["scatter"]["instances"]
    meshes = {m["id"]: m for m in _block(ctx)["meshes"]}
    return sum(n * meshes[i]["tris"] for i, n in counts.items()), sum(1 for n in counts.values() if n)


def frame_limit(profile: dict) -> int:
    frame = profile["budget"]["frame_tris_max"]
    return frame - math.floor(Fraction(str(frame)) * Fraction(str(profile["share"]["reserve"])))


@implements("SCT-01")
def sct01(ctx, scope):
    name = _name(scope)
    frame = static_counts(ctx, name)[1] + scatter_tris(ctx, name)[0]
    lim = frame_limit(ctx.profiles[name])
    return check_result("SCT-01", scope, frame <= lim, frame, lim, "frame tris", "<=",
                        "Lower a density in biomes.toml or rebuild so stage scatter refits the prefix.")


@implements("SCT-02")
def sct02(ctx, scope):
    name = _name(scope)
    draws = static_counts(ctx, name)[2] + scatter_tris(ctx, name)[1]
    lim = ctx.profiles[name]["budget"]["draw_calls_max"]
    return check_result("SCT-02", scope, draws <= lim, draws, lim, "draws", "<=",
                        "Use fewer scatter meshes in biomes.toml or a coarser terrain_batch.")


def scatter_files(ctx) -> list[str]:
    b = _block(ctx)
    return [b["mask"]["file"]] + [f for m in b["meshes"] for f in (m["file"], m["instances_file"])]


@implements("SCT-03")
def sct03(ctx, scope):
    name = _name(scope)
    used = common.tile(ctx)["profiles"][name]["web_payload_bytes"] + sum(
        (common.dist(ctx) / f).stat().st_size for f in scatter_files(ctx))
    lim = ctx.profiles[name]["budget"]["web_payload_bytes_max"]
    return check_result("SCT-03", scope, used <= lim, used, lim, "bytes", "<=",
                        "Lower the scatter densities or drop a scatter mesh in biomes.toml.")


@implements("SCT-04")
def sct04(ctx, scope):
    files, doc = scatter.generate(ctx.root, ctx.aoi)
    d, tile = common.dist(ctx), common.tile(ctx)
    bad = [f for f, data in sorted(files.items()) if not (d / f).exists() or (d / f).read_bytes() != data]
    bad += [p.name for p in sorted(d.glob("scatter_*")) if p.name not in files]
    fresh = json.loads(config.dumps_json(doc))
    if tile.get("scatter") != fresh["tile"]:
        bad.append("tile.json scatter")
    bad += [f"tile.json profiles.{n}.scatter" for n, p in sorted(fresh["profiles"].items())
            if tile["profiles"].get(n, {}).get("scatter") != p]
    return common.violations("SCT-04", scope, bad, "differing outputs",
                             "Remove the nondeterminism in stage scatter, or rebuild if the inputs changed.")


def slope_deg(ctx) -> np.ndarray:
    def run():
        ny = bake.normals(common.h_full(ctx))[..., 1].astype(np.float64)
        return np.degrees(np.arccos(np.clip(ny, -1, 1)))
    return common.memo(ctx, "scatter_slope", run)


def placement_problems(ctx) -> list[str]:
    rules, b, d = scatter.load_rules(ctx.root), _block(ctx), common.dist(ctx)
    classes = rules["class"]
    mask = np.frombuffer((d / b["mask"]["file"]).read_bytes(), dtype=np.uint8).reshape(scatter.CELLS, scatter.CELLS)
    slope = slope_deg(ctx)
    dens = {m["id"]: m["density_per_km2"] for m in rules["mesh"]}
    bad = []
    for m in b["meshes"]:
        inst = scatter.read_instances((d / m["instances_file"]).read_bytes()).astype(np.float64)
        for n, (x, _y, z, _h, _s) in enumerate(inst):
            r, c = int(z // scatter.CELL_M), int(x // scatter.CELL_M)
            tag = f"{m['id']} instance {n} at cell {r},{c}"
            if not (0 <= r < scatter.CELLS and 0 <= c < scatter.CELLS):
                bad.append(f"{tag} is outside the tile")
                continue
            k = int(mask[r, c])
            if k >= len(classes):
                bad.append(f"{tag} has class index {k}")
                continue
            cl = classes[k]
            if dens.get(m["id"], {}).get(cl["name"], 0.0) <= 0:
                bad.append(f"{tag} stands on class {cl['name']}, which {m['id']} does not use")
            elif slope[r, c] > cl["scatter_slope_max_deg"]:
                bad.append(f"{tag} stands on a {slope[r, c]:.1f} degree slope, class {cl['name']} allows "
                           f"{cl['scatter_slope_max_deg']:g}")
    return bad


@implements("SCT-05")
def sct05(ctx, scope):
    return common.violations("SCT-05", scope, placement_problems(ctx), "instances",
                             "Rebuild after editing biomes.toml, or raise the class's scatter_slope_max_deg.")
