"""Synthetic editing fixtures; these clips are never published as demo evidence."""
from copy import deepcopy
from pathlib import Path
import shutil
import subprocess

import pytest

from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.media_build import CHAPTERS, assemble, edit_timeline
from tilepipe.release_archive import ReleaseError, digest_file


def fixture(tmp_path, clip):
    candidate = tmp_path / "candidate"
    vector = parse_json((Path(__file__).parent / "fixtures/evidence/v1/contract.json").read_bytes())
    for name, text in vector["runtime"].items():
        path = candidate / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode())
    (candidate / "content-manifest.json").write_bytes(vector["detached_content"].encode())
    pack = {key: value for key, value in vector["observations"][0].items() if key != "expected_state"}
    proof = candidate / "evidence/observations/fixture.json"
    proof.parent.mkdir(parents=True, exist_ok=True)
    proof.write_bytes(canonical_bytes(pack))
    artifact = pack["record"]["artifacts"][0]
    claim = {"text": "Synthetic fixture", "role": "fixture", "observation_id": pack["observation_id"],
             "artifact": artifact["path"], "sha256": artifact["sha256"]}
    plan = {"schema": 1, "kind": "walkthrough-edit-plan", "content_id": pack["record"]["content_id"],
            "source_sha": pack["record"]["source_commit"], "observations": {"fixture": "evidence/observations/fixture.json"},
            "chapters": [{"id": name, "title": name.capitalize(), "clip": str(clip), "clip_sha256": digest_file(clip),
                          "source_start": 0, "source_end": 1 / 3,
                          "cues": [{"start": 0, "end": 1 / 3, "text": "Synthetic fixture", "claims": [deepcopy(claim)]}]}
                         for name in CHAPTERS]}
    return candidate, plan


@pytest.mark.parametrize("mutation", ["stale", "claim", "clip", "duration", "chapter"])
def test_invalid_edits_cannot_produce_a_walkthrough(tmp_path, mutation):
    clip = tmp_path / "clip.bin"
    clip.write_bytes(b"synthetic clip placeholder for timeline-only checks")
    candidate, plan = fixture(tmp_path, clip)
    if mutation == "stale":
        plan["content_id"] = "0" * 64
    elif mutation == "claim":
        plan["chapters"][0]["cues"][0]["claims"][0]["sha256"] = "0" * 64
    elif mutation == "clip":
        clip.write_bytes(b"changed")
    elif mutation == "duration":
        plan["chapters"][0]["source_end"] = 181
    else:
        plan["chapters"].pop()
    with pytest.raises(ReleaseError):
        edit_timeline(plan, candidate, content_id=parse_json((candidate / "content-manifest.json").read_bytes())["content_id"],
                      source_sha=plan["source_sha"])


def test_actual_synthetic_clips_encode_with_bound_timeline_and_no_local_paths(tmp_path):
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.fail("The walkthrough editing test requires ffmpeg and ffprobe")
    clip = tmp_path / "synthetic.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=30",
                    "-frames:v", "15", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(clip)], check=True, timeout=30)
    candidate, plan = fixture(tmp_path, clip)
    result = assemble(plan, candidate, tmp_path / "encoded")
    assert result["duration_seconds"] == 2
    assert len(result["files"]) == 5 and len(result["source_clips"]) == 6
    ledger = parse_json((tmp_path / "encoded/evidence/native/captions-evidence.json").read_bytes())
    assert len(ledger["cues"]) == 6 and ledger["files"] == result["files"]
    assert str(tmp_path) not in canonical_bytes(result).decode()
