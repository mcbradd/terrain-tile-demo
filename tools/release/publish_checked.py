"""Retain and publish only an authenticated, checked GitHub Pages candidate."""

import argparse
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory, mkdtemp
from urllib.error import URLError

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT), str(ROOT / "src")]

from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file
from tilepipe.release_github import FINALIZE_WORKFLOW, GitHub, exact_sha, numeric_id, trusted_run
from tilepipe.release_publish import LostSelection, PagesBranch, PagesPublisher, PublicationFailed, load_checked
from tilepipe.release_state import PROJECT_BASE, release_identity, terminal_attempt, token
from tools.release.live_experience import BROWSERS, observe_extra, run_live_experience, verify_extra_result, verify_status_rehearsal
from tools.release.observe_attempt import JOBS
from tools.release.retain_checked import MAX_WRAPPER, retain, workflow_artifact


def _archive_directory(store, identity):
    identity = release_identity(identity)
    target = store / f"{identity['releaseId']}-{identity['candidateSha256']}"
    if target.is_symlink() or target.is_junction() or not target.resolve().is_relative_to(store.resolve()):
        raise ReleaseError("retained release is outside the approved local artifact store")
    return target


def _run_row(api, run_id, source):
    run = api.json(f"actions/runs/{run_id}")
    expected = trusted_run(run, run_id, FINALIZE_WORKFLOW, event="workflow_dispatch")
    if expected["source_sha"] != exact_sha(source):
        raise ReleaseError("terminal checked run is not the requested source")
    return run, expected


def _retain_candidate(api, store, run_id, source):
    run, expected = _run_row(api, run_id, source)
    inventory = api.json(f"actions/runs/{run_id}/artifacts?per_page=100")
    asset = workflow_artifact(inventory, run_id, "checked-pages-candidate", MAX_WRAPPER)
    # Re-authenticate the Actions wrapper on every execution. Local retention metadata cannot promote bytes.
    with TemporaryDirectory(dir=store, prefix="authenticated-retain-") as temp:
        fresh = Path(temp) / "checked"
        row = retain(api, run_id, source, fresh)
        if (row["artifactId"], row["artifactSha256"]) != (asset["id"], asset["sha256"]):
            raise ReleaseError("trusted checked artifact changed during retention")
        candidate = load_checked(fresh)
        if candidate.run_attempt != expected["attempt"]:
            raise ReleaseError("trusted finalization attempt changed during retention")
        target = _archive_directory(store, row)
        if target.exists():
            old = parse_json((target / "retention.json").read_bytes())
            if old == row:
                return run, load_checked(target)
            # Re-sealing identical publication bytes can create an independently authenticated receipt.
            # Keep its run/attempt distinct while preserving the original rollback archive.
            target = store / f"{target.name}-run-{run_id}-{candidate.run_attempt}"
            if not target.resolve().is_relative_to(store.resolve()) or target.is_symlink() or target.is_junction():
                raise ReleaseError("checked run retention target is outside the bounded artifact store")
            if target.exists():
                if parse_json((target / "retention.json").read_bytes()) != row:
                    raise ReleaseError("retained candidate run conflicts with authenticated Actions artifact")
                return run, load_checked(target)
        fresh.rename(target)
        return run, load_checked(target)


def _run_node(args, diagnostics, label, *, timeout):
    try:
        result = subprocess.run(["node", str(ROOT / "tools/release/browser_watchdog.mjs"),
                                 str(timeout*1000), *map(str, args)], cwd=ROOT, capture_output=True, timeout=timeout+10)
    except subprocess.TimeoutExpired as error:
        (diagnostics / f"{label}.stdout.txt").write_bytes(error.stdout or b"")
        (diagnostics / f"{label}.stderr.txt").write_bytes(error.stderr or b"")
        raise ReleaseError(f"live {label} exceeded its {timeout}-second watchdog") from None
    except (OSError, subprocess.SubprocessError):
        raise ReleaseError(f"live {label} process is unavailable") from None
    (diagnostics / f"{label}.stdout.txt").write_bytes(result.stdout)
    (diagnostics / f"{label}.stderr.txt").write_bytes(result.stderr)
    if result.returncode == 124:
        raise ReleaseError(f"live {label} exceeded its {timeout}-second watchdog")
    if result.returncode != 0:
        raise ReleaseError(f"live {label} failed its independent browser checks")


