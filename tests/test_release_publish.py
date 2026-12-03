"""Local bare-Git and fake Pages transports exercise deployment without network writes."""

from hashlib import sha256
from pathlib import Path
import subprocess

import pytest

from tilepipe.evidence import build_content_manifest, build_release_manifest, canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file, pack_tree, tree_files
from tilepipe.release_github import FINALIZE_WORKFLOW, REPOSITORY
from tilepipe.release_publish import BRANCH, _LIVE_FILES, LostSelection, PagesBranch, PagesPublisher, PublicationFailed, load_checked
from tilepipe.release_state import APP_POINTERS, ATTEMPT_PATH, DEPLOYED_PATH, PROJECT_BASE, VERIFIED_PATH, token

FREEZE_SOURCE, FINALIZE_SOURCE = "a" * 40, "b" * 40
NOW = "2026-12-03T17:02:03.000Z"


def write(root, name, data):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(canonical_bytes(data) if isinstance(data, dict) else data)
    return path


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, check=True, text=True).stdout.strip()


@pytest.fixture
def branch(tmp_path):
    public = tmp_path / "remote.git"
    setup = tmp_path / "old-public"
    setup.mkdir()
    git(tmp_path, "init", "--bare", str(public))
    git(setup, "init", "-b", "gh-pages")
    git(setup, "config", "user.name", "Fixture")
    git(setup, "config", "user.email", "fixture@example.com")
    for name in ("index.html", "app.js", "config.json", "old-static.bin"):
        write(setup, name, ("legacy public " + name).encode())
    git(setup, "add", ".")
    git(setup, "commit", "-m", "Existing public snapshot")
    git(setup, "push", str(public), f"HEAD:{BRANCH}")
    local = PagesBranch(tmp_path / "publisher.git", public)
    return local, local.head(), public


@pytest.fixture
def retained(tmp_path):
    records = {}

    def make(label, run_id):
        root = tmp_path / label
        site, source = root / "site", root / "source"
        write(source, "asset.txt", label.encode())
        for name in sorted(_LIVE_FILES - {"content-manifest.json", "content-manifest.sha256", "release-manifest.json",
                                        "release-manifest.sha256", "release-info.json"}):
            write(site, name, f"sealed {label} {name}".encode())
        content = build_content_manifest(source, site)
        cm = write(site, "content-manifest.json", content)
        write(site, "content-manifest.sha256", digest_file(cm).encode() + b"\n")
        write(site, "release-info.json", {"schema": 1, "contentId": content["content_id"],
                                           "sourceCommit": FREEZE_SOURCE, "freezeRunId": 42})
        release = build_release_manifest(site)
        rm = write(site, "release-manifest.json", release)
        write(site, "release-manifest.sha256", digest_file(rm).encode() + b"\n")
        (root / "candidate").mkdir()
        archive = root / "candidate/checked-pages-candidate.zip"
        files = pack_tree(site, archive)
        receipt = {"kind": "checked-pages-candidate", "schema": 1, "source_sha": FINALIZE_SOURCE,
                   "content_id": content["content_id"], "release_id": release["release_id"],
                   "archive_sha256": digest_file(archive), "files": files, "freeze_manifest_sha256": digest_file(cm),
                   "gates": {f"G{i}": "pass" for i in range(7)}, "producer": {"repository": REPOSITORY,
                       "workflow": FINALIZE_WORKFLOW, "run_id": run_id, "run_attempt": 1}}
        rp = write(root, "candidate/candidate-receipt.json", receipt)
        write(root, "retention.json", {"schema": 1, "sourceCommit": FINALIZE_SOURCE, "candidateSha256": digest_file(archive),
                                       "receiptSha256": digest_file(rp), "contentId": content["content_id"],
                                       "releaseId": release["release_id"], "runId": run_id})
        records[release["release_id"]] = root
        checked = load_checked(root)
        attempt = {"version": 1, "sourceCommit": FINALIZE_SOURCE, "contentId": content["content_id"],
                   "releaseId": release["release_id"], "outcome": "succeeded", "sequence": run_id * 1024 + 1,
                   "runUrl": f"https://github.com/{REPOSITORY}/actions/runs/{run_id}", "capturedAt": NOW,
                   "stages": [{"name": name, "outcome": "succeeded"} for name in ("intake", "verify_finalize")]}
        return checked, attempt

    return make, lambda identity: load_checked(records[identity["releaseId"]], identity)


