import json
from pathlib import Path

import pytest

from tilepipe.asset_stage import DECLARATION, digest_bytes, revision_digest, validate_staged_tree
from tilepipe.evidence import canonical_bytes

ROOT = "ent_fixture_candidate_a"
DEPENDENCY = "ent_fixture_dependency_a"
FILE = "fixture.txt"


def make_stage(path, *, pending=b"rejected pending bytes", dependency=True):
    parent = {"id": ROOT, "revision": 2, "title": "Candidate", "license": "MIT", "tags": [], "dependencies": []}
    child = {"id": DEPENDENCY, "revision": 1, "title": "Dependency", "license": "MIT", "tags": [], "dependencies": []}
    payloads = {f"{ROOT}/{FILE}": pending}
    if dependency:
        data = b"approved dependency bytes"
        payloads[f"{DEPENDENCY}/{FILE}"] = data
        parent["dependencies"].append({"id": DEPENDENCY, "revision": 1,
                                       "digest": revision_digest(child, {FILE: digest_bytes(data)})})
    manifest = {"schema": 1, "candidate": ROOT, "assets": [parent, child] if dependency else [parent],
                "files": {name: digest_bytes(data) for name, data in payloads.items()}}
    for name, data in payloads.items():
        target = path / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    save(path, manifest)
    return manifest


def save(path, manifest):
    (path / DECLARATION).write_bytes(canonical_bytes(manifest))


def gate(revision):
    data = revision.files[FILE]
    return {"status": "PASS" if data.startswith(b"approved") else "FAIL", "measured_sha256": digest_bytes(data)}


def test_workspace_bytes_cannot_replace_pending_content(tmp_path, monkeypatch):
    stage = tmp_path / "stage"
    make_stage(stage)
    workspace = tmp_path / "workspace"
    make_stage(workspace, pending=b"approved workspace bytes")
    monkeypatch.chdir(workspace)
    rejected, revisions = validate_staged_tree(stage, gate)
    accepted, _ = validate_staged_tree(Path.cwd(), gate)
    assert rejected["status"] == "FAIL" and revisions == []
    assert rejected["failure"] == {"code": "asset_gate_failure", "asset": ROOT}
    assert rejected["checks"][-1]["result"]["measured_sha256"] == digest_bytes(b"rejected pending bytes")
    assert accepted["status"] == "PASS"
    assert accepted["staged_digest"] != rejected["staged_digest"]
    assert validate_staged_tree(stage, gate)[0] == rejected


def test_snapshot_survives_concurrent_stage_edit_without_relabeling(tmp_path):
    make_stage(tmp_path)
    prior, _ = validate_staged_tree(tmp_path, gate)

    def concurrent_writer(revision):
        if revision.id == DEPENDENCY:
            (tmp_path / ROOT / FILE).write_bytes(b"approved replacement bytes")
        return gate(revision)

    after, _ = validate_staged_tree(tmp_path, concurrent_writer)
    assert after == prior
    changed, _ = validate_staged_tree(tmp_path, gate)
    assert changed["status"] == "FAIL"
    assert changed["staged_digest"] != prior["staged_digest"]
    assert changed["failure"]["code"] == "invalid_staged_tree"


@pytest.mark.parametrize("mutation", ["digest", "missing", "extra", "cycle", "no-license", "wrong-revision",
                                      "unreachable", "duplicate-asset", "hard-link", "duplicate-key"])
def test_malformed_stage_fails_before_checker(tmp_path, mutation):
    manifest = make_stage(tmp_path, pending=b"approved pending bytes")
    match mutation:
        case "digest":
            (tmp_path / ROOT / FILE).write_bytes(b"different")
        case "missing":
            (tmp_path / DEPENDENCY / FILE).unlink()
        case "extra":
            (tmp_path / "client.toml").write_text("not declared", encoding="utf-8")
        case "cycle":
            manifest["assets"][1]["dependencies"] = [{"id": ROOT, "revision": 2, "digest": "a" * 64}]
        case "no-license":
            manifest["assets"][0]["license"] = ""
        case "wrong-revision":
            manifest["assets"][0]["dependencies"][0]["revision"] += 1
        case "unreachable":
            manifest["assets"][0]["dependencies"].clear()
        case "duplicate-asset":
            manifest["assets"].append(manifest["assets"][0])
        case "hard-link":
            (tmp_path / "external-copy.txt").hardlink_to(tmp_path / ROOT / FILE)
    save(tmp_path, manifest)
    if mutation == "duplicate-key":
        original = json.dumps(manifest).encode()
        (tmp_path / DECLARATION).write_bytes(b'{"schema":1,' + original[1:])

    result, revisions = validate_staged_tree(tmp_path, gate)
    assert result["status"] == "FAIL"
    assert result["failure"]["code"] == "invalid_staged_tree"
    assert not result["checks"] and not revisions


@pytest.mark.parametrize(("answer", "code"), [
    (TimeoutError(), "checker_timeout"),
    (RuntimeError("private local path"), "checker_error"),
    ({}, "checker_error"),
    ({"status": "SKIP"}, "checker_error"),
])
def test_checker_must_return_measured_pass_or_fail(tmp_path, answer, code):
    make_stage(tmp_path, pending=b"approved pending bytes")

    def faulty_checker(_revision):
        if isinstance(answer, Exception):
            raise answer
        return answer

    result, revisions = validate_staged_tree(tmp_path, faulty_checker)
    assert result["status"] == "FAIL"
    assert result["staged_digest"]
    assert result["failure"]["code"] == code
    assert "private local path" not in json.dumps(result)
    assert not revisions
