"""Admit actual workflow projections and reject rehashed false claims."""

import shutil

import pytest

from tilepipe.evidence import build_observation, canonical_bytes, parse_json
from tilepipe.public_asset_evidence import HERO, INPUT_DIRECTORY, publish_asset_evidence
from tilepipe.release_archive import ReleaseError, digest_file
from tilepipe.release_operations import NATIVE, REVISIONS, WORKFLOWS, check_operations
from test_public_asset_evidence import ROOT, catalog  # noqa: F401

CONTENT = "a" * 64
COMMIT = "b" * 40
HISTORICAL = ROOT / "tests/fixtures/release_operations"
CONTEXT = ("aoi", "profile", "workload_id", "workload_hash", "checker_hash", "environment", "measurement_scope")


def read(path):
    return parse_json(path.read_bytes())


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(canonical_bytes(value))


def install_historical_revisions(candidate):
    """Supply the exact pre-rollback asset inputs from the archived calibrated-scale release."""
    rows = read(HISTORICAL / "revision-rows.json")["assets"]
    ledger = read(ROOT / INPUT_DIRECTORY / "recorded-catalog.json")["revisions"]
    for row in rows:
        receipt = ledger[f"{row['id']}/{row['revision']}"]
        descriptor = row["descriptor"]
        assert row["digest"] == receipt["digest"]
        assert descriptor["sha256"] == receipt["descriptor_sha256"]
        assert row["validation"]["id"] == receipt["validation_id"]
        assert row["validation"]["checker_sha256"] == receipt["checker_sha256"]
        assert row["demonstration"]["dependencies"] == receipt["demonstration_dependencies"]
        asset = read(HISTORICAL / descriptor["file"])
        assert asset["source_blend_sha256"] == receipt["source_sha256"]
        for ref in [descriptor, *row.get("lods", [])]:
            source = HISTORICAL / ref["file"]
            assert digest_file(source) == ref["sha256"]
            shutil.copyfile(source, candidate / "data/entities" / ref["file"])
        if lods := row.get("lods"):
            assert [lod["sha256"] for lod in lods] == [lod["sha256"] for lod in asset["lods"]]
    index = read(candidate / REVISIONS)
    pinned = {row["id"]: row for row in rows}
    index["assets"] = [pinned.get(row["id"], row) if row["current"] else row for row in index["assets"]]
    write(candidate / REVISIONS, index)


@pytest.fixture
def operation_proof(catalog):  # noqa: F811
    return build_operation_proof(catalog, historical=True)


def build_operation_proof(catalog, *, historical):
    publish_asset_evidence(ROOT, catalog)
    if historical:
        install_historical_revisions(catalog)
    workflows = read(catalog / WORKFLOWS)
    pins = read(ROOT / "tools/p4_demo/pins.json")
    vector = read(ROOT / "tests/fixtures/evidence/v1/contract.json")["observations"][0]["record"]
    observations, plan = {}, {}
    for role, group, checker in (
        ("w07-lifecycle", "revisionHistory", read(catalog / "data/asset-evidence/revision-3.json")["checker_sha256"]),
        ("w08-p4", "perforceWorkflow", read(catalog / "data/asset-evidence/perforce-release.json")["result"]["checker_sha256"]),
    ):
        path, kind, command = NATIVE[role]
        native = {"schema": 1, "kind": kind, "content_id": CONTENT, "source_sha": COMMIT,
                  "command": ["python", command], "exit_code": 0, "native_checker_sha256": checker,
                  "source_record_sha256": "c" * 64, "workflows_sha256": digest_file(catalog / WORKFLOWS),
                  "records": {row["artifact"]: row["digest"] for row in workflows[group]}}
        if role == "w07-lifecycle":
            native["asset_revisions_sha256"] = digest_file(catalog / REVISIONS)
        else:
            native["tools"] = pins
        write(catalog / path, native)
        record = {**vector, "kind": "deterministic_check", "content_id": CONTENT, "source_commit": COMMIT,
                  "artifacts": [{"path": path, "sha256": digest_file(catalog / path)}], "raw_samples": []}
        observations[role] = build_observation(record)
        plan[role] = {"kind": "deterministic_check", "required_artifacts": [path], "native_checker_sha256": checker,
                      "context": {key: record[key] for key in CONTEXT}}
    return catalog, observations, plan, pins


