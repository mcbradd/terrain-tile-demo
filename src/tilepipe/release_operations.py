"""Check the actual asset revision and isolated server operations on the candidate."""

from pathlib import Path
from tempfile import TemporaryDirectory

from tilepipe.evidence import canonical_bytes
from tilepipe.public_asset_evidence import HERO, prepare_public_inputs
from tilepipe.release_archive import digest_file, require_digest, safe_path
from tilepipe.release_gate_evidence import artifact, document, native_record, require, source_is_valid

WORKFLOWS = "data/workflows.json"
REVISIONS = "data/entities/revisions.json"
NATIVE = {
    "w07-lifecycle": ("evidence/native/lifecycle.json", "candidate-asset-lifecycle", "tools/asset_demo/run.py"),
    "w08-p4": ("evidence/native/p4.json", "candidate-p4-workflow", "tools/p4_demo/run.py"),
}
_REVISION_PATHS = [f"revision-{n}" for n in range(1, 6)]
_P4_PATHS = ["perforce-" + step for step in ("checkout", "branch", "rejected", "checker", "corrected", "merge", "release", "pinned")]


def _reference(row, asset=None):
    require(isinstance(row, dict) and type(row.get("revision")) is int and row["revision"] > 0
            and isinstance(row.get("id"), str) and (asset is None or row["id"] == asset),
            "operation references an invalid asset revision")
    return row["id"], row["revision"], require_digest(row.get("digest"))


def _read_steps(candidate, workflows, *, family, names, kind):
    rows = workflows[family]
    paths = [f"data/asset-evidence/{name}.json" for name in names]
    require([row.get("artifact") for row in rows] == paths, "projected workflow step inventory is incomplete or reordered")
    steps = [document(candidate, path, require_digest(row.get("digest"))) for path, row in zip(paths, rows, strict=True)]
    require(all(step.get("schema") == 1 and step.get("kind") == kind for step in steps), "unknown projected workflow step")
    return steps, {path: row["digest"] for path, row in zip(paths, rows, strict=True)}


def _asset_rows(candidate):
    catalog = document(candidate, REVISIONS)
    require(catalog.get("schema") == 1 and catalog.get("kind") == "asset-revisions", "current asset revision index is unavailable")
    rows = {_reference(row): row for row in catalog["assets"]}
    require(len(rows) == len(catalog["assets"]), "duplicate candidates in the asset revision index")
    return rows


def _bound_revision(candidate, row, checker, proof):
    descriptor = row["descriptor"]
    name = "data/entities/" + descriptor["file"]
    actual = document(candidate, name, descriptor["sha256"])
    require(actual["id"] == row["id"] and actual["revision"] == row["revision"]
            and row["validation"]["id"] == proof and row["validation"]["checker_sha256"] == checker,
            "lifecycle result does not match its immutable public asset revision and validation")
    for lod in row["lods"]:
        artifact(candidate, "data/entities/" + lod["file"], lod["sha256"])
    return actual


def _dependency_closure(rows, prior):
    children = {}
    for revision, row in rows.items():
        if row["current"] is True:
            for parent in row.get("demonstration", {}).get("dependencies", ()):
                children.setdefault(_reference(parent), set()).add(revision)
    found, pending = set(), set(children.get(prior, ()))
    while pending:
        child = pending.pop()
        found.add(child)
        pending.update(children.get(child, set()) - found)
    require(prior not in found, "demonstration asset dependency graph contains a cycle through the active revision")
    return found


