import json

import pytest

from tilepipe.evidence import verify_observation
from tilepipe.release_archive import ReleaseError
from tools.release import prepare_measurement_evidence as producer


def plan():
    return {"contentId": "a" * 64, "checkerHash": "b" * 64, "cases": [
        {"caseId": f"{cell}/{workload}", "aoi": cell.split("/")[0], "profile": cell.split("/")[1],
         "workloadId": workload, "duration": "short", "contentId": "a" * 64, "checkerHash": "b" * 64,
         "reference": {"renderer": "Named hardware", "browser": "Chromium",
                       "browserVersion": "1.2.3", "device": "Named test machine"},
         "workloadHash": "c" * 64, "activeSurfaceId": "d" * 64}
        for cell in producer.CELLS for workload in producer.WORKLOADS
    ]}


def test_short_ranking_rejects_missing_and_failed_cases_including_b0(tmp_path, monkeypatch):
    perf = plan()
    for case in perf["cases"][1:]:
        root = tmp_path / producer.timed_role(case["caseId"])
        root.mkdir()
        (root / "capture.json").write_text("{}")
    failed = producer.timed_role(perf["cases"][1]["caseId"])

    def verify(scratch, role, raw, case):
        if role == failed:
            raise ReleaseError("camera mismatch")
        return {"timing": {"status": "pass"}}

    def forbid_incomplete_ranking(*args):
        pytest.fail("An incomplete short suite must not produce a sustained workload")

    monkeypatch.setattr(producer, "_invoke_perf", verify)
    monkeypatch.setattr(producer, "_run_node", forbid_incomplete_ranking)
    with pytest.raises(ReleaseError, match="all 30"):
        producer.rank_short(tmp_path, perf, tmp_path)
    failures = json.loads((tmp_path / "short-failures.json").read_bytes())
    assert failures == {producer.timed_role(perf["cases"][0]["caseId"]): "required raw reference capture is missing",
                        failed: "camera mismatch"}


def test_timed_records_use_planned_context_and_exact_artifact_bytes(tmp_path):
    case = plan()["cases"][2]
    role = producer.timed_role(case["caseId"])
    contract = producer.role_contract(producer.timed_context(case), role, ["capture.json"])
    artifact = tmp_path / contract["required_artifacts"][0]
    artifact.parent.mkdir(parents=True)
    artifact.write_bytes(b'{"exact":"raw"}\n')
    producer.add_record(tmp_path, role, contract, {"content_id": "a" * 64, "source_sha": "f" * 40},
                        captured="2026-12-03T12:00:00Z", units={"p95": "ms"},
                        values={"p95": 16.8}, limits={"p95": {"op": "<=", "limit": 20}})
    path = tmp_path / "evidence/observations" / f"{role}.json"
    observation = json.loads(path.read_bytes())
    assert verify_observation(observation, tmp_path) == observation["observation_id"]
    assert observation["record"]["environment"]["viewport"] == {"width_px": 1920, "height_px": 1080, "dpr": 1}
    artifact.write_bytes(b"changed bytes")
    with pytest.raises(ValueError, match="digest mismatch"):
        verify_observation(observation, tmp_path)
