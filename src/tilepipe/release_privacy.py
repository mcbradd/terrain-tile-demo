"""Bounded candidate-byte screening. Visual/media review is a separate required proof."""
import gzip
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import re
from zipfile import BadZipFile, ZipFile
import zstandard

from tilepipe.release_archive import ReleaseError, safe_path, tree_files
from tilepipe.evidence import canonical_bytes

_RULES = {
    "private-document": re.compile(r"(?i)\b(?:JOB_DESCRIPTION|JD_COVERAGE|WP14_AUDIT|WP14_REVERIFY|DEMO_REMEDIATION_SPEC|EXECUTION_ACCEPTANCE|SPEC)\.md\b"),
    "local-user-path": re.compile(r"(?i)(?:[a-z]:[/\\]+users[/\\]+|/(?:home|Users)/)[^\s\x00<>\"']+"),
    "local-temp-path": re.compile(r"(?i)(?:^|[/\\]+)AppData[/\\]+Local[/\\]+Temp[/\\]+[^\s\x00<>\"']+"),
    "private-key": re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----"),
    "github-token": re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{30,255}|github_pat_[A-Za-z0-9_]{40,255})\b"),
    "aws-access-key": re.compile(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b"),
    "bearer-token": re.compile(r"(?i)\bAuthorization\s*[:=]\s*[\"']?Bearer\s+[A-Za-z0-9_.~+/-]{20,}"),
}


def _emscripten_virtual_home(text, match):
    # The pinned Unity Web framework creates this browser MEMFS directory and
    # assigns the same virtual HOME to its WASI environment.
    if match.group() != "/home/web_user":
        return False
    start, end = match.span()
    return (text.endswith('FS.mkdir("/home");FS.mkdir("', 0, start) and text.startswith('")', end)
            or text.endswith('"PWD":"/","HOME":"', 0, start) and text.startswith('","LANG":', end))


def scan_candidate(root: Path, *, forbidden_text=(), max_expanded_bytes=512 * 1024 * 1024,
                   max_members=10000, max_depth=4) -> dict:
    """Return rule IDs and digest-only locations; never echo matched private text.

    Caller supplies private phrases locally. Do not serialize that input into public
    evidence. ZIP/gzip members count against one shared expansion budget.
    """
    forbidden_text = tuple(forbidden_text)
    if any(not isinstance(value, str) or len(value) < 12 for value in forbidden_text):
        raise ValueError("Private sentinel phrases must contain at least twelve characters")
    needles = tuple(value.casefold() for value in forbidden_text)
    findings = []
    count = expanded = 0

    def issue(path, rule):
        entry = {"location_sha256": sha256(path.encode()).hexdigest(), "rule": rule}
        if entry not in findings:
            findings.append(entry)

    def screen_text(path, data):
        # ASCII strings in binary files, UTF-8/16 metadata, JSON escaping and URLs.
        from urllib.parse import unquote
        unity_framework = (path == "unity-web.zip!Build/web.framework.js"
                           or path.rsplit("!", 1)[-1] == "unity/Build/web.framework.js")
        texts = [path, data.decode("utf-8", errors="ignore")]
        if b"\x00" in data:
            texts.extend(data.decode(codec, errors="ignore") for codec in ("utf-16-le", "utf-16-be"))
        for text in texts:
            variants = [text, unquote(text), text.replace("\\\\", "\\").replace("\\/", "/")]
            # JSON source maps/caption metadata can encode every character.
            variants.append(re.sub(r"\\u([0-9a-fA-F]{4})", lambda m: chr(int(m[1], 16)), text))
            for variant in variants:
                for rule, pattern in _RULES.items():
                    if rule == "local-user-path" and unity_framework:
                        if any(not _emscripten_virtual_home(variant, match) for match in pattern.finditer(variant)):
                            issue(path, rule)
                    elif pattern.search(variant):
                        issue(path, rule)
                if any(needle in variant.casefold() for needle in needles):
                    issue(path, "private-sentinel")

    def visit(path, data, depth):
        nonlocal count, expanded
        count += 1
        expanded += len(data)
        if count > max_members or expanded > max_expanded_bytes or depth > max_depth:
            raise ReleaseError("privacy scan expansion limit exceeded")
        screen_text(path, data)
        if data.startswith(b"PK\x03\x04"):
            try:
                with ZipFile(BytesIO(data)) as archive:
                    for member in archive.infolist():
                        safe_path(member.filename.rstrip("/"))
                        if member.is_dir():
                            continue
                        if member.file_size > max_expanded_bytes - expanded:
                            raise ReleaseError("privacy scan archive limit exceeded")
                        visit(path + "!" + member.filename, archive.read(member), depth + 1)
            except (BadZipFile, RuntimeError, OSError) as exc:
                raise ReleaseError("privacy scan cannot decode candidate archive") from exc
        elif data.startswith(b"\x1f\x8b"):
            try:
                with gzip.GzipFile(fileobj=BytesIO(data)) as stream:
                    decoded = stream.read(max_expanded_bytes - expanded + 1)
                visit(path + "!gzip", decoded, depth + 1)
            except (OSError, EOFError) as exc:
                raise ReleaseError("privacy scan cannot decode compressed member") from exc
        elif data.startswith(b"\x28\xb5\x2f\xfd"):
            # Blender writes concatenated Zstandard frames. Validate each EOF;
            # bounded streaming alone can otherwise hide a truncated final frame.
            remaining, parts, total = data, [], 0
            limit = max_expanded_bytes - expanded
            try:
                while remaining:
                    parameters = zstandard.get_frame_parameters(remaining)
                    if parameters.window_size > limit:
                        raise ReleaseError("privacy scan Zstandard window limit exceeded")
                    decoder = zstandard.ZstdDecompressor().decompressobj()
                    cursor = 0
                    while cursor < len(remaining) and not decoder.eof:
                        chunk = decoder.decompress(remaining[cursor:cursor + 64])
                        cursor += 64
                        total += len(chunk)
                        if total > limit:
                            raise ReleaseError("privacy scan Zstandard expansion limit exceeded")
                        if chunk:
                            parts.append(chunk)
                    if not decoder.eof:
                        raise ReleaseError("privacy scan found truncated Zstandard frame")
                    remaining = decoder.unused_data + remaining[cursor:]
                visit(path + "!zstd", b"".join(parts), depth + 1)
            except zstandard.ZstdError as exc:
                raise ReleaseError("privacy scan cannot decode Zstandard member") from exc

    files = tree_files(root)
    for entry in files:
        if entry["bytes"] > max_expanded_bytes - expanded:
            raise ReleaseError("privacy scan byte limit exceeded")
        visit(entry["path"], (root / entry["path"]).read_bytes(), 0)
    return {"schema": 1, "kind": "candidate-byte-privacy-scan",
            "status": "fail" if findings else "pass", "file_count": len(files),
            "inventory_sha256": sha256(canonical_bytes(files)).hexdigest(),
            "scanned_members": count, "expanded_bytes": expanded, "findings": findings,
            "scope": "byte patterns and supplied private sentinels; visual/audio review required separately"}
