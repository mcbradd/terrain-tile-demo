"""Measure exported terrain in the immutable candidate against its canonical source grids."""

import argparse
from collections import Counter
from hashlib import sha256
import json
from math import isfinite
from pathlib import Path
import sys
from typing import NamedTuple

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if __name__ == "__main__":
    sys.path[:0] = [str(ROOT), str(ROOT / "src")]

from tilepipe import asset_contract, batch, config, geo, glb, lod, prep, scene, source_grid  # noqa: E402
from tilepipe.evidence import manifest_id, parse_json  # noqa: E402
from tilepipe.release_archive import MIB, ReleaseError, digest_file, require_digest, safe_path  # noqa: E402
from tilepipe.release_unity import AOIS  # noqa: E402
from tilepipe.terrain_refinement import GEOMETRY_VERSION, prepared_surface  # noqa: E402
from tilepipe.terrain_surface import CHECKER_VERSION, Residual, check, surface_indices  # noqa: E402
from tilepipe.validate.rules_scene import STEM_DRAWS, STEM_TRIS  # noqa: E402
from tools.check_terrain_quality import compare_batch  # noqa: E402

PROFILES = {"integrated_laptop", "mobile_ar", "workstation"}
NOMINAL_LIMIT_PX = 4.0
SURFACE_PRECISION_M = 1e-6


class Chunk(NamedTuple):
    positions: np.ndarray
    indices: np.ndarray
    residual: Residual
    edges: tuple[bytes, ...]
    sha256: str


def _json(path: Path) -> dict:
    return parse_json(path.read_bytes())


def _file(directory: Path, name: str) -> Path:
    if len(safe_path(name)) != 1:
        raise ReleaseError("terrain asset path must be a single local filename")
    path = directory / name
    if not path.is_file() or path.is_symlink() or path.is_junction():
        raise ReleaseError(f"missing regular terrain asset: {name}")
    return path


def _asset(directory: Path, record: dict, *, ceiling: int = 64 * MIB) -> Path:
    path = _file(directory, record["file"])
    if (type(record["bytes"]) is not int or not 0 < record["bytes"] <= ceiling
            or path.stat().st_size != record["bytes"]
            or digest_file(path) != require_digest(record["sha256"])):
        raise ReleaseError(f"published asset byte identity differs: {path.name}")
    return path


def _source(directory: Path, aoi: str, tile: dict, source_inputs: Path, portable: dict | None):
    geometry = tile["terrain_geometry"]
    descriptor = _json(_file(directory, source_grid.DESCRIPTOR))
    grid = _asset(directory, descriptor, ceiling=6 * MIB)
    reference = geo.tile_geometry(config.load_aoi(source_inputs, aoi))
    committed = _json(source_inputs / "data" / "source" / f"{aoi}_src.json")
    expected_origin = (0.5 - prep.APRON) * prep.CELL
    expected_extent = geo.TILE_M
    fingerprint = descriptor["sha256"]
    if (tile["tile_id"] != aoi or geometry["version"] != GEOMETRY_VERSION
            or geometry["checker"] != CHECKER_VERSION or tile["cell_m"] != prep.CELL
            or tile["extent_m"] != expected_extent or tile["cells"] != expected_extent // prep.CELL
            or tile["table"]["scale"] != 8000 or tile["table"]["exaggeration_default"] != 1.5
            or geometry["grid_sha256"] != fingerprint or geometry["cell_m"] != prep.CELL
            or geometry["grid_origin_xz_m"] != [expected_origin, expected_origin] or geometry["diagonal"] != "ne-sw"
            or tile["crs"]["epsg"] != reference["epsg"] or tile["crs"]["vertical_datum"] != "NAVD88"
            or any(tile["origin"][key] != reference[key] for key in ("E0", "N0", "N_top"))
            or tile["source"]["crop_sha256"] != require_digest(committed["crop_sha256"])
            or (portable is not None and portable["grid_sha256"] != fingerprint)):
        raise ReleaseError("published terrain differs from the canonical AOI, grid or source identity")

    expected_descriptor = {
        "schema": 1, "kind": "canonical-source-grid", "aoi": aoi, "file": source_grid.PAYLOAD,
        "format": "npy-float32le-row-major", "shape": [prep.SIZE, prep.SIZE],
        "origin_center_xz_m": geometry["grid_origin_xz_m"], "cell_m": geometry["cell_m"],
        "diagonal": geometry["diagonal"], "bounds_xz_m": [0, 0, expected_extent, expected_extent],
        "crs": {"epsg": reference["epsg"], "horizontal_units": "m", "vertical_datum": "NAVD88", "vertical_units": "m"},
        "registration": {"easting_at_x0": reference["E0"], "northing_at_z0": reference["N_top"],
                         "row_direction": "south", "column_direction": "east"},
    }
    if (any(descriptor.get(field) != value for field, value in expected_descriptor.items())
            or descriptor["source"]["crop_sha256"] != committed["crop_sha256"]
            or descriptor["nodata"]["encoding"] != "NaN"):
        raise ReleaseError("canonical grid descriptor does not match its published AOI and datum")
    with grid.open("rb") as file:
        if np.lib.format.read_magic(file) != (1, 0):
            raise ReleaseError("canonical grid encoding is not NPY 1.0")
    values = np.load(grid, allow_pickle=False, mmap_mode="r")
    if (values.shape != (prep.SIZE, prep.SIZE) or values.dtype.str != "<f4" or not values.flags.c_contiguous
            or values.offset + values.nbytes != grid.stat().st_size or not np.all(np.isfinite(values))):
        raise ReleaseError("canonical source grid has missing terrain or invalid byte storage")
    return prepared_surface(values), fingerprint, digest_file(directory / source_grid.DESCRIPTOR)


