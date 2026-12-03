"""Encoded walkthrough checks; semantic claims and full visual review remain separate."""
import math
from pathlib import Path
import re
import subprocess
from html.parser import HTMLParser

from tilepipe.evidence import parse_json
from tilepipe.release_archive import ReleaseError, digest_file, require_digest

_TIME = re.compile(r"(\d{2}):(\d{2}):(\d{2})\.(\d{3})")


def check_chapters(document: dict, transcript: str, cues: list[dict], *, duration: float, content_id: str) -> list[dict]:
    require_digest(content_id)
    rows = document.get("chapters")
    if document.get("schema") != 1 or document.get("content_id") != content_id or not isinstance(rows, list) or not 1 <= len(rows) <= 20:
        raise ReleaseError("chapter index identity or count differs")

    class Transcript(HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=True)
            self.ids, self.text = [], []

        def handle_starttag(self, tag, attrs):
            self.ids.extend(value for name, value in attrs if name == "id")

        def handle_data(self, data):
            self.text.append(data)

    page = Transcript()
    page.feed(transcript)
    end = 0
    used = set()
    for row in rows:
        identifier, start, stop = row.get("id"), row.get("start"), row.get("end")
        if (not isinstance(identifier, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,63}", identifier)
                or identifier in used or page.ids.count(identifier) != 1
                or not isinstance(row.get("title"), str) or not 0 < len(row["title"].strip()) <= 120
                or type(start) not in (int, float) or type(stop) not in (int, float)
                or not math.isfinite(start) or not math.isfinite(stop)
                or abs(start - end) > .001 or not start < stop <= duration + .001):
            raise ReleaseError("chapter timing or transcript anchor differs")
        used.add(identifier)
        end = stop
    if abs(end - duration) > .001:
        raise ReleaseError("chapters must cover the complete encoded timeline")
    plain = " ".join(" ".join(page.text).split())
    if content_id not in plain or any(" ".join(cue["text"].split()) not in plain for cue in cues):
        raise ReleaseError("transcript omits caption text or current content identity")
    return rows


def timestamp(value: str) -> float:
    match = _TIME.fullmatch(value)
    if not match or int(match[2]) >= 60 or int(match[3]) >= 60:
        raise ReleaseError("invalid WebVTT timestamp")
    h, m, s, ms = map(int, match.groups())
    return 3600 * h + 60 * m + s + ms / 1000


def captions(text: str, duration: float, content_id: str) -> list[dict]:
    require_digest(content_id)
    blocks = text.lstrip("\ufeff").replace("\r\n", "\n").strip().split("\n\n")
    if not blocks or blocks[0] != "WEBVTT":
        raise ReleaseError("walkthrough captions require WEBVTT header")
    cues = []
    identity = False
    for block in blocks[1:]:
        if block == "NOTE content_id=" + content_id:
            identity = True
            continue
        lines = block.splitlines()
        if not lines:
            continue
        timing = 0 if " --> " in lines[0] else 1
        if len(lines) <= timing + 1:
            raise ReleaseError("caption has no timing or readable text")
        times = lines[timing].split(" --> ")
        if len(times) != 2:
            raise ReleaseError("malformed caption interval")
        start, end = map(timestamp, times)
        body = "\n".join(lines[timing + 1:])
        if not 0 <= start < end <= duration + .001 or (cues and start < cues[-1]["end"]):
            raise ReleaseError("caption interval overlaps or lies outside the encoded video")
        if not body.strip() or "-->" in body:
            raise ReleaseError("invalid caption text")
        cues.append({"start": start, "end": end, "text": body})
    if not cues or not identity:
        raise ReleaseError("captions must identify the frozen runtime and contain readable cues")
    return cues


def validate_probe(probe: dict, *, size: int, content_id: str) -> float:
    require_digest(content_id)
    streams = probe.get("streams", [])
    if len(streams) != 1 or streams[0].get("codec_type") != "video":
        raise ReleaseError("walkthrough requires one silent video track")
    video = streams[0]
    if (video.get("codec_name"), video.get("width"), video.get("height"), video.get("pix_fmt")) != (
            "h264", 1920, 1080, "yuv420p"):
        raise ReleaseError("walkthrough codec, resolution or pixel format differs")
    format_ = probe.get("format", {})
    try:
        duration = float(format_["duration"])
    except (KeyError, TypeError, ValueError) as exc:
        raise ReleaseError("encoded duration unavailable") from exc
    if not math.isfinite(duration) or not 0 < duration <= 180 or not 0 < size <= 60 * 1024 * 1024:
        raise ReleaseError("encoded walkthrough exceeds duration or byte budget")
    if format_.get("tags", {}).get("comment") != "content_id=" + content_id:
        raise ReleaseError("encoded walkthrough has missing or stale content identity")
    return duration


def check_encoded(video: Path, vtt: Path, content_id: str, *, ffprobe="ffprobe") -> dict:
    result = subprocess.run([ffprobe, "-v", "error", "-show_streams", "-show_format", "-of", "json", str(video)],
                            capture_output=True, check=True, timeout=60)
    probe = parse_json(result.stdout)
    duration = validate_probe(probe, size=video.stat().st_size, content_id=content_id)
    cues = captions(vtt.read_text(encoding="utf-8"), duration, content_id)
    return {"schema": 1, "kind": "encoded-walkthrough-check", "status": "pass", "content_id": content_id,
            "video_sha256": digest_file(video), "captions_sha256": digest_file(vtt),
            "duration_seconds": duration, "bytes": video.stat().st_size, "cue_count": len(cues),
            "scope": "encoded format, identity and caption intervals; chapter/claim/privacy/playback reviews separate"}