def _lifecycle(candidate, steps, checker):
    rejected, blocked, corrected, promoted, restored = steps
    expected = [("register", "FAIL"), ("promote", "FAIL"), ("register", "PASS"), ("promote", "PASS"), ("rollback", "PASS")]
    require([(step["action"], step["status"]) for step in steps] == expected
            and all(step["asset"] == HERO and step["checker_sha256"] == checker for step in steps),
            "lifecycle did not complete the expected reject, correction, promotion and rollback")
    events = [step["event"] for step in steps]
    require(all(type(event) is int and event > 0 for event in events) and events == sorted(set(events)),
            "lifecycle events are not distinct and ordered")
    bad, fixed, prior = (_reference(rejected["candidate"], HERO), _reference(corrected["revision"], HERO),
                         _reference(restored["revision"], HERO))
    require(rejected["gate"] == "asset_gate_failure" and require_digest(rejected["staged_digest"])
            and bad[:2] == fixed[:2] and bad[2] != fixed[2] and prior[1] < fixed[1]
            and _reference(promoted["revision"], HERO) == fixed and corrected["validation_id"] == promoted["validation_id"],
            "lifecycle rejection was not repaired as the same requested revision")
    rows = _asset_rows(candidate)
    require(prior in rows and fixed in rows and rows[prior]["current"] is True and rows[fixed]["current"] is False,
            "rollback did not restore the prior published revision")
    before = _bound_revision(candidate, rows[prior], checker, require_digest(restored["validation_id"]))
    after = _bound_revision(candidate, rows[fixed], checker, require_digest(corrected["validation_id"]))
    diff = corrected["diff"]
    require(diff["source_before"] == before["source_blend_sha256"] and diff["source_after"] == after["source_blend_sha256"]
            and diff["base_color_before"] == before["material"]["maps"]["base_color"]["sha256"]
            and diff["base_color_after"] == after["material"]["maps"]["base_color"]["sha256"]
            and diff["base_color_before"] != diff["base_color_after"]
            and diff["triangle_delta"] == [second["tris"] - first["tris"] for first, second in zip(before["lods"], after["lods"], strict=True)],
            "lifecycle geometry/material diff does not match its checked revision bytes")
    impacts = [[(_reference(row["revision"]), row["before"], row["after"],
                 require_digest(row["export_sha256"]), require_digest(row["validation_id"])) for row in step["impact"]]
               for step in (promoted, restored)]
    require(len(impacts[0]) >= 2 and len({row[0] for row in impacts[0]}) == len(impacts[0])
            and all(row[1:3] == ("active", "broken") for row in impacts[0])
            and impacts[1] == [(ref, after, before, export, proof) for ref, before, after, export, proof in impacts[0]],
            "lifecycle impact does not show the same dependents invalidated and restored")
    require({row[0] for row in impacts[0]} == _dependency_closure(rows, prior),
            "lifecycle impact does not cover the actual direct and transitive dependency graph")
    for dependent, _, _, export, proof in impacts[0]:
        asset_row = rows[dependent]
        descriptor = asset_row["descriptor"]
        require(descriptor["sha256"] == export and asset_row["validation"]["id"] == proof,
                "dependent impact refers to a different export or validation identity")
        artifact(candidate, "data/entities/" + descriptor["file"], export)
    return {"events": events, "prior_revision": prior[1], "changed_revision": fixed[1], "dependents": len(impacts[0])}


def _perforce(workflows, steps, checker):
    require(all(step["clients"] == ["demo_author", "demo_reviewer"] for step in steps),
            "Perforce proof lacks intended fixture client attribution")
    checkout, branch, rejected, errors, fixed, merge, release, pinned = (step["result"] for step in steps)
    require(checkout == {"file_type": "binary+l", "initial_owner": "demo_author", "owner_after_release": "demo_reviewer"},
            "Perforce evidence lacks exclusive checkout by two distinct clients")
    accepted = (branch, fixed, merge, release, pinned)
    changes = [step.get("submitted_change") for step in accepted]
    require(all(type(change) is int and change > 0 for change in changes) and changes == sorted(set(changes)),
            "Perforce accepted operations lack distinct ordered server changelists")
    for step in accepted:
        require(step["exit_code"] == 0 and step["outcome"] == "PASS" and step["pending_change"] == step["submitted_change"]
                and step["checker_sha256"] == checker and require_digest(step["staged_digest"]),
                "Perforce server acceptance is missing its exact current staged check")
        _reference(step["candidate"], HERO)
    require(rejected["pending_change"] == fixed["submitted_change"] and rejected["exit_code"] != 0
            and rejected["outcome"] == "FAIL" and rejected["failure"] == "asset_gate_failure"
            and rejected["checker_sha256"] == checker and require_digest(rejected["staged_digest"]) != fixed["staged_digest"]
            and require_digest(rejected["workspace_sha256"]) != require_digest(rejected["staged_portable_sha256"])
            and _reference(rejected["candidate"], HERO)[:2] == _reference(fixed["candidate"], HERO)[:2]
            and rejected["candidate"]["digest"] != fixed["candidate"]["digest"],
            "Perforce rejection did not validate different shelved bytes before correcting the same change")
    for mode in ("error", "timeout"):
        result = errors[mode]
        require(result["exit_code"] != 0 and result["outcome"] == "FAIL" and result["failure"] == "checker_" + mode
                and result["pending_change"] == fixed["submitted_change"], "Perforce validator did not fail closed")
    require(merge["conflicting_chunks"] > 0 and require_digest(merge["conflict_sha256"])
            and release["cleanup"] == {"listener_closed": True, "process_exited": True, "sandbox_removed": True}
            and fixed["staged_digest"] == merge["staged_digest"] == release["staged_digest"] == pinned["staged_digest"]
            and fixed["candidate"] == merge["candidate"] == release["candidate"] == pinned["candidate"],
            "Perforce conflict resolution and promotion did not retain the validated byte identity")
    inventory = release["released_files"]
    require(f"{HERO}/{HERO}.blend" in inventory and all(f"{HERO}/export/{HERO}_LOD{k}.glb" in inventory for k in range(3))
            and inventory[f"{HERO}/export/{HERO}_LOD0.glb"] == rejected["workspace_sha256"]
            and require_digest(pinned["head_sha256"]) != require_digest(pinned["pinned_sha256"])
            and pinned["pinned_sha256"] in inventory.values(), "Perforce retained inventory or pinned dependency bytes differ")
    for path, digest in inventory.items():
        safe_path(path)
        require_digest(digest)
    diagram = workflows["perforceDiagram"]
    require([row["id"] for row in diagram["nodes"]] == ["main", "development", "release"]
            and [(row["from"], row["to"], row["record"], row["change"]) for row in diagram["edges"]]
            == [("main", "development", "perforce-branch", changes[0]),
                ("development", "main", "perforce-merge", changes[2]), ("main", "release", "perforce-release", changes[3])],
            "Perforce branch diagram differs from actual approved server operations")
    return {"changes": changes, "rejected_pending_change": rejected["pending_change"], "released_files": len(inventory)}


