from copy import deepcopy
import json
from pathlib import Path
import subprocess

import pytest

from tilepipe.release_archive import ReleaseError, digest_file
from tools.release.live_experience import BROWSERS, summarize_cases, verify_fit_motion, verify_shard, verify_status_rehearsal, verify_ui_timing
from tools.release.publish_checked import _run_node, LostSelection, ObservedPagesPublisher, PagesPublisher


ROOT = Path(__file__).resolve().parents[1]
VERSIONS = dict.fromkeys(BROWSERS, "158.0.0.1")
IDENTITY = {"contentId": "a"*64, "sourceCommit": "b"*40, "contentManifestSha256": "c"*64,
            "releaseId": "d"*64, "releaseManifestSha256": "e"*64, "candidateSha256": "f"*64,
            "deploymentCommit": "1"*40, "deploymentGeneration": 4, "deploymentTransition": "pending"}


@pytest.fixture(scope="module")
def matrix():
    return json.loads(subprocess.check_output(["node", "tests/experience_check.mjs", "--mode", "live", "--list"],
                                              cwd=ROOT, timeout=20))


def test_live_inventory_is_exact_and_labeled(matrix):
    assert len(matrix["cases"]) == 747
    assert len(summarize_cases(matrix)) == 177
    assert len([row for row in matrix["cases"] if row.get("scenario") == "controlled-attempt-outage"]) == 3
    without_phone = {**matrix, "cases": [row for row in matrix["cases"] if row["id"] != "W10E.3:L02:edge:320x568:touch"]}
    with pytest.raises(ReleaseError, match="incomplete"):
        summarize_cases(without_phone)


@pytest.mark.parametrize("change", ["none", "no-case", "duplicate", "wrong-generation", "wrong-content", "fixture", "timeout", "wrong-browser"])
def test_live_shard_checks_each_raw_result_and_rejects_mismatches(matrix, tmp_path, change):
    def put(name, value):
        path = tmp_path / name
        path.write_text(json.dumps(value), encoding="utf-8")
        return digest_file(path)

    shard = "W10E.3:T11:chrome"
    case = next(row for row in matrix["cases"] if row["id"] == shard)
    sha = put("expected.json", {**matrix, **IDENTITY, "browserVersions": VERSIONS})
    fetched = {name: IDENTITY[name] for name in ("contentManifestSha256", "releaseManifestSha256")}
    record = {**case, **IDENTITY, "phase": "live", "shard": shard, "attempt": 1, "status": "pass", "issues": [],
              "expectedManifestSha256": sha, "browserVersion": VERSIONS["chrome"], "fetched": fetched,
              "elapsedMs": 30, "steps": ["Exercise actual test case"]}
    changes = {"wrong-generation": {"deploymentGeneration": 5}, "wrong-content": {"contentId": "0"*64},
               "fixture": {"phase": "loopback-fixture"}, "timeout": {"elapsedMs": 120_000},
               "wrong-browser": {"browserVersion": "152.0.0.1"}}
    record.update(changes.get(change, {}))
    filename = shard.replace(":", "-")+".json"
    ref = {"id": shard, "browser": "chrome", "browserVersion": VERSIONS["chrome"], "file": filename,
           "sha256": put(filename, record)}
    fields = {key: value for key, value in IDENTITY.items() if key != "contentId"}
    put("summary.json", {**fields, "candidateContentId": IDENTITY["contentId"], "schema": 1, "phase": "live", "story": "W10E.3",
                         "shard": shard, "browserVersions": VERSIONS, "accepted": True, "expectedManifestSha256": sha,
                         "expected": 1, "recorded": 1, "missing": [], "failures": [],
                         "cases": [] if change == "no-case" else [ref, ref] if change == "duplicate" else [ref]})
    kwargs = dict(shard=shard, cases=[case], plan=matrix, versions=VERSIONS, identity=IDENTITY)
    if change == "none":
        assert len(verify_shard(tmp_path, **kwargs)["cases"]) == 1
    else:
        with pytest.raises(ReleaseError):
            verify_shard(tmp_path, **kwargs)


