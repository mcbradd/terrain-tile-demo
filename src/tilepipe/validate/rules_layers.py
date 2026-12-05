"""Map layer rules (Deviation D-26): LAY-01 to LAY-06, for the extension stage `layers`."""
import dataclasses
import json
import math
import re
from pathlib import Path

import numpy as np

from tilepipe import config, geo, layers
from tilepipe.validate import common
from tilepipe.validate.registry import check_result, implements, skip
from tilepipe.validate.rules_scatter import frame_limit, scatter_files, scatter_tris
from tilepipe.validate.rules_scene import static_counts
from tilepipe.validate.rules_tex import _FETCH, _strip_comments

OVERLAY_SHADER = Path("viewer") / "src" / "shaders" / "layers_overlay.glsl"
RANK_R = 5               # cells: radius of the neighborhood a stream sample is ranked in
SEARCH_M, STEP_M = 150, 10   # offsets tried in x and z, in TL meters
OFFSET_MAX_M = 20.0      # two cells: the registration tolerance of LAY-01
EDGE_M = 200.0           # stream samples this far inside the tile, so every tried offset stays inside H_full
MIN_SAMPLED = 20         # stream vertices a registration needs; fewer and the rule reports SKIP, not a 0 m PASS


def _name(scope: str) -> str:
    return scope.split(":", 1)[1]


def _block(ctx) -> dict:
    """tile.json `layers`. A tile built without the stage raises KeyError, which the runner records as a FAIL."""
    return common.tile(ctx)["layers"]


def lower_rank(h: np.ndarray, r: int = RANK_R) -> np.ndarray:
    """Per cell, the fraction of cells within `r` cells (a disc) that are strictly lower. 0 is a local low point."""
    lower, n = np.zeros(h.shape), 0
    for dr in range(-r, r + 1):
        for dc in range(-r, r + 1):
            if (dr or dc) and dr * dr + dc * dc <= r * r:
                lower += np.roll(h, (-dr, -dc), (0, 1)) < h
                n += 1
    return lower / n


def sampled(pts: np.ndarray) -> np.ndarray:
    """The stream vertices the registration search uses: those at least EDGE_M inside the tile."""
    return pts[((pts >= EDGE_M) & (pts <= geo.TILE_M - EDGE_M)).all(axis=1)]


def registration_offset(h_full: np.ndarray, pts: np.ndarray) -> tuple[float, float, float]:
    """(dx, dz, mean rank) of the offset, on a 10 m grid within 150 m, that puts the stream vertices `pts` (TL m)
    lowest in the DEM. Two independent sources that are registered give an offset near zero."""
    rank = lower_rank(h_full.astype(np.float64))
    p = sampled(pts)
    pad = (h_full.shape[0] - 1024) // 2
    best = (math.inf, 0.0, 0.0)
    for dx in range(-SEARCH_M, SEARCH_M + 1, STEP_M):
        for dz in range(-SEARCH_M, SEARCH_M + 1, STEP_M):
            c = np.floor((p[:, 0] + dx) / 10.0).astype(int) + pad
            r = np.floor((p[:, 1] + dz) / 10.0).astype(int) + pad
            m = float(rank[r, c].mean()) if len(p) else math.inf
            if m < best[0] or (m == best[0] and math.hypot(dx, dz) < math.hypot(best[1], best[2])):
                best = (m, float(dx), float(dz))
    return best[1], best[2], best[0]


def stream_points(ctx) -> np.ndarray:
    b = _block(ctx)
    lines = layers.decode_streams((common.dist(ctx) / b["streams"]["file"]).read_bytes(), float(geo.TILE_M))
    return np.vstack(lines) if lines else np.zeros((0, 2))


@implements("LAY-01")
def lay01(ctx, scope):
    pts = stream_points(ctx)
    if not len(pts):   # the tile holds no flowline at all: the data lacks coverage, which stays a FAIL
        return check_result("LAY-01", scope, False, "no stream vertices", "at least one", "", "==",
                            "Run `tilepipe fetch` for this AOI; the NHD query returned no flowline in the tile.")
    n = len(sampled(pts))
    if n < MIN_SAMPLED:   # an empty sample would otherwise read as an offset of 0 m
        return skip("LAY-01", scope, f"{n} stream vertices sampled, fewer than the minimum {MIN_SAMPLED}, so "
                    "registration is not measured. Run `tilepipe fetch` for this AOI if its tile should hold streams")
    dx, dz, _ = common.memo(ctx, "layers_offset", lambda: registration_offset(common.h_full(ctx), pts))
    off = math.hypot(dx, dz)
    r = check_result("LAY-01", scope, off <= OFFSET_MAX_M, off, OFFSET_MAX_M, "m", "<=",
                     f"Streams fit the DEM best when moved {dx:+g} m east and {-dz:+g} m north: check the CRS of "
                     "the stream source and the projection in stage layers.")
    # the count goes into the message line only, so a PASS record keeps an empty fix hint
    return dataclasses.replace(r, message=r.message.replace(", limit", f" ({n} stream vertices sampled), limit", 1))


