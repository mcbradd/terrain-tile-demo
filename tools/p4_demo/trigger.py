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
from tilepipe.asset_stage import digest_bytes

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
    files = overlay(p4.records("files", f"{prefix}...", empty_ok=True), pending, prefix, change)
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