class FakePages:
    def __init__(self, branch, initial):
        self.branch, self.build = branch, initial
        self.posts = 0
        self.broken = None
        self.only_old_pointer_once = False
        self.only_unbound_selection_once = False
        self.before_post = None
        self.before_body = None
        self._previous = None

    def json(self, path, *, method="GET", value=None):
        if path == "pages":
            return {"build_type": "legacy", "source": {"branch": "gh-pages", "path": "/"}, "html_url": PROJECT_BASE}
        if path == "pages/builds" and method == "POST":
            self.posts += 1
            if self.before_post:
                self.before_post(self.posts)
            self._previous, self.build = self.build, self.branch.head()
            return {"status": "queued"}
        if path == "pages/builds/latest":
            use = self.build
            if self.only_unbound_selection_once:
                self.only_unbound_selection_once = False
                use = self.branch.pointer(self.branch.entries(use), DEPLOYED_PATH)["active"]["deploymentCommit"]
            if self.only_old_pointer_once and self._previous:
                self.only_old_pointer_once = False
                use = self._previous
            return {"status": "built", "commit": use}
        raise AssertionError((path, method))

    def fetch(self, name, entry, *, cache_key):
        if self.before_body:
            self.before_body(name)
        value = self.branch.entries(self.build).get(name)
        if not value or self.broken == (name, entry["sha256"]):
            raise ReleaseError("fake Pages body differs from the requested byte identity")
        body = self.branch.bytes(value[1])
        digest = sha256(body).hexdigest()
        if digest != entry["sha256"] or len(body) != entry["bytes"]:
            raise ReleaseError("fake Pages body differs from the required byte identity")
        return {"sha256": digest, "bytes": len(body), "mime": "fixture", "age": "0"}


def engine(branch, retained, *, browser=None):
    git_branch, head, _ = branch
    pages = FakePages(git_branch, head)
    browser = browser or (lambda checked, base, generation: {"status": "pass", "content_id": checked.identity["contentId"],
                                                            "release_id": checked.identity["releaseId"]})
    return PagesPublisher(git_branch, pages, retained=retained, browser=browser, fetch=pages.fetch,
                          now=lambda: NOW, wait=lambda _: None, build_timeout=1), pages


def test_pending_content_and_committed_verified_state_have_public_only_ancestry(branch, retained):
    make, find = retained
    checked, attempt = make("A", 23)
    publisher, pages = engine(branch, find)
    git_branch, legacy, _ = branch
    snapshot = tree_files(checked.site)
    # GitHub may have automatically queued the earlier unbound app commit before the explicit build.
    pages.only_unbound_selection_once = True
    result = publisher.publish(checked, attempt, expected=(None, 0))
    assert result["status"] == "verified" and result["live"]["sourceCommit"] == FREEZE_SOURCE
    assert result["live"]["observedCommit"] != result["live"]["observedPagesCommit"]
    assert result["statusPointer"]["commit"] == git_branch.head()
    assert git_branch.ancestor(legacy, result["live"]["observedCommit"])
    assert git_branch.pointer_descendant(result["live"]["observedCommit"], git_branch.head())
    entries = git_branch.entries(git_branch.head())
    assert entries.keys() - APP_POINTERS == {row["path"] for row in snapshot}
    assert tree_files(checked.site) == snapshot
    assert git_branch.pointer(entries, VERIFIED_PATH)["sourceCommit"] == FREEZE_SOURCE
    stage = git_branch.pointer(entries, ATTEMPT_PATH)
    assert stage["sourceCommit"] == FINALIZE_SOURCE
    assert stage["stages"][:2] == attempt["stages"]
    assert [row["name"] for row in stage["stages"]][-2:] == ["publication", "verify_live"]
    assert git_branch.pointer(entries, DEPLOYED_PATH)["active"]["transition"] == "verified"
    assert pages.posts >= 2
    repeated = publisher.publish(checked, attempt, expected=(None, 0), resume=True)
    assert repeated["status"] == "verified" and git_branch.head() == result["statusPointer"]["commit"]