@implements("LAY-02")
def lay02(ctx, scope):
    path = common.build(ctx) / "track_wgs84.json"
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return check_result("LAY-02", scope, False, "missing track_wgs84.json", "present", "", "==",
                            "Run `tilepipe build`; stage layers writes the track.")
    bad = layers.track_problems(doc, float(geo.TILE_M), common.geo_json(ctx))
    return common.violations("LAY-02", scope, bad, "track problems",
                             "Fix the track generator in layers.py so the track is valid, inside, and in time order.")


@implements("LAY-03")
def lay03(ctx, scope):
    files, block, doc = layers.generate(ctx.root, ctx.aoi)
    d, b = common.dist(ctx), common.build(ctx)
    bad = [f for f, data in sorted(files.items()) if not (d / f).exists() or (d / f).read_bytes() != data]
    if json.loads(config.dumps_json(block)) != common.tile(ctx).get("layers"):
        bad.append("tile.json layers")
    t = b / "track_wgs84.json"
    if not t.exists() or t.read_text(encoding="utf-8") != config.dumps_json(doc):
        bad.append("track_wgs84.json")
    return common.violations("LAY-03", scope, bad, "differing outputs",
                             "Remove the nondeterminism in stage layers, or rebuild if the inputs changed.")


@implements("LAY-04")
def lay04(ctx, scope):
    name, tile, b = _name(scope), common.tile(ctx), _block(ctx)
    _, frame, draws = static_counts(ctx, name)
    if "scatter" in tile:
        st, sd = scatter_tris(ctx, name)
        frame, draws = frame + st, draws + sd
    budget = ctx.profiles[name]["budget"]
    return common.multi("LAY-04", scope, [("draws", draws + b["draws"], budget["draw_calls_max"], "<="),
                                          ("frame tris", frame + b["marker_tris"], frame_limit(ctx.profiles[name]), "<=")],
                        "Drop the track marker or free draws and triangles in the profile.")


def overlay_fetches(ctx) -> tuple[int, int | None]:
    """(texture fetches in layers_overlay.glsl, its line 3 TEXTURE_SAMPLES comment or None)."""
    src = (ctx.root / OVERLAY_SHADER).read_text(encoding="utf-8")
    lines = src.splitlines()
    m = re.fullmatch(r"// TEXTURE_SAMPLES: (\d+)", lines[2].strip()) if len(lines) > 2 else None
    return len(_FETCH.findall(_strip_comments(src))), (int(m[1]) if m else None)


@implements("LAY-05")
def lay05(ctx, scope):
    name, tile, b = _name(scope), common.tile(ctx), _block(ctx)
    p, budget = tile["profiles"][name], ctx.profiles[name]["budget"]
    n, declared = overlay_fetches(ctx)
    overlay = b["overlay"]
    # The manifest describes the coverage mask. The viewer generates a second RG8 texture for stream phase.
    flow_bytes = overlay["width"] * overlay["height"] * 2
    tex = p["texture_bytes"] + overlay["bytes"] + flow_bytes
    tex += tile["scatter"]["mask"]["bytes"] if "scatter" in tile else 0
    return common.multi("LAY-05", scope, [
        ("overlay fetches", n, -1 if declared is None else declared, "=="),
        ("coverage and flow fetches", overlay["tex_samples"] + 1, n, "=="),
        ("terrain + overlay fetches", p["terrain_tex_samples"] + n, budget["terrain_tex_samples_max"], "<="),
        ("texture bytes", tex, budget["texture_bytes_max"], "<=")],
        "Keep the coverage and flow fetches within the profile's texture budget and declare them in layers_overlay.glsl.")


@implements("LAY-06")
def lay06(ctx, scope):
    name, tile, b = _name(scope), common.tile(ctx), _block(ctx)
    d = common.dist(ctx)
    extra = [b["streams"]["file"], b["track"]["file"]] + (scatter_files(ctx) if "scatter" in tile else [])
    used = tile["profiles"][name]["web_payload_bytes"] + sum((d / f).stat().st_size for f in extra)
    lim = ctx.profiles[name]["budget"]["web_payload_bytes_max"]
    return check_result("LAY-06", scope, used <= lim, used, lim, "bytes", "<=",
                        "Thin the streams more in stage layers, or lower the scatter densities.")