def test_rehearsal_requires_distinct_protected_actual_browser_observations():
    def leg(release, prior, generation, marker, *, resumed=False):
        selection = {"releaseId": release, "contentId": release, "deploymentGeneration": generation,
                     "deploymentCommit": "1"*40, "rehearsalLeg": marker, "checkedAttemptOutage": True,
                     "verifiedAt": "2026-12-01T00:00:00Z", "selectedPredecessorId": prior}
        pending = {**selection, "deploymentTransition": "pending", "verifiedReleaseId": prior}
        verified = {**selection, "deploymentTransition": "verified", "verifiedReleaseId": release}
        live = {"releaseId": release, "contentId": release, "observedCommit": "1"*40, "generation": generation,
                "browser": {"experienceMatrix": {"statusObservations": dict.fromkeys(BROWSERS, verified if resumed else pending)}}}
        final = [{"browser": browser, "record": {"result": {"S02": verified}}} for browser in BROWSERS]
        return {"live": live, "statusPointer": {"experienceStatus": {"browsers": final}}}

    a, b = "a"*64, "b"*64
    result = {"status": "rehearsed", "restored": leg(a,b,6,"restore_predecessor"),
              "redeployed": leg(b,a,7,"redeploy_candidate")}
    assert verify_status_rehearsal(result)["redeployedReleaseId"] == b
    interrupted = {**result, "restored": leg(a,b,6,"restore_predecessor",resumed=True)}
    assert verify_status_rehearsal(interrupted)["restorationObservation"] == "rechecked-already-verified"
    resumed_b_without_pending_observation = {**result, "redeployed": leg(b,a,7,"redeploy_candidate",resumed=True)}
    with pytest.raises(ReleaseError, match="actual pending"):
        verify_status_rehearsal(resumed_b_without_pending_observation)
    no_prior = deepcopy(result)
    no_prior["redeployed"]["live"]["browser"]["experienceMatrix"]["statusObservations"]["chrome"]["verifiedReleaseId"] = None
    with pytest.raises(ReleaseError, match="actual pending"):
        verify_status_rehearsal(no_prior)
    wrong_generation = {**result, "redeployed": leg(b,a,8,"redeploy_candidate")}
    with pytest.raises(ReleaseError, match="consecutive"):
        verify_status_rehearsal(wrong_generation)


def test_ui_timing_recomputes_rolling_interval_instead_of_trusting_summary():
    panel = [{"open": i%2 == 0, "semanticMs": 3, "frameMs": 22} for i in range(6)]
    readings = [{"timeMs": i*100, "text": str(i)} for i in range(11)]
    quality = [{**row,"unchanged": False} for row in readings]
    timing = {"status": "pass", "errors": [], "quality": quality, "replay": readings, "panel": panel,
              "peakFeedbackMs": 22, "peakQualityUpdates": 10, "peakReplayUpdates": 10, "peakSelectionUpdates": 0,
              "selection": [], "steady": [], "resources": [], "device": [],
              "overlay": {"cameraUnchanged": True, "quality": [], "device": [], "resources": [quality[0]]}}
    verify_ui_timing(timing)
    too_fast = [{**row, "timeMs": row["timeMs"]*.999} for row in readings]
    with pytest.raises(ReleaseError, match="10 Hz"):
        verify_ui_timing({**timing, "quality": too_fast})
    with pytest.raises(ReleaseError, match="100 ms"):
        verify_ui_timing({**timing, "panel": [{**panel[0], "frameMs": 101}, *panel[1:]]})
    overlay = {**timing["overlay"], "quality": [{"timeMs": 10, "text": "unchanged", "unchanged": True}]}
    with pytest.raises(ReleaseError, match="Resource-only"):
        verify_ui_timing({**timing, "overlay": overlay})


def test_watchdog_keeps_completed_raw_output_and_fails_hung_shard(tmp_path):
    with pytest.raises(ReleaseError, match="watchdog"):
        _run_node(["-e", "console.log('before block'); setInterval(() => {}, 250)"], tmp_path, "hung", timeout=1)
    assert (tmp_path / "hung.stdout.txt").read_text() == "before block\n"
    assert "watchdog expired" in (tmp_path / "hung.stderr.txt").read_text()