def test_authenticated_checked_identity_may_only_fill_missing_same_attempt_ids(branch, retained):
    make, find = retained
    checked, attempt = make("A", 23)
    publisher, _ = engine(branch, find)
    git_branch, initial, _ = branch
    entries = git_branch.entries(initial)
    no_ids = {**attempt, "contentId": None, "releaseId": None}
    git_branch.add_pointer(entries, ATTEMPT_PATH, no_ids)
    stages = {"publication": "succeeded", "verify_live": "succeeded"}
    assert publisher._amend_attempt(entries, attempt, stages)
    projected = git_branch.pointer(entries, ATTEMPT_PATH)
    assert projected["contentId"] == checked.identity["contentId"]
    assert projected["stages"][:2] == no_ids["stages"]
    assert not publisher._amend_attempt(entries, attempt, stages)
    git_branch.add_pointer(entries, ATTEMPT_PATH, {**attempt, "releaseId": "f" * 64})
    with pytest.raises(ReleaseError, match="exact authenticated|same-sequence public attempt"):
        publisher._amend_attempt(entries, attempt, stages)


def test_first_failed_publication_restores_legacy_without_verified_claim(branch, retained):
    make, find = retained
    checked, attempt = make("A", 23)
    publisher, pages = engine(branch, find)
    git_branch, legacy, _ = branch
    pages.broken = ("config.json", digest_file(checked.site / "config.json"))
    with pytest.raises(PublicationFailed) as failure:
        publisher.publish(checked, attempt, expected=(None, 0))
    restored = failure.value.receipt["rollback"]
    assert restored["status"] == "restored-legacy" and restored["verified"] is False
    assert restored["publicPredecessorCommit"] == legacy
    entries = git_branch.entries(git_branch.head())
    assert {k: v for k, v in entries.items() if k not in APP_POINTERS} == git_branch.entries(legacy)
    assert git_branch.pointer(entries, VERIFIED_PATH) is None
    assert git_branch.pointer(entries, ATTEMPT_PATH)["outcome"] == "failed"
    state = git_branch.pointer(entries, DEPLOYED_PATH)
    assert token(state) == (None, 2) and state["verified"] is None
    with pytest.raises(LostSelection, match="older public attempt"):
        publisher.publish(checked, attempt, expected=(None, 2))
    tip = git_branch.head()
    with pytest.raises(PublicationFailed) as resumed:
        publisher.publish(checked, attempt, expected=(None, 2), resume=True)
    assert resumed.value.receipt["rollback"]["status"] == "restored-legacy"
    assert git_branch.head() == tip


def test_failed_successor_restores_retained_checked_predecessor_without_rebuild(branch, retained):
    make, find = retained
    old, attempt_a = make("A", 23)
    new, attempt_b = make("B", 24)
    publisher, pages = engine(branch, find)
    git_branch, _, _ = branch
    publisher.publish(old, attempt_a, expected=(None, 0))
    pages.broken = ("unity/Build/web.wasm", digest_file(new.site / "unity/Build/web.wasm"))
    with pytest.raises(PublicationFailed) as failure:
        publisher.publish(new, attempt_b, expected=(old.identity["releaseId"], 1))
    restored = failure.value.receipt["rollback"]
    assert restored["status"] == "restored" and restored["live"]["releaseId"] == old.identity["releaseId"]
    public = git_branch.entries(git_branch.head())
    state = git_branch.pointer(public, DEPLOYED_PATH)
    assert token(state) == (old.identity["releaseId"], 3)
    assert git_branch.pointer(public, VERIFIED_PATH)["candidateSha256"] == old.identity["candidateSha256"]
    assert git_branch.pointer(public, ATTEMPT_PATH)["stages"][-2:] == [
        {"name": "verify_live", "outcome": "failed"}, {"name": "rollback", "outcome": "succeeded"}]


