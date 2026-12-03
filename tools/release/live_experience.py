"""Execute the live experience inventory and verify its individual case receipts."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from math import isfinite
from pathlib import Path
import re

from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file

BROWSERS = ("chrome", "edge", "firefox")
TASKS = {*(f"T{n:02d}" for n in range(1, 16)), *(f"P{n:02d}" for n in range(1, 7))}
LAYOUTS = {f"L{n:02d}" for n in range(1, 7)}
VIEWPORTS = {
    "1440x900", "2048x993", "1280x720", "1024x768", "768x1024", "390x844", "320x568", "844x390",
    "720x844", "719x844", "1199x900", "1200x900", "1200x719", "1200x720", "844x480", "844x481",
    "zoom200-emulated", "text150", "keyboard-short-emulated",
}
ROOT = Path(__file__).resolve().parents[2]
CASE_RUNNER = ROOT / "tests/experience_check.mjs"
EXTRA_RUNNER = ROOT / "tools/release/live_experience_cases.mjs"


def require(value, reason):
    if not value:
        raise ReleaseError(reason)


def _json(path, value):
    with path.open("xb") as output:
        output.write(canonical_bytes(value))


def summarize_cases(plan):
    """Require all declared scenario families, viewport variants and exact case IDs."""
    require(plan.get("schema") == 1 and plan.get("phase") == "live" and plan.get("story") == "W10E.3",
            "Invalid live experience plan")
    shards = {}
    all_ids, tasks, layouts = set(), set(), set()
    for item in plan.get("cases", []):
        case, browser, code = (item[key] for key in ("id", "browser", "idCode"))
        require(browser in BROWSERS and re.fullmatch(r"W10E\.3:[a-zA-Z0-9.:-]+", case) and case not in all_ids,
                "Unexpected or duplicate live experience case id")
        all_ids.add(case)
        variant = item.get("variant")
        if variant:
            viewport, pointer = variant["id"], variant["pointer"]
            require(code in LAYOUTS and viewport in VIEWPORTS and pointer in ("fine", "touch"), "Invalid live layout dimension")
            layouts.add((browser, code, viewport, pointer))
            identity = f"W10E.3:{code}:{browser}:{viewport}:{pointer}"
            shard = f"{browser}:{viewport}:{pointer}"
        else:
            require(code in TASKS, "Unknown live task or pairwise transition")
            tasks.add((browser, code))
            identity = f"W10E.3:{code}:{browser}"
            shard = case
        if item.get("scenario"):
            identity += ":" + item["scenario"]
            require(code == "L05" or code in TASKS, "Unexpected live fault case")
        require(identity == case, "Live case ID is not its exact dimensional key")
        shards.setdefault(shard, []).append(item)
    require(tasks == {(browser, code) for browser in BROWSERS for code in TASKS} and
            layouts == {(browser, code, viewport, pointer) for browser in BROWSERS for code in LAYOUTS
                        for viewport in VIEWPORTS for pointer in ("fine", "touch")} and len(all_ids) == len(tasks)+len(layouts),
            "Live experience inventory is incomplete or repeats a dimensional case")
    return shards


def verify_shard(directory, *, shard, cases, plan, versions, identity):
    expected_path = directory / "expected.json"
    expected = parse_json(expected_path.read_bytes())
    require(expected == {**plan, **identity, "browserVersions": versions}, "Live shard is bound to a different manifest or selection")
    expected_sha = digest_file(expected_path)
    summary = parse_json((directory / "summary.json").read_bytes())
    identity_summary = {**identity, "candidateContentId": identity["contentId"]}
    del identity_summary["contentId"]
    fields = {**identity_summary, "schema": 1, "phase": "live", "story": "W10E.3", "shard": shard,
              "browserVersions": versions, "accepted": True, "expectedManifestSha256": expected_sha,
              "expected": len(cases), "recorded": len(cases), "missing": [], "failures": []}
    require(all(summary.get(key) == value for key, value in fields.items()), "Live shard summary is incomplete, failed or stale")
    expected_cases = {item["id"]: item for item in cases}
    received = summary.get("cases", [])
    require(len(received) == len(expected_cases) and {row["id"] for row in received} == expected_cases.keys(),
            "Live shard omits or duplicates a required case receipt")
    for reference in received:
        identifier = reference["id"]
        expected_case = expected_cases[identifier]
        browser = expected_case["browser"]
        file = identifier.replace(":", "-") + ".json"
        path = directory / file
        require(reference == {"id": identifier, "browser": browser, "browserVersion": versions[browser],
                              "file": file, "sha256": digest_file(path)}, "Live case receipt hash or browser differs")
        record = parse_json(path.read_bytes())
        expected_record = {**expected_case, **identity, "phase": "live", "shard": shard, "attempt": 1,
                           "expectedManifestSha256": expected_sha, "browserVersion": versions[browser], "status": "pass", "issues": [],
                           "fetched": {key: identity[key] for key in ("contentManifestSha256", "releaseManifestSha256")}}
        require(all(record.get(key) == value for key, value in expected_record.items()), "Live case identity or outcome differs")
        require(type(record.get("elapsedMs")) is int and 0 <= record["elapsedMs"] < 120_000 and
                isinstance(record.get("steps"), list) and record["steps"] and all(
                    isinstance(step, str) and step.strip() for step in record["steps"]), "Live case did not complete under its watchdog")
    return {"expectedManifestSha256": expected_sha,
            "cases": [{**row, "file": (directory.relative_to(directory.parent) / row["file"]).as_posix()}
                      for row in received]}


def _arguments(checked, base, identity):
    return ["--candidate", checked.site, "--base-url", base,
            "--release-id", identity["releaseId"], "--generation", identity["deploymentGeneration"],
            "--transition", identity["deploymentTransition"]]


def observe_extra(checked, base, directory, case, browser, version, identity, manifest_sha, run_node):
    directory.mkdir(parents=True, exist_ok=True)
    output = directory / "result.json"
    arguments = [EXTRA_RUNNER, *_arguments(checked, base, identity), "--manifest-sha256", checked.manifest_sha,
                 "--candidate-sha256", identity["candidateSha256"], "--browser", browser, "--version", version,
                 "--case", case, "--manifest-of-cases-sha256", manifest_sha, "--out", output]
    run_node(arguments, directory, case, timeout=120)
    record = parse_json(output.read_bytes())
    require(all(record.get(key) == value for key, value in {**identity, "phase": "live", "schema": 1,
        "status": "pass", "case": case, "browser": browser, "browserVersion": version,
        "expectedManifestSha256": manifest_sha}.items()) and type(record.get("elapsedMs")) is int
        and 0 <= record["elapsedMs"] < 120_000, "Live phase observation receipt is invalid")
    return {"sha256": digest_file(output), "record": record}


def verify_extra_result(case, row, identity):
    record = row["record"]["result"]
    if case == "recovery":
        require(record.get("R01") == {"graphicsFallback": True, "actualWebGLContextLoss": True, "restoredFocus": True}
                and record.get("R02") == {"retryGenerations": 10, "cancelBackCycles": 10, "peakCanvases": 1,
                                          "heldAlternateRequests": 10}, "Live recovery case is incomplete")
    elif case == "S01":
        context = record["S01"]
        require(context["releaseId"] == identity["releaseId"] and len(context["contexts"]) == 6 and
                len({(item["aoi"], item["profile"]) for item in context["contexts"]}) == 6, "Live direct route case is incomplete")
    elif case == "S02":
        status = record["S02"]
        keys = ("releaseId", "contentId", "sourceCommit", "deploymentGeneration", "deploymentCommit", "deploymentTransition")
        require(all(status.get(key) == identity[key] for key in keys) and status.get("checkedAttemptOutage") is True and
                status.get("coldAttemptTimestamp") is None and status.get("cachedAttemptTimestamp") == status["warmedAttempt"]["capturedAt"],
                "Live viewed release and the controlled attempt cache case are incomplete")
    else:
        verify_ui_timing(record["timing"])
        verify_fit_motion(record["fit"],row["record"]["browser"])


def verify_ui_timing(timing):
    def number(value):
        return type(value) in (int, float) and isfinite(value)

    def peak(rows, *, distinct):
        require(isinstance(rows, list) and all(number(row["timeMs"]) and row["timeMs"] >= 0
                and isinstance(row["text"], str) and row["text"].strip() for row in rows), "UI readout trace is malformed")
        require(all(left["timeMs"] < right["timeMs"] and left["text"] != right["text"]
                    for left, right in zip(rows, rows[1:])), "UI readout repeated unchanged precision or time")
        require(len({row["text"] for row in rows}) >= distinct, "UI probe did not exercise changing data")
        return max((sum(row["timeMs"]-first["timeMs"] < 1000 for row in rows[index:])
                    for index, first in enumerate(rows)), default=0)

    require(timing.get("status") == "pass" and timing.get("errors") == [] and timing.get("steady") == [],
            "UI timing failed or rewrote stable data")
    panel = timing["panel"]
    require([row.get("open") for row in panel] == [True,False,True,False,True,False] and
            all(number(row["frameMs"]) and number(row["semanticMs"]) and 0 <= row["semanticMs"] <= row["frameMs"] <= 100
                for row in panel) and max(row["frameMs"] for row in panel) == timing["peakFeedbackMs"],
            "Panel response exceeded 100 ms or was not observed")
    for channel,minimum in (("quality",3),("selection",0),("replay",5)):
        rate = peak(timing[channel],distinct=minimum)
        require(rate <= 10 and rate == timing[f"peak{channel.title()}Updates"], "A UI readout exceeded 10 Hz")
    overlay = timing["overlay"]
    require(overlay.get("cameraUnchanged") is True and overlay.get("quality") == overlay.get("device") == [] and overlay.get("resources"),
            "Resource-only change also rewrote untouched status fields")
    for rows in (timing["quality"], timing["selection"], timing["resources"], timing["device"], overlay["resources"]):
        require(peak(rows,distinct=0) <= 10 and all(row["unchanged"] is False for row in rows),
                "UI replaced a field with unchanged displayed precision")


def verify_fit_motion(fit, browser):
    required = ["keyboard", "orientation", "resize", "route", "place", "destroy"]
    if browser != "firefox":
        required.append("motion preference")
    request = "unavailable in Firefox BiDi" if browser == "firefox" else "verified"
    require(fit["interruptions"] == required and fit["livePreferenceChange"] == request,
            "Fit interruption coverage or preference evidence differs")
    for name in ("animated", "reduced", "sheet", "repeated"):
        record = fit[name]
        require(all(isinstance(record[key],list) and len(record[key]) == 8 and
                    all(type(value) in (int,float) and isfinite(value) for value in record[key]) for key in ("start", "end")),
                "Fit motion missing camera endpoints")
        require(type(record["movingFrames"]) is int and
                (record["movingFrames"] == 0 if name == "reduced" else record["movingFrames"] >= 2 and 250 <= record["durationMs"] <= 350),
                "Fit motion does not meet the applicable motion preference")
    require(all(abs(value-fit["animated"]["end"][index]) < 1e-4 for index,value in enumerate(fit["reduced"]["end"])),
            "Fit applied different target geometry under reduced motion")


def run_live_experience(checked, base, directory, identity, versions, run_node):
    require(versions.keys() == set(BROWSERS), "Expected exact stable browser version inventory")
    directory.mkdir()
    run_node([CASE_RUNNER, "--mode", "live", "--list"], directory, "list", timeout=30)
    plan = parse_json((directory / "list.stdout.txt").read_bytes())
    shards = summarize_cases(plan)
    versions_path = directory / "versions.json"
    _json(versions_path, versions)
    extra_cases = [(browser, code) for browser in BROWSERS for code in ("recovery", "S01", "S02", "timing")]
    expected = directory / "expected.json"
    extras = {"recovery": ["W10E.2:R01:forced-graphics-failure", "W10E.2:R02:controlled-retry-cancel"],
              "S01": ["W10F.3:S01:direct-live-routes"], "S02": ["W10F.3:S02:controlled-attempt-outage"],
              "timing": ["W10F.2:panel-and-readout-timing"]}
    _json(expected, {**plan, **identity, "browserVersions": versions,
                     "separateCases": [{"id": f"{identifier}:{browser}", "browser": browser}
                                       for browser, case in extra_cases for identifier in extras[case]]})
    expected_sha = digest_file(expected)

    def run_task(shard, cases):
        scratch = directory / shard.replace(":", "-")
        scratch.mkdir()
        run_node([CASE_RUNNER, "--mode", "live", *_arguments(checked, base, identity),
                  "--content-manifest-sha256", checked.manifest_sha, "--browser-versions", versions_path,
                  "--case-shard", shard, "--out", scratch], scratch, "shard", timeout=120)
        return verify_shard(scratch, shard=shard, cases=cases, plan=plan, versions=versions, identity=identity)

    completed, failures = [], []
    with ThreadPoolExecutor(max_workers=2) as pool:
        running = {pool.submit(run_task, shard, cases): shard for shard, cases in shards.items()}
        for future in as_completed(running):
            shard = running[future]
            try:
                completed.append(future.result())
            except (ReleaseError, KeyError, OSError, TypeError, ValueError) as error:
                failures.append({"shard": shard, "reason": str(error)})

    separate, status_observations = [], {}
    for browser, case in extra_cases:
        scratch = directory / f"{browser}-{case}"
        try:
            row = observe_extra(checked, base, scratch, case, browser, versions[browser], identity, expected_sha, run_node)
            verify_extra_result(case, row, identity)
            if case == "S02":
                status_observations[browser] = {**row["record"]["result"]["S02"], "sha256": row["sha256"]}
            for identifier in extras[case]:
                separate.append({"id": f"{identifier}:{browser}", "path": (scratch.relative_to(directory) / "result.json").as_posix(),
                                 "sha256": row["sha256"]})
        except (ReleaseError, KeyError, OSError, TypeError, ValueError) as error:
            failures.append({"shard": f"{browser}-{case}", "reason": str(error)})
    cases = sorted((item for row in completed for item in row["cases"]), key=lambda item: item["id"])
    require(len({row["expectedManifestSha256"] for row in completed}) <= 1, "Live shard case manifest bytes differ")
    coverage = [row["id"] for row in cases] == sorted(row["id"] for row in plan["cases"]) and len(separate) == 15
    aggregate = {"schema": 1, "phase": "live", "expectedManifestSha256": expected_sha, **identity,
                 "browserVersions": versions, "status": "pass" if coverage and not failures else "fail",
                 "cases": cases, "separateCases": separate, "failures": failures}
    output = directory / "aggregate.json"
    _json(output, aggregate)
    require(aggregate["status"] == "pass", f"Live experience case matrix is incomplete. See {output}")
    return {"coverage": len(cases)+len(separate), "aggregateSha256": digest_file(output),
            "expectedManifestSha256": expected_sha, "caseReceiptCount": len(cases), "separateCaseReceiptCount": len(separate),
            "statusObservations": status_observations}


def verify_status_rehearsal(outcome):
    """Join the actual browser observations of distinct protected A/B generations."""
    require(outcome.get("status") == "rehearsed", "Expected an independently observed rollback rehearsal")
    restored, redeployed = outcome["restored"], outcome["redeployed"]
    a, b = restored["live"], redeployed["live"]
    require(a["releaseId"] != b["releaseId"] and a["generation"] + 1 == b["generation"],
            "Rollback rehearsal did not observe consecutive distinct checked releases")
    restored_modes = set()
    for leg, release, predecessor, marker in ((restored,a,b,"restore_predecessor"),
                                                (redeployed,b,a,"redeploy_candidate")):
        pending = release["browser"]["experienceMatrix"]["statusObservations"]
        validated = leg["statusPointer"]["experienceStatus"]["browsers"]
        require(set(pending) == set(BROWSERS) and len(validated) == 3 and
                {row["browser"] for row in validated} == set(BROWSERS), "Rollback lacks the independent S02 browser matrix")
        for row in validated:
            entry = pending[row["browser"]]
            final = row["record"]["result"]["S02"]
            resumed_restoration = marker == "restore_predecessor" and entry["deploymentTransition"] == "verified"
            observed_prior = release["releaseId"] if resumed_restoration else predecessor["releaseId"]
            require(entry["releaseId"] == final["releaseId"] == release["releaseId"] and
                    entry["contentId"] == final["contentId"] == release["contentId"] and
                    entry["deploymentGeneration"] == final["deploymentGeneration"] == release["generation"] and
                    entry["deploymentCommit"] == final["deploymentCommit"] == release["observedCommit"] and
                    entry["rehearsalLeg"] == final["rehearsalLeg"] == marker and
                    entry["selectedPredecessorId"] == final["selectedPredecessorId"] == predecessor["releaseId"] and
                    (resumed_restoration or entry["deploymentTransition"] == "pending") and final["deploymentTransition"] == "verified" and
                    entry["verifiedReleaseId"] == observed_prior and final["verifiedReleaseId"] == release["releaseId"] and
                    entry["verifiedAt"] and final["verifiedAt"] and entry["checkedAttemptOutage"] and final["checkedAttemptOutage"],
                    "Live browser replay does not show the actual pending/verified rollback identities and generations")
            if marker == "restore_predecessor":
                restored_modes.add("rechecked-already-verified" if resumed_restoration else "observed-pending-and-verified")
    require(len(restored_modes) == 1, "Restoration changed phase across the three-browser observation")
    return {"status": "observed-distinct-checked-releases", "restoredReleaseId": a["releaseId"],
            "restoredGeneration": a["generation"], "restorationObservation": restored_modes.pop(),
            "redeployedReleaseId": b["releaseId"], "redeployedGeneration": b["generation"]}
