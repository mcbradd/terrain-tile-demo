"""Publish authenticated candidate bytes through guarded public-branch transitions."""

from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urljoin
from urllib.request import HTTPRedirectHandler, Request, build_opener

from tilepipe.evidence import canonical_bytes, parse_json, verify_release_manifest
from tilepipe.release_archive import MIB, ReleaseError, digest_file, require_digest, safe_path, safe_paths, tree_files
from tilepipe.release_github import FINALIZE_WORKFLOW, REPOSITORY, exact_sha, numeric_id
from tilepipe.release_state import (
    APP_POINTERS, ATTEMPT_PATH, DEPLOYED_PATH, PROJECT_BASE, VERIFIED_PATH, begin_pending, begin_restore,
    deployment_state, newer_attempt, record_branch_commit, release_identity, token, verify_live,
)
from tilepipe.release_unity import AOIS, UNITY_FILES

BRANCH = "refs/heads/gh-pages"
REMOTE = f"https://github.com/{REPOSITORY}.git"
_POINTER_LIMIT = 64 * 1024
_GIT_LOCAL_ENV = {"GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_NAMESPACE",
                  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_QUARANTINE_PATH"}
_MIME = {
    ".html": {"text/html"}, ".js": {"application/javascript", "text/javascript"},
    ".css": {"text/css"}, ".json": {"application/json"}, ".wasm": {"application/wasm"},
    ".data": {"application/octet-stream"}, ".mp4": {"video/mp4"}, ".vtt": {"text/vtt"},
    ".jpg": {"image/jpeg"}, ".png": {"image/png"},
}
_LIVE_FILES = {
    "index.html", "app.js", "config.json", "release-info.json", "content-manifest.json", "content-manifest.sha256",
    "release-manifest.json", "release-manifest.sha256", "data/entities/revisions.json", "data/workflows.json",
    "data/evidence.json", "portable-manifest.json", "walkthrough/index.html", "gallery/index.html",
    *(f"data/{aoi}/tile.json" for aoi in AOIS), *(f"data/{aoi}/source-grid.json" for aoi in AOIS),
    *(f"report/technical-{aoi}.html" for aoi in AOIS), *(f"unity/{name}" for name in UNITY_FILES),
    "media/walkthrough.mp4", "media/captions.vtt", "media/poster.jpg", "media/transcript.html",
    "media/chapters.json", "media/capture.json",
}


class LostSelection(ReleaseError):
    """Another writer owns the public reference or selected generation."""


class PublicationFailed(ReleaseError):
    """A recorded publication failure, optionally accompanied by verified restoration."""

    def __init__(self, receipt):
        super().__init__("Candidate did not verify live")
        self.receipt = receipt


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _require(condition, message):
    if not condition:
        raise ReleaseError(message)


@dataclass(frozen=True)
class CheckedRelease:
    site: Path
    identity: dict
    files: tuple[dict, ...]
    manifest_sha: str
    run_id: int
    run_attempt: int
    finalization_source: str


def load_checked(retained: Path, expected: dict | None = None) -> CheckedRelease:
    """Recheck a download already authenticated by retain_checked, or an exact retained predecessor."""
    entry = parse_json((retained / "retention.json").read_bytes())
    identity = release_identity(entry)
    archive = retained / "candidate/checked-pages-candidate.zip"
    receipt_path = retained / "candidate/candidate-receipt.json"
    _require(digest_file(archive) == identity["candidateSha256"]
             and digest_file(receipt_path) == require_digest(entry["receiptSha256"]),
             "retained checked archive or receipt bytes changed")
    receipt = parse_json(receipt_path.read_bytes())
    producer = receipt["producer"]
    run_id = numeric_id(entry["runId"])
    _require(entry.get("schema") == 1 and receipt.get("schema") == 1 and receipt.get("kind") == "checked-pages-candidate"
             and producer["repository"] == REPOSITORY and producer["workflow"] == FINALIZE_WORKFLOW
             and producer["run_id"] == run_id and receipt["source_sha"] == identity["sourceCommit"]
             and receipt["archive_sha256"] == identity["candidateSha256"] and receipt["content_id"] == identity["contentId"]
             and receipt["release_id"] == identity["releaseId"] and receipt["gates"] == {f"G{i}": "pass" for i in range(7)},
             "retained archive is not the exact successful checked candidate")
    site = retained / "site"
    files = tree_files(site)
    _require(files == receipt["files"] and not {row["path"] for row in files} & APP_POINTERS,
             "retained site differs from its sealed checked payload")
    manifest = parse_json((site / "release-manifest.json").read_bytes())
    _require(verify_release_manifest(manifest, site) == identity["releaseId"], "retained publication manifest does not match release")
    manifest_sha = require_digest(receipt["freeze_manifest_sha256"])
    _require(digest_file(site / "content-manifest.json") == manifest_sha
             and (site / "content-manifest.sha256").read_bytes().strip() == manifest_sha.encode("ascii")
             and (site / "release-manifest.sha256").read_bytes().strip() == digest_file(site / "release-manifest.json").encode("ascii"),
             "retained detached manifest witnesses differ from the checked archive")
    info = parse_json((site / "release-info.json").read_bytes())
    _require(info.get("schema") == 1 and info.get("contentId") == identity["contentId"],
             "immutable release information disagrees with checked content")
    finalization_source = identity["sourceCommit"]
    identity = {**identity, "sourceCommit": exact_sha(info["sourceCommit"])}
    if expected is not None and identity != release_identity(expected):
        raise ReleaseError("retained checked release differs from the protected rollback identity")
    return CheckedRelease(site, identity, tuple(files), manifest_sha, run_id, numeric_id(producer["run_attempt"]), finalization_source)


class PagesBranch:
    """A separate bare repository that reads and appends only the existing public branch."""

    def __init__(self, scratch: Path, remote=REMOTE):
        self.root = scratch.resolve()
        self.remote = str(remote)
        self.environment = {name: value for name, value in os.environ.items() if name.upper() not in _GIT_LOCAL_ENV}
        self.environment.update(GIT_TERMINAL_PROMPT="0", GIT_NO_REPLACE_OBJECTS="1")
        result = subprocess.run(["git", "init", "--bare", str(self.root)], env=self.environment,
                                capture_output=True, timeout=30)
        _require(result.returncode == 0, "cannot initialize the isolated public branch repository")

    def _git(self, *args, payload=None, env=None, timeout=60):
        return subprocess.run(["git", "-C", str(self.root), *args], input=payload, env=env or self.environment,
                              capture_output=True, timeout=timeout)

    def _read(self, *args, payload=None, env=None, timeout=60):
        try:
            result = self._git(*args, payload=payload, env=env, timeout=timeout)
        except (OSError, subprocess.SubprocessError):
            raise ReleaseError(f"isolated public branch Git operation unavailable: {args[0]}") from None
        if result.returncode:
            raise ReleaseError(f"isolated public branch Git operation failed: {args[0]}")
        return result.stdout

    def head(self):
        self._read("fetch", "--quiet", "--no-tags", self.remote, BRANCH, timeout=300)
        return exact_sha(self._read("rev-parse", "--verify", "FETCH_HEAD").decode("ascii").strip())

    def entries(self, commit):
        rows = {}
        for entry in self._read("ls-tree", "-r", "-z", exact_sha(commit)).split(b"\0"):
            if not entry:
                continue
            header, path = entry.split(b"\t", 1)
            mode, kind, blob = header.decode("ascii").split()
            name = path.decode("utf-8")
            _require(mode in {"100644", "100755"} and kind == "blob", "public branch contains a linked or unsupported path")
            rows[name] = (mode, exact_sha(blob))
        safe_paths(rows)
        return rows

    def bytes(self, blob):
        return self._read("cat-file", "blob", exact_sha(blob), timeout=120)

    def pointer(self, entries, name):
        if name not in entries:
            return None
        blob = entries[name][1]
        _require(int(self._read("cat-file", "-s", blob)) <= _POINTER_LIMIT, "public deployment pointer exceeds its bound")
        value = parse_json(self.bytes(blob))
        _require(isinstance(value, dict) and value.get("version", 1) == 1, "unknown public deployment pointer format")
        return value

    def add_pointer(self, entries, name, value):
        _require(name in APP_POINTERS, "publisher may modify only known outer GitHub Pages pointers")
        if value is None:
            entries.pop(name, None)
        else:
            payload = canonical_bytes(value) + b"\n"
            _require(len(payload) <= _POINTER_LIMIT, "public deployment pointer exceeds its bound")
            entries[name] = ("100644", self._blob(payload))

    def _blob(self, data):
        return exact_sha(self._read("hash-object", "-w", "--stdin", payload=data, timeout=120).decode("ascii").strip())

    def candidate_entries(self, candidate):
        out = {}
        _require(not {entry["path"] for entry in candidate.files} & APP_POINTERS, "candidate overlaps mutable deployment pointers")
        for entry in candidate.files:
            name = entry["path"]
            src = candidate.site.joinpath(*safe_path(name))
            _require(src.is_file() and not src.is_symlink() and not src.is_junction()
                     and src.resolve().is_relative_to(candidate.site.resolve()) and src.stat().st_size == entry["bytes"],
                     f"sealed candidate file is missing or changed: {name}")
            content = src.read_bytes()
            _require(len(content) == entry["bytes"] and sha256(content).hexdigest() == entry["sha256"],
                     f"sealed candidate file bytes changed: {name}")
            out[name] = ("100644", self._blob(content))
        safe_paths(out)
        return out

    def commit(self, parent, entries, message):
        safe_paths(entries)
        with TemporaryDirectory(dir=self.root, prefix="publisher-index-") as directory:
            environment = {**self.environment, "GIT_INDEX_FILE": str(Path(directory) / "index")}
            self._read("read-tree", "--empty", env=environment)
            updates = b"".join(f"{mode} {blob}\t{path}\0".encode("utf-8")
                               for path, (mode, blob) in sorted(entries.items()))
            self._read("update-index", "-z", "--index-info", payload=updates, env=environment)
            tree = exact_sha(self._read("write-tree", env=environment).decode("ascii").strip())
        actual = self._read("-c", "user.name=Terrain Pages Publisher", "-c", "user.email=terrain-pages@users.noreply.github.com",
                            "commit-tree", tree, "-p", exact_sha(parent), "-m", message)
        commit = exact_sha(actual.decode("ascii").strip())
        _require(self.entries(commit) == entries, "isolated public commit does not retain the exact tree")
        return commit

    def ancestor(self, older, newer):
        return self._git("merge-base", "--is-ancestor", exact_sha(older), exact_sha(newer)).returncode == 0

    def pointer_descendant(self, selected, observed):
        if not self.ancestor(selected, observed):
            return False
        if selected == observed:
            return True
        current = observed
        while current != selected:
            ancestry = self._read("rev-list", "--parents", "-n", "1", current).decode("ascii").split()
            if len(ancestry) != 2:
                return False
            parent = exact_sha(ancestry[1])
            changes = self._read("diff-tree", "-r", "--no-commit-id", "--name-only", "-z", parent, current)
            if not {name.decode("utf-8") for name in changes.split(b"\0") if name} <= APP_POINTERS:
                return False
            current = parent
        return True

    def advance(self, expected_tip, target):
        """The sole-parent history is a fast-forward CAS against all authorized writers."""
        _require(self.ancestor(expected_tip, target), "publication must append to the current public branch")
        if self.head() != expected_tip:
            raise LostSelection("public branch advanced before publication")
        try:
            self._git("push", "--atomic", "--porcelain", self.remote, f"{exact_sha(target)}:{BRANCH}", timeout=300)
        except (OSError, subprocess.SubprocessError):
            # A lost response does not distinguish a completed remote push from a failed one.
            pass
        actual = self.head()
        if actual == target or self.pointer_descendant(target, actual):
            return actual
        if actual != expected_tip:
            raise LostSelection("concurrent public writer won the fast-forward update")
        raise ReleaseError("public branch transport did not accept the exact commit")


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, hdrs, newurl):
        return None


