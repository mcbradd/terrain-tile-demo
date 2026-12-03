"""Portable identities and byte-verification for detached evidence and release records."""

import hashlib
import json
import math
import re
import subprocess
from collections.abc import Mapping
from copy import deepcopy
from datetime import datetime
from decimal import Decimal
from pathlib import Path

from tilepipe import config
from tilepipe.hashing import sha256_file

SCHEMA = 1
CONTENT_DETACHED = {
    "content-manifest.json": "detached-content-manifest",
    "content-manifest.sha256": "detached-content-digest",
}
RELEASE_DETACHED = {
    "release-manifest.json": "detached-release-manifest",
    "release-manifest.sha256": "detached-release-digest",
}
_MUTABLE = {"status/attempt.json", "status/verified-release.json", "status/deployed.json"}
_CONTENT_EXCLUSION_REASONS = {
    "observation", "report", "media", "caption", "transcript", "documentation", "verification-only",
}
_PATH_PART = re.compile(r"[A-Za-z0-9_.-]+")
_DEVICE = re.compile(r"(?i)(aux|con|nul|prn|com[0-9]|lpt[0-9])(?:[.]|$)")
_COMMIT = re.compile(r"(?:[a-f0-9]{40}|[a-f0-9]{64})")
_SAFE_INTEGER = (1 << 53) - 1
_MATCH_FIELDS = ("content_id", "checker_hash", "workload_hash", "environment", "measurement_scope")
_CONTEXT_FIELDS = ("aoi", "profile", "workload_id")


class EvidenceError(ValueError):
    """Contract violation or evidence that disagrees with the staged bytes."""


def _number(value: int | float) -> str:
    if isinstance(value, int) or value.is_integer():
        if abs(value) > _SAFE_INTEGER:
            raise EvidenceError("integer outside the portable JSON range")
        return str(int(value))
    if not math.isfinite(value):
        raise EvidenceError("nonfinite JSON number")
    shortest = repr(value)
    if abs(value) >= 1e-6:
        return format(Decimal(shortest), "f")
    mantissa, exponent = shortest.split("e")
    return f"{mantissa}e{int(exponent)}"


def _canonical(value) -> str:
    if value is None or isinstance(value, (str, bool)):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, (int, float)):
        return _number(value)
    if isinstance(value, list):
        return "[" + ",".join(_canonical(item) for item in value) + "]"
    if isinstance(value, dict) and all(isinstance(key, str) for key in value):
        keys = sorted(value, key=lambda key: key.encode("utf-16be"))
        return "{" + ",".join(_canonical(key) + ":" + _canonical(value[key]) for key in keys) + "}"
    raise EvidenceError(f"unsupported JSON value: {type(value).__name__}")


def canonical_bytes(value) -> bytes:
    """Compact UTF-8 JSON, with UTF-16 key order and portable numeric spelling."""
    try:
        return _canonical(value).encode("utf-8")
    except (UnicodeError, RecursionError) as exc:
        raise EvidenceError("invalid Unicode or JSON nesting") from exc


def _unique_keys(pairs: list[tuple[str, object]]) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise EvidenceError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def parse_json(data: bytes):
    """Decode evidence without accepting ambiguous keys or nonportable values."""
    try:
        value = json.loads(data.decode("utf-8"), object_pairs_hook=_unique_keys)
        canonical_bytes(value)
        return value
    except (UnicodeError, ValueError, RecursionError) as exc:
        if isinstance(exc, EvidenceError):
            raise
        raise EvidenceError(f"invalid evidence JSON: {exc}") from exc


def _hash(value) -> str:
    return hashlib.sha256(canonical_bytes(value)).hexdigest()


def _validate(schema: str, value) -> None:
    canonical_bytes(value)
    errors = config.schema_errors(value, schema)
    if errors:
        raise EvidenceError(f"{schema}: {errors[0]}")


def _path_parts(path: str) -> list[str]:
    parts = path.split("/")
    if any(not _PATH_PART.fullmatch(part) or part.endswith(".") or _DEVICE.match(part) for part in parts):
        raise EvidenceError(f"unsafe relative path: {path!r}")
    return parts


def _paths(paths) -> None:
    leaves = set()
    directories = {}
    for path in paths:
        parts = _path_parts(path)
        folded = path.lower()
        if folded in leaves or folded in directories:
            raise EvidenceError(f"duplicate or ambiguous path: {path!r}")
        for depth in range(1, len(parts)):
            directory = "/".join(parts[:depth])
            key = directory.lower()
            if key in leaves or directories.setdefault(key, directory) != directory:
                raise EvidenceError(f"ambiguous path component: {directory!r}")
        leaves.add(folded)


def _mutable(path: str) -> bool:
    return path.lower() in _MUTABLE


def _link(path: Path) -> bool:
    return path.is_symlink() or path.is_junction()


def _root(root: Path) -> None:
    if _link(root) or not root.is_dir():
        raise EvidenceError(f"expected a regular staging directory: {root}")