def _require_terrain_mesh(path: Path) -> None:
    doc, _ = glb.parse_glb(path.read_bytes())
    if (doc.get("scene") != 0 or doc.get("scenes") != [{"nodes": [0]}] or doc.get("nodes") != [{"mesh": 0}]
            or doc.get("meshes") != [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1, "mode": 4}]}]
            or doc.get("animations") or doc.get("extensionsUsed") or doc.get("extensionsRequired")
            or len(doc["accessors"]) != 2 or len(doc["buffers"]) != 1 or "uri" in doc["buffers"][0]
            or any("byteStride" in view for view in doc["bufferViews"])
            or any(accessor.get("sparse") or accessor.get("normalized") for accessor in doc["accessors"])):
        raise ReleaseError(f"terrain GLB would render different geometry than its raw mesh: {path.name}")
    vertex, index = doc["accessors"]
    if ((vertex["type"], vertex["componentType"]) != ("VEC3", 5126) or index["type"] != "SCALAR"
            or index["componentType"] not in (5123, 5125) or index["count"] % 3):
        raise ReleaseError(f"terrain geometry has unsupported accessor encodings: {path.name}")


def _measure_chunk(directory: Path, source, bounds, record: dict) -> Chunk:
    path = _asset(directory, record, ceiling=8 * MIB)
    _require_terrain_mesh(path)
    positions, indices = glb.read_mesh(path)
    residual = check(source, positions, indices, bounds)
    surface = surface_indices(positions, indices)
    upper = positions[np.unique(surface)]
    if (len(positions) != record["vertices"] or len(indices) // 3 != record["tris"]
            or len(surface) != record["tris_surface"] or len(upper) != record["surface_vertices"]
            or residual.grid_count != len(residual.source_errors_m)
            or not isfinite(record["e_max_m"]) or abs(residual.max_m - record["e_max_m"]) > SURFACE_PRECISION_M):
        raise ReleaseError(f"terrain LOD counts, coverage or residual claim differ: {path.name}")
    edges, counts = [], []
    for axis, coordinate in ((2, bounds[1]), (0, bounds[2]), (2, bounds[3]), (0, bounds[0])):
        edge = upper[upper[:, axis] == coordinate]
        counts.append(len(edge))
        edges.append(edge[np.argsort(edge[:, 2 - axis])].astype("<f4", copy=False).tobytes())
    if counts != record["edge_counts"] or [sha256(edge).hexdigest() for edge in edges] != record["edge_sha256"]:
        raise ReleaseError(f"terrain surface edge profile differs from its descriptor: {path.name}")
    return Chunk(positions, indices, residual, tuple(edges), record["sha256"])


def _neighbor_pairs(chunks: dict) -> tuple[int, list[list]]:
    comparisons, failures = 0, []
    for cx, cz, cid in lod.chunk_ids():
        neighbors = []
        if cx < lod.CHUNKS - 1:
            neighbors.append((1, f"c{cx + 1}_{cz}", 3))
        if cz < lod.CHUNKS - 1:
            neighbors.append((2, f"c{cx}_{cz + 1}", 0))
        for edge, neighbor, other_edge in neighbors:
            for k in range(lod.LODS):
                for other in range(lod.LODS):
                    comparisons += 1
                    if chunks[cid, k].edges[edge] != chunks[neighbor, other].edges[other_edge]:
                        failures.append([cid, k, neighbor, other])
    return comparisons, failures