def _github():
    token = os.environ.get("GH_TOKEN")
    if not token:
        try:
            auth = subprocess.run(["gh", "auth", "token", "--hostname", "github.com"], cwd=ROOT,
                                  capture_output=True, check=True, text=True, timeout=10)
            token = auth.stdout.strip()
        except (OSError, subprocess.SubprocessError):
            raise ReleaseError("authenticated GitHub publisher credential is unavailable") from None
    return GitHub(token)


def _browser_versions(checked):
    try:
        raw = subprocess.run(["git", "show", f"{exact_sha(checked.finalization_source)}:tools/release/candidate-policy.json"],
                             cwd=ROOT, capture_output=True, check=True, timeout=20).stdout
        policy = parse_json(raw)
        if policy["content_id"] != checked.identity["contentId"] or policy["source_sha"] != checked.identity["sourceCommit"]:
            raise ValueError("checked artifact and browser policy have different identities")
        versions = policy["experience"]["browser_versions"]
        if (not isinstance(versions,dict) or versions.keys() != set(BROWSERS) or
                any(not isinstance(version,str) or not re.fullmatch(r"\d+(?:\.\d+)+",version) for version in versions.values())):
            raise ValueError("the trusted policy has the wrong browser inventory")
        return versions
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError) as error:
        raise ReleaseError("Exact checked browser version policy is unavailable") from error


def _binding(checked, state, *, transition=None):
    active = state["active"]
    if release_identity(active) != checked.identity:
        raise ReleaseError("live experience observation selects another checked artifact")
    return {**checked.identity, "contentManifestSha256": checked.manifest_sha,
            "releaseManifestSha256": digest_file(checked.site / "release-manifest.json"),
            "deploymentGeneration": state["generation"], "deploymentCommit": active["deploymentCommit"],
            "deploymentTransition": transition or active["transition"]}


def _browser_smoke(checked, base, state, diagnostics):
    binding = _binding(checked,state)
    versions = _browser_versions(checked)
    root = diagnostics / f"generation-{state['generation']}-{checked.identity['releaseId'][:12]}"
    root.mkdir(exist_ok=True)
    run = Path(mkdtemp(dir=root, prefix="smoke-"))
    matrix = ROOT / "tests/functional_matrix.mjs"
    expected, aggregate = run / "expected.json", run / "core.json"
    _run_node([matrix, "--phase", "live", "--list", "--out", expected], run, "core-list", timeout=30)
    for case in parse_json(expected.read_bytes())["cases"]:
        _run_node([matrix, "--expected", expected, "--base-url", base, "--case-shard", case["id"], "--out", run],
                  run, case["id"], timeout=150)
    _run_node([matrix, "--expected", expected, "--aggregate", run, "--out", aggregate], run, "core-aggregate", timeout=30)
    core = parse_json(aggregate.read_bytes())
    if core.get("passed") is not True:
        raise ReleaseError("live both-AOI browser matrix did not pass")
    experience = run_live_experience(checked, base, run / "full-experience", binding, versions, _run_node)
    playback = run / "playback.json"
    _run_node([ROOT / "tools/release/check_playback.mjs", "--candidate", checked.site, "--base-url", base,
               "--content-manifest-sha256", checked.manifest_sha, "--out", playback], run, "media", timeout=420)
    live = run / "routes-and-unity.json"
    _run_node([ROOT / "tools/release/live_pages_smoke.mjs", "--candidate", checked.site, "--base-url", base,
               "--content-manifest-sha256", checked.manifest_sha, "--out", live], run, "routes-and-unity", timeout=480)
    player = parse_json(playback.read_bytes())
    routes = parse_json(live.read_bytes())
    if (player["content_id"] != checked.identity["contentId"] or routes["content_id"] != checked.identity["contentId"]
            or player["source_sha"] != checked.identity["sourceCommit"] or routes["source_sha"] != checked.identity["sourceCommit"]
            or routes["release_id"] != checked.identity["releaseId"]
            or any({row["name"]: row["version"] for row in result["browsers"]} != versions for result in (player, routes))):
        raise ReleaseError("independent live browser reports refer to different immutable bytes")
    from tools.release.live_unity_reference import observe_live_unity_reference
    unity_reference = observe_live_unity_reference(checked, base, run / "unity-reference", binding, versions["chrome"], _run_node)
    report = {"status": "pass", "content_id": routes["content_id"], "release_id": routes["release_id"],
              "functional": core, "playback": player, "experience": routes, "experienceMatrix": experience,
              "unityReference": unity_reference}
    (run / "browser-result.json").write_bytes(canonical_bytes(report))
    return report


