"""C13 first-frame terrain assets, separate from the canonical runtime textures."""
import json
from pathlib import Path

import numpy as np

from tilepipe import bake, batch, config, glb, hashing, lod
from tilepipe.terrain_refinement import prepared_surface
from tilepipe.terrain_surface import CHECKER_VERSION, check

VERSION = 1
FILE = "startup.json"
FIRST_FRAME_LIMIT_BYTES = 4 * 1024 * 1024
_SOURCE_SIDE = 1024
_OVERVIEW_SIDE = 256
_REDUCTION = _SOURCE_SIDE // _OVERVIEW_SIDE
_TEXTURES = (
    ("height", "startup_height.rg8.bin", "RG8_UNORM", 1, "bilinear"),
    ("nao", "startup_nao.rgba8.bin", "RGBA8_UNORM", _OVERVIEW_SIDE.bit_length(), "trilinear"),
)
_SHELL_ALLOWLIST = ("index.html", "config.json", "app.js", "styles.css", "workbench.css",
                    "look/opaque.json", "look/additive.json")


def _load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def overview_height(tile, h_min, h_max):
    """Area-average linear elevations before packing RG8, never encoded RGB."""
    if tile.shape != (_SOURCE_SIDE, _SOURCE_SIDE) or not np.all(np.isfinite(tile)):
        raise ValueError("Overview height requires the complete finite canonical tile")
    averaged = tile.reshape(_OVERVIEW_SIDE, _REDUCTION, _OVERVIEW_SIDE, _REDUCTION).mean(
        axis=(1, 3), dtype=np.float64,
    )
    return bake.encode_height(averaged, h_min, h_max).tobytes()


def overview_nao(data):
    """Reuse the 256..1 levels of the canonical linear normal/AO mip chain."""
    sizes = [4 * (1 << level) ** 2 for level in range(_SOURCE_SIDE.bit_length())]
    if len(data) != sum(sizes):
        raise ValueError("Normal/AO source is not the canonical complete mip chain")
    overview_size = sum(sizes[:_OVERVIEW_SIDE.bit_length()])
    return data[-overview_size:]


def _textures(directory, h_full, h_min, h_max):
    crop = h_full[bake.PAD:-bake.PAD, bake.PAD:-bake.PAD]
    overview = (overview_height(crop, h_min, h_max),
                overview_nao((directory / "terrain_nao.rgba8.bin").read_bytes()))
    textures = []
    for (ident, file, packing, mip_count, filter_), data in zip(_TEXTURES, overview):
        path = directory / file
        path.write_bytes(data)
        textures.append({
            "id": ident, "file": file, "format": packing, "colorspace": "linear",
            "width": _OVERVIEW_SIDE, "height": _OVERVIEW_SIDE,
            "mip_levels": mip_count, "filter": filter_, "wrap": "clamp",
            "bytes": len(data), "sha256": hashing.sha256_file(path),
        })
    return textures


def _batches(directory, stats, source):
    quadrants, maximum = [], 0.0
    for quadrant, ids in enumerate(batch.batch_groups("quadrant")):
        meshes, chunks = [], []
        surface_tris = skirt_tris = 0
        for cid in ids:
            cx, cz = map(int, cid[1:].split("_"))
            level = lod.LODS - 1
            path = directory / f"terrain_{cid}_lod{level}.glb"
            mesh = glb.read_mesh(path)
            metrics = stats["chunks"][cid]["lods"][level]
            proof = check(source, *mesh, lod.chunk_bounds(cx, cz))
            if (proof.max_m > stats["chunks"][cid]["e_max_m"][level] + 1e-6
                    or len(mesh[0]) != metrics["vertices"] or len(mesh[1]) != 3*metrics["tris"]):
                raise config.RuleFailure(f"{path.name}: geometry does not match the checked startup selection")
            maximum = max(proof.max_m, maximum)
            meshes.append(mesh)
            surface_tris += metrics["tris_surface"]
            skirt_tris += metrics["tris_skirt"]
            chunks.append({
                "id": cid, "k": level, "sha256": hashing.sha256_file(path),
                "edge_sha256": metrics["edge_sha256"],
            })
        positions, indices = batch.combine_meshes(meshes)
        output = directory / f"startup_quadrant_{quadrant}.glb"
        encoded_size = glb.write_glb(output, positions, indices)
        quadrants.append({
            "file": output.name, "chunks": chunks, "sha256": hashing.sha256_file(output),
            "bytes": encoded_size, "vertices": len(positions), "tris": len(indices) // 3,
            "tris_surface": surface_tris, "tris_skirt": skirt_tris, "index_type": str(indices.dtype),
            "aabb": {"min": positions.min(axis=0).tolist(), "max": positions.max(axis=0).tolist()},
            "geometry_storage_bytes": positions.nbytes + indices.nbytes,
        })
    return quadrants, maximum


