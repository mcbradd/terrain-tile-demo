"""Versioned portable entity metadata shared by export, catalog, and engine import."""

import math
import re

from tilepipe import config

SCENE = "scene"
INSPECTION = "inspection_only"
SCENE_SIZE_M = (0.30, 30.0)
SCHEMAS = {1: "entity", 2: "entity/v2"}


def _schema(record: dict) -> str:
    version = record.get("schema")
    if type(version) is not int or version not in SCHEMAS:
        raise config.UsageError(f"unsupported entity descriptor schema {version!r}; re-export the asset")
    return SCHEMAS[version]


def usage_domain(record: dict) -> str:
    """Read the usage of a validated v1 or v2 descriptor."""
    return SCENE if _schema(record) == "entity" else record["usage_domain"]


def atlas_residency(material: dict) -> int:
    """Estimated RGBA8 storage for this atlas and all generated levels."""
    width, height = (material["atlas"][dimension] for dimension in ("width", "height"))
    pixels = width * height
    while width > 1 or height > 1:
        width, height = max(1, width // 2), max(1, height // 2)
        pixels += width * height
    # Color and data interpretation are separate allocations even if encoded bytes match.
    maps = {(image["sha256"], image["color_space"]) for image in material["maps"].values()}
    return pixels * 4 * len(maps)


def _problems(record: dict, entity_lods: dict, max_texture_dim: int) -> list[str]:
    problems = []
    for key, pattern in (("id", r"ent_[a-z0-9]+_[a-z0-9]+_[a-z0-9]+"), ("class", r"[a-z0-9]+")):
        if not re.fullmatch(pattern, record[key]):
            problems.append(f"invalid {key}")
    if record["id"].split("_")[1] != record["class"]:
        problems.append("class must match the asset identifier")

    lo, hi = (record["bbox_m"][bound] for bound in ("min", "max"))
    dimensions = [high - low for low, high in zip(lo, hi)]
    largest = max(dimensions)
    size_ok = all(math.isfinite(dimension) and dimension > 0 for dimension in dimensions)
    if record["usage_domain"] == SCENE:
        lo_size, hi_size = SCENE_SIZE_M
        if record["display"]["table_size_m"] != entity_lods["token_table_size_m"]:
            problems.append("scene token scale must match entity_lods.toml")
    elif record["provenance"]["kind"] == "processed_scan":
        scale = record["provenance"]["source"]["scale"]
        lo_size, hi_size = scale["min_largest_m"], scale["max_largest_m"]
    else:
        lo_size, hi_size = SCENE_SIZE_M
    if not size_ok or not math.isfinite(hi_size) or not lo_size <= largest <= hi_size:
        problems.append(f"largest dimension must be in the validated [{lo_size}, {hi_size}] m range")

    material = record["material"]
    if max(material["atlas"]["width"], material["atlas"]["height"]) > max_texture_dim:
        problems.append(f"atlas dimension exceeds {max_texture_dim}")
    else:
        expected_residency = atlas_residency(material)
        if any(lod["texture_bytes"] != expected_residency for lod in record["lods"]):
            problems.append("LOD texture estimate must match the shared atlas and mip chain")
    for n, lod in enumerate(record["lods"]):
        if (lod["n"], lod["file"]) != (n, f"{record['id']}_LOD{n}.glb"):
            problems.append(f"expected LOD {n} and its canonical filename")
        if lod["tris"] > entity_lods["lod"][n]["tris_max"]:
            problems.append(f"LOD {n} exceeds its triangle limit")
        if n and 2 * lod["tris"] > record["lods"][n - 1]["tris"]:
            problems.append(f"LOD {n} has more than half the triangles of its predecessor")
    if record["preview"]["file"] != f"{record['id']}_thumb.png":
        problems.append("expected canonical thumbnail filename")
    return problems


def validate_descriptor(record: dict, entity_lods: dict, *, max_texture_dim: int) -> None:
    """Accept legacy metadata or require the version 2 portable material and usage contract."""
    schema = _schema(record)
    config.check_schema(record, schema, "entity descriptor")
    if schema == "entity":
        return
    problems = _problems(record, entity_lods, max_texture_dim)
    if problems:
        raise config.UsageError("entity descriptor: " + "; ".join(problems) + "; re-export the asset")


def require_scene_asset(record: dict, entity_lods: dict, *, max_texture_dim: int) -> None:
    """Validate a consumer's terrain/scatter dependency, excluding inspection assets."""
    validate_descriptor(record, entity_lods, max_texture_dim=max_texture_dim)
    if usage_domain(record) != SCENE:
        raise config.UsageError(f"{record['id']} is inspection-only and cannot be placed on terrain")