def fetch_exact(path, entry, *, cache_key):
    """Fetch one declared public Pages file from the fixed HTTPS project origin."""
    safe_path(path)
    expected_size = entry["bytes"]
    _require(type(expected_size) is int and 0 <= expected_size <= 128 * MIB, "live candidate transfer bound is invalid")
    address = urljoin(PROJECT_BASE, path) + "?" + urlencode({"release_check": cache_key})
    headers = {"Cache-Control": "no-cache, no-store", "Pragma": "no-cache", "Accept-Encoding": "identity"}
    try:
        with build_opener(_NoRedirect).open(Request(address, headers=headers), timeout=40) as response:
            _require(response.status == 200 and response.geturl() == address
                     and response.headers.get("Content-Encoding", "identity").lower() == "identity",
                     f"live file did not return the exact same-origin HTTPS encoding: {path}")
            media_type = response.headers.get_content_type()
            accepted = _MIME.get(Path(path).suffix.lower())
            _require(accepted is None or media_type in accepted, f"live file has wrong MIME: {path}")
            digest = sha256()
            total = 0
            while chunk := response.read(1024 * 1024):
                total += len(chunk)
                _require(total <= expected_size, f"live file is larger than sealed bytes: {path}")
                digest.update(chunk)
            observed = digest.hexdigest()
            _require(total == expected_size and observed == require_digest(entry["sha256"]), f"live immutable bytes differ: {path}")
            return {"sha256": observed, "bytes": total, "mime": media_type,
                    "cacheControl": response.headers.get("Cache-Control"), "age": response.headers.get("Age")}
    except (HTTPError, URLError, TimeoutError, OSError):
        raise ReleaseError(f"live HTTPS check failed: {path}") from None


