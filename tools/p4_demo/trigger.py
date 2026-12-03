"""Content-stage trigger for the isolated P4 workflow fixture."""

import json
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

from p4 import P4

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from tilepipe import config
from tilepipe.asset_stage import DECLARATION, digest_bytes
from tilepipe.evidence import parse_json

_REMOVED = {"delete", "move/delete"}
_WRITTEN = {"add", "edit", "branch", "integrate", "move/add"}
_BRANCH = re.compile(r"//demo/(main|development|release)/")
_SAFE_FILE = re.compile(r"(?:staged-tree\.json|ent_[a-z0-9]+_[a-z0-9]+_[a-z0-9]+/(?:export/)?[A-Za-z0-9][A-Za-z0-9._-]*)")


def overlay(head: list[dict], pending: list[dict], prefix: str, change: int) -> dict[str, str]:
    """Apply pending adds, edits, and removals to one exact committed branch inventory."""
    sources = {}
    for row in head:
        absolute = row["depotFile"]
        if not absolute.startswith(prefix):
            raise ValueError("head file outside the candidate root")
        relative = absolute[len(prefix):]
        if row["action"] in _REMOVED:
            continue
        if row["action"] not in _WRITTEN or not _SAFE_FILE.fullmatch(relative):
            raise ValueError("unsupported source path or action")
        sources[relative] = f"{absolute}#{int(row['rev'])}"
    for row in pending:
        absolute = row["depotFile"]
        if not absolute.startswith(prefix):
            continue
        relative = absolute[len(prefix):]
        if not _SAFE_FILE.fullmatch(relative):
            raise ValueError("unsupported pending source path")
        if row["action"] in _REMOVED:
            sources.pop(relative, None)
        elif row["action"] in _WRITTEN:
            sources[relative] = f"{absolute}@={change}"
        else:
            raise ValueError("unsupported pending file action")
    return sources


def _manifest(p4, selector: str) -> dict:
    manifest = parse_json(p4.file(selector))
    config.check_schema(manifest, "assets/staged-tree", DECLARATION)
    return manifest


def _asset_files(files: dict, asset_id: str) -> dict:
    return {path: value for path, value in files.items() if path.startswith(f"{asset_id}/")}


def _historical_assets(p4, prefix: str, assets: dict, expected_files: dict) -> dict[str, str]:
    """Resolve dependency records to coherent submitted snapshots of this branch."""
    result = {}
    missing = dict(assets)
    for entry in p4.records("changes", "-s", "submitted", prefix + DECLARATION, empty_ok=True):
        submitted = int(entry["change"])
        rows = p4.records("files", f"{prefix}{DECLARATION}@{submitted}", empty_ok=True)
        manifest_source = overlay(rows, [], prefix, submitted).get(DECLARATION)
        if not manifest_source:
            continue
        historical = _manifest(p4, manifest_source)
        for record in historical["assets"]:
            asset_id = record["id"]
            if missing.get(asset_id) != record:
                continue
            expected = _asset_files(expected_files, asset_id)
            if _asset_files(historical["files"], asset_id) != expected:
                continue
            rows = p4.records("files", f"{prefix}{asset_id}/...@{submitted}", empty_ok=True)
            sources = overlay(rows, [], prefix, submitted)
            if sources.keys() != expected.keys():
                continue
            result.update(sources)
            del missing[asset_id]
        if not missing:
            return result
    raise ValueError("pinned dependency has no exact submitted branch snapshot")


