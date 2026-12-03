"""Read-only admission for native Blender evidence and the published walkthrough."""

import json
from math import isfinite
from pathlib import Path
import re
import subprocess

from tilepipe.media_check import captions, check_chapters, check_encoded
from tilepipe.public_asset_evidence import HERO
from tilepipe.release_archive import MIB, ReleaseError, digest_file, require_digest
from tilepipe.release_gate_evidence import artifact, checked_observation, document, native_record, require
from tilepipe.release_images import IMAGE_PATH, MATCHED_UNITY_IMAGE_PATHS, validate_image

VIDEO = "media/walkthrough.mp4"
CAPTIONS = "media/captions.vtt"
POSTER = "media/poster.jpg"
TRANSCRIPT = "media/transcript.html"
CHAPTERS = "media/chapters.json"
MEDIA = frozenset({VIDEO, CAPTIONS, POSTER, TRANSCRIPT, CHAPTERS})
LEDGER = "evidence/native/captions-evidence.json"
PLAYBACK = "evidence/native/playback.json"
PRIVACY = "evidence/native/privacy.json"
BLENDER = "evidence/native/blender.json"
BLENDER_STEPS = ("source-opened", "validation-failed", "selected-and-framed", "scale-corrected", "validation-passed", "exported")
BLENDER_IMAGES = frozenset(f"evidence/images/blender-{step}.png" for step in BLENDER_STEPS)
_CHAPTER_ROLES = {
    "purpose": {"w10-candidate-tasks"}, "asset-workflow": {"w05-blender"},
    "profile-tradeoffs": {"w04"}, "unity": {"w06-reference-web"}, "operations": {"w07-lifecycle", "w08-p4"},
    "evidence": {"w10-candidate-tasks"},
}
_PLAYBACK_CHECKS = {"muted", "captions_toggle", "transcript_keyboard", "download", "return_context", "retry_recovered", "same_origin"}
_VISUAL_CHECKS = {"usernames", "email", "notifications", "secrets", "private-documents", "local-paths", "readability"}
_CLAIM_TERMS = re.compile(r"\b(?:[0-9][0-9.,:-]*|pass|fail(?:ed)?)\b", re.I)


