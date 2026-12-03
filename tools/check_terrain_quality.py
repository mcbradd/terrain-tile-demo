"""Verify the actual selected GLB surfaces against a prepared DEM."""
import argparse
import json
from pathlib import Path
import sys

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from tilepipe import batch, config, glb, hashing, lod  # noqa: E402
from tilepipe.terrain_refinement import prepared_surface  # noqa: E402
from tilepipe.terrain_surface import CHECKER_VERSION, check, surface_indices  # noqa: E402


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def compare_batch(directory, entry, chunks):
    """Match selected chunk bytes to positions/indices in the actual browser batches."""
    total_tris = 0
    for asset in entry["batches"]:
        path = directory / asset["file"]
        if "sha256" in asset and hashing.sha256_file(path) != asset["sha256"]:
            raise ValueError(f"{path.name}: published batch hash differs")
        positions, indices = glb.read_mesh(path)
        offset_p = offset_i = 0
        for cid in asset["chunks"]:
            chunk = chunks[cid, entry["selection"][cid]]
            pos, idx = chunk[:2]
            actual_p = positions[offset_p:offset_p + len(pos)]
            actual_i = indices[offset_i:offset_i + len(idx)].astype(np.int64) - offset_p
            if not np.array_equal(actual_p, pos) or not np.array_equal(actual_i, idx):
                raise ValueError(f"{path.name}: exported selected positions/indices differ for {cid}")
            offset_p += len(pos)
            offset_i += len(idx)
        if offset_p != len(positions) or offset_i != len(indices):
            raise ValueError(f"{path.name}: batch contains unexpected geometry")
        total_tris += len(indices) // 3
    return total_tris


def run(root, aoi, dist, staged):
    b = config.build_dir(root, aoi)
    d = dist / aoi
    stats = load(b / "lod_stats.json")
    geometry = stats.get("geometry")
    geo = load(b / "geo.json")
    source_path = b / "h_full.npy"
    source = prepared_surface(np.load(source_path))
    source_hash = hashing.sha256_file(source_path)
    if geometry and geometry["grid_sha256"] != source_hash:
        raise ValueError("Prepared grid does not match geometry release identity")
    selection = load(b / "selection.json") if staged else load(d / "tile.json")["profiles"]
    configured = config.load_profiles(root)
    if set(selection) != set(configured):
        raise ValueError("Generated and configured profile identities differ")

    chunks = {}
    for cx, cz, cid in lod.chunk_ids():
        bounds = lod.chunk_bounds(cx, cz)
        for k in range(lod.LODS):
            path = d / f"terrain_{cid}_lod{k}.glb"
            pos, idx = glb.read_mesh(path)
            result = check(source, pos, idx, bounds)
            if geometry and result.max_m > stats["chunks"][cid]["e_max_m"][k] + 1e-6:
                raise ValueError(f"{path.name}: claimed max error underbounds actual triangles")
            upper = pos[np.unique(surface_indices(pos, idx))]
            edges = []
            for fixed, coordinate in ((2, bounds[1]), (0, bounds[2]), (2, bounds[3]), (0, bounds[0])):
                edge = upper[upper[:, fixed] == coordinate]
                edges.append(edge[np.argsort(edge[:, 2 - fixed])].astype("<f4", copy=False).tobytes())
            chunks[cid, k] = pos, idx, result, edges, hashing.sha256_file(path)

    seams = []
    for cx, cz, cid in lod.chunk_ids():
        pairs = []
        if cx < lod.CHUNKS - 1:
            pairs.append((1, f"c{cx+1}_{cz}", 3))
        if cz < lod.CHUNKS - 1:
            pairs.append((2, f"c{cx}_{cz+1}", 0))
        for side, neighbor, other_side in pairs:
            for k in range(lod.LODS):
                for other in range(lod.LODS):
                    if chunks[cid, k][3][side] != chunks[neighbor, other][3][other_side]:
                        # Legacy LOD edges have different sample counts even
                        # if the piecewise curves happen to be collinear.
                        seams.append((cid, k, neighbor, other))

    profiles = {}
    for name, entry in selection.items():
        prof = configured[name]
        tris = compare_batch(d, entry, chunks)
        picked = [chunks[cid, k] for cid, k in entry["selection"].items()]
        worst = max(picked, key=lambda chunk: chunk[2].max_m)
        error = worst[2].max_m
        all_samples = np.concatenate([record[2].source_errors_m for record in picked])
        px = batch.error_px(error, prof, prof["lod"]["exaggeration"])
        profiles[name] = {
            "source_vertices_checked": len(all_samples),
            "valid_edge_intersections": sum(record[2].intersection_count for record in picked),
            "maximum_simplification_error_m": error,
            "maximum_error_xz_m": worst[2].triangle_worst_xz[np.argmax(worst[2].triangle_errors_m)].tolist(),
            "source_vertex_p95_m": float(np.percentile(all_samples, 95)),
            "source_vertex_rms_m": float(np.sqrt(np.mean(all_samples ** 2))),
            "projected_maximum_px": px,
            "warning_limit_px": 4.0,
            "nominal_quality_pass": px <= 4.0,
            "configured_target_px": prof["lod"]["pixel_error"],
            "configured_target_met": px <= prof["lod"]["pixel_error"],
            "nominal_assumptions": {**prof["lod"], "tabletop_scale": 8000},
            "terrain_triangles": tris,
            "terrain_triangle_cap": prof["budget"]["terrain_tris_max"],
            "terrain_triangle_pass": tris <= prof["budget"]["terrain_tris_max"],
            "terrain_batches": len(entry["batches"]),
            "selected_batch_hashes": {b["file"]: hashing.sha256_file(d / b["file"]) for b in entry["batches"]},
            "selected_chunk_hashes": {cid: chunks[cid, k][4] for cid, k in entry["selection"].items()},
        }
    return {
        "checker": CHECKER_VERSION,
        "aoi": aoi,
        "selection_source": "batch stage, pre-manifest" if staged else "published tile manifest",
        "canonical_grid_sha256": source_hash,
        "grid_origin_center_xz_m": [source.x0, source.z0],
        "cell_m": source.cell,
        "diagonal": source.diagonal,
        "crs_epsg": geo["epsg"],
        "vertical_datum": "NAVD88",
        "geometry_version": geometry["version"] if geometry else "legacy-regular-grid",
        "neighbor_lod_pairs_checked": 2 * lod.CHUNKS * (lod.CHUNKS - 1) * lod.LODS ** 2,
        "seam_failures": seams,
        "pass": not seams and all(p["nominal_quality_pass"] and p["terrain_triangle_pass"] for p in profiles.values()),
        "profiles": profiles,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--dist", type=Path, default=Path("dist"))
    parser.add_argument("--aoi", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--staged", action="store_true", help="verify the selected batch bytes before manifest assembly")
    args = parser.parse_args()
    result = run(args.root, args.aoi, args.dist, args.staged)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
