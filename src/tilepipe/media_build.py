"""Assemble actual captured clips with an evidence-linked silent walkthrough timeline."""
from html import escape
import math
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from tilepipe.evidence import canonical_bytes, manifest_id, parse_json, verify_observation
from tilepipe.media_check import captions, check_chapters, validate_probe
from tilepipe.release_archive import ReleaseError, digest_file, require_digest, safe_path
from tilepipe.release_github import exact_sha

CHAPTERS = ("purpose", "asset-workflow", "profile-tradeoffs", "unity", "operations", "evidence")


def _time(seconds):
    milliseconds = round(seconds * 1000)
    seconds, ms = divmod(milliseconds, 1000)
    minutes, sec = divmod(seconds, 60)
    hours, minute = divmod(minutes, 60)
    return f"{hours:02}:{minute:02}:{sec:02}.{ms:03}"


def _number(value):
    return type(value) in (int, float) and math.isfinite(value)


def edit_timeline(plan: dict, candidate: Path, *, content_id: str, source_sha: str) -> dict:
    require_digest(content_id)
    exact_sha(source_sha)
    rows = plan.get("chapters", [])
    if (plan.get("schema") != 1 or plan.get("kind") != "walkthrough-edit-plan"
            or plan.get("content_id") != content_id or plan.get("source_sha") != source_sha
            or not isinstance(rows, list) or [row.get("id") for row in rows] != list(CHAPTERS)):
        raise ReleaseError("Walkthrough edit plan must bind the frozen runtime and all six topics")
    clips, chapters, cues, ledger = [], [], [], []
    frame_cursor = 0
    proofs = {}
    for row in rows:
        start, end, title = row.get("source_start"), row.get("source_end"), row.get("title")
        if (not _number(start) or not _number(end) or not 0 <= start < end
                or not isinstance(title, str) or not 0 < len(title.strip()) <= 120):
            raise ReleaseError("Walkthrough chapter trim or title is invalid")
        frames = round((end - start) * 30)
        if not 1 <= frames <= 5400 or abs(frames / 30 - (end - start)) > 1 / 60 + 1e-9:
            raise ReleaseError("Walkthrough clip has invalid frame duration")
        clip = Path(row["clip"])
        if not clip.is_file() or clip.is_symlink() or digest_file(clip) != require_digest(row.get("clip_sha256")):
            raise ReleaseError("Captured clip is missing, linked or changed")
        offset, duration = frame_cursor / 30, frames / 30
        chapter = {"id": row["id"], "title": title, "start": offset, "end": (frame_cursor + frames) / 30}
        chapters.append(chapter)
        prior_end = 0
        chapter_cues = row.get("cues")
        if not isinstance(chapter_cues, list) or not chapter_cues:
            raise ReleaseError("Every chapter needs readable attributed captions")
        for cue in chapter_cues:
            begin, stop, text = cue.get("start"), cue.get("end"), cue.get("text")
            if (not _number(begin) or not _number(stop) or not prior_end <= begin < stop <= duration
                    or not isinstance(text, str) or not text.strip() or "-->" in text or "\n\n" in text):
                raise ReleaseError("Caption is empty, overlaps or exceeds its chapter")
            claims = cue.get("claims")
            if not isinstance(claims, list) or not claims:
                raise ReleaseError("Every caption needs actual evidence references")
            for claim in claims:
                role = claim["role"]
                if role == "w11-media" or not isinstance(claim["text"], str) or claim["text"] not in text:
                    raise ReleaseError("Caption claim is self-referential or absent from the text")
                if role not in proofs:
                    location = plan["observations"][role]
                    path = candidate.joinpath(*safe_path(location))
                    pack = parse_json(path.read_bytes())
                    identity = verify_observation(pack, candidate)
                    record = pack["record"]
                    if (record["content_id"] != content_id or record["source_commit"] != source_sha
                            or record["status"] != "pass" or record["kind"] not in
                            {"measured", "deterministic_check", "agent_visual_review"}):
                        raise ReleaseError("Caption references stale or unverified evidence")
                    proofs[role] = identity, {item["path"]: item["sha256"] for item in record["artifacts"] + record["raw_samples"]}
                identity, references = proofs[role]
                if claim["observation_id"] != identity or references.get(claim["artifact"]) != claim["sha256"]:
                    raise ReleaseError("Caption evidence reference differs from its actual observation")
            ledger.append({"cue_index": len(cues), "chapter_id": row["id"], "claims": claims})
            cues.append({"start": offset + begin, "end": offset + stop, "text": text})
            prior_end = stop
        clips.append({"path": clip, "sha256": row["clip_sha256"], "start": start, "frames": frames})
        frame_cursor += frames
    if frame_cursor > 5400:
        raise ReleaseError("Walkthrough exceeds 180 seconds")
    return {"clips": clips, "chapters": chapters, "cues": cues, "ledger": ledger, "frames": frame_cursor}


def _run(args, *, timeout=300):
    result = subprocess.run(list(map(str, args)), capture_output=True, timeout=timeout)
    if result.returncode:
        raise ReleaseError("Media encoding or probe failed; original clips remain unchanged")
    return result.stdout