def _entity_counts(root: Path, placements: Counter, level: int) -> tuple[int, int, int]:
    triangles = draws = transfer = 0
    for entity, count in placements.items():
        directory = root / "data" / "entities" / entity
        descriptor = _json(_file(directory, "entity.json"))
        record = descriptor["lods"][level]
        if (descriptor["id"] != entity or record["n"] != level or record["file"] != f"{entity}_LOD{level}.glb"
                or asset_contract.usage_domain(descriptor) != asset_contract.SCENE):
            raise ReleaseError("nominal placement names an incompatible entity level")
        path = _asset(directory, record)
        doc, _ = glb.parse_glb(path.read_bytes())
        primitives = [primitive for mesh in doc["meshes"] for primitive in mesh["primitives"]]
        counts = [doc["accessors"][p["indices"]]["count"] for p in primitives if p.get("mode", 4) == 4]
        if len(counts) != len(primitives) or any(value % 3 for value in counts):
            raise ReleaseError(f"invalid entity triangles: {path.name}")
        tris = sum(counts) // 3
        if tris != record["tris"] or len(primitives) != record["primitives"]:
            raise ReleaseError(f"entity geometry counts disagree: {path.name}")
        triangles += tris * count
        draws += len(primitives)
        transfer += path.stat().st_size
    return triangles, draws, transfer


def _terrain_texture_bytes(directory: Path, record: dict) -> int:
    format_name, mip_levels, bytes_per_pixel = {"height": ("RG8_UNORM", 1, 2), "nao": ("RGBA8_UNORM", 11, 4)}[record["id"]]
    if (record["format"] != format_name or record["width"] != 1024 or record["height"] != 1024
            or record["mip_levels"] != mip_levels):
        raise ReleaseError("published terrain texture layout differs from its rendering contract")
    path = _asset(directory, record)
    expected = sum((1024 >> level) ** 2 for level in range(mip_levels)) * bytes_per_pixel
    if path.stat().st_size != expected:
        raise ReleaseError("terrain texture byte length disagrees with its actual mip layout")
    return expected


def _check_caps(caps: dict, measured: dict) -> dict:
    return {cap: {"measured": value, "limit": caps[cap], "pass": value <= caps[cap]} for cap, value in measured.items()}


