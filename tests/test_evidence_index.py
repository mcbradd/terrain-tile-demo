from copy import deepcopy
from pathlib import Path

import pytest

from tilepipe.evidence import parse_json, build_observation, canonical_bytes
from tilepipe.evidence_index import build_evidence_index, release_info
from tilepipe.release_archive import ReleaseError


def setup(tmp_path, *, aoi="anza_borrego_01", profile="mobile_ar"):
    vector = parse_json((Path(__file__).parent / "fixtures/evidence/v1/contract.json").read_bytes())
    for name, content in vector["runtime"].items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content.encode("utf-8"))
    record = deepcopy(vector["observations"][0]["record"])
    record.update(aoi=aoi, profile=profile)
    observation = build_observation(record)
    relative = "evidence/observations/fixture.json"
    path = tmp_path / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(canonical_bytes(observation))
    plan = {"fixture": {"kind": record["kind"], "context": {key: record[key] for key in (
        "aoi", "profile", "workload_id", "workload_hash", "checker_hash", "environment", "measurement_scope")}}}
    return observation, {"fixture": relative}, plan


def test_projection_preserves_exact_context_and_record_identity(tmp_path):
    original, paths, plan = setup(tmp_path)
    result = build_evidence_index(tmp_path, paths, plan, content_id=original["record"]["content_id"])
    item = result["contexts"]["anza_borrego_01"]["mobile_ar"]["observations"][0]
    assert item["record"] == original["record"]
    assert item["observationId"] == original["observation_id"]
    assert result["contexts"]["st_helens_01"]["mobile_ar"]["observations"] == []


def test_project_record_is_not_relabelled_as_per_aoi_proof(tmp_path):
    original, paths, plan = setup(tmp_path, aoi="project", profile="all")
    result = build_evidence_index(tmp_path, paths, plan, content_id=original["record"]["content_id"])
    assert result["projectObservations"][0]["record"]["aoi"] == "project"
    assert not any(context["observations"] for profiles in result["contexts"].values() for context in profiles.values())


def test_stale_observation_cannot_become_current_through_projection(tmp_path):
    _, paths, plan = setup(tmp_path)
    with pytest.raises(ReleaseError, match="stale"):
        build_evidence_index(tmp_path, paths, plan, content_id="0" * 64)


def test_release_info_avoids_self_referential_release_id():
    info = release_info(content_id="a" * 64, source_commit="b" * 40, freeze_run_id=12)
    assert "releaseId" not in info
    with pytest.raises(ReleaseError):
        release_info(content_id="a" * 64, source_commit="b" * 40, freeze_run_id=True)