def run(root: Path, aoi: str) -> dict:
    """Generate the overview assets after versioned geometry and full sidecar bake."""
    b, d = config.build_dir(root, aoi), config.dist_dir(root, aoi)
    stats, geo = _load(b / "lod_stats.json"), _load(b / "geo.json")
    if not lod.adaptive(stats):
        raise config.RuleFailure("Startup geometry requires the versioned adaptive terrain representation")
    path = b / "h_full.npy"
    source_hash = hashing.sha256_file(path)
    if stats["geometry"]["grid_sha256"] != source_hash:
        raise config.RuleFailure("Startup source grid differs from the selected geometry")
    h_full = np.load(path)
    source = prepared_surface(h_full)
    batches, maximum = _batches(d, stats, source)
    textures = _textures(d, h_full, geo["h_min"], geo["h_max"])
    height_cell = source.cell * _REDUCTION
    maximum_bound = np.ceil(maximum * 1e6) / 1e6
    profiles = config.load_profiles(root)
    tri_count = sum(value["tris"] for value in batches)
    tex_bytes = sum(value["bytes"] for value in textures)
    for name, profile in profiles.items():
        budget = profile["budget"]
        if (tri_count > budget["terrain_tris_max"] or tex_bytes > budget["texture_bytes_max"]
                or len(batches) > budget["draw_calls_max"] or _OVERVIEW_SIDE > budget["max_texture_dim"]
                or len(textures) > budget["terrain_tex_samples_max"]):
            raise config.RuleFailure(f"Startup terrain exceeds the {name} resource envelope")
    result = {
        "schema": VERSION, "aoi": aoi, "state": "coarse", "checker": CHECKER_VERSION,
        "geometry_version": stats["geometry"]["version"],
        "source_grid": {
            "sha256": source_hash, "origin_center_xz_m": [source.x0, source.z0],
            "cell_m": source.cell, "epsg": geo["epsg"], "vertical_datum": "NAVD88",
            "diagonal": source.diagonal,
        },
        "bounds_xz_m": list(lod.chunk_bounds(0, 0)[:2]) + list(lod.chunk_bounds(lod.CHUNKS - 1, lod.CHUNKS - 1)[2:]),
        "overview_registration": {
            "method": "linear-block-mean-height-and-canonical-nao-mips-v1", "cell_m": height_cell,
            "origin_center_xz_m": [height_cell / 2, height_cell / 2],
            "height_min_m": geo["h_min"], "height_max_m": geo["h_max"],
            "authoritative_for_coordinates_or_elevation": False,
        },
        "maximum_simplification_bound_m": maximum_bound,
        "projected_nominal_px": {
            name: batch.error_px(maximum_bound, profile, profile["lod"]["exaggeration"])
            for name, profile in profiles.items()
        },
        "batches": batches, "textures": textures,
        "assets_bytes": sum(value["bytes"] for value in (*batches, *textures)),
    }
    # Include the descriptor itself in the independently checked startup
    # transfer inventory without creating a self-size or self-hash dependency.
    path = d / FILE
    config.write_json(path, result)
    if result["assets_bytes"] + path.stat().st_size > FIRST_FRAME_LIMIT_BYTES:
        raise config.RuleFailure("Startup terrain assets alone exceed the complete first-frame transfer limit")
    return result


def validate_assets(directory, aoi, grid_sha256=None):
    """Validate the published coarse assets without rewriting them."""
    path = directory / FILE
    descriptor = _load(path)
    if (descriptor["schema"] != VERSION or descriptor["aoi"] != aoi or descriptor["state"] != "coarse"
            or (grid_sha256 is not None and descriptor["source_grid"]["sha256"] != grid_sha256)):
        raise ValueError("Startup descriptor does not match the expected AOI/source grid")
    assets = (*descriptor["batches"], *descriptor["textures"])
    paths = [Path(entry["file"]) for entry in assets]
    if len(set(paths)) != len(paths) or any(path != Path(path.name) for path in paths):
        raise ValueError("Startup asset paths must be unique, local filenames")
    for asset, relative in zip(assets, paths):
        target = directory / relative
        if target.stat().st_size != asset["bytes"] or hashing.sha256_file(target) != asset["sha256"]:
            raise ValueError(f"Startup asset checksum/size mismatch: {relative}")
    size = sum(entry["bytes"] for entry in assets)
    if size != descriptor["assets_bytes"] or size + path.stat().st_size > FIRST_FRAME_LIMIT_BYTES:
        raise ValueError("Startup artifact inventory exceeds or misstates its transfer size")
    return descriptor


def site_inventory(site, aoi, extra_files=()):
    """Account for packaged first-frame dependencies as well as terrain assets.

    These are packaged file sizes. W10F.2 measures actual requests and time
    through the first usable frame, including any additional assets.
    """
    base = Path("data") / aoi
    descriptor = base / FILE
    terrain = validate_assets(site / base, aoi)
    terrain_paths = [base / value["file"] for value in (*terrain["batches"], *terrain["textures"])]
    files = {*map(Path, _SHELL_ALLOWLIST), descriptor, base / "tile.json", base / "scene.json",
             *terrain_paths, *map(Path, extra_files)}
    if any(path.is_absolute() or ".." in path.parts for path in files):
        raise ValueError("First-frame inventory paths must be site-relative")
    sizes = {path.as_posix(): (site / path).stat().st_size for path in sorted(files)}
    total = sum(sizes.values())
    return {"aoi": aoi, "evidence_kind": "static-packaged-inventory", "files": sizes,
            "bytes": total, "limit_bytes": FIRST_FRAME_LIMIT_BYTES, "within_limit": total <= FIRST_FRAME_LIMIT_BYTES}