class ObservedPagesPublisher(PagesPublisher):
    """Attach read-only UI witnesses to the base publisher's guarded phases."""

    def __init__(self, git, api, *, retained, diagnostics):
        self.diagnostics = diagnostics
        self._selected_state = None
        super().__init__(git, api, retained=retained, browser=self._observe_selection)

    def _observe_selection(self, checked, base, generation):
        state = self._selected_state
        if state is None or state["generation"] != generation:
            raise ReleaseError("Live browser observation was called outside its guarded selection")
        return _browser_smoke(checked, base, state, self.diagnostics)

    def _verify(self, checked, state):
        self._selected_state = state
        try:
            return super()._verify(checked,state)
        finally:
            self._selected_state = None

    def _check_status_live(self, state, content, *, restored=False):
        identity = _binding(content,state,transition="verified")
        directory = Path(mkdtemp(dir=self.diagnostics, prefix=f"verified-ui-{state['generation']}-"))
        output = directory / "summary.json"
        try:
            receipt = super()._check_status_live(state,content,restored=restored)
            versions = _browser_versions(content)
        except (ReleaseError, OSError, KeyError, TypeError, ValueError) as error:
            output.write_bytes(canonical_bytes({"schema": 1, "phase": "live", **identity,
                "status": "stale" if isinstance(error,LostSelection) else "fail",
                "stage": "verified-pointer-baseline", "reason": str(error), "browsers": []}))
            raise
        plan = directory / "expected.json"
        plan.write_bytes(canonical_bytes({"schema": 1, "phase": "live", "case": "W10F.3:S02:verified-deployment",
                                         **identity, "browserVersions": versions, "observedPagesCommit": receipt["commit"]}))
        plan_sha = digest_file(plan)
        completed = []
        summary = {"schema": 1, "phase": "live", "expectedManifestSha256": plan_sha,
                   **identity, "observedPagesCommit": receipt["commit"], "browsers": completed}
        try:
            for name in BROWSERS:
                row = observe_extra(content, PROJECT_BASE, directory / name, "S02", name, versions[name], identity, plan_sha, _run_node)
                verify_extra_result("S02", row, identity)
                completed.append({"browser": name, **row})
            _, _, latest = self._latest_state()
            if (token(latest) != token(state) or latest["active"]["transition"] != "verified" or
                    latest["active"]["deploymentCommit"] != identity["deploymentCommit"]):
                raise LostSelection("A newer selection superseded the browser-observed verified pointer")
        except LostSelection as error:
            output.write_bytes(canonical_bytes({**summary, "status": "stale", "stage": "verified-pointer-recheck", "reason": str(error)}))
            raise
        except (ReleaseError, OSError, KeyError, TypeError, ValueError) as error:
            output.write_bytes(canonical_bytes({**summary, "status": "fail", "browser": name, "reason": str(error)}))
            raise ReleaseError(f"Verified pointer UI observation did not complete. See {output}") from error
        output.write_bytes(canonical_bytes({**summary, "status": "pass"}))
        return {**receipt, "experienceStatus": {"summarySha256": digest_file(output),
                                                "expectedManifestSha256": plan_sha, "browsers": completed}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", required=True, type=numeric_id)
    parser.add_argument("--source", required=True, type=exact_sha, help="authenticated finalization source commit")
    parser.add_argument("--retention", required=True, type=Path)
    parser.add_argument("--proof-out", required=True, type=Path)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--retain-only", action="store_true")
    action.add_argument("--publish", action="store_true")
    action.add_argument("--resume", action="store_true")
    action.add_argument("--restore", action="store_true", help="restore only if this exact candidate still owns the pending generation")
    action.add_argument("--rehearse", action="store_true", help="restore the distinct verified predecessor, then redeploy this exact verified candidate")
    args = parser.parse_args()
    out, store = args.proof_out.resolve(), args.retention.resolve()
    if out.exists() or out.is_relative_to(store) or store.is_relative_to(out):
        parser.error("proof output and retained candidate storage require separate paths, with a fresh proof directory")
    store.mkdir(parents=True, exist_ok=True)
    out.mkdir(parents=True)
    api = _github()
    run, checked = _retain_candidate(api, store, args.run, args.source)
    jobs = api.json(f"actions/runs/{checked.run_id}/attempts/{checked.run_attempt}/jobs?per_page=100")
    attempt = terminal_attempt(run, jobs, JOBS, ids=checked.identity)
    retention = parse_json((checked.site.parent / "retention.json").read_bytes())
    provenance = {"schema": 1, "finalizationSourceCommit": checked.finalization_source, "runId": checked.run_id,
                  "runAttempt": checked.run_attempt, "contentManifestSha256": checked.manifest_sha,
                  "artifactId": retention["artifactId"], "artifactSha256": retention["artifactSha256"],
                  "receiptSha256": retention["receiptSha256"], **checked.identity}
    (out / "publication-input.json").write_bytes(canonical_bytes(provenance))
    if args.retain_only:
        print(f'Retained checked release {checked.identity["releaseId"]}')
        return 0
    with TemporaryDirectory(dir=out, prefix="public-git-") as git:
        publisher = ObservedPagesPublisher(PagesBranch(Path(git) / "objects.git"), api,
            retained=lambda expected: load_checked(_archive_directory(store, expected), expected),
            diagnostics=out)
        current = publisher.current_token()
        try:
            if args.rehearse:
                predecessor = out / "rollback-rehearsal-predecessor.json"
                outcome = publisher.rehearse(checked, attempt, expected=current,
                    predecessor_observed=lambda receipt: predecessor.write_bytes(canonical_bytes(receipt)))
                outcome["experienceStatusChain"] = verify_status_rehearsal(outcome)
            else:
                outcome = publisher.publish(checked, attempt, expected=current, resume=args.resume, restore=args.restore)
                # A first successful release may have a legacy predecessor but no verified A. A
                # normal publication verifies its actual selection; the distinct rollback is separate.
                observations = outcome["live"]["browser"]["experienceMatrix"]["statusObservations"]
                prior = {row["verifiedReleaseId"] for row in observations.values()
                         if row["verifiedReleaseId"] != row["releaseId"]}
                outcome["experienceStatusChain"] = {"status": "distinct-rollback-unobserved",
                                                     "previousVerifiedReleaseIds": sorted(value for value in prior if value)}
        except PublicationFailed as failure:
            (out / "publication-result.json").write_bytes(canonical_bytes(failure.receipt))
            print("Release failed live verification. See the guarded recovery result.", file=sys.stderr)
            return 1
    (out / "publication-result.json").write_bytes(canonical_bytes(outcome))
    result = "Rehearsed rollback and verified live release" if args.rehearse else "Verified live release"
    print(f'{result} {checked.identity["releaseId"]}')
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ReleaseError as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
    except URLError:
        print("Authenticated GitHub release transport is unavailable.", file=sys.stderr)
        sys.exit(1)
