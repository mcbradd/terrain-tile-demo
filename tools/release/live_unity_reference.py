"""Bind the live named-desktop Unity observation to a checked Pages selection."""

from math import isfinite
from pathlib import Path
import re
import subprocess

from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file
from tilepipe.release_github import exact_sha
from tilepipe.release_state import PROJECT_BASE
from tilepipe.release_unity import verify_browser_frames, verify_presented_frame

ROOT = Path(__file__).resolve().parents[2]
MAX_BYTES = 64 * 1024 * 1024
AOIS = ["anza_borrego_01", "st_helens_01"]
PLAYER = {
    "unity/index.html": {"text/html"},
    "unity/Build/web.loader.js": {"application/javascript", "text/javascript"},
    "unity/Build/web.framework.js": {"application/javascript", "text/javascript"},
    "unity/Build/web.data": {"application/octet-stream"},
    "unity/Build/web.wasm": {"application/wasm"},
}


def _check(condition, message):
    if not condition:
        raise ReleaseError(message)


def reference_plan(policy, roles, selection, version):
    """Compose separately checked Chrome support and desktop policy for this release."""
    environment = roles["w06-reference-web"]["context"]["environment"]
    reference = policy["performance"]["cases"][0]["reference"]
    browser = environment["browser"]
    _check(policy["schema"] == 1 and policy["content_id"] == selection["contentId"]
           and policy["source_sha"] == selection["sourceCommit"]
           and policy["experience"]["browser_versions"]["chrome"] == version
           and isinstance(version, str) and re.fullmatch(r"\d+(?:\.\d+)+", version)
           and browser == {"name": reference["browser"], "version": reference["browserVersion"]}
           and environment["device"] == reference["device"] and environment["renderer"] == reference["renderer"]
           and environment["visibility"] == "visible",
           "Live Unity Chrome and named desktop must match the trusted checked policy")
    viewport = environment["viewport"]
    _check(all(type(viewport[key]) is int and viewport[key] > 0 for key in ("width_px", "height_px"))
           and type(viewport["dpr"]) in (float, int) and isfinite(viewport["dpr"]) and viewport["dpr"] > 0,
           "Live Unity requires the planned reference viewport")
    return {"schema": 1, "selection": selection, "reference": {"device": reference["device"],
            "renderer": reference["renderer"], "browserVersion": version,
            "viewport": {"width": viewport["width_px"], "height": viewport["height_px"], "dpr": viewport["dpr"]}}}


def _policy_at(source, name):
    return parse_json(subprocess.run(["git", "show", f"{exact_sha(source)}:tools/release/{name}.json"],
                                    cwd=ROOT, capture_output=True, check=True, timeout=20).stdout)


def check_live_unity_reference(raw, plan, plan_sha, files):
    expected = plan["reference"]
    _check(raw.get("schema") == 1 and raw.get("status") == "pass" and raw.get("phase") == "live"
           and raw.get("baseUrl") == PROJECT_BASE and raw.get("selection") == plan["selection"]
           and raw.get("planSha256") == plan_sha and raw.get("reference") == {
               "device": expected["device"], "browser": "Chrome", "version": expected["browserVersion"]},
           "Live Unity proof belongs to another Pages selection or reference plan")
    player = raw["player"]
    verify_browser_frames(player)
    comparisons = player.get("comparisonFrames")
    _check(isinstance(comparisons, list) and len(comparisons) == 2, "Live Unity studio presentation is missing")
    previous = player["switchFrames"][-1]
    for frame, view in zip(comparisons, ("studio", "workbench")):
        verify_presented_frame(frame, aoi=AOIS[1], material="terrain", view=view, grid=previous["grid"])
        _check(frame["revision"] > previous["revision"] and frame["imageSha256"] != previous["imageSha256"],
               "Live Unity reused the preceding raster for a new comparison")
        previous = frame
    for sample in (player["startedOn"], player["switchedOn"]):
        hardware = sample["hardware"]
        primary = hardware["devices"][0]
        displays = sample["displays"]
        _check(sample["hasFocus"] is True and sample["visibility"] == "visible"
               and sample["rendererSource"] == "unmasked-webgl" and hardware["webgl"] == "enabled"
               and hardware["softwareRendering"] is not True
               and sample["renderer"] == hardware["glRenderer"] == expected["renderer"]
               and not re.search(r"swiftshader|llvmpipe|software|warp|microsoft basic render", sample["renderer"], re.I)
               and len(displays) == 1 and all(type(primary[key]) is int and 0 < primary[key] < 0xffff
                                             and displays[0][key] == primary[key] for key in ("vendorId", "deviceId"))
               and all(sample[key] == value for key, value in expected["viewport"].items()),
               "Live Unity proof does not show foreground hardware on the planned desktop")
    sealed = {row["path"]: row for row in files if row["path"] in PLAYER}
    entries = [player["entry"], *player["files"]]
    _check(len(entries) == len(PLAYER) and {row["path"] for row in entries} == sealed.keys() == PLAYER.keys()
           and all(row["sha256"] == sealed[row["path"]]["sha256"] and row["mime"] in PLAYER[row["path"]]
                   and type(row["encodedBytes"]) is int and row["encodedBytes"] > 0 for row in entries)
           and all(row["identityScope"] == "actual browser and independent exact same-origin response" for row in player["files"]),
           "Live Chrome player bytes, headers or browser transfer differ from the checked artifact")
    encoded = sum(row["encodedBytes"] for row in entries)
    parity = player["parity"]
    _check(0 < player["fullBytes"] == sum(row["bytes"] for row in sealed.values()) <= MAX_BYTES
           and 0 < encoded == player["instrumentedEncodedBytes"] == player["startupEncodedBytes"] <= MAX_BYTES
           and player["defaultBuildRequests"] == player["postSwitchBuildRequests"] == player["postSwitchEncodedBytes"] == 0
           and 0 < player["firstInteractiveMs"] <= 60_000
           and player["shaping"] == {"mbps": 20, "rttMs": 100, "cache": "disabled"}
           and player["aois"] == AOIS and player["materials"] == ["class", "terrain"]
           and player["comparisons"] == ["studio", "workbench"] and player["returnContext"] is True
           and parity["passed"] is True and parity["linearChannels"] == 64 and parity["packedSamples"] == 4
           and 0 <= parity["maxLinearError"] <= 1/255,
           "Live Unity proof did not complete the shaped startup, variants and exact return")


def observe_live_unity_reference(checked, base, directory, selection, version, run_node):
    _check(base == PROJECT_BASE, "Live Unity reference observation requires production Pages")
    directory.mkdir()
    plan_path = directory / "expected.json"
    output = directory / "result.json"
    try:
        policy = _policy_at(checked.finalization_source, "candidate-policy")
        roles = _policy_at(checked.finalization_source, "candidate-gates")
        plan = reference_plan(policy, roles, selection, version)
        plan_path.write_bytes(canonical_bytes(plan))
        run_node([ROOT / "tools/release/live_pages_smoke.mjs", "--candidate", checked.site, "--base-url", base,
                  "--content-manifest-sha256", checked.manifest_sha, "--reference-plan", plan_path,
                  "--out", output], directory, "named-desktop", timeout=240)
        record = parse_json(output.read_bytes())
        check_live_unity_reference(record, plan, digest_file(plan_path), checked.files)
    except (KeyError, TypeError, IndexError, OSError, subprocess.SubprocessError) as error:
        raise ReleaseError("Exact live Unity reference policy or browser proof is unavailable") from error
    return {"sha256": digest_file(output), "record": record}
