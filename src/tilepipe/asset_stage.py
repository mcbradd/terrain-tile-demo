"""Validate an isolated candidate and its complete, immutable dependency closure."""

from collections.abc import Callable, Mapping
from copy import deepcopy
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
import stat
from subprocess import TimeoutExpired
from types import MappingProxyType

from tilepipe import config
from tilepipe.evidence import canonical_bytes, parse_json

DECLARATION = "staged-tree.json"


class StageError(ValueError):
    """Candidate bytes or metadata violate the staged-tree contract."""


@dataclass(frozen=True)
class StagedAsset:
    record: dict
    digest: str
    files: Mapping[str, bytes]

    @property
    def id(self) -> str:
        return self.record["id"]


def digest_bytes(data: bytes) -> str:
    return sha256(data).hexdigest()


def revision_digest(record: dict, file_hashes: dict) -> str:
    """Bind one revision to its metadata, pinned dependencies, and relative file identities."""
    return digest_bytes(canonical_bytes({"kind": "asset-revision-v1", "asset": record, "files": file_hashes}))


def write_staged_tree(root: Path, candidate: str, assets: list[tuple[dict, Mapping[str, bytes]]]) -> None:
    """Materialize a closed tree in a caller-created empty directory."""
    if any(root.iterdir()):
        raise StageError("staging directory must start empty")
    paths = {f"{record['id']}/{name}": data for record, files in assets for name, data in files.items()}
    manifest = {"schema": 1, "candidate": candidate, "assets": [record for record, _files in assets],
                "files": {name: digest_bytes(data) for name, data in paths.items()}}
    config.check_schema(manifest, "assets/staged-tree", DECLARATION)
    for name, data in paths.items():
        output = root / name
        output.parent.mkdir(parents=True, exist_ok=True)
        with output.open("xb") as file:
            file.write(data)
    with (root / DECLARATION).open("xb") as file:
        file.write(canonical_bytes(manifest))


def _raise_walk_error(exc: OSError) -> None:
    raise exc


def _snapshot(root: Path) -> dict[str, bytes]:
    if root.is_symlink() or root.is_junction() or not root.is_dir():
        raise StageError("staging directory must be a regular directory")
    files = {}
    aliases = set()
    for directory, subdirs, names in root.walk(on_error=_raise_walk_error):
        for name in sorted([*subdirs, *names]):
            path = directory / name
            metadata = path.lstat()
            relative = path.relative_to(root).as_posix()
            if relative.casefold() in aliases or relative.endswith("."):
                raise StageError(f"ambiguous staging entry: {relative}")
            aliases.add(relative.casefold())
            if path.is_junction() or stat.S_ISLNK(metadata.st_mode):
                raise StageError(f"linked staging entry: {relative}")
            if name in subdirs:
                continue
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
                raise StageError(f"non-regular or shared staging file: {relative}")
            files[relative] = path.read_bytes()
    return files


def _check_manifest(files: dict[str, bytes]) -> tuple[dict, dict[str, StagedAsset]]:
    if DECLARATION not in files:
        raise StageError(f"missing {DECLARATION}")
    manifest = parse_json(files[DECLARATION])
    config.check_schema(manifest, "assets/staged-tree", DECLARATION)
    declared = manifest["files"]
    found = {name: digest_bytes(data) for name, data in files.items() if name != DECLARATION}
    if declared.keys() != found.keys():
        raise StageError(f"staged inventory differs; missing {sorted(declared.keys() - found.keys())}, "
                         f"undeclared {sorted(found.keys() - declared.keys())}")
    for name in sorted(found):
        if found[name] != declared[name]:
            raise StageError(f"file digest differs: {name}")

    by_id = {}
    for record in manifest["assets"]:
        asset = record["id"]
        if asset in by_id:
            raise StageError(f"duplicate staged asset ID: {asset}")
        if record["tags"] != sorted(record["tags"]):
            raise StageError(f"tags must be in canonical order: {asset}")
        refs = [ref["id"] for ref in record["dependencies"]]
        if refs != sorted(set(refs)):
            raise StageError(f"dependency IDs must be unique and in canonical order: {asset}")
        by_id[asset] = record
    file_groups = {asset: {} for asset in by_id}
    for name, digest in found.items():
        asset, relative = name.split("/", 1)
        if asset not in by_id:
            raise StageError(f"staged file belongs to an undeclared asset: {name}")
        file_groups[asset][relative] = digest
    if any(not group for group in file_groups.values()):
        raise StageError("every staged asset must own files")
    revisions = {
        asset: StagedAsset(record, revision_digest(record, file_groups[asset]),
                           MappingProxyType({name: files[f"{asset}/{name}"] for name in file_groups[asset]}))
        for asset, record in by_id.items()
    }
    return manifest, revisions


