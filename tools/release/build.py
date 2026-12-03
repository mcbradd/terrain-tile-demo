"""No-write workflow entry points for runtime freeze and candidate finalization."""

import argparse
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import os

from intake import dispatch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from tilepipe.evidence import canonical_bytes, parse_json, require_clean_source
from tilepipe.release_archive import ReleaseError
from tilepipe.release_build import finalize_release, freeze_runtime, stage_source
from tilepipe.release_github import numeric_id
from tilepipe.release_unity import AOIS, UNITY_PROJECT, verify_unity_draft

_PROFILES = ("workstation", "mobile_ar", "integrated_laptop")
_MEASURED = {f"w04-{aoi}-{profile}-{case}" for aoi in AOIS for profile in _PROFILES
             for case in ("b0", "b1", "b2", "b3", "b4", "sustained")}
_MEASURED |= {"w04-switching-streaming", "w04-cold-warm", "w06-reference-web", *(f"w10-startup-{aoi}" for aoi in AOIS)}
_DETERMINISTIC = {"w07-lifecycle", "w08-p4", "w10-candidate-tasks"}
_VISUAL = {"w05-blender", "w11-media", "w12-privacy"}
REQUIRED_ROLES = {**dict.fromkeys(_MEASURED, "measured"), **dict.fromkeys(_DETERMINISTIC, "deterministic_check"),
                  **dict.fromkeys(_VISUAL, "agent_visual_review")}


def _run(*args, timeout=180):
    subprocess.run(list(map(str, args)), cwd=ROOT, check=True, timeout=timeout)


def _freeze(site: Path, intake: Path, output: Path, commit: str):
    require_clean_source(ROOT, commit)
    project = ROOT / UNITY_PROJECT
    with TemporaryDirectory(dir=output.parent, prefix="freeze-inputs-") as t:
        scratch = Path(t)
        inputs = scratch / "source"
        stage_source(ROOT, commit, inputs)
        portable = scratch / "portable"
        _run(sys.executable, project / "tools/stage_inputs.py", "--root", ROOT, "--output", portable)
        expected = portable / "input-manifest.json"
        draft = intake / "unity-input"
        unity = verify_unity_draft(draft, expected, project, site / "unity",
                                   commit=commit, manifest_sha=os.environ["INPUT_UNITY_SHA256"])
        # These entries become immutable with the runtime. Evidence is attached
        # after measurement; until then the UI reports it as unavailable.
        config_path = site / "config.json"
        config = parse_json(config_path.read_bytes())
        config.update(unity_path="unity/", evidence=True, sourceCommit=commit)
        config_path.write_bytes(canonical_bytes(config))
        hosted = scratch / "hosted-browser"
        _run("node", project / "tools/verify-web.mjs", "--directory", site / "unity",
             "--receipt", draft / "unity-editor-evidence.json", "--out", hosted)
        browser = parse_json((hosted / "web-smoke.json").read_bytes())
        if (browser.get("webInventorySha256") != unity["web_inventory_sha256"] or
                browser.get("inputManifestSha256") != unity["manifest_sha256"]):
            raise ReleaseError("hosted Unity browser did not validate the approved portable payload")
        unity["hosted_browser"] = browser
        return freeze_runtime(inputs, site, draft / "unity-input-manifest.json", unity, output,
                              commit=commit, run_id=numeric_id(os.environ["GITHUB_RUN_ID"]),
                              run_attempt=numeric_id(os.environ["GITHUB_RUN_ATTEMPT"]))


def _checker(candidate: Path, receipt: dict) -> dict:
    checker = ROOT / "tools/release/check_candidate.py"
    if not checker.is_file():
        raise ReleaseError("G0–G6 integration verifier is unavailable")
    with TemporaryDirectory(prefix="candidate-check-") as t:
        work = Path(t)
        binding, result = (work / name for name in ("freeze-receipt.json", "gates.json"))
        binding.write_bytes(canonical_bytes(receipt))
        _run(sys.executable, checker, "--candidate", candidate, "--freeze-receipt", binding, "--out", result,
             "--project-base", "/terrain-tile-demo/", timeout=600)
        return parse_json(result.read_bytes())


def _finalize(intake: Path, output: Path, commit: str):
    plan_file = ROOT / "tools/release/candidate-gates.json"
    if not plan_file.is_file():
        raise ReleaseError("trusted candidate gate plan is unavailable")
    plan = parse_json(plan_file.read_bytes())
    if {role: requirement["kind"] for role, requirement in plan.items()} != REQUIRED_ROLES:
        raise ReleaseError("trusted candidate gate plan does not cover every required release role")
    trusted = parse_json((intake / "trusted-freeze.json").read_bytes())
    with TemporaryDirectory(dir=output.parent, prefix="finalize-inputs-") as t:
        sources = Path(t) / "source"
        stage_source(ROOT, commit, sources)
        return finalize_release(ROOT, sources, intake / "frozen", intake / "supplement", output, commit=commit,
                                runtime_manifest_sha=os.environ["INPUT_RUNTIME_SHA256"],
                                evidence_manifest_sha=os.environ["INPUT_EVIDENCE_SHA256"], trusted_freeze=trusted,
                                plan=plan, check_candidate=_checker,
                                run_id=numeric_id(os.environ["GITHUB_RUN_ID"]),
                                run_attempt=numeric_id(os.environ["GITHUB_RUN_ATTEMPT"]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("freeze", "finalize"))
    parser.add_argument("--site", type=Path, default=ROOT / "site")
    parser.add_argument("--intake", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    commit = dispatch()
    result = (_freeze(args.site, args.intake, args.out, commit) if args.command == "freeze"
              else _finalize(args.intake, args.out, commit))
    print(f'{result["kind"]}: {result["content_id"]}')