def _staged_files(root: Path) -> dict[str, Path]:
    _root(root)
    files = {}
    for directory, subdirs, names in root.walk(on_error=_read_error):
        for name in [*subdirs, *names]:
            path = directory / name
            if _link(path):
                raise EvidenceError(f"linked staging entry: {path.relative_to(root).as_posix()}")
        for name in names:
            path = directory / name
            relative = path.relative_to(root).as_posix()
            if not path.is_file() or _mutable(relative):
                raise EvidenceError(f"non-immutable staging entry: {relative}")
            files[relative] = path
    _paths(files)
    return files


def _read_error(exc: OSError) -> None:
    raise EvidenceError(f"cannot read staged evidence: {exc}") from exc


def _sha256_file(path: Path) -> str:
    try:
        return sha256_file(path)
    except OSError as exc:
        _read_error(exc)


def _inventory(scope: str, root: Path, automatic: Mapping[str, str], exclusions: Mapping[str, str]):
    staged = _staged_files(root)
    _paths([*automatic, *exclusions])
    for path, reason in exclusions.items():
        if path not in staged or reason not in _CONTENT_EXCLUSION_REASONS:
            raise EvidenceError(f"invalid exact exclusion: {scope}/{path} ({reason})")
    omitted = {**automatic, **exclusions}
    _paths([*omitted, *(path for path in staged if path not in omitted)])
    included = [
        {"scope": scope, "path": path, "sha256": _sha256_file(file)}
        for path, file in staged.items() if path not in omitted
    ]
    excluded = [{"scope": scope, "path": path, "reason": reason} for path, reason in omitted.items()]
    return included, excluded


def _inventory_key(entry: dict) -> tuple[str, str]:
    return entry["scope"], entry["path"]


def _identity(kind: str, files: list[dict]) -> str:
    return _hash({"schema": SCHEMA, "kind": kind, "files": sorted(files, key=_inventory_key)})


def _manifest(kind: str, *inventories) -> dict:
    files = sorted((file for included, _ in inventories for file in included), key=_inventory_key)
    exclusions = sorted((entry for _, excluded in inventories for entry in excluded), key=_inventory_key)
    manifest = {"schema": SCHEMA, "kind": kind, f"{kind}_id": _identity(kind, files),
                "files": files, "exclusions": exclusions}
    manifest_id(manifest)
    return manifest


def build_content_manifest(
    source: Path, runtime: Path, *, source_exclusions: Mapping[str, str] | None = None,
    runtime_exclusions: Mapping[str, str] | None = None,
) -> dict:
    """Seal staged source inputs and runtime files with exact, reasoned exclusions."""
    return _manifest(
        "content",
        _inventory("source", source, {}, source_exclusions or {}),
        _inventory("runtime", runtime, {**CONTENT_DETACHED, **RELEASE_DETACHED}, runtime_exclusions or {}),
    )


def build_release_manifest(publication: Path) -> dict:
    """Seal the complete immutable publication tree; only the release self-files are excluded."""
    return _manifest("release", _inventory("publication", publication, RELEASE_DETACHED, {}))


def manifest_id(manifest: dict) -> str:
    """Verify a detached manifest's schema, namespaces, paths, and identity."""
    _validate("evidence/manifest", manifest)
    kind = manifest["kind"]
    scopes = {"source", "runtime"} if kind == "content" else {"publication"}
    all_entries = manifest["files"] + manifest["exclusions"]
    if {entry["scope"] for entry in manifest["files"]} != scopes:
        raise EvidenceError(f"{kind} manifest must include files for {', '.join(sorted(scopes))}")
    for scope in scopes:
        _paths(entry["path"] for entry in all_entries if entry["scope"] == scope)
    if any(entry["scope"] not in scopes or _mutable(entry["path"]) for entry in all_entries):
        raise EvidenceError("invalid manifest scope or mutable status path")
    if any(entries != sorted(entries, key=_inventory_key) for entries in (manifest["files"], manifest["exclusions"])):
        raise EvidenceError("manifest entries must be sorted by scope and path")

    automatic_scope = "runtime" if kind == "content" else "publication"
    automatic = {**CONTENT_DETACHED, **RELEASE_DETACHED} if kind == "content" else RELEASE_DETACHED
    exclusions = {(entry["scope"], entry["path"]): entry["reason"] for entry in manifest["exclusions"]}
    for path, reason in automatic.items():
        if exclusions.pop((automatic_scope, path), None) != reason:
            raise EvidenceError(f"missing detached exclusion: {path}")
    if exclusions and (kind == "release" or not set(exclusions.values()) <= _CONTENT_EXCLUSION_REASONS):
        raise EvidenceError("invalid manifest exclusions")
    computed = _identity(kind, manifest["files"])
    if manifest[f"{kind}_id"] != computed:
        raise EvidenceError(f"{kind} manifest digest mismatch")
    return computed


def verify_content_manifest(
    manifest: dict, source: Path, runtime: Path, *, source_exclusions: Mapping[str, str] | None = None,
    runtime_exclusions: Mapping[str, str] | None = None,
) -> str:
    """Check the complete staged trees against the caller's independent exclusion inventory."""
    digest = manifest_id(manifest)
    if manifest != build_content_manifest(source, runtime, source_exclusions=source_exclusions,
                                          runtime_exclusions=runtime_exclusions):
        raise EvidenceError("content manifest differs from staged inputs or exclusion policy")
    return digest


