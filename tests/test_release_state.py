"""Deployment and status fixtures exercise retries, concurrency and failed live checks."""

import importlib.util
from pathlib import Path
from urllib.error import HTTPError

import pytest

from tilepipe.release_archive import ReleaseError
from tilepipe.release_state import (
    PROJECT_BASE, begin_pending, begin_restore, deployment_state, newer_attempt, record_branch_commit,
    terminal_attempt, token, verify_live,
)

A, B, C = "a" * 64, "b" * 64, "c" * 64
COMMIT = "a" * 40
BRANCH = "b" * 40
FILES = {"index.html": "d" * 64, "unity/Build/web.wasm": "e" * 64}
JOB_ORDER = {"Intake": "intake", "Finalize": "finalize"}


def identity(release_id):
    return {"contentId": A, "releaseId": release_id, "sourceCommit": COMMIT, "candidateSha256": release_id}


def smoke(id, *, digest=None, branch=BRANCH):
    return {**identity(id), "observedCommit": branch, "deploymentStatus": "built", "status": "pass",
            "baseUrl": PROJECT_BASE, "checkedFiles": FILES if digest is None else {"index.html": digest},
            "observedAt": "2026-12-03T10:00:00Z"}


def expose(state, release, attempt):
    previous = token(state)
    outcome, stage = begin_pending(state, previous, identity(release), attempt)
    assert outcome == "pending"
    assert begin_pending(stage, previous, identity(release), attempt) == ("already-pending", stage)
    bound, stage = record_branch_commit(stage, token(stage), BRANCH)
    assert bound == "bound"
    return stage


def test_pending_and_rollback_require_actual_matching_live_bytes():
    pending = expose(deployment_state(), A, 10)
    assert begin_restore(pending, token(pending)) == ("no-verified-predecessor", pending)
    assert pending["verified"] is None
    assert verify_live(pending, token(pending), smoke(A, digest="0" * 64), FILES) == ("live-check-failed", pending)
    assert verify_live(pending, token(pending), smoke(A, branch="c" * 40), FILES) == ("live-check-failed", pending)
    outcome, state = verify_live(pending, token(pending), smoke(A), FILES)
    assert outcome == "verified"
    pending = expose(state, B, 20)
    assert pending["verified"]["releaseId"] == A
    failure_token = token(pending)
    restoring, stage = begin_restore(pending, failure_token)
    assert restoring == "restoring" and stage["active"]["releaseId"] == A
    assert begin_restore(stage, failure_token) == ("already-restoring", stage)
    assert verify_live(stage, token(stage), smoke(A), FILES)[0] == "live-check-failed"
    _, stage = record_branch_commit(stage, token(stage), BRANCH)
    restored, value = verify_live(stage, token(stage), smoke(A), FILES)
    assert restored == "restored" and value["verified"]["candidateSha256"] == A
    assert verify_live(value, token(value), smoke(A), FILES) == ("already-verified", value)


def test_late_failed_b_cannot_overwrite_newer_verified_c():
    a = expose(deployment_state(), A, 10)
    _, state = verify_live(a, token(a), smoke(A), FILES)
    b = expose(state, B, 20)
    c = expose(b, C, 30)
    _, current = verify_live(c, token(c), smoke(C), FILES)
    assert begin_restore(current, token(b)) == ("stale", current)
    assert verify_live(current, token(b), smoke(B), FILES) == ("stale", current)
    assert record_branch_commit(current, token(b), BRANCH) == ("stale", current)
    assert begin_pending(current, token(current), identity(B), 20) == ("stale", current)
    assert current["verified"]["releaseId"] == C and current["previousVerified"]["releaseId"] == A


@pytest.mark.parametrize(("conclusion", "outcome"), [
    ("failure", "failed"), ("cancelled", "canceled"), ("skipped", "skipped"),
    ("timed_out", "infrastructure_error"), ("success", "succeeded"),
])
def test_terminal_attempt_projects_only_required_scoped_metadata(conclusion, outcome):
    run = {"id": 42, "status": "completed", "conclusion": conclusion, "run_attempt": 1, "run_number": 4,
           "head_sha": COMMIT, "updated_at": "2026-12-03T12:00:00Z", "noise": "<img...>"}
    rows = [{"name": name, "status": "completed", "run_id": 42, "conclusion": conclusion,
             "log": "private system path"} for name in JOB_ORDER]
    result = terminal_attempt(run, {"total_count": 2, "jobs": rows}, JOB_ORDER)
    assert result["outcome"] == outcome and {step["outcome"] for step in result["stages"]} == {outcome}
    assert result["runUrl"].endswith("/42") and result["sequence"] == 4 * 1024 + 1
    assert "private system path" not in str(result) and "<img" not in str(result)
    assert newer_attempt(result, result) == "already-recorded"
    assert newer_attempt(result, {**result, "outcome": "alternate"}) == "conflict"
    assert newer_attempt(result, {**result, "sequence": 1}) == "stale"
    assert newer_attempt(result, {**result, "sequence": result["sequence"] + 1}) == "replace"
    with pytest.raises(ReleaseError):
        terminal_attempt({**run, "status": "in_progress"}, {"total_count": 2, "jobs": rows}, JOB_ORDER)


def test_canceled_workflow_observer_handles_jobs_that_never_started():
    run = {"id": 42, "status": "completed", "conclusion": "cancelled", "run_attempt": 1, "run_number": 4,
           "head_sha": COMMIT, "updated_at": "2026-12-03T12:00:00Z"}
    result = terminal_attempt(run, {"total_count": 0, "jobs": []}, JOB_ORDER)
    assert [step["outcome"] for step in result["stages"]] == ["canceled", "canceled"]


def _observer():
    file = Path(__file__).resolve().parents[1] / "tools/release/observe_attempt.py"
    spec = importlib.util.spec_from_file_location("attempt_fixture", file)
    agent = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(agent)
    return agent


def test_status_writer_only_writes_status_and_explicitly_builds_pages(tmp_path):
    import base64
    import json

    observer = _observer()

    class API:
        calls = []
        pointer = None

        def json(self, path, *, method="GET", value=None):
            self.calls.append((path, method))
            if path == "pages":
                return {"build_type": "legacy", "source": {"branch": "gh-pages", "path": "/"}, "html_url": PROJECT_BASE}
            if path.endswith("?ref=gh-pages"):
                if self.pointer is None:
                    raise HTTPError("https://api.github.com", 404, "", {}, None)
                return {"type": "file", "size": len(self.pointer), "encoding": "base64",
                        "content": self.pointer, "sha": BRANCH}
            if path == "contents/status/attempt.json":
                assert value["branch"] == "gh-pages"
                self.pointer = value["content"]
                return {"commit": {"sha": COMMIT}}
            if path.startswith("commits/"):
                return {"files": [{"filename": "status/attempt.json"}]}
            if path == "pages/builds":
                return {"status": "queued"}
            raise AssertionError(path)

    api = API()
    latest = {"version": 1, "sequence": 700, "outcome": "failed"}
    assert observer.publish_status(api, latest) == "recorded"
    assert json.loads(base64.b64decode(api.pointer)) == latest
    assert observer.publish_status(api, {"version": 1, "sequence": 600}) == "stale"
    assert observer.publish_status(api, latest) == "already-recorded"
    assert api.calls.count(("contents/status/attempt.json", "PUT")) == 1
    assert api.calls.count(("pages/builds", "POST")) == 2
