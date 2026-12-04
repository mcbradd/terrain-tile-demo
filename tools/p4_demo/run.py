"""Run checkout, merge, and enforced pending-byte validation on an isolated P4 server."""

import argparse
import json
from pathlib import Path
import re
import struct
import sys
from tempfile import TemporaryDirectory
import zlib

from p4 import PINS, server, verified_binaries

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "src"))

from tilepipe import config
from tilepipe.asset_checks import AssetGate
from tilepipe.asset_stage import digest_bytes, write_staged_tree
from tilepipe.cli import blender_exe
from tools.asset_demo.run import GENERATOR, prepare_revision, read_shared_revision, record

MAIN, DEV, RELEASE = "main", "development", "release"
NOTE = "finish-note.txt"
SOURCE = f"assets/{GENERATOR}/{GENERATOR}.blend"
PORTABLE = f"{GENERATOR}/export/{GENERATOR}_LOD0.glb"


def _command(result: tuple) -> dict:
    status, stdout, stderr = result
    return {"exit": status, "output": (stdout + stderr).decode(errors="replace").strip()}


def _write_workspace(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def _setup(author, reviewer):
    author.run("depot", "-i", stdin=b"Depot: demo\nType: local\nMap: demo/...\n")
    for client in (author, reviewer):
        username = client.prefix[-1]
        workspace = client.sandbox / username
        workspace.mkdir()
        form = (f"Client: {username}\nOwner: {username}\nRoot: {workspace}\n"
                "Options: noallwrite clobber nocompress unlocked nomodtime normdir\nLineEnd: unix\n"
                f"View:\n\t//demo/... //{username}/...\n")
        client.run("client", "-i", stdin=form.encode())
    return author.sandbox / "demo_author", reviewer.sandbox / "demo_reviewer"


def _trigger(author, binaries, endpoint):
    sandbox = author.sandbox
    configuration = sandbox / "trigger-config.json"
    program = Path(__file__).with_name("trigger.py")
    # The fixture creates every token except the server's numeric changelist.
    command_paths = [str(sys.executable), str(program), str(configuration)]
    if any(re.search(r'[\s"%&|<>^!]', path) for path in command_paths):
        raise RuntimeError("P4 fixture requires interpreter, repo, and temporary paths without shell metacharacters")
    command = " ".join([*command_paths, "%change%"])
    author.run("triggers", "-i", stdin=f'Triggers:\n\tasset-c05 change-content //demo/... "{command}"\n'.encode())

    def set_mode(mode):
        data = {"binary": str(binaries["p4.exe"]), "endpoint": endpoint, "mode": mode}
        configuration.write_text(json.dumps(data), encoding="utf-8")
        (sandbox / "trigger-result.json").unlink(missing_ok=True)
        (sandbox / "trigger-private-error.log").unlink(missing_ok=True)

    return set_mode


def _new_change(author, description):
    form = f"Change: new\nClient: demo_author\nUser: demo_author\nStatus: new\nDescription:\n\t{description}\n"
    output = _command(author.run("change", "-i", stdin=form.encode()))["output"]
    return int(re.fullmatch(r"Change (\d+) created\.", output).group(1))


def _submit(author, change=None, *, expect=True, shelved=False):
    flag = "-e" if shelved else "-c"
    args = (flag, str(change)) if change is not None else ("-d", "Demo branch operation")
    result = _command(author.run("submit", *args, timeout=135, check=False))
    if (result["exit"] == 0) != expect:
        private = author.sandbox / "trigger-private-error.log"
        raise RuntimeError(f"unexpected submit result: {result}; {private.read_text() if private.exists() else ''}")
    witness = json.loads((author.sandbox / "trigger-result.json").read_bytes())
    match = re.search(r"(?:Change |renamed change )(\d+)(?: and)? submitted\.", result["output"])
    if expect and not match:
        raise RuntimeError("P4 submit did not report a committed changelist")
    return {"command": "p4 submit" + (f" {flag} {change}" if change else ""), **result, "trigger": witness,
            "submitted_change": int(match[1]) if match else None}


def _material_stage(sandbox, folder, candidate, *dependencies):
    root = sandbox / folder
    root.mkdir()
    write_staged_tree(root, candidate[0]["id"], [candidate, *dependencies])
    return {path.relative_to(root).as_posix(): path.read_bytes() for path in root.rglob("*") if path.is_file()}


def _lock(author, reviewer):
    path = f"//demo/{MAIN}/{SOURCE}"
    first = _command(author.run("edit", path))
    contender = _command(reviewer.run("edit", path, check=False))
    if not re.search(r"exclusive|already opened", contender["output"], re.IGNORECASE):
        raise RuntimeError(f"second binary checkout did not report an exclusive lock: {contender}")
    opened = author.records("opened", "-a", path)
    if len(opened) != 1 or opened[0]["user"] != "demo_author" or opened[0]["type"] != "binary+l":
        raise RuntimeError("server did not record exactly one exclusive owner")
    author.run("revert", path)
    later = _command(reviewer.run("edit", path))
    final = reviewer.records("opened", "-a", path)
    if len(final) != 1 or final[0]["user"] != "demo_reviewer":
        raise RuntimeError("lock was not available after correct release")
    reviewer.run("revert", path)
    return {"command": f"p4 edit {path}", "checkout": first, "contender": contender, "after_release": later,
            "file": path, "type": "binary+l", "owner_before": "demo_author", "owner_after": "demo_reviewer"}


def _submitted_inventory(author, branch):
    prefix = f"//demo/{branch}/assets/"
    return {row["depotFile"][len(prefix):]: digest_bytes(author.file(f'{row["depotFile"]}#{row["rev"]}'))
            for row in author.records("files", f"{prefix}...") if row["action"] not in ("delete", "move/delete")}


def _compare_workspace_reject(author, change, workspace):
    result = _submit(author, change, expect=False, shelved=True)
    witness = result["trigger"]
    if witness["validation"]["failure"]["code"] != "asset_gate_failure":
        raise RuntimeError("server did not reject the invalid P4 pending source")
    digest = digest_bytes((workspace / DEV / "assets" / PORTABLE).read_bytes())
    staged = witness["inventory"][PORTABLE]
    if staged["sha256"] == digest or not staged["source"].endswith(f"@={change}"):
        raise RuntimeError("comparison requires different workspace and staged bytes")
    return {**result, "workspace_portable_sha256": digest, "staged_portable_sha256": staged["sha256"]}


def _open_staged_files(author, workspace, branch, before, staged):
    for relative, data in staged.items():
        if relative in before and before[relative] == data:
            continue
        target = workspace / branch / "assets" / relative
        if relative in before:
            author.run("edit", str(target))
        _write_workspace(target, data)
        if relative not in before:
            kind = {".blend": "binary+l", ".glb": "binary", ".png": "binary"}.get(target.suffix, "text")
            author.run("add", "-t", kind, str(target))


def _historical_dependency(author, workspace, set_mode, approved, dependency):
    """Prove a new depot head cannot replace an older dependency named by the candidate."""
    unrelated_id = "ent_fence_segment_a"
    unrelated = record(ROOT / "assets/entities" / unrelated_id, unrelated_id, "Fence segment")
    independent = _material_stage(author.sandbox, "independent-asset", unrelated)
    _open_staged_files(author, workspace, DEV, approved, independent)
    set_mode("native")
    independent_submit = _submit(author)
    branch = {**approved, **independent}

    metadata, original = dependency
    dep_id = metadata["id"]
    thumbnail = f"export/{dep_id}_thumb.png"
    original_png = original[thumbnail]
    # Use a deterministic valid PNG annotation to make the newer depot bytes distinct.
    revision = metadata["revision"] + 1
    chunk = b"tEXtDemo revision\x00" + str(revision).encode("ascii")
    annotated = original_png[:-12] + struct.pack(">I", len(chunk) - 4) + chunk
    annotated += struct.pack(">I", zlib.crc32(chunk)) + original_png[-12:]
    revised = {**original, thumbnail: annotated}
    if "asset.json" in original:
        settings = json.loads(original["asset.json"])
        settings["revision"] = revision
        descriptor = json.loads(original["export/entity.json"])
        descriptor["revision"] = revision
        descriptor["preview"]["sha256"] = digest_bytes(annotated)
        brief = original["brief.md"].decode("utf-8").replace(
            f'Revision {metadata["revision"]}.', f'Revision {revision}.', 1,
        ).encode("utf-8")
        descriptor["brief"]["sha256"] = digest_bytes(brief)
        revised.update({"asset.json": config.dumps_json(settings).encode("utf-8"),
                        "export/entity.json": config.dumps_json(descriptor).encode("utf-8"),
                        "brief.md": brief, "export/brief.md": brief})
    new_dependency = ({**metadata, "revision": revision}, revised)
    newer = _material_stage(author.sandbox, "new-dependency", new_dependency)
    _open_staged_files(author, workspace, DEV, branch, newer)
    set_mode("native")
    dependency_submit = _submit(author)
    branch.update(newer)

    _open_staged_files(author, workspace, DEV, branch, {"staged-tree.json": approved["staged-tree.json"]})
    set_mode("native")
    pinned_submit = _submit(author)
    inventory = pinned_submit["trigger"]["inventory"]
    dep_path = f"{dep_id}/{thumbnail}"
    depot_head = _submitted_inventory(author, DEV)
    exact = {path: entry["sha256"] for path, entry in inventory.items()}
    if (exact != {path: digest_bytes(data) for path, data in approved.items()}
            or not inventory[dep_path]["source"].endswith("#1")
            or depot_head[dep_path] != digest_bytes(annotated)
            or not any(path.startswith(f"{unrelated_id}/") for path in depot_head)):
        raise RuntimeError("staged closure did not use the original dependency beside the newer depot head")
    return {"independent_submit": independent_submit, "dependency_submit": dependency_submit,
            "pinned_submit": pinned_submit, "dependency_file": dep_path,
            "head_sha256": depot_head[dep_path], "staged_sha256": inventory[dep_path]["sha256"]}


def _run(author, reviewer, endpoint, binaries, shared_revision=None):
    workspace, _other = _setup(author, reviewer)
    set_mode = _trigger(author, binaries, endpoint)
    set_mode("native")
    sources = ROOT / "assets/entities"
    generator = sources / GENERATOR
    dep_id = "ent_canopy_shade_a"
    dependency = record(sources / dep_id, dep_id, "Shade canopy")
    current = record(generator, GENERATOR, "Portable generator", [dependency])
    generator_rev = current[0]["revision"]
    staged = _material_stage(author.sandbox, "initial-stage", current, dependency)
    _open_staged_files(author, workspace, MAIN, {}, staged)
    _write_workspace(workspace / MAIN / NOTE, b"finish=unmarked mineral enamel\n")
    author.run("add", "-t", "text", f"//demo/{MAIN}/{NOTE}")
    initial = _submit(author)
    reviewer.run("sync", f"//demo/{MAIN}/...")
    lock = _lock(author, reviewer)
    author.run("integrate", f"//demo/{MAIN}/...", f"//demo/{DEV}/...")
    set_mode("native")
    branched = _submit(author)

    for branch, text in ((MAIN, b"finish=keep safety stripe\n"), (DEV, b"finish=muted green enclosure\n")):
        author.run("edit", f"//demo/{branch}/{NOTE}")
        _write_workspace(workspace / branch / NOTE, text)
        set_mode("native")
        _submit(author)
    changed, payloads = shared_revision or prepare_revision(author.sandbox, Path(blender_exe()))
    if changed["revision"] != generator_rev + 1:
        raise ValueError("The corrected generator revision must follow the authored baseline")
    changed = {**changed, "dependencies": current[0]["dependencies"]}
    correct = _material_stage(author.sandbox, "corrected-stage", (changed, payloads), dependency)
    invalid_files = {**payloads, PORTABLE.removeprefix(GENERATOR + "/"): b"intentionally invalid pending GLB"}
    invalid = _material_stage(author.sandbox, "invalid-stage", (changed, invalid_files), dependency)
    change = _new_change(author, "Generator finish revision")
    changed_files = [path for path in sorted(correct) if correct[path] != staged[path] or invalid[path] != staged[path]]
    depot_files = [f"//demo/{DEV}/assets/{relative}" for relative in changed_files]
    author.run("edit", "-c", str(change), *depot_files)
    for relative in changed_files:
        _write_workspace(workspace / DEV / "assets" / relative, invalid[relative])
    shelf = _command(author.run("shelve", "-c", str(change)))
    author.run("revert", "-k", "-c", str(change), *depot_files)
    for relative in changed_files:
        _write_workspace(workspace / DEV / "assets" / relative, correct[relative])
    set_mode("native")
    rejected = _compare_workspace_reject(author, change, workspace)
    rejected["shelf"] = shelf

    author.run("edit", "-c", str(change), *depot_files)
    correction = _command(author.run("shelve", "-f", "-c", str(change)))
    author.run("revert", "-k", "-c", str(change), *depot_files)
    errors = {}
    for mode in ("error", "timeout"):
        set_mode(mode)
        blocked = _submit(author, change, expect=False, shelved=True)
        if blocked["trigger"]["validation"]["failure"]["code"] != f"checker_{mode}":
            raise RuntimeError(f"{mode} did not block the pending submission")
        errors[mode] = blocked
    set_mode("native")
    corrected = _submit(author, change, shelved=True)
    corrected["shelf_correction"] = correction
    author.run("sync", "-f", f"//demo/{DEV}/assets/...")
    expected = {path: digest_bytes(data) for path, data in correct.items()}
    if _submitted_inventory(author, DEV) != expected:
        raise RuntimeError("submitted development bytes differ from validator input")

    integration = _command(author.run("integrate", f"//demo/{DEV}/...", f"//demo/{MAIN}/..."))
    note = f"//demo/{MAIN}/{NOTE}"
    conflict = _command(author.run("resolve", "-am", note, check=False))
    if not re.search(r"conflict|skipped", conflict["output"], re.IGNORECASE):
        raise RuntimeError(f"automatic resolve did not report the intentional conflict: {conflict}")
    resolution = _command(author.run("resolve", "-af", note))
    conflict_bytes = (workspace / MAIN / NOTE).read_bytes()
    if not all(marker in conflict_bytes for marker in (b">>>> ORIGINAL", b"==== THEIRS", b"==== YOURS")):
        raise RuntimeError("P4 did not materialize the three-way conflict")
    author.run("edit", note)
    merged_text = b"finish=muted green enclosure with safety stripe\n"
    _write_workspace(workspace / MAIN / NOTE, merged_text)
    author.run("resolve", "-am", f"//demo/{MAIN}/assets/...", check=False)
    set_mode("native")
    merged = _submit(author)
    merge_history = _command(author.run("integrated", note))
    if "//demo/development/" not in merge_history["output"]:
        raise RuntimeError("P4 integration history did not record the resolved text source")
    direct = _command(author.run("integrate", f"//demo/{MAIN}/...", f"//demo/{RELEASE}/..."))
    set_mode("native")
    promoted = _submit(author)
    released = _submitted_inventory(author, RELEASE)
    if released != expected or author.file(f"//demo/{RELEASE}/{NOTE}") != merged_text:
        raise RuntimeError("released note or bytes did not match the accepted merge")
    closure = _historical_dependency(author, workspace, set_mode, correct, dependency)
    return {"schema": 1, "kind": "p4-lifecycle-replay", "status": "PASS", "tools": PINS,
            "attribution": "Two synthetic command-line clients in a disposable loopback-only depot",
            "branches": [MAIN, DEV, RELEASE], "initial": initial, "lock": lock, "branched": branched,
            "submit_rejected": rejected, "checker_failures": errors, "submit_corrected": corrected,
            "integration": integration, "merge_conflict": conflict, "merge_resolution": resolution,
            "merge_history": merge_history, "conflict_sha256": digest_bytes(conflict_bytes),
            "merged": merged, "promotion": direct, "promoted": promoted, "released_note_sha256": digest_bytes(merged_text),
            "released_inventory": released, "historical_dependency": closure}


def run(binaries_path: Path, output: Path, *, revision_input: Path | None = None, revision_digest: str | None = None):
    if (revision_input is None) != (revision_digest is None):
        raise ValueError("Supply the shared revision input and its lifecycle digest together")
    binaries = verified_binaries(binaries_path)
    shared_revision = (
        read_shared_revision(revision_input, revision_digest, AssetGate(ROOT, Path(blender_exe()), timeout=40))
        if revision_input is not None else None
    )
    with TemporaryDirectory(prefix="tilepipe-p4-") as temp:
        sandbox = Path(temp)
        with server(binaries, sandbox) as (author, reviewer, endpoint):
            report = _run(author, reviewer, endpoint, binaries, shared_revision)
        report["cleanup"] = {"process_exited": True, "listener_closed": True}
        # Remove machine-specific paths in recorded human-readable p4 responses.
        encoded = json.dumps(report, sort_keys=True)
        for variant in (str(sandbox), sandbox.as_posix(), str(ROOT), ROOT.as_posix(), endpoint):
            encoded = encoded.replace(json.dumps(variant)[1:-1], "<fixture>")
        report = json.loads(encoded)
    report["cleanup"]["sandbox_removed"] = not sandbox.exists()
    diagram = {
        "schema": 1,
        "nodes": [{"id": branch, "title": branch.title()} for branch in report["branches"]],
        "edges": [
            {"from": MAIN, "to": DEV, "operation": "branch", "record": "branched",
             "change": report["branched"]["submitted_change"]},
            {"from": DEV, "to": MAIN, "operation": "resolved merge", "record": "merged",
             "change": report["merged"]["submitted_change"]},
            {"from": MAIN, "to": RELEASE, "operation": "promotion", "record": "promoted",
             "change": report["promoted"]["submitted_change"]},
        ],
        "checkout_record": "lock",
        "validation_records": ["submit_rejected", "checker_failures", "submit_corrected"],
    }
    output.mkdir(parents=True, exist_ok=True)
    (output / "workflow.json").write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    (output / "diagram.json").write_text(json.dumps(diagram, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binaries", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--revision-input", type=Path, help="Use the lifecycle replay's checked corrected staged tree")
    parser.add_argument("--revision-digest", help="Expected revision digest from the lifecycle correction event")
    args = parser.parse_args()
    report = run(args.binaries, args.out, revision_input=args.revision_input, revision_digest=args.revision_digest)
    print(f'{report["status"]}: corrected and promoted P4 changelist {report["promoted"]["submitted_change"]}')
