"""Shared identity and byte checks for semantic candidate evidence."""

import re
from pathlib import Path

from tilepipe.evidence import observation_state, parse_json, verify_observation
from tilepipe.release_archive import MIB, ReleaseError, digest_file, require_digest, safe_path


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ReleaseError(message)


def source_is_valid(source_sha: str) -> bool:
    return isinstance(source_sha, str) and re.fullmatch(r"[a-f0-9]{40}", source_sha) is not None


def artifact(root: Path, name: str, digest: str | None = None) -> Path:
    path = root
    for component in safe_path(name):
        path = path / component
        require(not path.is_symlink() and not path.is_junction(), "linked candidate evidence is not permitted")
    require(path.is_file(), f"candidate evidence file missing: {name}")
    if digest is not None:
        require(digest_file(path) == require_digest(digest), f"candidate evidence bytes differ: {name}")
    return path


def document(root: Path, name: str, digest: str | None = None) -> dict:
    path = artifact(root, name, digest)
    require(0 < path.stat().st_size <= 4 * MIB, f"candidate evidence JSON size is invalid: {name}")
    value = parse_json(path.read_bytes())
    require(isinstance(value, dict), f"candidate evidence must be an object: {name}")
    return value


def checked_observation(root, observations, trusted_plan, role, *, content_id, source_sha):
    require_digest(content_id)
    require(source_is_valid(source_sha), "candidate evidence has no authenticated source commit")
    require(role in observations and role in trusted_plan, f"required {role} observation is unavailable")
    observation = observations[role]
    identity = verify_observation(observation, root)
    record = observation["record"]
    requirement = trusted_plan[role]
    context = {**requirement["context"], "content_id": content_id}
    require(record["source_commit"] == source_sha and record["kind"] == requirement["kind"]
            and record["status"] == "pass" and observation_state(observation, context, root) == "current",
            f"required {role} observation is stale or failed")
    return identity, {entry["path"]: entry["sha256"] for entry in record["artifacts"]}


def native_record(root, observations, trusted_plan, role, name, kind, *, content_id, source_sha):
    _, references = checked_observation(root, observations, trusted_plan, role, content_id=content_id, source_sha=source_sha)
    require(name in references and name in trusted_plan[role].get("required_artifacts", ()),
            f"{role} does not declare its native evidence artifact")
    value = document(root, name, references[name])
    require(value.get("schema") == 1 and value.get("kind") == kind and value.get("content_id") == content_id
            and value.get("source_sha") == source_sha, f"{role} native evidence identity is invalid")
    return value, references