def _tool(args, *, timeout=120):
    try:
        proc = subprocess.run(args, capture_output=True, check=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ReleaseError("required encoded-media decoder is unavailable or failed") from exc
    require(not proc.stderr, "decoder reported errors in the encoded candidate media")
    return proc.stdout


def _decoded_frames(video: Path, poster: Path, ffprobe, ffmpeg) -> int:
    result = json.loads(_tool([ffprobe, "-v", "error", "-count_frames", "-select_streams", "v:0",
                               "-show_entries", "stream=nb_read_frames", "-of", "json", str(video)]))
    rows = result.get("streams", [])
    value = rows[0].get("nb_read_frames") if len(rows) == 1 else None
    require(isinstance(value, str) and value.isdecimal() and int(value) > 0,
            "walkthrough decode could not establish its complete frame count")
    with poster.open("rb") as stream:
        signature = stream.read(3)
    require(0 < poster.stat().st_size <= 8 * MIB and signature == b"\xff\xd8\xff", "poster is not a bounded JPEG")
    _tool([ffmpeg, "-v", "error", "-xerror", "-i", str(poster), "-frames:v", "1", "-f", "null", "-"])
    return int(value)


def check_blender(candidate, observations, trusted_plan, *, content_id, source_sha):
    """Require an attributed desktop workflow of the canonical source and exact exported asset files."""
    role = "w05-blender"
    receipt, images = native_record(candidate, observations, trusted_plan, role, BLENDER, "candidate-blender-ui",
                                    content_id=content_id, source_sha=source_sha)
    source = f"data/asset-evidence/sources/{HERO}.blend"
    descriptor_path = f"data/entities/{HERO}/entity.json"
    descriptor = document(candidate, descriptor_path)
    descriptor_sha = digest_file(artifact(candidate, descriptor_path))
    expected = {f"data/entities/{HERO}/{row['file']}": row["sha256"] for row in descriptor["lods"]}
    require(len(expected) == 3 and descriptor["id"] == HERO and receipt.get("revision") == descriptor["revision"]
            and receipt.get("descriptor_sha256") == descriptor_sha and receipt.get("exports") == expected
            and receipt.get("source") == {"path": source, "sha256": descriptor["source_blend_sha256"]},
            "Blender workflow does not match the released canonical source and all three LODs")
    artifact(candidate, source, descriptor["source_blend_sha256"])
    for path, sha in expected.items():
        artifact(candidate, path, sha)
    require(receipt.get("application") == "Blender" and re.fullmatch(r"5\.2(?:\.[0-9]+)?(?: LTS)?", receipt.get("version", ""))
            and receipt.get("method") == "native-desktop-extension-panel"
            and receipt.get("operator") in {"agent", "user"} and receipt.get("rule") == "ENT-03"
            and receipt.get("extension_sha256") == require_digest(trusted_plan[role].get("extension_sha256")),
            "Blender desktop panel evidence lacks its actual method, rule or extension revision")
    steps = receipt["steps"]
    target = receipt.get("object")
    require(isinstance(target, str) and 0 < len(target.strip()) <= 96
            and [step.get("step") for step in steps] == list(BLENDER_STEPS), "native Blender workflow steps are incomplete")
    for index, step in enumerate(steps):
        image = f"evidence/images/blender-{BLENDER_STEPS[index]}.png"
        require(step.get("image") == image and image in images and image in trusted_plan[role]["required_artifacts"]
                and step.get("sha256") == images[image], "one of the actual Blender UI step captures is missing")
        validate_image(artifact(candidate, image, images[image]))
    require(len({step["sha256"] for step in steps}) == len(steps), "Blender UI steps reuse the same captured image")
    require(steps[1].get("rule_status") == "FAIL" and steps[4].get("rule_status") == "PASS"
            and steps[2].get("selected_object") == target and steps[2].get("framed_object") == target
            and steps[3].get("corrected_object") == target,
            "Blender UI proof lacks the actual rule failure, selected/framed repair and passing recheck")
    return {"status": "pass", "descriptor_sha256": descriptor_sha, "exports": expected, "revision": descriptor["revision"]}


def _walkthrough(candidate, content_id, ffprobe, ffmpeg):
    paths = {name: artifact(candidate, name) for name in MEDIA}
    files = {name: digest_file(path) for name, path in paths.items()}
    capture = document(candidate, "media/capture.json")
    require(capture.get("schema") == 1 and capture.get("content_id") == content_id and capture.get("files") == files
            and (capture.get("codec"), capture.get("width"), capture.get("height")) == ("h264", 1920, 1080),
            "actual encoded walkthrough files do not match the content-bound capture index")
    try:
        encoded = check_encoded(paths[VIDEO], paths[CAPTIONS], content_id, ffprobe=ffprobe)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ReleaseError("encoded walkthrough format check did not run successfully") from exc
    duration = encoded["duration_seconds"]
    require(type(capture["duration_seconds"]) in (int, float) and abs(capture["duration_seconds"] - duration) <= .001,
            "walkthrough capture duration differs from the encoded file")
    cues = captions(paths[CAPTIONS].read_text(encoding="utf-8"), duration, content_id)
    chapter_rows = check_chapters(document(candidate, CHAPTERS), paths[TRANSCRIPT].read_text(encoding="utf-8"), cues,
                                  duration=duration, content_id=content_id)
    require([row["id"] for row in chapter_rows] == list(_CHAPTER_ROLES), "required walkthrough chapters are missing or reordered")
    return files, duration, cues, chapter_rows, _decoded_frames(paths[VIDEO], paths[POSTER], ffprobe, ffmpeg)


def _caption_ledger(candidate, observations, plan, *, content_id, source_sha, files, cues, chapters):
    receipt, _ = native_record(candidate, observations, plan, "w11-media", LEDGER, "candidate-walkthrough-ledger",
                               content_id=content_id, source_sha=source_sha)
    require(receipt.get("files") == files, "caption evidence refers to different encoded media")
    entries = receipt["cues"]
    require([row.get("cue_index") for row in entries] == list(range(len(cues))), "caption evidence omits or repeats a cue")
    chapter_roles = {chapter: set() for chapter in _CHAPTER_ROLES}
    role_proofs = {}
    for cue, entry in zip(cues, entries, strict=True):
        chapter = next((row for row in chapters if row["id"] == entry.get("chapter_id")), None)
        require(chapter is not None and chapter["start"] - .001 <= cue["start"] < cue["end"] <= chapter["end"] + .001,
                "caption evidence does not align to its chapter")
        terms = set()
        require(isinstance(entry.get("claims"), list) and entry["claims"], "caption has no attributed evidence")
        for claim in entry["claims"]:
            phrase, role = claim["text"], claim["role"]
            require(isinstance(phrase, str) and phrase.strip() and phrase in cue["text"] and role != "w11-media",
                    "claimed walkthrough text is absent or self-referenced")
            if role not in role_proofs:
                identity, references = checked_observation(candidate, observations, plan, role, content_id=content_id, source_sha=source_sha)
                raw = observations[role]["record"]["raw_samples"]
                role_proofs[role] = identity, {**references, **{item["path"]: item["sha256"] for item in raw}}
            identity, references = role_proofs[role]
            require(claim["observation_id"] == identity and claim["artifact"] in references
                    and claim["sha256"] == references[claim["artifact"]], "caption claim has stale or unrelated evidence bytes")
            chapter_roles[chapter["id"]].add("w04" if role.startswith("w04-") else role)
            terms.update(_CLAIM_TERMS.findall(phrase.casefold()))
        require(set(_CLAIM_TERMS.findall(cue["text"].casefold())) <= terms, "numeric or result claim lacks attributed evidence")
    require(all(expected <= chapter_roles[chapter] for chapter, expected in _CHAPTER_ROLES.items()),
            "one of the required walkthrough topics lacks its actual source evidence")


def _browser_playback(receipt, files, duration, cues, chapters, project_base):
    require(receipt.get("files") == files, "playback evidence was captured from different published media")
    browsers = receipt["browsers"]
    require(len(browsers) == 3 and {row.get("name") for row in browsers} == {"chrome", "edge", "firefox"},
            "playback evidence lacks the three required installed browsers")
    for row in browsers:
        require(row.get("channel") == "stable" and re.fullmatch(r"\d+(?:\.\d+){1,3}", row.get("version", ""))
                and type(row.get("default_video_requests")) is int and row.get("default_video_requests") == 0
                and type(row.get("before_play_video_requests")) is int and row.get("before_play_video_requests") == 0
                and row.get("errors") == [] and row.get("fetched_sha256") == files,
                "browser playback identity, downloaded bytes, or on-demand behavior differs")
        requests = row["video_requests"]
        require(bool(requests) and all(req.get("path") == project_base + VIDEO and req.get("status") in (200, 206)
                                      and req.get("mime") == "video/mp4" for req in requests),
                "actual browser video requests used the wrong route, status or MIME")
        seek = row["seek_seconds"]
        require(set(seek) == {"beginning", "middle", "end", "chapter"}
                and all(type(value) in (int, float) and isfinite(value) and 0 <= value <= duration for value in seek.values())
                and seek["beginning"] <= min(1, duration * .1) and abs(seek["middle"] - duration / 2) <= min(1, duration * .1)
                and duration - seek["end"] <= min(1, duration * .1) and seek["beginning"] < seek["middle"] < seek["end"]
                and any(abs(seek["chapter"] - chapter["start"]) <= .25 for chapter in chapters[1:]),
                "browser playback did not demonstrate beginning, middle, end and chapter seeking")
        observed = row["captions_observed"]
        require(len(observed) >= 2 and len({entry.get("cue_index") for entry in observed}) == len(observed)
                and all(type(entry.get("cue_index")) is int and 0 <= entry["cue_index"] < len(cues)
                        and entry.get("text") == cues[entry["cue_index"]]["text"]
                        and type(entry.get("at_seconds")) in (int, float)
                        and cues[entry["cue_index"]]["start"] - .05 <= entry["at_seconds"] <= cues[entry["cue_index"]]["end"] + .05
                        for entry in observed),
                "browser did not expose actual current captions")
        require(row["checks"] == dict.fromkeys(_PLAYBACK_CHECKS, True), "one or more browser walkthrough interactions failed")


def _visual_review(candidate, receipt, *, files, duration, frames):
    video = receipt["video"]
    require(receipt.get("method") == "decoded-complete-playback-and-public-image-review"
            and receipt.get("reviewer") == "agent" and receipt.get("findings") == []
            and video.get("sha256") == files[VIDEO] and video.get("decoded_frames") == frames
            and video.get("reviewed_frame_intervals") == [[1, frames]]
            and video.get("reviewed_seconds") == [0, duration] and video.get("checks") == dict.fromkeys(_VISUAL_CHECKS, "clear"),
            "full encoded walkthrough privacy and readability review is absent or does not cover the actual decoded video")
    directory = candidate / "evidence/images"
    paths = {path.relative_to(candidate).as_posix() for path in directory.iterdir() if path.is_file()}
    require(MATCHED_UNITY_IMAGE_PATHS | BLENDER_IMAGES <= paths and all(IMAGE_PATH.fullmatch(path) for path in paths),
            "privacy review is missing the matched engine or Blender step images")
    publication_images = {path.relative_to(candidate).as_posix() for path in candidate.rglob("*")
                          if path.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif"} and path.is_file()}
    actual = {name: digest_file(artifact(candidate, name)) for name in publication_images}
    expected = {name: {"sha256": digest, "checks": dict.fromkeys(_VISUAL_CHECKS, "clear")} for name, digest in actual.items()}
    require(receipt.get("images") == expected, "assembled publication images lack exact privacy and readability review")


def check_presentation(candidate, observations, trusted_plan, *, content_id, source_sha,
                       project_base="/terrain-tile-demo/", ffprobe="ffprobe", ffmpeg="ffmpeg"):
    """Recheck actual media bytes and joins; visual and browser reviews retain their named provenance."""
    files, duration, cues, chapters, frames = _walkthrough(candidate, content_id, ffprobe, ffmpeg)
    _caption_ledger(candidate, observations, trusted_plan, content_id=content_id, source_sha=source_sha,
                    files=files, cues=cues, chapters=chapters)
    playback, _ = native_record(candidate, observations, trusted_plan, "w11-media", PLAYBACK, "candidate-walkthrough-playback",
                                content_id=content_id, source_sha=source_sha)
    _browser_playback(playback, files, duration, cues, chapters, project_base)
    visual, _ = native_record(candidate, observations, trusted_plan, "w12-privacy", PRIVACY, "candidate-publication-visual-review",
                              content_id=content_id, source_sha=source_sha)
    _visual_review(candidate, visual, files=files, duration=duration, frames=frames)
    return {"status": "pass", "kind": "candidate-presentation-admission", "content_id": content_id, "source_sha": source_sha,
            "files": files, "duration_seconds": duration, "decoded_frames": frames, "captions": len(cues),
            "browsers": {row["name"]: row["version"] for row in playback["browsers"]}}
