"""Trusted GitHub metadata intake for release drafts and freeze run artifacts."""

from hashlib import sha256
import json
from pathlib import Path
import re
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from tilepipe.release_archive import MIB, ReleaseError, require_digest

REPOSITORY = "mcbradd/terrain-tile-demo"
API = "https://api.github.com"
FREEZE_WORKFLOW = ".github/workflows/freeze-runtime.yml"
FINALIZE_WORKFLOW = ".github/workflows/release-candidate.yml"
UNITY_DRAFT = {"unity-web.zip": 65 * MIB, "unity-input-manifest.json": MIB,
               "unity-packages-lock.json": MIB, "unity-editor-evidence.json": MIB}
EVIDENCE_DRAFT = {"release-evidence.zip": 128 * MIB, "release-evidence-manifest.json": MIB}


def numeric_id(value) -> int:
    if type(value) is int and 0 < value < (1 << 53):
        return value
    if isinstance(value, str) and re.fullmatch("[1-9][0-9]{0,15}", value):
        return numeric_id(int(value))
    raise ReleaseError("expected a positive GitHub numeric ID")


def exact_sha(value) -> str:
    if not isinstance(value, str) or not re.fullmatch("[0-9a-f]{40}", value):
        raise ReleaseError("expected an exact GitHub source SHA")
    return value


def verified_dispatch(*, repository, ref, event_name, event_sha, requested_sha) -> str:
    commit = exact_sha(requested_sha)
    if (repository, ref, event_name, event_sha) != (REPOSITORY, "refs/heads/main", "workflow_dispatch", commit):
        raise ReleaseError("release dispatch is not bound to this repository's exact trusted main commit")
    return commit


def draft_asset_ids(metadata: dict, release_id, source_commit: str, limits: dict) -> dict[str, dict]:
    exact_sha(source_commit)
    release_id = numeric_id(release_id)
    expected_url = f"{API}/repos/{REPOSITORY}/releases/{release_id}"
    if (metadata.get("draft") is not True or metadata.get("id") != release_id
            or metadata.get("url") != expected_url or metadata.get("target_commitish") != source_commit):
        raise ReleaseError("release input is not the intended unpublished draft for that commit")
    assets = metadata.get("assets")
    if not isinstance(assets, list) or any(not isinstance(asset, dict) for asset in assets):
        raise ReleaseError("draft asset metadata is missing")
    if len(assets) != len(limits) or {item.get("name") for item in assets} != limits.keys():
        raise ReleaseError("release draft differs from the exact asset allowlist")
    found = {}
    all_ids = set()
    for asset in assets:
        name = asset["name"]
        asset_id = numeric_id(asset.get("id"))
        if (asset_id in all_ids or asset.get("state") != "uploaded"
                or type(asset.get("size")) is not int or not 0 < asset["size"] <= limits[name]):
            raise ReleaseError("draft asset is absent, duplicated, unfinished or above its transfer limit")
        all_ids.add(asset_id)
        digest = asset.get("digest")
        if digest is not None and (not isinstance(digest, str) or not digest.startswith("sha256:")):
            raise ReleaseError("unsupported draft asset digest")
        found[name] = {"id": asset_id, "size": asset["size"],
                       "sha256": require_digest(digest[7:]) if digest is not None else None}
    return found


def trusted_run(run, run_id, workflow: str, *, event: str, success: bool = True) -> dict:
    run_id = numeric_id(run_id)
    if (run.get("id") != run_id or run.get("path") != workflow or run.get("head_branch") != "main"
            or run.get("event") != event or run.get("status") != "completed"
            or run.get("repository", {}).get("full_name") != REPOSITORY
            or run.get("head_repository", {}).get("full_name") != REPOSITORY
            or success and run.get("conclusion") != "success"):
        raise ReleaseError("workflow result is not a terminal trusted-main run of the intended producer")
    return {"id": run_id, "attempt": numeric_id(run.get("run_attempt")), "source_sha": exact_sha(run.get("head_sha"))}