def verify_release_manifest(manifest: dict, publication: Path) -> str:
    """Check every published byte and reject extra, missing, or incorrectly excluded files."""
    digest = manifest_id(manifest)
    if manifest != build_release_manifest(publication):
        raise EvidenceError("release manifest differs from staged publication")
    return digest


def require_clean_source(root: Path, source_commit: str) -> None:
    """Require the requested commit at HEAD with no unrecorded tracked or untracked changes."""
    if not _COMMIT.fullmatch(source_commit):
        raise EvidenceError("expected an exact lowercase source commit hash")

    def git(*args: str) -> bytes:
        try:
            return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True).stdout
        except (OSError, subprocess.CalledProcessError) as exc:
            raise EvidenceError("cannot verify the staged source Git worktree") from exc

    if git("rev-parse", "--verify", "HEAD").strip() != source_commit.encode("ascii"):
        raise EvidenceError("source commit does not match Git HEAD")
    # ls-files -v marks assume-unchanged entries lowercase and skip-worktree entries S (or s).
    index_entries = git("ls-files", "-v", "-z", "--", ":/").split(b"\0")
    if any(entry[:1] == b"S" or entry[:1].islower() for entry in index_entries):
        raise EvidenceError("source index flags suppress tracked file checks")
    if git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"):
        raise EvidenceError("source worktree contains unrecorded changes")


def _validate_record(record: dict) -> None:
    _validate("evidence/observation", {"observation_id": "0" * 64, "record": record})


def _normalized_record(record: dict) -> dict:
    _validate_record(record)
    if not _COMMIT.fullmatch(record["source_commit"]):
        raise EvidenceError("expected an exact lowercase source commit hash")
    normalized = deepcopy(record)
    try:
        capture = datetime.fromisoformat(record["captured_utc"])
    except ValueError as exc:
        raise EvidenceError("invalid UTC observation capture time") from exc
    normalized["captured_utc"] = capture.isoformat().replace("+00:00", "Z")
    all_paths = {}
    for key in ("artifacts", "raw_samples"):
        refs = normalized[key]
        _paths(ref["path"] for ref in refs)
        for ref in refs:
            path = ref["path"]
            if all_paths.setdefault(path, ref["sha256"]) != ref["sha256"]:
                raise EvidenceError(f"conflicting artifact hashes: {path}")
        normalized[key] = sorted(refs, key=lambda ref: ref["path"])
    _paths(all_paths)
    if any(_mutable(path) for path in all_paths):
        raise EvidenceError("mutable status cannot be observation evidence")
    return normalized


def build_observation(record: dict) -> dict:
    """Normalize the record and bind its checked values plus raw sample references."""
    normalized = _normalized_record(record)
    return {"observation_id": _hash({"kind": "observation", "record": normalized}), "record": normalized}


def _artifact_file(root: Path, relative: str) -> Path:
    path = root
    for part in _path_parts(relative):
        path = path / part
        if _link(path):
            raise EvidenceError(f"linked observation artifact: {relative}")
    if not path.is_file():
        raise EvidenceError(f"missing observation artifact: {relative}")
    return path


def verify_observation(observation: dict, artifact_root: Path | None = None) -> str:
    """Verify the normalized observation ID and, when supplied, exact artifact bytes."""
    _validate("evidence/observation", observation)
    built = build_observation(observation["record"])
    if built["observation_id"] != observation["observation_id"]:
        raise EvidenceError("observation digest mismatch")
    if artifact_root is not None:
        _root(artifact_root)
        record = built["record"]
        refs = {ref["path"]: ref["sha256"] for ref in record["artifacts"] + record["raw_samples"]}
        for path, digest in refs.items():
            if _sha256_file(_artifact_file(artifact_root, path)) != digest:
                raise EvidenceError(f"observation artifact digest mismatch: {path}")
    return built["observation_id"]


def observation_state(
    observation: dict | None, expected: Mapping[str, object], artifact_root: Path | None = None,
) -> str:
    """Classify applicability. Missing or malformed expected context is unavailable."""
    if observation is None:
        return "missing"
    try:
        verify_observation(observation, artifact_root)
    except EvidenceError:
        return "invalid"
    record = observation["record"]
    if not isinstance(expected, Mapping):
        return "unavailable"
    try:
        context = {key: expected[key] for key in (*_CONTEXT_FIELDS, *_MATCH_FIELDS)}
        _validate_record({**record, **context})
    except (KeyError, EvidenceError):
        return "unavailable"
    if any(record[key] != context[key] for key in _CONTEXT_FIELDS):
        return "mismatched"
    if record["kind"] == "historical":
        return "historical"
    if any(canonical_bytes(record[key]) != canonical_bytes(context[key]) for key in _MATCH_FIELDS):
        return "stale"
    if record["status"] in {"unavailable", "skipped"}:
        return "unavailable"
    return "current"
