"""Read-only joins between the frozen tree, independent plan and visible evidence."""
from pathlib import Path

from tilepipe.evidence import canonical_bytes, manifest_id, parse_json
from tilepipe.evidence_index import build_evidence_index, release_info
from tilepipe.release_archive import ReleaseError, digest_file, tree_files


def verify_frozen_candidate(candidate: Path, source_inputs: Path, witness: dict) -> None:
    manifest_path = candidate / "content-manifest.json"
    manifest = parse_json(manifest_path.read_bytes())
    if (manifest_id(manifest) != witness["content_id"] or manifest["kind"] != "content"
            or digest_file(manifest_path) != witness["content_manifest_sha256"]):
        raise ReleaseError("Candidate does not match the independently authenticated freeze")
    source = {row["path"]: row["sha256"] for row in tree_files(source_inputs)}
    planned_source = {row["path"]: row["sha256"] for row in manifest["files"] if row["scope"] == "source"}
    if source != planned_source:
        raise ReleaseError("Candidate source inputs differ from the freeze")
    actual = {row["path"]: row for row in tree_files(candidate)}
    frozen = {row["path"]: row for row in witness["runtime_files"]}
    if len(frozen) != len(witness["runtime_files"]) or any(actual.get(path) != row for path, row in frozen.items()):
        raise ReleaseError("Candidate changed an exact frozen runtime file")
    for row in manifest["files"]:
        if row["scope"] == "runtime" and (row["path"] not in frozen or frozen[row["path"]]["sha256"] != row["sha256"]):
            raise ReleaseError("Frozen inventory does not cover the content manifest")
    expected_info = release_info(content_id=witness["content_id"], source_commit=witness["source_sha"],
                                 freeze_run_id=witness["producer"]["run_id"])
    if parse_json((candidate / "release-info.json").read_bytes()) != expected_info:
        raise ReleaseError("Visible release information does not identify the freeze")


def verify_visible_evidence(candidate: Path, roles: dict, *, content_id: str) -> tuple[dict, dict]:
    index = parse_json((candidate / "data/evidence.json").read_bytes())
    items = list(index["projectObservations"])
    items.extend(item for profiles in index["contexts"].values() for context in profiles.values()
                 for item in context["observations"])
    paths = {item["role"]: item["path"] for item in items}
    if len(paths) != len(items) or paths.keys() != roles.keys():
        raise ReleaseError("Visible evidence roles are missing, duplicated or unexpected")
    expected = build_evidence_index(candidate, paths, roles, content_id=content_id)
    if canonical_bytes(index) != canonical_bytes(expected):
        raise ReleaseError("Visible evidence altered an observation or its context")
    observations = {role: parse_json((candidate / path).read_bytes()) for role, path in paths.items()}
    for role, pack in observations.items():
        record = pack["record"]
        declared = {row["path"] for row in record["artifacts"] + record["raw_samples"]}
        if not set(roles[role].get("required_artifacts", ())) <= declared:
            raise ReleaseError("Visible observation omits a required exact artifact")
    return paths, observations
