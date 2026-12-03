"""Structured local asset operations and isolated staged-tree validation."""

import argparse
import json
from pathlib import Path

from tilepipe.asset_checks import AssetGate, validate_candidate
from tilepipe.asset_lifecycle import AssetStore
from tilepipe.evidence import parse_json


def configure(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--store", type=Path, default=Path("build/assets/lifecycle.sqlite3"))
    commands = parser.add_subparsers(dest="asset_command", required=True)
    for command in ("register", "validate"):
        sub = commands.add_parser(command)
        sub.add_argument("stage", type=Path, help="isolated tree containing staged-tree.json")
    for command in ("promote", "deprecate", "rollback"):
        sub = commands.add_parser(command)
        sub.add_argument("id")
        sub.add_argument("revision", type=int)
        sub.add_argument("--expected-current", type=int, required=True, help="zero means no current revision")
        if command == "deprecate":
            sub.add_argument("--replacement")
        else:
            sub.add_argument("--schema", dest="schemas", action="append", type=int, choices=(1, 2))
            sub.add_argument("--usage-domain", default="scene", choices=("scene", "inspection_only"))
    used = commands.add_parser("where-used")
    used.add_argument("id")


def scene_uses(root: Path) -> dict[str, set[str]]:
    """Read measured AOI attachment IDs from committed scene files."""
    output = {}
    for scene in sorted((root / "scene").glob("*_scene.json")):
        content = parse_json(scene.read_bytes())
        for placement in content["instances"]:
            output.setdefault(placement["entity"], set()).add(content["aoi"])
    return output


def run(args, root: Path) -> int:
    from tilepipe.cli import blender_exe

    action = args.asset_command
    if action == "validate":
        gate = AssetGate(root, Path(blender_exe()))
        result, _ = validate_candidate(args.stage, gate)
    else:
        args.store.parent.mkdir(parents=True, exist_ok=True)
        store = AssetStore(args.store)
        if action == "register":
            result = store.register(args.stage, AssetGate(root, Path(blender_exe())))
        elif action == "where-used":
            result = store.where_used(args.id, scene_uses(root))
        elif action == "deprecate":
            result = store.deprecate(args.id, args.revision, args.expected_current or None, args.replacement)
        else:
            select = store.promote if action == "promote" else store.rollback
            result = select(args.id, args.revision, args.expected_current or None,
                            schemas=args.schemas or (1, 2), usage_domain=args.usage_domain)
    print(json.dumps(result, sort_keys=True, ensure_ascii=True))
    return 0 if result["status"] == "PASS" else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    configure(parser)
    return run(parser.parse_args(), Path(__file__).resolve().parents[2])


if __name__ == "__main__":
    raise SystemExit(main())