def _app_entries(entries):
    return {name: entry for name, entry in entries.items() if name not in APP_POINTERS}


def _identity_matches(active, identity):
    return active is not None and release_identity(active) == release_identity(identity)


def _live_inventory(checked):
    files = {row["path"]: row for row in checked.files}
    _require(_LIVE_FILES <= files.keys(), "sealed candidate lacks required representative live paths")
    return {path: files[path] for path in sorted(_LIVE_FILES)}


class PagesPublisher:
    """Separate checked selection, actual Pages observation, and recoverable pointer publication."""

    def __init__(self, git, api, *, retained, browser, fetch=fetch_exact, now=utc_now, wait=sleep, build_timeout=480):
        self.git = git
        self.api = api
        self.retained = retained
        self.browser = browser
        self.fetch = fetch
        self.now = now
        self.wait = wait
        self.build_timeout = build_timeout

    def _transport(self):
        pages = self._pages("pages")
        _require(pages.get("build_type") == "legacy" and pages.get("source") == {"branch": "gh-pages", "path": "/"}
                 and pages.get("html_url") == PROJECT_BASE, "hosted Pages transport differs from the approved public branch")

    def _pages(self, path, **options):
        try:
            result = self.api.json(path, **options)
        except (HTTPError, URLError, OSError, ValueError):
            raise ReleaseError("GitHub Pages API did not return an observable build result") from None
        _require(isinstance(result, dict), "GitHub Pages did not return a build object")
        return result

    def _at(self, commit):
        entries = self.git.entries(commit)
        state = self.git.pointer(entries, DEPLOYED_PATH)
        published = self.git.pointer(entries, VERIFIED_PATH)
        if state is None:
            state = deployment_state()
        _require(state.get("version") == 1 and type(state.get("generation")) is int and 0 <= state["generation"] < (1 << 53)
                 and state["verified"] == published, "public deployment state and verified pointer disagree")
        active = state["active"]
        if active is not None:
            release_identity(active)
            numeric_id(active["attemptSequence"])
            _require(state["generation"] > 0 and active["transition"] in {"pending", "restoring", "verified"}
                     and exact_sha(active["deploymentCommit"]), "active public selection lacks a committed generation")
            if active["transition"] == "verified":
                _require(_identity_matches(active, published or {}), "verified selection identity disagrees with current pointer")
        return entries, state

    def _latest_state(self):
        head = self.git.head()
        entries, state = self._at(head)
        return head, entries, state

    def current_token(self):
        return token(self._latest_state()[2])

    def _check_attempt(self, checked, attempt):
        _require(attempt.get("version") == 1 and attempt.get("outcome") == "succeeded"
                 and attempt.get("sourceCommit") == checked.finalization_source
                 and attempt.get("runUrl") == f"https://github.com/{REPOSITORY}/actions/runs/{checked.run_id}"
                 and all(attempt.get(key) == checked.identity[key] for key in ("contentId", "releaseId"))
                 and attempt.get("stages") == [{"name": name, "outcome": "succeeded"} for name in ("intake", "verify_finalize")],
                 "publication requires exact authenticated successful terminal candidate stages")
        return numeric_id(attempt["sequence"])

    def _amend_attempt(self, entries, attempt, stages):
        current = self.git.pointer(entries, ATTEMPT_PATH)
        if current is not None and newer_attempt(current, attempt) == "stale":
            return False
        original_names = {row["name"] for row in attempt["stages"]}
        originals = attempt["stages"]
        if current and current["sequence"] == attempt["sequence"]:
            identity_keys = ("version", "sourceCommit", "runUrl", "sequence")
            existing_ids = (current.get("contentId"), current.get("releaseId"))
            checked_ids = (attempt["contentId"], attempt["releaseId"])
            _require(all(current.get(key) == attempt.get(key) for key in identity_keys)
                     and existing_ids in (checked_ids, (None, None))
                     and [row for row in current["stages"] if row["name"] in original_names] == originals,
                     "same-sequence public attempt differs from the authenticated original stages")
            originals = current["stages"]
        new_names = set(stages)
        projected = [row for row in originals if row["name"] not in new_names]
        projected.extend({"name": name, "outcome": status} for name, status in stages.items())
        outcome = "failed" if any(row["outcome"] != "succeeded" for row in projected) else "succeeded"
        if (current and current["sequence"] == attempt["sequence"] and current["stages"] == projected
                and current["outcome"] == outcome and existing_ids == checked_ids):
            return False
        self.git.add_pointer(entries, ATTEMPT_PATH, {**attempt, "stages": projected, "outcome": outcome, "capturedAt": self.now()})
        return True

    def _write_selection(self, parent, entries, new_app, state, message):
        combined = {**new_app, **{name: row for name, row in entries.items() if name in APP_POINTERS}}
        self.git.add_pointer(combined, DEPLOYED_PATH, state)
        selected = self.git.commit(parent, combined, message)
        decision, bound = record_branch_commit(state, token(state), selected)
        _require(decision == "bound", "unable to bind the selected public content commit")
        self.git.add_pointer(combined, DEPLOYED_PATH, bound)
        self.git.add_pointer(combined, VERIFIED_PATH, state["verified"])
        tip = self.git.commit(selected, combined, "Bind the public content-selection commit")
        self.git.advance(parent, tip)
        return bound

    def _observe_build(self, selected, expected, *, legacy=False, transition=None):
        response = self._pages("pages/builds", method="POST", value={})
        _require(response.get("status") in {"queued", "building", "built"}, "GitHub Pages did not accept the explicit build request")
        deadline = monotonic() + self.build_timeout
        while True:
            build = self._pages("pages/builds/latest")
            head, _, state = self._latest_state()
            if token(state) != expected:
                raise LostSelection("a newer public generation superseded this Pages build")
            if not legacy and state["active"]["deploymentCommit"] != selected:
                raise LostSelection("the actual public content-selection commit changed")
            raw_commit = build.get("commit")
            if (isinstance(raw_commit, str) and (legacy or raw_commit != selected)
                    and self.git.ancestor(raw_commit, head) and self.git.pointer_descendant(selected, raw_commit)):
                _, actual_state = self._at(raw_commit)
                current = token(actual_state) == expected
                if not legacy:
                    active = actual_state["active"]
                    current = current and active["deploymentCommit"] == selected and (
                        transition is None or active["transition"] == transition)
                if current and build.get("status") == "built":
                    return {"commit": raw_commit, "status": "built"}
                if current and build.get("status") == "errored":
                    raise ReleaseError("GitHub Pages failed the selected public build")
            if monotonic() >= deadline:
                raise ReleaseError("the exact selected GitHub Pages build did not become visible in time")
            self.wait(5)

    def _files(self, entries, cache_key):
        # The release manifest must have propagated before requesting large player/media bytes.
        first = "release-manifest.json" if "release-manifest.json" in entries else "index.html"
        for retry in range(3):
            try:
                observed = {first: self.fetch(first, entries[first], cache_key=f"{cache_key}-{retry}")}
                break
            except ReleaseError:
                if retry == 2:
                    raise
                self.wait(3)
        for path, entry in entries.items():
            if path != first:
                observed[path] = self.fetch(path, entry, cache_key=cache_key)
        return observed

    def _verify(self, checked, state):
        selected = state["active"]["deploymentCommit"]
        expected = token(state)
        observed = self._observe_build(selected, expected)
        files = _live_inventory(checked)
        stamp = f"{state['generation']}-{observed['commit']}-{self.now()}"
        checked_files = self._files(files, stamp)
        browser = self.browser(checked, PROJECT_BASE, state["generation"])
        _require(browser.get("status") == "pass" and browser.get("content_id") == checked.identity["contentId"]
                 and browser.get("release_id") == checked.identity["releaseId"], "live browser smoke does not identify the exact selected candidate")
        _, _, current = self._latest_state()
        if token(current) != expected or current["active"]["deploymentCommit"] != selected:
            raise LostSelection("live observation belongs to a superseded generation")
        receipt = {**checked.identity, "observedCommit": selected, "observedPagesCommit": observed["commit"],
                   "deploymentStatus": "built", "status": "pass", "baseUrl": PROJECT_BASE, "observedAt": self.now(),
                   "generation": state["generation"], "checkedFiles": {path: row["sha256"] for path, row in checked_files.items()},
                   "http": checked_files, "browser": browser}
        return receipt, {path: row["sha256"] for path, row in files.items()}

    def _record_verified(self, state, receipt, required, attempt, *, restored=False):
        expected = token(state)
        for _ in range(3):
            head, entries, current = self._latest_state()
            decision, verified = verify_live(current, expected, receipt, required)
            if decision == "stale":
                raise LostSelection("cannot update verified status for a superseded generation")
            _require(decision in {"verified", "restored", "already-verified"}, "independent live witness did not satisfy the current deployment")
            if decision == "already-verified":
                return head
            self.git.add_pointer(entries, DEPLOYED_PATH, verified)
            self.git.add_pointer(entries, VERIFIED_PATH, verified["verified"])
            stages = {"publication": "succeeded", "verify_live": "failed", "rollback": "succeeded"} if restored else {
                "publication": "succeeded", "verify_live": "succeeded"}
            if attempt is not None:
                self._amend_attempt(entries, attempt, stages)
            next_tip = self.git.commit(head, entries, "Record observed public deployment verification")
            try:
                return self.git.advance(head, next_tip)
            except LostSelection:
                continue
        raise LostSelection("public status writer did not win its bounded compare-and-swap")

    def _check_status_live(self, state, content, *, restored=False):
        selected = state["active"]["deploymentCommit"]
        observed = self._observe_build(selected, token(state), transition="verified")
        entries, active = self._at(observed["commit"])
        _require(active["active"]["transition"] == "verified", "GitHub Pages has not loaded the verified selection pointer")
        status_files = {}
        for name in (DEPLOYED_PATH, VERIFIED_PATH):
            body = self.git.bytes(entries[name][1])
            status_files[name] = {"path": name, "bytes": len(body), "sha256": sha256(body).hexdigest()}
        key = f"verified-{observed['commit']}-{self.now()}"
        delivered = self._files({**status_files, "release-manifest.json": _live_inventory(content)["release-manifest.json"]}, key)
        return {"commit": observed["commit"], "http": delivered, "restored": restored}

    def _legacy_paths(self, commit):
        entries = _app_entries(self.git.entries(commit))
        selected = [path for path in ("index.html", "app.js", "config.json", "report/technical.html") if path in entries]
        _require("index.html" in selected, "the legacy public predecessor has no representative entry document")
        result = {}
        for path in selected:
            body = self.git.bytes(entries[path][1])
            result[path] = {"path": path, "sha256": sha256(body).hexdigest(), "bytes": len(body)}
        return result

    def _legacy_restore(self, head, entries, state, attempt):
        active = state["active"]
        predecessor = exact_sha(active["legacyPredecessor"])
        _require(state["verified"] is None and self.git.ancestor(predecessor, head), "legacy recovery is not the original public predecessor")
        generation = state["generation"] + 1
        rescue = {**deployment_state(), "generation": generation, "lastAttemptSequence": active["attemptSequence"],
                  "legacyRescue": {"ancestor": predecessor, "failedToken": list(token(state))}}
        prior_app = _app_entries(self.git.entries(predecessor))
        next_entries = {**prior_app, **{name: row for name, row in entries.items() if name in APP_POINTERS}}
        self.git.add_pointer(next_entries, DEPLOYED_PATH, rescue)
        self.git.add_pointer(next_entries, VERIFIED_PATH, None)
        self._amend_attempt(next_entries, attempt, {"publication": "succeeded", "verify_live": "failed"})
        restore_commit = self.git.commit(head, next_entries, "Restore the prior public Pages snapshot")
        self.git.advance(head, restore_commit)
        return self._verify_legacy_restore(restore_commit, rescue, attempt)

    def _verify_legacy_restore(self, restored_commit, state, attempt):
        predecessor = state["legacyRescue"]["ancestor"]
        _require(_app_entries(self.git.entries(restored_commit)) == _app_entries(self.git.entries(predecessor)),
                 "restored legacy branch does not equal the prior public tree")
        observed = self._observe_build(restored_commit, token(state), legacy=True)
        files = self._files(self._legacy_paths(predecessor), f"legacy-{observed['commit']}-{self.now()}")
        for _ in range(3):
            head, entries, current = self._latest_state()
            if token(current) != token(state) or not self.git.pointer_descendant(restored_commit, head):
                raise LostSelection("legacy restoration was superseded by another public selection")
            changed = self._amend_attempt(entries, attempt, {"publication": "succeeded", "verify_live": "failed", "rollback": "succeeded"})
            if not changed:
                outcome = head
                break
            outcome = self.git.commit(head, entries, "Record receipts for the restored legacy snapshot")
            try:
                self.git.advance(head, outcome)
                break
            except LostSelection:
                continue
        else:
            raise LostSelection("legacy rollback result lost the public branch compare-and-swap")
        status = self._observe_build(outcome, token(state), legacy=True)
        return {"status": "restored-legacy", "verified": False, "publicPredecessorCommit": predecessor,
                "observedPagesCommit": observed["commit"], "statusPagesCommit": status["commit"], "http": files}

    def _restore(self, selected, attempt):
        expected = token(selected)
        for _ in range(3):
            head, entries, current = self._latest_state()
            decision, restoring = begin_restore(current, expected)
            if decision == "stale":
                raise LostSelection("failed candidate no longer owns the public selection")
            try:
                if decision == "no-verified-predecessor":
                    _require(attempt is not None, "controlled recovery requires an exact verified predecessor")
                    return self._legacy_restore(head, entries, current, attempt)
                prior = self.retained(restoring["active"])
                if decision == "restoring":
                    if attempt is not None:
                        self._amend_attempt(entries, attempt, {"publication": "succeeded", "verify_live": "failed"})
                    restoring = self._write_selection(head, entries, self.git.candidate_entries(prior), restoring,
                                                       "Select exact retained predecessor after live failure")
                live, required = self._verify(prior, restoring)
                self._record_verified(restoring, live, required, attempt, restored=True)
                return {"status": "restored", "live": live, "statusPointer": self._check_status_live(restoring, prior, restored=True)}
            except LostSelection:
                if token(self._latest_state()[2]) == expected:
                    continue
                raise
        raise LostSelection("failed publication did not retain ownership of its rollback slot")

    def _record_incomplete_recovery(self, selected, attempt):
        failed = token(selected)
        sequence = attempt["sequence"]
        for _ in range(3):
            head, entries, latest = self._latest_state()
            active = latest["active"]
            owns_pending = token(latest) == failed and active is not None and active["transition"] == "pending"
            owns_restore = active is not None and active["transition"] == "restoring" and tuple(active["failedToken"]) == failed
            owns_rescue = active is None and tuple(latest.get("legacyRescue", {}).get("failedToken", [])) == failed
            if not ((owns_pending or owns_restore) and active["attemptSequence"] == sequence
                    or owns_rescue and latest.get("lastAttemptSequence") == sequence):
                return
            changed = self._amend_attempt(entries, attempt, {"publication": "succeeded", "verify_live": "failed",
                                                             "rollback": "infrastructure_error"})
            if not changed:
                return
            commit = self.git.commit(head, entries, "Record incomplete public recovery")
            try:
                self.git.advance(head, commit)
                return
            except LostSelection:
                continue

    def _recovery_result(self, selected, attempt, restore):
        try:
            return restore()
        except LostSelection:
            raise
        except ReleaseError:
            if attempt is not None:
                try:
                    self._record_incomplete_recovery(selected, attempt)
                except ReleaseError:
                    # Retain the local failure even if the public status pointer is unavailable.
                    pass
            return {"status": "unverified"}

    def _rehearsal_owner(self, entries, active, sequence):
        latest = self.git.pointer(entries, ATTEMPT_PATH)
        if active is None or active["attemptSequence"] != sequence or (latest is not None and latest["sequence"] > sequence):
            raise LostSelection("the authenticated attempt no longer owns the rollback rehearsal slot")

    def _rehearsal_select(self, target, expected, marker, leg):
        sequence = marker["sequence"]
        for _ in range(3):
            head, entries, state = self._latest_state()
            active = state["active"]
            self._rehearsal_owner(entries, active, sequence)
            if token(state) != expected or active["transition"] != "verified":
                raise LostSelection("verified release changed before the planned rehearsal transition")
            _require(_identity_matches(active, marker["candidate" if leg == "restore_predecessor" else "predecessor"]),
                     "rehearsal no longer selects the exact verified branch identity")
            selected = {**target.identity, "transition": "pending", "attemptSequence": sequence,
                        "priorToken": list(expected), "predecessor": state["verified"], "deploymentCommit": None,
                        "rehearsal": {**marker, "leg": leg}}
            pending = {**state, "generation": state["generation"] + 1, "active": selected}
            try:
                return self._write_selection(head, entries, self.git.candidate_entries(target), pending,
                                             f"Select exact checked bytes for {leg.replace('_', ' ')}")
            except LostSelection:
                continue
        raise LostSelection("rollback rehearsal did not win the public branch compare-and-swap")

    def _rehearsal_verify(self, checked, selected, leg):
        try:
            live, required = self._verify(checked, selected)
        except LostSelection:
            raise
        except ReleaseError:
            rollback = {"status": "unverified"}
            if selected["active"]["transition"] == "pending":
                rollback = self._recovery_result(selected, None, lambda: self._restore(selected, None))
            raise PublicationFailed({"status": "failed", "failureStage": leg, **checked.identity,
                                     "rollback": rollback}) from None
        self._record_verified(selected, live, required, None)
        return {"status": "verified", "live": live, "statusPointer": self._check_status_live(selected, checked)}

    def rehearse(self, checked, attempt, *, expected, predecessor_observed=lambda _receipt: None):
        """Restore verified A and redeploy the exact verified B under the same authenticated attempt."""
        self._transport()
        sequence = self._check_attempt(checked, attempt)
        _live_inventory(checked)
        _, entries, state = self._latest_state()
        if token(state) != expected:
            raise LostSelection("public selection changed before the rollback rehearsal")
        active = state["active"]
        self._rehearsal_owner(entries, active, sequence)
        saved = active.get("rehearsal", {})
        if saved.get("leg") == "restore_predecessor":
            # Resume only the same interrupted A leg. A pending B redeployment uses ordinary --resume.
            marker = {key: value for key, value in saved.items() if key != "leg"}
            _require(marker["sequence"] == sequence and marker["candidate"] == checked.identity
                     and state["generation"] == marker["startGeneration"] + 1
                     and _identity_matches(active, marker["predecessor"])
                     and active["transition"] in {"pending", "verified"}
                     and active["predecessor"] is not None and _identity_matches(active["predecessor"], checked.identity),
                     "interrupted rollback rehearsal does not match its authenticated generation and releases")
            prior = self.retained(marker["predecessor"])
            restoring = state
        else:
            _require(active["transition"] == "verified" and _identity_matches(active, checked.identity),
                     "rollback rehearsal requires the exact current verified checked candidate")
            prior_identity = state["previousVerified"]
            _require(prior_identity is not None and prior_identity["releaseId"] != checked.identity["releaseId"],
                     "rollback rehearsal requires a distinct previously verified checked predecessor")
            prior = self.retained(prior_identity)
            marker = {"sequence": sequence, "startGeneration": state["generation"],
                      "candidate": checked.identity, "predecessor": prior.identity}
            restoring = self._rehearsal_select(prior, expected, marker, "restore_predecessor")
        restored = self._rehearsal_verify(prior, restoring, "restore_predecessor")
        predecessor_observed(restored)
        reselected = self._rehearsal_select(checked, token(restoring), marker, "redeploy_candidate")
        redeployed = self._rehearsal_verify(checked, reselected, "redeploy_candidate")
        return {"status": "rehearsed", "restored": restored, "redeployed": redeployed}

    def publish(self, checked, attempt, *, expected, resume=False, restore=False):
        """Select a trusted checked archive or resume its exact active transition."""
        self._transport()
        sequence = self._check_attempt(checked, attempt)
        _live_inventory(checked)
        for _ in range(3):
            head, entries, state = self._latest_state()
            active = state["active"]
            same = _identity_matches(active, checked.identity) and active["attemptSequence"] == sequence
            if resume and active and active["transition"] == "restoring":
                _require(active["failedToken"][0] == checked.identity["releaseId"] and active["attemptSequence"] == sequence,
                         "active restoration does not belong to this checked failure")
                pending = {"generation": active["failedToken"][1], "active": checked.identity}
                rollback = self._recovery_result(pending, attempt, lambda: self._restore(pending, attempt))
                raise PublicationFailed({"status": "failed", **checked.identity, "rollback": rollback})
            if resume and active is None and state.get("legacyRescue", {}).get("failedToken", [None])[0] == checked.identity["releaseId"]:
                _require(state.get("lastAttemptSequence") == sequence, "legacy rescue belongs to a different checked attempt")
                failed = {"generation": state["legacyRescue"]["failedToken"][1], "active": checked.identity}
                rescue = self._recovery_result(failed, attempt, lambda: self._verify_legacy_restore(head, state, attempt))
                raise PublicationFailed({"status": "failed", **checked.identity, "rollback": rescue})
            if same:
                selected = state
                break
            if resume or restore or token(state) != expected:
                raise LostSelection("public selection does not match the requested checked transition")
            latest_attempt = self.git.pointer(entries, ATTEMPT_PATH)
            if (latest_attempt is not None and sequence < latest_attempt["sequence"]
                    or sequence <= state.get("lastAttemptSequence", 0)):
                raise LostSelection("the checked artifact belongs to an older public attempt")
            decision, pending = begin_pending(state, expected, checked.identity, sequence)
            if decision != "pending":
                raise LostSelection("checked attempt did not obtain a newer public selection")
            if state["verified"] is None:
                prior = active.get("legacyPredecessor") if active else head
                _require(prior and self.git.ancestor(prior, head), "first publication does not retain the public legacy snapshot")
                self._legacy_paths(prior)
                pending["active"]["legacyPredecessor"] = prior
            else:
                self.retained(state["verified"])
            try:
                selected = self._write_selection(head, entries, self.git.candidate_entries(checked), pending,
                                                 "Select independently checked public release bytes")
                break
            except LostSelection:
                continue
        else:
            raise LostSelection("checked candidate lost its bounded public branch compare-and-swap")
        if restore:
            _require(selected["active"]["transition"] == "pending", "manual recovery requires a pending checked generation")
            rollback = self._recovery_result(selected, attempt, lambda: self._restore(selected, attempt))
            raise PublicationFailed({"status": "failed", **checked.identity, "rollback": rollback})
        try:
            live, required = self._verify(checked, selected)
        except LostSelection:
            raise
        except ReleaseError:
            if selected["active"]["transition"] == "verified":
                raise
            rollback = self._recovery_result(selected, attempt, lambda: self._restore(selected, attempt))
            raise PublicationFailed({"status": "failed", "failureStage": "live_verification", **checked.identity,
                                     "rollback": rollback}) from None
        self._record_verified(selected, live, required, attempt)
        return {"status": "verified", "live": live, "statusPointer": self._check_status_live(selected, checked)}
