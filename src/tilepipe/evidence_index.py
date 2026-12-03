"""Project verified observations without rewriting their signed context or identity."""
from pathlib import Path
import re

from tilepipe.evidence import observation_state, parse_json, verify_observation
from tilepipe.release_archive import ReleaseError, require_digest, safe_path

AOIS = ("anza_borrego_01", "st_helens_01")
PROFILES = ("workstation", "mobile_ar", "integrated_laptop")


def build_evidence_index(root: Path, observations: dict, plan: dict, *, content_id: str) -> dict:
    require_digest(content_id)
    if not observations or observations.keys() != plan.keys():
        raise ReleaseError("evidence index requires every planned observation")
    output = {"schema": 1, "contexts": {
        aoi: {profile: {"schema": 1, "aoi": aoi, "profile": profile, "contentId": content_id,
                         "observations": []} for profile in PROFILES} for aoi in AOIS},
              "projectObservations": []}
    seen = set()
    for role, path in sorted(observations.items()):
        if not re.fullmatch(r"evidence/observations/[a-z0-9][a-z0-9_-]*\.json", path) or path in seen:
            raise ReleaseError("evidence index observation path is invalid or reused")
        seen.add(path)
        location = root.joinpath(*safe_path(path))
        if location.is_symlink() or location.is_junction():
            raise ReleaseError("evidence index cannot read linked observations")
        observation = parse_json(location.read_bytes())
        identity = verify_observation(observation, root)
        record = observation["record"]
        requirement = plan[role]
        if (record["kind"] != requirement["kind"] or record["status"] != "pass"
                or observation_state(observation, {**requirement["context"], "content_id": content_id}, root) != "current"):
            raise ReleaseError("evidence index observation is failed or stale")
        item = {"role": role, "label": requirement.get("label", role), "record": record,
                "observationId": identity, "applicability": "current", "path": path}
        if record["aoi"] in AOIS and record["profile"] in PROFILES:
            output["contexts"][record["aoi"]][record["profile"]]["observations"].append(item)
        else:
            # Project-wide records keep their original context. They must never
            # acquire a fabricated per-AOI performance claim by projection.
            output["projectObservations"].append(item)
    return output


def release_info(*, content_id: str, source_commit: str, freeze_run_id: int) -> dict:
    require_digest(content_id)
    if not re.fullmatch(r"[a-f0-9]{40}", source_commit) or type(freeze_run_id) is not int or freeze_run_id <= 0:
        raise ReleaseError("invalid immutable release information")
    # releaseId comes from release-manifest.json after sealing, avoiding a cycle.
    return {"schema": 1, "contentId": content_id, "sourceCommit": source_commit, "freezeRunId": freeze_run_id}
