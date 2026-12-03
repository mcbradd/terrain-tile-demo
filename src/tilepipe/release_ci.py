"""Authenticate the latest core CI attempt for an exact trusted-main source."""
from tilepipe.release_archive import ReleaseError
from tilepipe.release_github import exact_sha, numeric_id, trusted_run

WORKFLOW = ".github/workflows/ci.yml"


def verify_core_ci(api, source_sha: str) -> dict:
    source_sha = exact_sha(source_sha)
    listing = api.json(f"actions/workflows/ci.yml/runs?head_sha={source_sha}&branch=main&event=push&per_page=100")
    runs = listing.get("workflow_runs")
    if (not isinstance(runs, list) or not runs or listing.get("total_count") != len(runs)
            or any(not isinstance(run, dict) for run in runs)):
        raise ReleaseError("Exact-source core CI run inventory is absent or incomplete")
    if any(run.get("head_sha") != source_sha for run in runs):
        raise ReleaseError("Core CI lookup returned a different source")
    newest = max(runs, key=lambda run: (numeric_id(run.get("run_number")), numeric_id(run.get("run_attempt"))))
    # Re-fetch the selected run so an in-progress rerun cannot inherit an earlier pass.
    run = api.json(f"actions/runs/{numeric_id(newest.get('id'))}")
    identity = trusted_run(run, newest["id"], WORKFLOW, event="push")
    if (identity["source_sha"] != source_sha or identity["attempt"] != newest.get("run_attempt")
            or run.get("run_number") != newest.get("run_number")):
        raise ReleaseError("Core CI changed while checking its terminal attempt")
    return {"schema": 1, "status": "pass", "workflow": WORKFLOW, **identity}