def _profile(root, directory, name, entry, profile, chunks, textures, fixed_bytes, placements):
    selection = entry["selection"]
    if (set(selection) != {cid for _, _, cid in lod.chunk_ids()}
            or any(type(k) is not int or not 0 <= k < lod.LODS for k in selection.values())):
        raise ReleaseError(f"nominal LOD selection is incomplete or invalid: {name}")
    groups = batch.batch_groups(profile["terrain"]["batch"])
    batches = entry["batches"]
    if len(batches) != len(groups) or [item["chunks"] for item in batches] != groups:
        raise ReleaseError(f"nominal batch does not cover each selected chunk once: {name}")
    for index, record in enumerate(batches):
        if record["file"] != f"terrain_{name}_b{index:02d}.glb":
            raise ReleaseError(f"unexpected nominal geometry batch: {name}")
        path = _asset(directory, record)
        _require_terrain_mesh(path)
        if record["tris"] != sum(len(chunks[cid, selection[cid]].indices) // 3 for cid in groups[index]):
            raise ReleaseError(f"nominal batch triangle count differs: {path.name}")
    terrain_tris = compare_batch(directory, entry, chunks)

    picked = [chunks[cid, k] for cid, k in selection.items()]
    worst = max((chunk.residual for chunk in picked), key=lambda residual: residual.max_m)
    projected = batch.error_px(worst.max_m, profile, profile["lod"]["exaggeration"])
    if (profile["lod"]["view_distance_m"] != 0.75 or profile["lod"]["exaggeration"] != 1.5
            or abs(projected - entry["error_px_nominal"]) > 1e-6
            or abs(worst.max_m - entry["e_star_m"]) > SURFACE_PRECISION_M):
        raise ReleaseError(f"nominal projection or its reported error disagrees with the actual surface: {name}")

    level = profile["entities"]["lod"]
    entity_tris, entity_draws, entity_bytes = _entity_counts(root, placements, level)
    payload = fixed_bytes + sum(record["bytes"] for record in batches) + entity_bytes
    texture_bytes = sum(texture["bytes"] for texture in textures)
    if (entry["terrain_tris"] != terrain_tris or entry["terrain_draws"] != len(batches)
            or entry["entity_lod"] != level or entry["texture_bytes"] != texture_bytes
            or entry["terrain_tex_samples"] != len(textures) or entry["web_payload_bytes"] != payload):
        raise ReleaseError(f"published nominal counts or transfer scope disagree: {name}")
    caps = profile["budget"]
    measured = {
        "terrain_tris_max": terrain_tris, "entity_tris_max": entity_tris,
        "frame_tris_max": terrain_tris + entity_tris + STEM_TRIS,
        "draw_calls_max": len(batches) + entity_draws + STEM_DRAWS,
        "texture_bytes_max": texture_bytes, "max_texture_dim": max(max(t["width"], t["height"]) for t in textures),
        "terrain_tex_samples_max": len(textures), "web_payload_bytes_max": payload,
    }
    counts = _check_caps(caps, measured)
    samples = np.concatenate([chunk.residual.source_errors_m for chunk in picked])
    return {
        "pass": projected <= NOMINAL_LIMIT_PX and all(row["pass"] for row in counts.values()),
        "nominal_projection": {**profile["lod"], "tabletop_scale": 8000},
        "limit_px": NOMINAL_LIMIT_PX, "projected_maximum_px": projected,
        "configured_target_met": projected <= profile["lod"]["pixel_error"],
        "maximum_simplification_error_m": worst.max_m,
        "maximum_error_xz_m": worst.triangle_worst_xz[np.argmax(worst.triangle_errors_m)].tolist(),
        "source_vertex_p95_m": float(np.percentile(samples, 95)),
        "source_vertex_rms_m": float(np.sqrt(np.mean(samples ** 2))),
        "source_vertices_checked": len(samples),
        "edge_intersections_checked": sum(chunk.residual.intersection_count for chunk in picked),
        "selected_chunks": {cid: {"lod": k, "sha256": chunks[cid, k].sha256} for cid, k in selection.items()},
        "selected_batches": {item["file"]: item["sha256"] for item in batches}, "static_budget": counts,
    }


def _check_aoi(root: Path, aoi: str, source_inputs: Path, profiles: dict, portable: dict | None) -> dict:
    directory = root / "data" / aoi
    tile_path = _file(directory, "tile.json")
    tile = _json(tile_path)
    config.check_schema(tile, "tile", "published tile.json")
    if set(tile["profiles"]) != PROFILES:
        raise ReleaseError("published AOI is missing a nominal profile")
    source, source_sha, descriptor_sha = _source(directory, aoi, tile, source_inputs, portable)
    chunks = {}
    coordinates = lod.chunk_ids()
    records = tile["chunks"]
    if [(item["cx"], item["cz"], item["id"]) for item in records] != coordinates:
        raise ReleaseError("published terrain does not contain the full chunk layout")
    for (cx, cz, cid), record in zip(coordinates, records, strict=True):
        bounds = lod.chunk_bounds(cx, cz)
        if [(level["k"], level["file"]) for level in record["lods"]] != [
            (k, f"terrain_{cid}_lod{k}.glb") for k in range(lod.LODS)
        ]:
            raise ReleaseError(f"published chunk is missing a LOD: {cid}")
        for level in record["lods"]:
            chunks[cid, level["k"]] = _measure_chunk(directory, source, bounds, level)

    comparisons, failures = _neighbor_pairs(chunks)
    scene_path = _file(directory, "scene.json")
    if tile["scene"] != scene_path.name or digest_file(scene_path) != digest_file(scene.scene_path(source_inputs, aoi)):
        raise ReleaseError("nominal scene differs from the authored placement inventory")
    placements = Counter(item["entity"] for item in _json(scene_path)["instances"])
    if placements != scene.PLACEMENT_COUNTS or set(placements) != set(tile["entities"]):
        raise ReleaseError("nominal scene does not contain the intended scene assets")
    textures = tile["textures"]
    if {record["id"] for record in textures} != {"height", "nao"} or len(textures) != 2:
        raise ReleaseError("nominal terrain texture budget inputs are incomplete")
    fixed_bytes = scene_path.stat().st_size + tile_path.stat().st_size
    fixed_bytes += sum(_terrain_texture_bytes(directory, record) for record in textures)
    observed = {name: _profile(root, directory, name, tile["profiles"][name], profile,
                               chunks, textures, fixed_bytes, placements) for name, profile in profiles.items()}
    return {
        "pass": not failures and all(result["pass"] for result in observed.values()),
        "aoi": aoi, "tile_sha256": digest_file(tile_path), "canonical_grid_sha256": source_sha,
        "source_descriptor_sha256": descriptor_sha, "vertical_datum": "NAVD88", "epsg": tile["crs"]["epsg"],
        "chunk_lod_assets": {f"{cid}/{k}": record.sha256 for (cid, k), record in chunks.items()},
        "neighbor_lod_pairs_checked": comparisons, "seam_failures": failures, "profiles": observed,
    }


def _frozen_inputs(candidate: Path, source_inputs: Path) -> tuple[str, dict]:
    manifest_path = _file(candidate, "content-manifest.json")
    declared = _file(candidate, "content-manifest.sha256").read_text(encoding="ascii").strip()
    if digest_file(manifest_path) != require_digest(declared):
        raise ReleaseError("geometry input differs from the detached content manifest digest")
    manifest = _json(manifest_path)
    content_id = manifest_id(manifest)
    files = {(entry["scope"], entry["path"]): entry for entry in manifest["files"]}
    inputs = {
        "runtime": (candidate, {"portable-manifest.json", *(f"data/entities/{entity}/entity.json" for entity in scene.ENTITIES),
                               *(f"data/{aoi}/{name}" for aoi in AOIS for name in (
                                   "tile.json", "scene.json", source_grid.DESCRIPTOR, source_grid.PAYLOAD))}),
        "source": (source_inputs, {"aois.toml", *(f"profiles/{name}.toml" for name in PROFILES),
                                   *(f"data/source/{aoi}_src.json" for aoi in AOIS),
                                   *(f"scene/{aoi}_scene.json" for aoi in AOIS)}),
    }
    for scope, (root, paths) in inputs.items():
        for name in sorted(paths):
            *parents, leaf = safe_path(name)
            target = _file(root.joinpath(*parents), leaf)
            entry = files.get((scope, name))
            if entry is None or entry["sha256"] != digest_file(target):
                raise ReleaseError(f"geometry input differs from the frozen content identity: {scope}/{name}")
    aois = _json(candidate / "portable-manifest.json")["aois"]
    portable = {row["id"]: row for row in aois}
    if len(aois) != len(AOIS) or portable.keys() != set(AOIS):
        raise ReleaseError("portable manifest does not match the two frozen AOIs")
    return content_id, portable


def check_geometry(candidate: Path, source_inputs: Path, *, allow_unfrozen: bool = False) -> dict:
    """Check both exact published AOIs. Runtime overhead/selection is separately measured by G6."""
    profiles = config.load_profiles(source_inputs)
    if set(profiles) != PROFILES or set(config.load_aois(source_inputs)) != set(AOIS):
        raise ReleaseError("trusted geometry input does not contain the intended two AOIs and three profiles")
    # The caller authenticates the freeze's manifest digest against its trusted receipt.
    have_manifest = (candidate / "content-manifest.json").exists()
    content_id, portable = (None, None) if allow_unfrozen and not have_manifest else _frozen_inputs(candidate, source_inputs)
    observed = {}
    for aoi in AOIS:
        try:
            observed[aoi] = _check_aoi(candidate, aoi, source_inputs, profiles, portable[aoi] if portable else None)
        except (ValueError, OSError, TypeError, KeyError, IndexError, config.TilepipeError) as exc:
            raise ReleaseError(f"{aoi} candidate geometry is invalid: {exc}") from exc
    return {
        "schema": 1, "kind": "candidate-geometry", "checker": CHECKER_VERSION, "content_id": content_id,
        "pass": all(result["pass"] for result in observed.values()), "aois": observed,
        "budget_scope": "offline nominal terrain, placed entities and stems; PAY-01 encoded selection and terrain textures",
        "runtime_scope": "live submitted selections, whole-renderer overhead and transient allocation are G6 checks",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--source-inputs", type=Path, default=ROOT)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--prefreeze", action="store_true", help="allow a local assembled site without content identity")
    args = parser.parse_args()
    if args.output and args.output.resolve().is_relative_to(args.candidate.resolve()):
        parser.error("geometry evidence output must remain outside the candidate")
    result = check_geometry(args.candidate, args.source_inputs, allow_unfrozen=args.prefreeze)
    text = json.dumps(result, sort_keys=True, indent=2) + "\n"
    if args.output:
        args.output.write_text(text, encoding="utf-8")
    else:
        print(text, end="")
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