def assemble(plan: dict, candidate: Path, output: Path, *, ffmpeg="ffmpeg", ffprobe="ffprobe") -> dict:
    content_id = manifest_id(parse_json((candidate / "content-manifest.json").read_bytes()))
    source_sha = exact_sha(plan["source_sha"])
    timeline = edit_timeline(plan, candidate, content_id=content_id, source_sha=source_sha)
    if output.exists() or output.resolve().is_relative_to(candidate.resolve()):
        raise ReleaseError("Choose a new walkthrough output outside the immutable candidate")
    output.mkdir(parents=True)
    media = output / "media"
    media.mkdir()
    with TemporaryDirectory(dir=output, prefix="encoding-") as directory:
        work = Path(directory)
        for index, clip in enumerate(timeline["clips"]):
            normalized = work / f"clip-{index}.mp4"
            _run([ffmpeg, "-v", "error", "-nostdin", "-ss", clip["start"], "-i", clip["path"], "-map", "0:v:0",
                  "-vf", "fps=30,scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1",
                  "-filter_threads", "1", "-frames:v", clip["frames"], "-an", "-map_metadata", "-1",
                  "-c:v", "libx264", "-threads", "2", "-preset", "medium", "-crf", "22", "-pix_fmt", "yuv420p", normalized])
            probe = parse_json(_run([ffprobe, "-v", "error", "-count_frames", "-show_streams", "-of", "json", normalized]))
            if int(probe["streams"][0]["nb_read_frames"]) != clip["frames"]:
                raise ReleaseError("Captured clip ended before its declared edit interval")
        listing = work / "concat.txt"
        listing.write_text("".join(f"file 'clip-{index}.mp4'\n" for index in range(len(timeline["clips"]))), encoding="ascii")
        video = media / "walkthrough.mp4"
        _run([ffmpeg, "-v", "error", "-nostdin", "-f", "concat", "-safe", "1", "-i", listing,
              "-c", "copy", "-an", "-map_metadata", "-1", "-metadata", "comment=content_id=" + content_id,
              "-movflags", "+faststart", video])
    probe = parse_json(_run([ffprobe, "-v", "error", "-show_streams", "-show_format", "-of", "json", video]))
    duration = validate_probe(probe, size=video.stat().st_size, content_id=content_id)
    expected_duration = timeline["frames"] / 30
    if abs(duration - expected_duration) > .001:
        raise ReleaseError("Encoded duration differs from the evidence timeline")
    _run([ffmpeg, "-v", "error", "-nostdin", "-ss", min(1, duration / 2), "-i", video,
          "-frames:v", "1", "-map_metadata", "-1", "-q:v", "2", media / "poster.jpg"])
    vtt = "WEBVTT\n\nNOTE content_id=" + content_id + "\n\n" + "\n\n".join(
        f"{_time(cue['start'])} --> {_time(cue['end'])}\n{cue['text']}" for cue in timeline["cues"]) + "\n"
    (media / "captions.vtt").write_bytes(vtt.encode())
    chapter_doc = {"schema": 1, "content_id": content_id, "chapters": timeline["chapters"]}
    (media / "chapters.json").write_bytes(canonical_bytes(chapter_doc))
    sections = []
    for chapter in timeline["chapters"]:
        paragraphs = "".join("<p>" + escape(cue["text"]) + "</p>" for cue in timeline["cues"]
                             if chapter["start"] <= cue["start"] < chapter["end"])
        sections.append(f'<section id="{chapter["id"]}"><h2>{escape(chapter["title"])}</h2>{paragraphs}</section>')
    contents = '<nav aria-label="Transcript chapters"><ol>' + "".join(
        f'<li><a href="#{chapter["id"]}">{escape(chapter["title"])}</a></li>' for chapter in timeline["chapters"]) + '</ol></nav>'
    transcript = ('<!doctype html><html lang="en"><head><meta charset="utf-8">'
                  '<meta name="viewport" content="width=device-width, initial-scale=1">'
                  '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\'; script-src \'self\'">'
                  '<title>Walkthrough transcript · Terrain workbench</title><link rel="stylesheet" href="../walkthrough/player.css">'
                  '</head><body><main class="media-transcript"><h1>Walkthrough transcript</h1>'
                  '<a id="back-to-walkthrough" href="../walkthrough/">Back to walkthrough</a>' + contents + "".join(sections)
                  + f'<footer class="media-identity">Content {content_id}</footer></main>'
                  '<script src="../walkthrough/transcript.js"></script></body></html>')
    (media / "transcript.html").write_bytes(transcript.encode())
    check_chapters(chapter_doc, transcript, captions(vtt, duration, content_id), duration=duration, content_id=content_id)
    files = {"media/" + path.name: digest_file(path) for path in sorted(media.iterdir())}
    capture = {"schema": 1, "content_id": content_id, "codec": "h264", "width": 1920, "height": 1080,
               "duration_seconds": duration, "files": files, "source_clips": [
                   {"chapter": chapter["id"], "sha256": clip["sha256"], "source_start_seconds": clip["start"],
                    "frames": clip["frames"]} for chapter, clip in zip(timeline["chapters"], timeline["clips"], strict=True)]}
    (media / "capture.json").write_bytes(canonical_bytes(capture))
    native = output / "evidence/native"
    native.mkdir(parents=True)
    (native / "captions-evidence.json").write_bytes(canonical_bytes({"schema": 1, "kind": "candidate-walkthrough-ledger",
        "content_id": content_id, "source_sha": source_sha, "files": files, "cues": timeline["ledger"]}))
    return capture
