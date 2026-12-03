"""Component checks for candidate-bound walkthrough and native Blender evidence."""

import struct
import zlib

import pytest

from tilepipe.evidence import build_observation, canonical_bytes, parse_json
from tilepipe.public_asset_evidence import publish_asset_evidence
from tilepipe.release_archive import ReleaseError, digest_file
from tilepipe import release_presentation as gate
from test_public_asset_evidence import ROOT, catalog  # noqa: F401

CONTENT = "c" * 64
COMMIT = "d" * 40
CONTEXT = ("aoi", "profile", "workload_id", "workload_hash", "checker_hash", "environment", "measurement_scope")
FILES = {name: "a" * 64 for name in gate.MEDIA}


def write(root, name, data):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(canonical_bytes(data) if isinstance(data, dict) else data)
    return digest_file(path)


def observation(root, paths, kind="agent_visual_review"):
    base = parse_json((ROOT / "tests/fixtures/evidence/v1/contract.json").read_bytes())["observations"][0]["record"]
    record = {**base, "content_id": CONTENT, "source_commit": COMMIT, "kind": kind,
              "artifacts": [{"path": path, "sha256": digest_file(root / path)} for path in sorted(paths)], "raw_samples": []}
    return build_observation(record), {"kind": kind, "required_artifacts": sorted(paths), "context": {key: record[key] for key in CONTEXT}}


def envelope(kind, **values):
    return {"schema": 1, "kind": kind, "source_sha": COMMIT, "content_id": CONTENT, **values}


def png(color=1):
    def chunk(kind, value):
        return struct.pack(">I", len(value)) + kind + value + struct.pack(">I", zlib.crc32(kind + value))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes([0, color, 2, 3]))) + chunk(b"IEND", b""))


def _chapters():
    return [{"id": name, "start": start, "end": start + 10} for start, name in enumerate(gate._CHAPTER_ROLES)]


def test_blender_headless_summary_cannot_replace_the_desktop_sequence(catalog):  # noqa: F811
    publish_asset_evidence(ROOT, catalog)
    asset = gate.HERO
    source = f"data/asset-evidence/sources/{asset}.blend"
    descriptor_path = f"data/entities/{asset}/entity.json"
    descriptor = parse_json((catalog / descriptor_path).read_bytes())
    steps = []
    for index, step in enumerate(gate.BLENDER_STEPS):
        image = f"evidence/images/blender-{step}.png"
        steps.append({"step": step, "image": image, "sha256": write(catalog, image, png(index))})
    steps[1]["rule_status"] = "FAIL"
    steps[2].update(selected_object="generator_frame", framed_object="generator_frame")
    steps[3]["corrected_object"] = "generator_frame"
    steps[4]["rule_status"] = "PASS"
    proof = envelope("candidate-blender-ui", revision=descriptor["revision"], descriptor_sha256=digest_file(catalog / descriptor_path),
                     source={"path": source, "sha256": digest_file(catalog / source)},
                     exports={f"data/entities/{asset}/{lod['file']}": lod["sha256"] for lod in descriptor["lods"]},
                     application="Blender", version="5.2.0 LTS", method="native-desktop-extension-panel", operator="agent",
                     rule="ENT-03", extension_sha256="a" * 64, object="generator_frame", steps=steps)

    def check():
        write(catalog, gate.BLENDER, proof)
        obs, plan = observation(catalog, gate.BLENDER_IMAGES | {gate.BLENDER})
        plan["extension_sha256"] = "a" * 64
        return gate.check_blender(catalog, {"w05-blender": obs}, {"w05-blender": plan}, content_id=CONTENT, source_sha=COMMIT)

    assert check()["revision"] == descriptor["revision"]
    proof["method"] = "headless"
    with pytest.raises(ReleaseError, match="desktop panel evidence"):
        check()
    proof["method"] = "native-desktop-extension-panel"
    steps[2]["framed_object"] = "different_object"
    with pytest.raises(ReleaseError, match="selected/framed repair"):
        check()
    steps[2]["framed_object"] = "generator_frame"
    steps[1]["sha256"] = write(catalog, steps[1]["image"], png(0))
    with pytest.raises(ReleaseError, match="reuse the same captured image"):
        check()