def check(values):
    path, observations, plan, pins = values
    return check_operations(path, observations, plan, content_id=CONTENT, source_sha=COMMIT, pins=pins)


def resign(path, observation, role):
    name = NATIVE[role][0]
    return build_observation({**observation["record"], "artifacts": [{"path": name, "sha256": digest_file(path / name)}]})


def test_actual_projected_operation_inventories_bind_release_bytes(operation_proof):
    result = check(operation_proof)
    revision, p4 = result["results"].values()
    assert revision == {"events": [7, 8, 9, 10, 11], "prior_revision": 16,
                        "changed_revision": 17, "dependents": 2}
    assert p4 == {"changes": [2, 5, 6, 7, 10], "rejected_pending_change": 5, "released_files": 19}


def test_historical_receipts_reject_current_asset_revisions(catalog):
    proof = build_operation_proof(catalog, historical=False)
    current = next(row for row in read(catalog / REVISIONS)["assets"] if row["id"] == HERO and row["current"])
    assert current["revision"] > 17
    with pytest.raises(ReleaseError, match="rollback did not restore the prior published revision"):
        check(proof)


@pytest.mark.parametrize(("file", "mutate", "message"), [
    ("revision-4", lambda value: value["impact"][0].update(after="active"), "impact"),
    ("perforce-rejected", lambda value: value["result"].update(staged_portable_sha256=value["result"]["workspace_sha256"]), "shelved bytes"),
    ("perforce-pinned", lambda value: value["result"].update(head_sha256=value["result"]["pinned_sha256"]), "pinned dependency"),
])
def test_resigning_fabricated_operation_results_does_not_bypass_semantics(operation_proof, file, mutate, message):
    candidate, observations, _, _ = operation_proof
    name = f"data/asset-evidence/{file}.json"
    step = read(candidate / name)
    mutate(step)
    write(candidate / name, step)
    workflows = read(candidate / WORKFLOWS)
    for row in [*workflows["revisionHistory"], *workflows["perforceWorkflow"]]:
        if row["artifact"] == name:
            row["digest"] = digest_file(candidate / name)
    write(candidate / WORKFLOWS, workflows)
    for role, (native, _, _) in NATIVE.items():
        payload = read(candidate / native)
        payload["workflows_sha256"] = digest_file(candidate / WORKFLOWS)
        if name in payload["records"]:
            payload["records"][name] = digest_file(candidate / name)
        write(candidate / native, payload)
        observations[role] = resign(candidate, observations[role], role)
    with pytest.raises(ReleaseError, match=message):
        check(operation_proof)


def test_unavailable_stale_checker_and_wrong_server_pins_fail(operation_proof):
    path, observations, plan, pins = operation_proof
    with pytest.raises(ReleaseError, match="unavailable"):
        check((path, {"w07-lifecycle": observations["w07-lifecycle"]}, plan, pins))
    with pytest.raises(ReleaseError, match="pinned tool identities"):
        check((path, observations, plan, {**pins, "release": "2025.1"}))
    plan["w07-lifecycle"]["native_checker_sha256"] = "d" * 64
    with pytest.raises(ReleaseError, match="binding differs"):
        check(operation_proof)


def test_dependent_identity_remains_bound_after_both_steps_are_rehashed(operation_proof):
    candidate, observations, _, _ = operation_proof
    workflow = read(candidate / WORKFLOWS)
    for row in workflow["revisionHistory"][-2:]:
        path = candidate / row["artifact"]
        step = read(path)
        step["impact"][0]["export_sha256"] = "e" * 64
        write(path, step)
        row["digest"] = digest_file(path)
    write(candidate / WORKFLOWS, workflow)
    for role, (name, _, _) in NATIVE.items():
        path = candidate / name
        native = read(path)
        native["workflows_sha256"] = digest_file(candidate / WORKFLOWS)
        for row in workflow["revisionHistory"][-2:]:
            if row["artifact"] in native["records"]:
                native["records"][row["artifact"]] = row["digest"]
        write(path, native)
        observations[role] = resign(candidate, observations[role], role)
    with pytest.raises(ReleaseError, match="different export or validation identity"):
        check(operation_proof)
