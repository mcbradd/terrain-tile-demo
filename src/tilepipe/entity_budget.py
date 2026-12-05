"""Per-revision asset triangle budgets, shared by the portable and Blender gates."""

import re


def validate_overrides(config: dict) -> None:
    assets = config.get("asset_budgets", {})
    if not isinstance(assets, dict):
        raise ValueError("asset_budgets must be keyed by asset ID and revision")
    ceiling = config["lod"][0]["tris_max"]
    for asset, revisions in assets.items():
        if not re.fullmatch(r"ent_[a-z0-9]+_[a-z0-9]+_[a-z0-9]+", asset) or not isinstance(revisions, dict) or not revisions:
            raise ValueError(f"invalid asset budget ID or revision map: {asset}")
        for revision, limits in revisions.items():
            if (not re.fullmatch(r"[1-9][0-9]*", revision)
                    or not isinstance(limits, list) or len(limits) != len(config["lod"])
                    or any(type(limit) is not int or not 0 < limit <= ceiling for limit in limits)
                    or any(a <= b for a, b in zip(limits, limits[1:]))):
                raise ValueError(f"{asset}/{revision} needs strictly descending positive integer caps up to {ceiling}")


def asset_limits(config: dict, asset: str | None, revision: int | None) -> list[int] | None:
    """Return explicit independent limits only for an exactly configured revision."""
    return config.get("asset_budgets", {}).get(asset, {}).get(str(revision))


def triangle_limits(config: dict, asset: str | None = None, revision: int | None = None) -> list[int]:
    return asset_limits(config, asset, revision) or [entry["tris_max"] for entry in config["lod"]]


def planned_limits(config: dict, asset: str) -> list[int]:
    """Budget the library's selected revision before portable exports are built."""
    return triangle_limits(config, asset, config.get("library", {}).get(asset, {}).get("version"))
