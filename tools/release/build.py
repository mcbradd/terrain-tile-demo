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
from tilepipe.evidence import canonical_bytes, manifest_id, parse_json, require_clean_source
from tilepipe.release_archive import ReleaseError, digest_file, tree_files
from tilepipe.release_build import finalize_release, freeze_runtime, stage_source
from tilepipe.release_github import numeric_id
from tilepipe.release_unity import AOIS, UNITY_PROJECT, verify_unity_draft
from tilepipe.release_policy import REQUIRED_ROLES
from tilepipe.release_server import candidate_server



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


_BROWSERS = ("chrome", "edge", "firefox")
_PROJECT_BASE = "/terrain-tile-demo/"


def _checker(candidate: Path, receipt: dict, source_inputs: Path, commit: str, experience_shards: Path | None) -> dict:
    checker = ROOT / "tools/release/check_candidate.py"
    if not checker.is_file():
        raise ReleaseError("G0–G6 integration verifier is unavailable")
    work = ROOT / "build/release/gate-diagnostics"
    work.mkdir(parents=True)
    binding, result = (work / name for name in ("freeze-receipt.json", "gates.json"))
    binding.write_bytes(canonical_bytes(receipt))
    args = ["--project-base", _PROJECT_BASE]
    if experience_shards is not None:
        args += ["--experience-shards", experience_shards]
    _run(sys.executable, checker, "--candidate", candidate, "--freeze-receipt", binding, "--out", result,
         "--source-inputs", source_inputs, "--source-commit", commit, *args, timeout=2400)
    return parse_json(result.read_bytes())


class _ExperienceShardDone(Exception):
    """Unwind the verified assembly without producing a checked archive."""

    def __init__(self, binding):
        super().__init__("experience shard verified without sealing a candidate")
        self.binding = binding


def _experience_shard(candidate: Path, witness: dict, commit: str, browser: str, out: Path):
    versions = parse_json((ROOT / "tools/release/candidate-policy.json").read_bytes())["experience"]["browser_versions"]
    manifest_path = candidate / "release-manifest.json"
    manifest_sha = digest_file(manifest_path)
    version_file = out / "browser-versions.json"
    version_file.write_bytes(canonical_bytes(versions))
    before = tree_files(candidate)
    with (out / "run.log").open("xb") as log, candidate_server(candidate, _PROJECT_BASE) as base:
        result = subprocess.run([
            "node", str(ROOT / "tests/experience_check.mjs"), "--mode", "candidate",
            "--browser-shard", browser, "--candidate", str(candidate), "--base-url", base,
            "--content-manifest-sha256", witness["content_manifest_sha256"],
            "--release-manifest-sha256", manifest_sha,
            "--browser-versions", str(version_file), "--out", str(out / "matrix"),
        ], cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, timeout=1800)
    if result.returncode:
        raise ReleaseError(f"{browser} experience shard did not pass; see {out / 'run.log'}")
    if before != tree_files(candidate):
        raise ReleaseError("experience shard modified the verified candidate")
    binding = {
        "schema": 1, "kind": "candidate-experience-shard", "browser": browser,
        "workflow_run_id": numeric_id(os.environ["GITHUB_RUN_ID"]),
        "workflow_run_attempt": numeric_id(os.environ["GITHUB_RUN_ATTEMPT"]),
        "finalization_source_sha": commit, "content_id": witness["content_id"],
        "content_manifest_sha256": witness["content_manifest_sha256"],
        "release_manifest_sha256": manifest_sha,
        "release_id": manifest_id(parse_json(manifest_path.read_bytes())),
    }
    (out / "binding.json").write_bytes(canonical_bytes(binding))
    raise _ExperienceShardDone(binding)


def _finalize(intake: Path, output: Path, commit: str, *, browser: str | None = None,
              experience_shards: Path | None = None):
    if browser is None and experience_shards is None and os.environ.get("GITHUB_ACTIONS") == "true":
        raise ReleaseError("hosted finalization requires the current attempt's experience shards")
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
        if browser is not None:
            def check(candidate, receipt):
                _experience_shard(candidate, receipt, commit, browser, output)
        else:
            def check(candidate, receipt):
                return _checker(candidate, receipt, sources, commit, experience_shards)
        try:
            return finalize_release(ROOT, sources, intake / "frozen", intake / "supplement", output, commit=commit,
                                    runtime_manifest_sha=os.environ["INPUT_RUNTIME_SHA256"],
                                    evidence_manifest_sha=os.environ["INPUT_EVIDENCE_SHA256"], trusted_freeze=trusted,
                                    plan=plan, check_candidate=check,
                                    run_id=numeric_id(os.environ["GITHUB_RUN_ID"]),
                                    run_attempt=numeric_id(os.environ["GITHUB_RUN_ATTEMPT"]))
        except _ExperienceShardDone as done:
            if browser is None:
                raise
            return done.binding


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("freeze", "finalize", "experience-shard"))
    parser.add_argument("--site", type=Path, default=ROOT / "site")
    parser.add_argument("--intake", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--browser", choices=_BROWSERS)
    parser.add_argument("--experience-shards", type=Path)
    args = parser.parse_args()
    if (args.command == "experience-shard") != (args.browser is not None):
        parser.error("--browser is required for experience-shard only")
    if args.experience_shards is not None and args.command != "finalize":
        parser.error("--experience-shards applies only to finalize")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    commit = dispatch()
    result = (_freeze(args.site, args.intake, args.out, commit) if args.command == "freeze"
              else _finalize(args.intake, args.out, commit, browser=args.browser, experience_shards=args.experience_shards))
    print(f'{result["kind"]}: {result["content_id"]}')
