"""Integrity and combined budgets for the optional imagery and travel layers."""
import json
import warnings

import rasterio
from rasterio.errors import NotGeoreferencedWarning

from tilepipe import config, layers as layer_masks, map_context
from tilepipe.validate import common
from tilepipe.validate.registry import implements, skip
from tilepipe.validate.rules_scatter import frame_limit, scatter_files, scatter_tris
from tilepipe.validate.rules_scene import static_counts


@implements("MAP-01")
def map01(ctx, scope):
    tile = common.tile(ctx)
    block = tile.get("map_context")
    dist = common.dist(ctx)
    fix = "Rebuild the map context from the pinned sources."
    try:
        map_context.check_binding(ctx.root, ctx.aoi, tile["origin"], tile["crs"]["epsg"], block)
        if block is None:
            return skip("MAP-01", scope, "this AOI has no pinned map context")
        map_context.check_outputs(dist, block)
    except config.RuleFailure as exc:
        return common.violations("MAP-01", scope, [str(exc)], "map artifact mismatches", fix)

    image = block["imagery"]
    with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"), warnings.catch_warnings():
        warnings.simplefilter("ignore", NotGeoreferencedWarning)
        with rasterio.open(dist / image["url"]) as raster:
            actual = (raster.driver, raster.width, raster.height, raster.dtypes)
    travel = block["travel"]
    payload = json.loads((dist / travel["url"]).read_text(encoding="utf-8"))
    counts = dict.fromkeys(travel["counts"], 0)
    for feature in payload["features"]:
        counts[feature["kind"]] += 1
    problems = []
    if actual != ("JPEG", image["width"], image["height"], ("uint8",) * 3):
        problems.append("imagery dimensions or JPEG color format differ from the descriptor")
    if payload["schemaVersion"] != 1 or counts != travel["counts"]:
        problems.append("travel schema or feature counts differ from the descriptor")
    return common.violations("MAP-01", scope, problems, "map artifact mismatches", fix)


@implements("MAP-02")
def map02(ctx, scope):
    tile = common.tile(ctx)
    block = tile.get("map_context")
    if block is None:
        return skip("MAP-02", scope, "this AOI has no pinned map context")
    name = scope.split(":", 1)[1]
    profile, budget = tile["profiles"][name], ctx.profiles[name]["budget"]
    dist = common.dist(ctx)
    files = [block[kind]["url"] for kind in map_context.FILES]
    _, triangles, draws = static_counts(ctx, name)
    texture_bytes = profile["texture_bytes"]
    if "scatter" in tile:
        files += scatter_files(ctx)
        scatter_triangles, scatter_draws = scatter_tris(ctx, name)
        triangles += scatter_triangles
        draws += scatter_draws
        texture_bytes += tile["scatter"]["mask"]["bytes"]
    coverage_width = 0
    if "layers" in tile:
        layers = tile["layers"]
        files += [layers["streams"]["file"], layers["track"]["file"]]
        triangles += layers["marker_tris"]
        draws += layers["draws"]
        coverage_width = layers["overlay"]["width"]
        texture_bytes += layer_masks.mask_texture_bytes(coverage_width, 4)

    image = block["imagery"]
    # Imagery and surface classes are mutually exclusive. The independently
    # toggled travel and stream/replay masks can both be resident.
    travel_width = layer_masks.TRAVEL_MASK_TEXELS if any(block["travel"]["counts"].values()) else 0
    texture_bytes += 4 * image["width"] * image["height"] + layer_masks.mask_texture_bytes(travel_width, 2)
    samples = profile["terrain_tex_samples"] + 1 + bool(coverage_width) + bool(travel_width)
    wire_bytes = profile["web_payload_bytes"] + sum((dist / file).stat().st_size for file in files)
    return common.multi("MAP-02", scope, [
        ("combined web payload bytes", wire_bytes, budget["web_payload_bytes_max"], "<="),
        ("combined terrain texture bytes", texture_bytes, budget["texture_bytes_max"], "<="),
        ("largest map texture dimension", max(image["width"], image["height"], coverage_width, travel_width),
         budget["max_texture_dim"], "<="),
        ("combined terrain texture samples", samples, budget["terrain_tex_samples_max"], "<="),
        ("combined scene draws", draws, budget["draw_calls_max"], "<="),
        ("combined scene triangles", triangles, frame_limit(ctx.profiles[name]), "<="),
    ], "Reduce imagery or travel cost while retaining the existing profile budgets.")