def test_verified_predecessor_rehearsal_redeploys_same_checked_candidate(branch, retained):
    make, find = retained
    old, attempt_a = make("A", 23)
    new, attempt_b = make("B", 24)
    publisher, _ = engine(branch, find)
    git_branch, _, _ = branch
    publisher.publish(old, attempt_a, expected=(None, 0))
    with pytest.raises(ReleaseError, match="distinct previously verified"):
        publisher.rehearse(old, attempt_a, expected=(old.identity["releaseId"], 1))
    initial = publisher.publish(new, attempt_b, expected=(old.identity["releaseId"], 1))
    attempt_before = git_branch.pointer(git_branch.entries(git_branch.head()), ATTEMPT_PATH)

    def interrupted_after_restore(_receipt):
        raise RuntimeError("fixture interrupted after verified predecessor before redeploying")

    with pytest.raises(RuntimeError, match="interrupted after verified predecessor"):
        publisher.rehearse(new, attempt_b, expected=(new.identity["releaseId"], 2),
                           predecessor_observed=interrupted_after_restore)
    restored_token = publisher.current_token()
    assert restored_token == (old.identity["releaseId"], 3)
    receipts = []
    result = publisher.rehearse(new, attempt_b, expected=restored_token, predecessor_observed=receipts.append)
    assert result["status"] == "rehearsed" and receipts == [result["restored"]]
    assert result["restored"]["live"]["candidateSha256"] == old.identity["candidateSha256"]
    assert result["redeployed"]["live"]["candidateSha256"] == initial["live"]["candidateSha256"]
    assert result["redeployed"]["live"]["generation"] == 4
    entries = git_branch.entries(git_branch.head())
    deployment = git_branch.pointer(entries, DEPLOYED_PATH)
    assert deployment["active"]["releaseId"] == new.identity["releaseId"]
    assert deployment["previousVerified"]["releaseId"] == old.identity["releaseId"]
    assert git_branch.pointer(entries, ATTEMPT_PATH) == attempt_before


def test_stale_branch_update_fails_without_overwriting_concurrent_pointer(branch, tmp_path):
    first, original, remote = branch
    second = PagesBranch(tmp_path / "second.git", remote)
    assert second.head() == original
    original_entries = first.entries(original)
    losing = first.commit(original, original_entries, "Prepared stale candidate")
    entries = second.entries(original)
    second.add_pointer(entries, ATTEMPT_PATH, {"version": 1, "sequence": 9000})
    winner = second.commit(original, entries, "Concurrent attempt status")
    second.advance(original, winner)
    with pytest.raises(LostSelection, match="advanced before"):
        first.advance(original, losing)
    assert first.head() == winner


def test_both_live_failure_and_unavailable_recovery_preserve_failed_attempt(branch, retained):
    make, find = retained
    checked, attempt = make("A", 23)
    publisher, pages = engine(branch, find)
    git_branch, _, _ = branch
    pages.broken = ("config.json", digest_file(checked.site / "config.json"))

    def outage(post):
        if post >= 2:
            raise ReleaseError("fixture GitHub Pages outage during rescue")

    pages.before_post = outage
    with pytest.raises(PublicationFailed) as failure:
        publisher.publish(checked, attempt, expected=(None, 0))
    assert failure.value.receipt["rollback"] == {"status": "unverified"}
    entries = git_branch.entries(git_branch.head())
    row = git_branch.pointer(entries, ATTEMPT_PATH)
    assert row["outcome"] == "failed" and row["stages"][:2] == attempt["stages"]
    assert row["stages"][-1] == {"name": "rollback", "outcome": "infrastructure_error"}
    assert git_branch.pointer(entries, VERIFIED_PATH) is None


def test_only_pointer_commits_are_permitted_between_selection_and_observation(branch):
    local, selected, _ = branch
    entries = local.entries(selected)
    original = dict(entries)
    entries["index.html"] = ("100644", local._blob(b"different executable public bytes"))
    wrong = local.commit(selected, entries, "Changed immutable site")
    recovered = local.commit(wrong, original, "Even copied back, an intervening app mutation is outside pointer scope")
    assert not local.pointer_descendant(selected, wrong)
    assert not local.pointer_descendant(selected, recovered)


def test_checked_tree_must_match_exact_retained_seal(retained):
    make, find = retained
    checked, _ = make("A", 23)
    (checked.site / "index.html").write_bytes(b"mutated after checked finalization")
    with pytest.raises(ReleaseError, match="sealed checked payload"):
        find(checked.identity)
