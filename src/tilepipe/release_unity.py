"""Verify the licensed Unity input draft against an independent portable build."""

from hashlib import sha256
from pathlib import Path
import re

from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_archive import MIB, ReleaseError, digest_file, extract_verified, inventory, require_digest, tree_files

UNITY_ASSETS = {"unity-web.zip", "unity-input-manifest.json", "unity-packages-lock.json", "unity-editor-evidence.json"}
UNITY_FILES = {"index.html", *(f"Build/web.{suffix}" for suffix in ("data", "framework.js", "loader.js", "wasm"))}
UNITY_PROJECT = Path("integrations/unity")
UNITY_EDITOR = "6000.3.9f1"
AOIS = ["anza_borrego_01", "st_helens_01"]
FULL_UNITY_BYTES = 64 * MIB
_PROJECT_DIRS = ("Assets/Editor", "Assets/Plugins", "Assets/TerrainCompanion", "Assets/Tests",
                 "Assets/WebGLTemplates", "Packages", "tools")
_SHA = re.compile(r"[a-f0-9]{40}")


def source_sha(value) -> str:
    if not isinstance(value, str) or not _SHA.fullmatch(value):
        raise ReleaseError("expected an exact verified Git source SHA")
    return value


def unity_project_identity(project: Path) -> dict:
    paths = ["ProjectSettings/ProjectVersion.txt"]
    for group in _PROJECT_DIRS:
        base = project / group
        # These are the portable directories mirrored by the licensed build helper.
        if base.exists():
            for record in tree_files(base):
                if not record["path"].endswith(".pyc"):
                    paths.append(f"{group}/{record['path']}")
        metadata = project / f"{group}.meta"
        if group.startswith("Assets/") and metadata.is_file():
            paths.append(metadata.relative_to(project).as_posix())
    records = []
    for path in sorted(paths):
        source = project / path
        if source.is_symlink() or source.is_junction():
            raise ReleaseError("linked Unity project input")
        text = source.read_bytes().decode("utf-8-sig").replace("\r\n", "\n")
        records.append({"path": path, "sha256": sha256(text.encode("utf-8")).hexdigest()})
    ledger = "".join(f'{row["sha256"]}  {row["path"]}\n' for row in records)
    return {"algorithm": "sha256-utf8-lf-sorted-v1", "sha256": sha256(ledger.encode()).hexdigest(), "files": records}


def _check(condition: bool, reason: str) -> None:
    if not condition:
        raise ReleaseError(reason)


def _receipts(evidence, raw_manifest, manifest_sha, lock_sha, project) -> list[dict]:
    _check(type(evidence["schema"]) is int and evidence["schema"] == 1 and evidence["archive_file"] == "unity-web.zip",
           "unsupported Unity Editor receipt schema")
    _check(evidence["editor"] == UNITY_EDITOR and evidence["web_built"] is True and
           evidence["build_environment"] == "locally licensed Editor" and type(evidence["checks"]) is int
           and evidence["checks"] > 0, "licensed Unity Web build proof is missing")
    _check(evidence["source_sha"] == raw_manifest["source_sha"] and evidence["aois"] == AOIS,
           "Unity receipt belongs to a different source or AOI set")
    _check(evidence["input_manifest_sha256"] == manifest_sha and evidence["package_lock_sha256"] == lock_sha and
           evidence["project_source"] == project, "Unity receipt inputs do not match the trusted project or package lock")
    edit = evidence["editmode"]
    _check(edit["editor"] == UNITY_EDITOR and edit["package_lock_sha256"] == lock_sha and
           edit["project_source_sha256"] == project["sha256"] and type(edit["passed"]) is int and edit["passed"] > 0 and
           edit["failed"] == edit["skipped"] == 0, "Unity Editor test results are stale or incomplete")
    files = evidence["web_files"]
    entries = inventory(files, max_files=len(UNITY_FILES), max_bytes=FULL_UNITY_BYTES)
    _check(entries.keys() == UNITY_FILES, "Unity Web runtime file set differs from its approved layout")
    counted = sum(row["bytes"] for row in files)
    inventory_sha = sha256(canonical_bytes(files)).hexdigest()
    _check(evidence["web_inventory_sha256"] == inventory_sha and evidence["web_download_bytes"] == counted,
           "Unity Web size or inventory proof differs")
    browser = evidence["browser"]
    _check(browser["inputManifestSha256"] == manifest_sha and browser["webInventorySha256"] == inventory_sha and
           browser["aois"] == AOIS and browser["materials"] == ["terrain", "class"], "Unity browser result is stale or incomplete")
    _check(browser["wasmMime"] == "application/wasm" and browser["checkedWebFiles"] == len(entries) and
           browser["fullWebBytes"] == browser["uniqueRequestedBytes"] == counted and
           0 < browser["firstInteractiveMs"] <= 60_000 and
           browser["shaping"] == {"downloadBitsPerSecond": 20_000_000, "latencyMs": 100, "cache": "disabled"},
           "Unity browser proof misses the required size, startup or serving conditions")
    return files


def verify_unity_draft(draft: Path, expected_input: Path, project: Path, output: Path, *,
                       commit: str, manifest_sha: str) -> dict:
    """Accept exactly the four typed draft assets and independently verify bound bytes.

    The expected_input is made by the trusted hosted stage_inputs.py for the
    exact checkout and its built portable trees, never from the draft.
    """
    source_sha(commit)
    require_digest(manifest_sha, "Unity input-manifest digest")
    assets = {file["path"]: file for file in tree_files(draft)}
    _check(assets.keys() == UNITY_ASSETS, "Unity draft must contain exactly its four allowlisted assets")
    _check(assets["unity-input-manifest.json"]["sha256"] == manifest_sha, "Unity input manifest digest mismatch")
    try:
        raw_manifest = parse_json((draft / "unity-input-manifest.json").read_bytes())
        expected = parse_json(expected_input.read_bytes())
        _check(raw_manifest == expected and type(raw_manifest["schema"]) is int and raw_manifest["schema"] == 1 and
               raw_manifest["source_sha"] == commit and raw_manifest["profile"] == "workstation" and
               [row["id"] for row in raw_manifest["aois"]] == AOIS,
               "Unity portable inputs do not match the independently staged source")
        inventory(raw_manifest["files"], max_files=512, max_bytes=512 * MIB)
        lock_sha = digest_file(project / "Packages/packages-lock.json")
        _check(assets["unity-packages-lock.json"]["sha256"] == lock_sha, "Unity package lock differs")
        receipts = parse_json((draft / "unity-editor-evidence.json").read_bytes())
        files = _receipts(receipts, raw_manifest, manifest_sha, lock_sha, unity_project_identity(project))
        archive = assets["unity-web.zip"]
        _check(receipts["archive_sha256"] == archive["sha256"] and receipts["archive_bytes"] == archive["bytes"],
               "Unity archive differs from the licensed receipt")
        extract_verified(draft / "unity-web.zip", output, files, max_files=len(UNITY_FILES), max_bytes=FULL_UNITY_BYTES)
    except (KeyError, TypeError, UnicodeError) as exc:
        raise ReleaseError("incomplete or malformed Unity input proof") from exc
    return {"source_sha": commit, "manifest_sha256": manifest_sha, "archive_sha256": archive["sha256"],
            "package_lock_sha256": lock_sha, "editor_evidence_sha256": assets["unity-editor-evidence.json"]["sha256"],
            "web_inventory_sha256": receipts["web_inventory_sha256"], "web_download_bytes": receipts["web_download_bytes"]}
