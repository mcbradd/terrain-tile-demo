"""Monotonic release attempts and compare-and-swap deployment transitions."""

from datetime import datetime
import re

from tilepipe.release_archive import ReleaseError, require_digest
from tilepipe.release_github import REPOSITORY, exact_sha, numeric_id

PROJECT_BASE = "https://mcbradd.github.io/terrain-tile-demo/"
ATTEMPT_PATH = "status/attempt.json"
DEPLOYED_PATH = "status/deployed.json"
VERIFIED_PATH = "status/verified-release.json"
APP_POINTERS = {ATTEMPT_PATH, DEPLOYED_PATH, VERIFIED_PATH}
CONCLUSIONS = {
    "success": "succeeded", "failure": "failed", "cancelled": "canceled",
    "skipped": "skipped", "neutral": "skipped", "timed_out": "infrastructure_error",
    "action_required": "infrastructure_error", "startup_failure": "infrastructure_error",
    "stale": "infrastructure_error",
}


def _timestamp(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z", value):
        raise ReleaseError("status timestamp must be a public UTC timestamp")
    try:
        datetime.fromisoformat(value)
    except ValueError as exc:
        raise ReleaseError("invalid status timestamp") from exc
    return value


def terminal_attempt(run: dict, jobs: dict, expected_jobs: dict[str, str], *, ids=None) -> dict:
    """Project only approved terminal job outcomes from authenticated API metadata."""
    if run.get("status") != "completed" or run.get("conclusion") not in CONCLUSIONS:
        raise ReleaseError("the run does not have a recognized terminal result")
    run_id = numeric_id(run["id"])
    attempt = numeric_id(run["run_attempt"])
    sequence = numeric_id(run["run_number"]) * 1024 + attempt
    if attempt >= 1024 or sequence >= 1 << 53:
        raise ReleaseError("attempt sequence is out of range")
    stage_rows = jobs.get("jobs")
    if not isinstance(stage_rows, list) or len(stage_rows) != jobs.get("total_count"):
        raise ReleaseError("could not enumerate the required terminal jobs")
    conclusions = {}
    for job in stage_rows:
        name = expected_jobs.get(job.get("name"))
        if name is None:
            continue
        if name in conclusions or job.get("status") != "completed" or job.get("run_id") != run_id:
            raise ReleaseError("job outcome is ambiguous or nonterminal")
        conclusions[name] = CONCLUSIONS.get(job.get("conclusion"), "infrastructure_error")
    default = "canceled" if run["conclusion"] == "cancelled" else "infrastructure_error"
    stages = [{"name": name, "outcome": conclusions.get(name, default)} for name in expected_jobs.values()]
    outcome = CONCLUSIONS[run["conclusion"]]
    if outcome == "succeeded" and any(row["outcome"] != "succeeded" for row in stages):
        outcome = "failed" if any(row["outcome"] == "failed" for row in stages) else "infrastructure_error"
    identity = ids or {}
    for key in ("contentId", "releaseId"):
        if identity.get(key) is not None:
            require_digest(identity[key])
    return {
        "version": 1, "sequence": sequence, "sourceCommit": exact_sha(run["head_sha"]),
        "contentId": identity.get("contentId"), "releaseId": identity.get("releaseId"), "outcome": outcome,
        "runUrl": f"https://github.com/{REPOSITORY}/actions/runs/{run_id}",
        "stages": stages, "capturedAt": _timestamp(run["updated_at"]),
    }


def newer_attempt(current: dict | None, proposed: dict) -> str:
    """A duplicate is idempotent. An older or contradictory sequence loses."""
    if current is None or proposed["sequence"] > current["sequence"]:
        return "replace"
    if proposed == current:
        return "already-recorded"
    return "stale" if proposed["sequence"] < current["sequence"] else "conflict"


def release_identity(value: dict) -> dict:
    return {"contentId": require_digest(value["contentId"]), "releaseId": require_digest(value["releaseId"]),
            "sourceCommit": exact_sha(value["sourceCommit"]),
            "candidateSha256": require_digest(value["candidateSha256"])}


def deployment_state() -> dict:
    return {"version": 1, "generation": 0, "active": None, "verified": None, "previousVerified": None}


def token(state: dict) -> tuple[str | None, int]:
    return (state["active"]["releaseId"] if state["active"] else None, state["generation"])


def _selected(state, expected, transition) -> bool:
    return token(state) == expected and state["active"] is not None and state["active"]["transition"] == transition


def begin_pending(state: dict, expected: tuple, candidate: dict, attempt_sequence: int) -> tuple[str, dict]:
    """Select a checked candidate. Its deployment still needs a trustworthy live result."""
    identity = release_identity(candidate)
    current = state["active"]
    if (current and current["transition"] == "pending"
            and all(current[key] == value for key, value in identity.items())
            and current["attemptSequence"] == attempt_sequence and
            expected in (token(state), tuple(current["priorToken"]))):
        return "already-pending", state
    if token(state) != expected or (current and attempt_sequence <= current["attemptSequence"]):
        return "stale", state
    if type(attempt_sequence) is not int or not 0 < attempt_sequence < (1 << 53):
        raise ReleaseError("invalid pending attempt sequence")
    selected = {**identity, "transition": "pending", "attemptSequence": attempt_sequence,
                "priorToken": list(expected), "predecessor": state["verified"], "deploymentCommit": None}
    return "pending", {**state, "generation": state["generation"] + 1, "active": selected}


def record_branch_commit(state: dict, expected: tuple, branch_commit: str) -> tuple[str, dict]:
    """Bind the actual successfully pushed branch commit for a pending or restoring slot."""
    if token(state) != expected or state["active"] is None or state["active"]["transition"] not in ("pending", "restoring"):
        return "stale", state
    branch_commit = exact_sha(branch_commit)
    active = state["active"]
    if active["deploymentCommit"] is not None:
        return ("already-bound" if active["deploymentCommit"] == branch_commit else "conflict"), state
    return "bound", {**state, "active": {**active, "deploymentCommit": branch_commit}}


def begin_restore(state: dict, expected: tuple) -> tuple[str, dict]:
    if (state["active"] and state["active"]["transition"] == "restoring"
            and tuple(state["active"]["failedToken"]) == expected):
        return "already-restoring", state
    if not _selected(state, expected, "pending"):
        return "stale", state
    pending = state["active"]
    prior = pending["predecessor"]
    if prior is None:
        return "no-verified-predecessor", state
    selected = {**release_identity(prior), "transition": "restoring", "attemptSequence": pending["attemptSequence"],
                "failedToken": list(expected), "deploymentCommit": None}
    return "restoring", {**state, "generation": state["generation"] + 1, "active": selected}


def verify_live(state: dict, expected: tuple, receipt: dict, required_files: dict[str, str]) -> tuple[str, dict]:
    """Record callers' observed Pages commit plus exact checked representative bytes."""
    if token(state) != expected or state["active"] is None:
        return "stale", state
    active = state["active"]
    if active["transition"] not in ("pending", "restoring", "verified"):
        return "stale", state
    identity = release_identity(active)
    if (active["deploymentCommit"] is None or receipt["observedCommit"] != active["deploymentCommit"]
            or receipt["deploymentStatus"] != "built" or receipt["baseUrl"] != PROJECT_BASE
            or receipt["status"] != "pass" or release_identity(receipt) != identity
            or not required_files or receipt["checkedFiles"] != required_files):
        return "live-check-failed", state
    for digest in required_files.values():
        require_digest(digest)
    when = _timestamp(receipt["observedAt"])
    if active["transition"] == "verified":
        return "already-verified", state
    verified = {**identity, "verifiedAt": when}
    restored = active["transition"] == "restoring"
    previous = state["previousVerified"] if restored else state["verified"]
    return ("restored" if restored else "verified"), {
        **state, "active": {**active, "transition": "verified"}, "verified": verified, "previousVerified": previous,
    }