def workflow_artifact(metadata: dict, run_id, name: str, max_bytes: int) -> dict:
    run_id = numeric_id(run_id)
    matches = [row for row in metadata.get("artifacts", ()) if row.get("name") == name]
    if metadata.get("total_count") != len(metadata.get("artifacts", ())) or len(matches) != 1:
        raise ReleaseError(f"trusted run must have one exact {name} artifact in its bounded inventory")
    row, = matches
    if (row.get("expired") is not False or row.get("workflow_run", {}).get("id") != run_id
            or type(row.get("size_in_bytes")) is not int or not 0 < row["size_in_bytes"] <= max_bytes
            or not isinstance(row.get("digest"), str) or not row["digest"].startswith("sha256:")):
        raise ReleaseError("workflow artifact identity or transfer metadata differs")
    return {"id": numeric_id(row.get("id")), "size": row["size_in_bytes"], "sha256": require_digest(row["digest"][7:])}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, newurl):
        return None


class GitHub:
    def __init__(self, token: str):
        if not token:
            raise ReleaseError("GitHub credential is unavailable")
        self._token = token
        self._http = build_opener(_NoRedirect)

    def _request(self, path, accept, *, method="GET", value=None):
        request = Request(f"{API}/repos/{REPOSITORY}/{path}", method=method,
                          data=json.dumps(value).encode() if value is not None else None,
                          headers={"Accept": accept, "Authorization": f"Bearer {self._token}",
                                   "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json"})
        return self._http.open(request, timeout=30)

    def json(self, path, *, method="GET", value=None):
        with self._request(path, "application/vnd.github+json", method=method, value=value) as response:
            data = response.read(2 * MIB + 1)
        if len(data) > 2 * MIB:
            raise ReleaseError("GitHub metadata exceeds its bound")
        return json.loads(data)

    def _download(self, path, target: Path, max_bytes: int, expected_size, expected_hash, *,
                  accept="application/octet-stream"):
        try:
            response = self._request(path, accept)
        except HTTPError as exc:
            if exc.code != 302:
                raise
            url = exc.headers["location"]
            destination = urlsplit(url)
            host = destination.hostname or ""
            if (destination.scheme != "https" or destination.port not in (None, 443)
                    or destination.username or destination.password
                    or not host.endswith((".githubusercontent.com", ".blob.core.windows.net"))):
                raise ReleaseError("GitHub redirected to an unapproved asset host")
            # Signed storage URLs carry their own credentials.
            try:
                response = self._http.open(Request(url), timeout=75)
            except URLError:
                raise ReleaseError("signed GitHub asset storage download failed") from None
        digest, size = sha256(), 0
        with response, target.open("xb") as stream:
            while chunk := response.read(1024 * 1024):
                size += len(chunk)
                if size > max_bytes:
                    raise ReleaseError("asset download exceeds its byte limit")
                digest.update(chunk)
                stream.write(chunk)
        actual_hash = digest.hexdigest()
        if size != expected_size or expected_hash is not None and actual_hash != expected_hash:
            raise ReleaseError("asset download differs from trusted digest or length")
        return actual_hash

    def download_draft(self, release_id: int, source: str, manifest_hash: str, limits: dict, output: Path) -> dict:
        require_digest(manifest_hash)
        assets = draft_asset_ids(self.json(f"releases/{numeric_id(release_id)}"), release_id, source, limits)
        manifest_name, = (name for name in limits if name.endswith("manifest.json"))
        output.mkdir()
        received = {}
        for name in [manifest_name, *(name for name in sorted(assets) if name != manifest_name)]:
            asset = assets[name]
            if name == manifest_name and asset["sha256"] not in (None, manifest_hash):
                raise ReleaseError("draft manifest digest differs from dispatch")
            requested_hash = manifest_hash if name == manifest_name else asset["sha256"]
            path = f'releases/assets/{asset["id"]}'
            received[name] = self._download(path, output / name, limits[name], asset["size"], requested_hash)
        return received

    def download_artifact(self, asset: dict, output: Path, max_bytes: int) -> str:
        return self._download(f'actions/artifacts/{numeric_id(asset["id"])}/zip', output,
                              max_bytes, asset["size"], asset["sha256"], accept="application/vnd.github+json")