def check_operations(candidate, observations, trusted_plan, *, content_id, source_sha, pins):
    """Verify exact frozen projections and native attachments validated against trusted tool pins."""
    workflows = document(candidate, WORKFLOWS)
    require(workflows.get("schema") == 1, "unknown public workflow projection")
    summaries = {}
    for role, family, names, step_kind, run in (
        ("w07-lifecycle", "revisionHistory", _REVISION_PATHS, "recorded-asset-lifecycle-step", _lifecycle),
        ("w08-p4", "perforceWorkflow", _P4_PATHS, "recorded-perforce-step", _perforce),
    ):
        path, kind, command = NATIVE[role]
        receipt, _ = native_record(candidate, observations, trusted_plan, role, path, kind,
                                   content_id=content_id, source_sha=source_sha)
        steps, assets = _read_steps(candidate, workflows, family=family, names=names, kind=step_kind)
        checker = require_digest(trusted_plan[role].get("native_checker_sha256"), "trusted native checker SHA-256")
        require(receipt.get("command") == ["python", command] and type(receipt.get("exit_code")) is int
                and receipt["exit_code"] == 0 and receipt.get("native_checker_sha256") == checker
                and receipt.get("workflows_sha256") == digest_file(artifact(candidate, WORKFLOWS))
                and receipt.get("records") == assets and require_digest(receipt.get("source_record_sha256")),
                f"{role} native command or evidence digest binding differs")
        if role == "w07-lifecycle":
            require(receipt.get("asset_revisions_sha256") == digest_file(artifact(candidate, REVISIONS)),
                    "lifecycle receipt does not bind the published asset revisions")
            summaries[role] = run(candidate, steps, checker)
        else:
            require(receipt.get("tools") == pins, "Perforce actual pinned tool identities differ")
            summaries[role] = run(workflows, steps, checker)
    return {"kind": "candidate-operations-admission", "content_id": content_id, "source_sha": source_sha,
            "status": "pass", "results": summaries, "scope": "W07 revision lifecycle and W08 isolated server execution"}


def prepare_operation_evidence(candidate: Path, destination: Path, lifecycle: Path, p4: Path, *, content_id, source_sha):
    """Project safe native evidence from the actual private replay artifacts, without exposing their raw bytes."""
    require_digest(content_id)
    require(source_is_valid(source_sha), "native operations require an authenticated frozen source commit")
    require(not destination.resolve().is_relative_to(candidate.resolve()), "native operation evidence must remain outside candidate")
    with TemporaryDirectory(prefix="candidate-operations-") as directory:
        projected = Path(directory)
        prepare_public_inputs(lifecycle, p4, projected)
        workflow_sha = digest_file(projected / "workflows.json")
        public = document(candidate, WORKFLOWS, workflow_sha)
        definitions = [
            ("w07-lifecycle", "revisionHistory", lifecycle, "revision-3.json"),
            ("w08-p4", "perforceWorkflow", p4, "perforce-release.json"),
        ]
        records = {}
        for role, section, original, checker_path in definitions:
            path, kind, command = NATIVE[role]
            steps = {row["artifact"]: row["digest"] for row in public[section]}
            for name, digest in steps.items():
                artifact(candidate, name, digest)
                require(digest_file(projected / "artifacts" / Path(name).name) == digest, "private and public workflow projections differ")
            checker = document(projected, "artifacts/" + checker_path)
            payload = {"schema": 1, "kind": kind, "content_id": content_id, "source_sha": source_sha,
                       "command": ["python", command], "exit_code": 0, "source_record_sha256": digest_file(original),
                       "workflows_sha256": workflow_sha, "records": steps}
            if role == "w07-lifecycle":
                payload.update(native_checker_sha256=checker["checker_sha256"],
                               asset_revisions_sha256=digest_file(artifact(candidate, REVISIONS)))
            else:
                payload.update(native_checker_sha256=checker["result"]["checker_sha256"],
                               tools=document(original.parent, original.name)["tools"])
            records[path] = payload
    for name, payload in records.items():
        path = destination.joinpath(*safe_path(name))
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as stream:
            stream.write(canonical_bytes(payload))
    return records
