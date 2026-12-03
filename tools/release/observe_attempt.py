"""Collect terminal trusted-run status and update the single Pages attempt path."""

import argparse
from base64 import b64decode, b64encode
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from urllib.error import HTTPError

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from tilepipe.release_archive import MIB, ReleaseError, require_digest, unpack_transport
from tilepipe.release_github import FINALIZE_WORKFLOW, REPOSITORY, GitHub, exact_sha, numeric_id, trusted_run, workflow_artifact
from tilepipe.release_state import ATTEMPT_PATH, PROJECT_BASE, newer_attempt, terminal_attempt

JOBS = {"Read trusted inputs": "intake", "Verify and seal candidate": "verify_finalize"}
_STATUS = f"contents/{ATTEMPT_PATH}"


def _attempt_ids(api, current):
    metadata = api.json(f"actions/runs/{current['id']}/artifacts?per_page=100")
    if not any(row.get("name") == "attempt-identity" for row in metadata.get("artifacts", ())):
        return None
    asset = workflow_artifact(metadata, current["id"], "attempt-identity", MIB)
    with TemporaryDirectory(prefix="attempt-receipt-") as temp:
        root = Path(temp)
        wrapper = root / "receipt.zip"
        api.download_artifact(asset, wrapper, MIB)
        unpack_transport(wrapper, root / "receipt", {"candidate-receipt.json": MIB})
        receipt = json.loads((root / "receipt/candidate-receipt.json").read_bytes())
    if (receipt.get("kind") != "checked-pages-candidate" or receipt.get("schema") != 1
            or receipt.get("source_sha") != current["source_sha"]
            or receipt.get("producer") != {"repository": REPOSITORY, "workflow": FINALIZE_WORKFLOW,
                                           "run_id": current["id"], "run_attempt": current["attempt"]}):
        return None
    return {"contentId": require_digest(receipt.get("content_id")), "releaseId": require_digest(receipt.get("release_id"))}


def collect(api, event: dict) -> dict:
    event_run = event["workflow_run"]
    run_id = numeric_id(event_run["id"])
    attempt = numeric_id(event_run["run_attempt"])
    if event.get("action") != "completed" or event["repository"]["full_name"] != REPOSITORY:
        raise ReleaseError("untrusted terminal observer event")
    trusted = api.json(f"actions/runs/{run_id}/attempts/{attempt}")
    current = trusted_run(trusted, run_id, FINALIZE_WORKFLOW, event="workflow_dispatch", success=False)
    if current["attempt"] != attempt or current["source_sha"] != event_run.get("head_sha"):
        raise ReleaseError("terminal event does not match the authenticated workflow attempt")
    jobs = api.json(f"actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")
    return terminal_attempt(trusted, jobs, JOBS, ids=_attempt_ids(api, current))


def _validate_pages(api) -> None:
    pages = api.json("pages")
    if (pages.get("build_type") != "legacy" or pages.get("source") != {"branch": "gh-pages", "path": "/"}
            or pages.get("html_url") != PROJECT_BASE):
        raise ReleaseError("repository Pages source differs from the approved branch transport")


def _prior(api):
    try:
        response = api.json(f"{_STATUS}?ref=gh-pages")
    except HTTPError as exc:
        if exc.code == 404:
            return None, None
        raise
    if response.get("type") != "file" or response.get("encoding") != "base64" or response.get("size", -1) > 64_000:
        raise ReleaseError("current attempt pointer is not bounded JSON")
    value = json.loads(b64decode(response["content"]))
    if value.get("version") != 1 or type(value.get("sequence")) is not int:
        raise ReleaseError("current attempt pointer has unknown schema")
    return value, exact_sha(response["sha"])


def _request_build(api):
    result = api.json("pages/builds", method="POST", value={})
    if result.get("status") not in ("queued", "building", "built"):
        raise ReleaseError("GitHub Pages did not accept the explicit branch build")


def publish_status(api, proposed: dict) -> str:
    """Write only the attempt pointer, then request the branch-backed Pages build."""
    _validate_pages(api)
    payload = b64encode((json.dumps(proposed, sort_keys=True) + "\n").encode()).decode("ascii")
    for _attempt in range(3):
        current, sha = _prior(api)
        decision = newer_attempt(current, proposed)
        if decision == "already-recorded":
            # Covers a previous successful branch write with an interrupted Pages request.
            _request_build(api)
            return decision
        if decision != "replace":
            return decision
        value = {"message": "Record terminal release attempt", "branch": "gh-pages", "content": payload}
        if sha is not None:
            value["sha"] = sha
        try:
            response = api.json(_STATUS, method="PUT", value=value)
        except HTTPError as exc:
            if exc.code not in (409, 422):
                raise
            changed, _sha = _prior(api)
            if changed == current:
                raise
            continue
        commit = exact_sha(response["commit"]["sha"])
        changes = api.json(f"commits/{commit}")["files"]
        if [file["filename"] for file in changes] != [ATTEMPT_PATH]:
            raise ReleaseError("status writer committed outside the single allowed path")
        _request_build(api)
        return "recorded"
    raise ReleaseError("attempt writer exhausted its compare-and-swap retries")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--event", type=Path, required=True)
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    api = GitHub(os.environ.get("GH_TOKEN", ""))
    attempt = collect(api, json.loads(args.event.read_bytes()))
    outcome = publish_status(api, attempt) if args.publish else "collected"
    print(json.dumps({"result": outcome, "attempt": attempt}, sort_keys=True))
