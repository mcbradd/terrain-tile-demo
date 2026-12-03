from pathlib import Path
from copy import deepcopy

import pytest

from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.evidence_index import build_evidence_index
from tilepipe.release_archive import ReleaseError
from tilepipe.release_gate_inputs import verify_visible_evidence


def fixture(tmp_path):
    vector = parse_json((Path(__file__).parent / "fixtures/evidence/v1/contract.json").read_bytes())
    for name, text in vector["runtime"].items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode())
    pack = {key: value for key, value in vector["observations"][0].items() if key != "expected_state"}
    path = "evidence/observations/fixture.json"
    (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
    (tmp_path / path).write_bytes(canonical_bytes(pack))
    plan = {"fixture": {"kind": pack["record"]["kind"], "context": vector["expected_context"]}}
    index = build_evidence_index(tmp_path, {"fixture": path}, plan, content_id=pack["record"]["content_id"])
    (tmp_path / "data/evidence.json").write_bytes(canonical_bytes(index))
    return pack, plan, index


def test_exact_record_is_joined_to_its_original_observation(tmp_path):
    pack, plan, _ = fixture(tmp_path)
    paths, packs = verify_visible_evidence(tmp_path, plan, content_id=pack["record"]["content_id"])
    assert packs["fixture"] == pack and paths["fixture"].endswith("fixture.json")


@pytest.mark.parametrize("mutation", ["record", "duplicate", "missing"])
def test_visible_projection_cannot_create_or_rewrite_proof(tmp_path, mutation):
    pack, plan, index = fixture(tmp_path)
    row = index["projectObservations"][0]
    if mutation == "record":
        row["record"]["aoi"] = "st_helens_01"
    elif mutation == "duplicate":
        index["projectObservations"].append(deepcopy(row))
    else:
        index["projectObservations"].clear()
    (tmp_path / "data/evidence.json").write_bytes(canonical_bytes(index))
    with pytest.raises(ReleaseError):
        verify_visible_evidence(tmp_path, plan, content_id=pack["record"]["content_id"])