def test_playback_requires_actual_three_engine_context_and_boundary_observations():
    chapter_rows = _chapters()
    cues = [{"text": "Visible cue", "start": 1, "end": 2}, {"text": "Later cue", "start": 3, "end": 5}]
    rows = [{"name": browser, "channel": "stable", "version": "150.0",
             "fetched_sha256": FILES, "default_video_requests": 0, "before_play_video_requests": 0, "errors": [],
             "video_requests": [{"path": "/terrain-tile-demo/media/walkthrough.mp4", "status": 206, "mime": "video/mp4"}],
             "seek_seconds": {"beginning": .1, "middle": 5, "end": 9.98, "chapter": chapter_rows[1]["start"]},
             "captions_observed": [{"cue_index": n, "text": cue["text"], "at_seconds": cue["start"] + .1}
                                   for n, cue in enumerate(cues)],
             "checks": dict.fromkeys(gate._PLAYBACK_CHECKS, True)} for browser in ("chrome", "edge", "firefox")]
    payload = {"files": FILES, "browsers": rows}
    gate._browser_playback(payload, FILES, 10, cues, chapter_rows, "/terrain-tile-demo/")
    rows[2]["fetched_sha256"] = {**FILES, gate.VIDEO: "b" * 64}
    with pytest.raises(ReleaseError, match="downloaded bytes"):
        gate._browser_playback(payload, FILES, 10, cues, chapter_rows, "/terrain-tile-demo/")
    rows[2]["fetched_sha256"] = FILES
    rows[2]["seek_seconds"]["end"] = 5.01
    with pytest.raises(ReleaseError, match="seeking"):
        gate._browser_playback(payload, FILES, 10, cues, chapter_rows, "/terrain-tile-demo/")
    rows[2]["seek_seconds"]["end"] = 9.98
    rows[2]["captions_observed"][0]["at_seconds"] = 7
    with pytest.raises(ReleaseError, match="actual current captions"):
        gate._browser_playback(payload, FILES, 10, cues, chapter_rows, "/terrain-tile-demo/")


def test_privacy_rejects_sampled_or_different_encoded_frames(tmp_path):
    images = {name: {"sha256": write(tmp_path, name, png()), "checks": dict.fromkeys(gate._VISUAL_CHECKS, "clear")}
              for name in gate.MATCHED_UNITY_IMAGE_PATHS | gate.BLENDER_IMAGES | {gate.POSTER}}
    video = {"sha256": FILES[gate.VIDEO], "decoded_frames": 300, "reviewed_frame_intervals": [[1, 300]],
             "reviewed_seconds": [0, 10], "checks": dict.fromkeys(gate._VISUAL_CHECKS, "clear")}
    receipt = {"method": "decoded-complete-playback-and-public-image-review", "reviewer": "agent", "findings": [],
               "video": video, "images": images}
    gate._visual_review(tmp_path, receipt, files=FILES, duration=10, frames=300)
    video["reviewed_frame_intervals"] = [[1, 1], [150, 150], [300, 300]]
    with pytest.raises(ReleaseError, match="full encoded"):
        gate._visual_review(tmp_path, receipt, files=FILES, duration=10, frames=300)
    video["reviewed_frame_intervals"] = [[1, 300]]
    write(tmp_path, gate.POSTER, b"changed pixels")
    with pytest.raises(ReleaseError, match="assembled publication images"):
        gate._visual_review(tmp_path, receipt, files=FILES, duration=10, frames=300)


def test_caption_claim_ledger_covers_actual_source_artifact_and_every_number(tmp_path):
    chapters = _chapters()
    entries, cues, observations, requirements = [], [], {}, {}
    for index, chapter in enumerate(chapters):
        cue = {"text": "Observed 4 checks", "start": chapter["start"], "end": chapter["start"] + .5}
        cues.append(cue)
        claims = []
        for role in gate._CHAPTER_ROLES[chapter["id"]]:
            role = "w04-example" if role == "w04" else role
            path = f"evidence/native/{role}.json"
            digest = write(tmp_path, path, {"fixture": role})
            observations[role], requirements[role] = observation(tmp_path, [path])
            claims.append({"text": cue["text"], "role": role, "artifact": path, "sha256": digest,
                           "observation_id": observations[role]["observation_id"]})
        entries.append({"cue_index": index, "chapter_id": chapter["id"], "claims": claims})

    def check():
        write(tmp_path, gate.LEDGER, envelope("candidate-walkthrough-ledger", files=FILES, cues=entries))
        observations["w11-media"], requirements["w11-media"] = observation(tmp_path, [gate.LEDGER])
        return gate._caption_ledger(tmp_path, observations, requirements, content_id=CONTENT, source_sha=COMMIT,
                                    files=FILES, cues=cues, chapters=chapters)

    check()
    entries[0]["claims"][0]["text"] = "Observed"
    with pytest.raises(ReleaseError, match="numeric or result claim"):
        check()
    entries[0]["claims"][0].update(text=cues[0]["text"], sha256="e" * 64)
    with pytest.raises(ReleaseError, match="unrelated evidence bytes"):
        check()