def _dependency_order(candidate: str, revisions: dict[str, StagedAsset]) -> list[StagedAsset]:
    visited = set()
    visiting = set()
    ordered = []

    def visit(asset: str) -> None:
        if asset in visiting:
            raise StageError(f"dependency cycle at {asset}")
        if asset in visited:
            return
        if asset not in revisions:
            raise StageError(f"missing staged asset: {asset}")
        visiting.add(asset)
        revision = revisions[asset]
        for ref in revision.record["dependencies"]:
            visit(ref["id"])
            dependency = revisions[ref["id"]]
            if (ref["revision"], ref["digest"]) != (dependency.record["revision"], dependency.digest):
                raise StageError(f"dependency identity differs: {asset} -> {ref['id']}")
        visiting.remove(asset)
        visited.add(asset)
        ordered.append(revision)

    visit(candidate)
    if visited != revisions.keys():
        raise StageError("staged tree includes assets outside the candidate dependency closure")
    return ordered


def validate_staged_tree(root: Path, gate: Callable[[StagedAsset], dict]) -> tuple[dict, list[StagedAsset]]:
    """Run a trusted gate on each exact snapshotted revision, dependencies first.

    The verdict binds the physical manifest bytes and every staged file. A gate
    reads its immutable byte mapping and returns a structured PASS or FAIL.
    Malformed, unavailable, and timed-out checkers all prevent acceptance.
    """
    result = {"schema": 1, "status": "FAIL", "staged_digest": None, "candidate": None, "checks": []}
    try:
        files = _snapshot(root)
        result["staged_digest"] = digest_bytes(canonical_bytes({
            "kind": "asset-staged-tree-v1",
            "files": {name: digest_bytes(data) for name, data in files.items()},
        }))
        manifest, revisions = _check_manifest(files)
        candidate = manifest["candidate"]
        ordered = _dependency_order(candidate, revisions)
        result["candidate"] = {"id": candidate, "revision": revisions[candidate].record["revision"],
                               "digest": revisions[candidate].digest}
    except (ValueError, OSError, config.UsageError, RecursionError) as exc:
        result["failure"] = {"code": "invalid_staged_tree", "detail": str(exc)}
        return result, []

    for revision in ordered:
        try:
            check = gate(StagedAsset(deepcopy(revision.record), revision.digest, revision.files))
            if not isinstance(check, dict) or check.get("status") not in ("PASS", "FAIL"):
                raise ValueError("gate did not return PASS or FAIL")
            canonical_bytes(check)
        except (TimeoutError, TimeoutExpired):
            result["failure"] = {"code": "checker_timeout", "asset": revision.id}
            return result, []
        except Exception as exc:
            result["failure"] = {"code": "checker_error", "asset": revision.id, "error_type": type(exc).__name__}
            return result, []
        result["checks"].append({"id": revision.id, "revision": revision.record["revision"],
                                 "digest": revision.digest, "result": check})
        if check["status"] == "FAIL":
            result["failure"] = {"code": "asset_gate_failure", "asset": revision.id}
            return result, []
    result["status"] = "PASS"
    return result, ordered