def resolve_tree(p4, head: list[dict], pending: list[dict], prefix: str, change: int) -> dict[str, str]:
    live = overlay(head, pending, prefix, change)
    declaration = live.get(DECLARATION)
    if not declaration:
        raise ValueError("candidate has no staged-tree declaration")
    manifest = _manifest(p4, declaration)
    assets = {record["id"]: record for record in manifest["assets"]}
    expected = manifest["files"]
    updated = {manifest["candidate"]}
    for row in pending:
        if row["depotFile"].startswith(prefix):
            relative = row["depotFile"][len(prefix):]
            if relative != DECLARATION:
                updated.add(relative.split("/", 1)[0])
    if updated - assets.keys():
        raise ValueError("pending asset outside the declared dependency closure")
    result = {DECLARATION: declaration}
    for asset_id in sorted(updated):
        observed = _asset_files(live, asset_id)
        if observed.keys() != _asset_files(expected, asset_id).keys():
            raise ValueError("pending asset files differ from its declared inventory")
        result.update(observed)
    dependencies = {identifier: record for identifier, record in assets.items() if identifier not in updated}
    if dependencies:
        result.update(_historical_assets(p4, prefix, dependencies, expected))
    if result.keys() != {DECLARATION, *expected}:
        raise ValueError("resolved files differ from the declared inventory")
    return result


def _write_json(path: Path, content: dict) -> None:
    next_file = path.with_suffix(".tmp")
    next_file.write_text(json.dumps(content, sort_keys=True) + "\n", encoding="utf-8")
    next_file.replace(path)


def _validate(stage: Path, mode: str) -> dict:
    if mode == "error":
        command = [sys.executable, "-c", "raise SystemExit(7)"]
    elif mode == "timeout":
        command = [sys.executable, "-c", "import time; time.sleep(3)"]
    else:
        command = [sys.executable, str(ROOT / "tools/p4_demo/validate_stage.py"), str(stage)]
    try:
        result = subprocess.run(command, capture_output=True, timeout=.1 if mode == "timeout" else 110, cwd=stage)
    except subprocess.TimeoutExpired:
        return {"status": "FAIL", "failure": {"code": "checker_timeout"}}
    if mode == "error" or result.returncode not in (0, 1):
        return {"status": "FAIL", "failure": {"code": "checker_error"}}
    verdict = json.loads(result.stdout)
    if verdict["status"] != ("PASS" if result.returncode == 0 else "FAIL"):
        raise ValueError("checker verdict contradicts its exit status")
    return verdict


def run(config_path: Path, change: int) -> dict:
    sandbox = config_path.parent
    config = json.loads(config_path.read_bytes())
    p4 = P4(Path(config["binary"]), config["endpoint"], sandbox, "demo_author", "demo_author")
    pending = p4.records("files", f"//demo/...@={change}", empty_ok=True)
    if not pending:
        raise ValueError("server pending changelist is unavailable")
    prefixes = set()
    for file in pending:
        path = file["depotFile"]
        branch = _BRANCH.match(path)
        if not branch:
            raise ValueError("submit outside fixture branches")
        if path[len(branch.group()):].startswith("assets/"):
            prefixes.add(branch.group() + "assets/")
    if len(prefixes) > 1:
        raise ValueError("asset submits must select one destination branch")
    if not prefixes:
        return {"change": change, "status": "PASS", "scope": "non-asset"}
    prefix = next(iter(prefixes))
    head = p4.records("files", f"{prefix}...", empty_ok=True)
    files = resolve_tree(p4, head, pending, prefix, change)
    mode = config["mode"]
    with TemporaryDirectory(dir=sandbox, prefix="staged-") as temporary:
        stage = Path(temporary)
        inventory = {}
        for relative, source in sorted(files.items()):
            target = stage / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            data = p4.file(source)
            target.write_bytes(data)
            inventory[relative] = {"sha256": digest_bytes(data), "source": source}
        verdict = _validate(stage, mode)
    return {"change": change, "status": verdict["status"], "scope": "pending-asset",
            "inventory": inventory, "validation": verdict}


def main() -> int:
    config_path = Path(sys.argv[1])
    change = int(sys.argv[2])
    try:
        verdict = run(config_path, change)
    except Exception as exc:
        verdict = {"change": change, "status": "FAIL", "failure": {"code": "trigger_error", "error_type": type(exc).__name__}}
        # Temporary diagnostics stay in the isolated sandbox.
        (config_path.parent / "trigger-private-error.log").write_text(str(exc), encoding="utf-8")
    _write_json(config_path.parent / "trigger-result.json", verdict)
    print(f'C05 {verdict["status"]} pending changelist {change}')
    return 0 if verdict["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