def test_observer_runs_under_base_guard_and_reentry_cannot_reuse_failed_selection(monkeypatch):
    calls = []

    def base_verify(publisher, checked, state):
        calls.append(("base-verify", state["generation"]))
        publisher.browser(checked, "pages", state["generation"])
        calls.append(("base-durable-check", state["generation"]))

    def fail(_checked, _base, state, _diagnostics):
        calls.append(("browser", state["generation"]))
        raise ReleaseError("Status changed during the browser observation")

    monkeypatch.setattr(PagesPublisher,"_verify",base_verify)
    monkeypatch.setattr("tools.release.publish_checked._browser_smoke",fail)
    publisher = ObservedPagesPublisher(None,None,retained=lambda _:None,diagnostics=None)
    with pytest.raises(ReleaseError, match="Status changed"):
        publisher._verify(None,{"generation": 4})
    assert calls == [("base-verify",4),("browser",4)]
    with pytest.raises(ReleaseError, match="outside its guarded selection"):
        publisher._observe_selection(None,"pages",4)


@pytest.mark.parametrize("base_fails", [False, True])
def test_post_verify_s02_keeps_failure_and_rechecks_selection_after_last_browser(tmp_path, monkeypatch, base_fails):
    def base_status(*_args, **_kwargs):
        if base_fails:
            raise LostSelection("Selected baseline changed")
        return {"commit": "7"*40}

    def extra(_content, _base, _directory, _case, browser, _version, _identity, _sha, _runner):
        seen.append(browser)
        return {"observed": browser}

    seen = []
    state = {"generation": 4, "active": {"releaseId": IDENTITY["releaseId"], "deploymentCommit": IDENTITY["deploymentCommit"], "transition": "verified"}}
    state_c = {"generation": 5, "active": {"releaseId": "8"*64, "deploymentCommit": "9"*40, "transition": "pending"}}
    publisher = ObservedPagesPublisher(None,None,retained=lambda _:None,diagnostics=tmp_path)
    monkeypatch.setattr(PagesPublisher,"_check_status_live",base_status)
    monkeypatch.setattr(publisher,"_latest_state",lambda:(None,None,state_c))
    monkeypatch.setattr("tools.release.publish_checked._binding",lambda *_args,**_kwargs:IDENTITY)
    monkeypatch.setattr("tools.release.publish_checked._browser_versions",lambda _:VERSIONS)
    monkeypatch.setattr("tools.release.publish_checked.observe_extra",extra)
    monkeypatch.setattr("tools.release.publish_checked.verify_extra_result",lambda *_:None)
    with pytest.raises(LostSelection):
        publisher._check_status_live(state,None)
    summary = json.loads(next(tmp_path.glob("*/summary.json")).read_bytes())
    assert summary["status"] == "stale"
    assert seen == ([] if base_fails else list(BROWSERS))
    assert summary["stage"] == ("verified-pointer-baseline" if base_fails else "verified-pointer-recheck")
    assert len(summary["browsers"]) == len(seen)


def test_fit_receipts_distinguish_native_reduced_motion_and_live_driver_limits():
    animated = {"start": [0]*8, "end": [1]*8, "durationMs": 300, "movingFrames": 10}
    reduced = {**animated,"durationMs":0,"movingFrames":0}
    interruptions = ["keyboard", "orientation", "resize", "route", "place", "destroy"]
    gecko = {"animated":animated,"sheet":animated,"repeated":animated,"reduced":reduced,
             "interruptions":interruptions,"livePreferenceChange":"unavailable in Firefox BiDi"}
    verify_fit_motion(gecko,"firefox")
    chrome = {**gecko,"interruptions":[*interruptions,"motion preference"],"livePreferenceChange":"verified"}
    verify_fit_motion(chrome,"chrome")
    with pytest.raises(ReleaseError, match="difference|preference"):
        verify_fit_motion(chrome,"firefox")
    with pytest.raises(ReleaseError, match="motion preference"):
        verify_fit_motion({**chrome,"animated":{**animated,"durationMs":351}},"chrome")
