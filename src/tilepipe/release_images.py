"""Publication policy for supplemental matched-view PNG evidence."""

from collections import Counter
import re
import struct
import zlib
from pathlib import Path

from tilepipe.release_archive import MIB, ReleaseError

IMAGE_PATH = re.compile(r"evidence/images/[a-z0-9][a-z0-9_-]{0,95}\.png")
MATCHED_UNITY_IMAGE_PATHS = frozenset(
    f"evidence/images/{subject}-{engine}.png"
    for subject in (
        "anza-borrego-01-class", "anza-borrego-01-terrain",
        "st-helens-01-class", "st-helens-01-terrain", "generator-studio",
    )
    for engine in ("browser", "unity")
)

MAX_ENCODED_BYTES = 16 * MIB
MAX_DIMENSION = 4096
MAX_PIXELS = 8 * MIB
MAX_CHUNKS = 4096
_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def validate_image(path: Path) -> tuple[int, int]:
    """Decode every scanline under fixed bounds and accept only raster chunks."""
    width, height, _, _ = _scanlines(path)
    return width, height


def _scanlines(path):
    if path.stat().st_size > MAX_ENCODED_BYTES:
        raise ReleaseError("evidence PNG exceeds its encoded byte limit")
    data = path.read_bytes()
    error = "evidence PNG is malformed or outside its raster limits"
    if not data.startswith(_SIGNATURE + b"\x00\x00\x00\rIHDR") or len(data) < 57:
        raise ReleaseError(error)
    width, height, depth, color, compression, filtering, interlace = struct.unpack_from(">IIBBBBB", data, 16)
    if (not 0 < width <= MAX_DIMENSION or not 0 < height <= MAX_DIMENSION or width * height > MAX_PIXELS
            or (depth, compression, filtering, interlace) != (8, 0, 0, 0) or color not in (2, 6)):
        raise ReleaseError(error)

    cursor = len(_SIGNATURE)
    compressed = bytearray()
    ended = False
    for _ in range(MAX_CHUNKS):
        if cursor + 12 > len(data):
            break
        size, kind = struct.unpack_from(">I4s", data, cursor)
        end = cursor + 8 + size
        if end + 4 > len(data) or zlib.crc32(data[cursor + 4:end]) != struct.unpack_from(">I", data, end)[0]:
            raise ReleaseError(error)
        if kind == b"IDAT":
            compressed.extend(data[cursor + 8:end])
        elif kind == b"IEND":
            ended = size == 0 and end + 4 == len(data)
            break
        elif kind != b"IHDR" or cursor != len(_SIGNATURE):
            raise ReleaseError("evidence PNG contains a non-raster chunk or duplicate header")
        cursor = end + 4

    if not ended or not compressed:
        raise ReleaseError(error)
    channels = 3 if color == 2 else 4
    stride = width * channels + 1
    expected = height * stride
    decoder = zlib.decompressobj()
    try:
        scanlines = decoder.decompress(compressed, expected + 1)
    except zlib.error as exc:
        raise ReleaseError(error) from exc
    # The five valid PNG filters are invertible for every sequence of byte values.
    if (len(scanlines) != expected or not decoder.eof or decoder.unused_data or decoder.unconsumed_tail
            or any(value > 4 for value in scanlines[::stride])):
        raise ReleaseError(error)
    return width, height, channels, scanlines


def _paeth(left, up, corner):
    left_error = abs(up - corner)
    up_error = abs(left - corner)
    corner_error = abs(left + up - 2 * corner)
    if left_error <= up_error and left_error <= corner_error:
        return left
    return up if up_error <= corner_error else corner


def presented_scene_regions(path: Path):
    """Recompute the Unity canvas samples from the actual, bounded PNG bytes."""
    width, height, channels, data = _scanlines(path)
    if min(width, height) < 64:
        raise ReleaseError("Unity presented scene raster is too small")
    stride = width * channels + 1
    offsets = [[((left + x * 15) * width + 500) // 1000 * channels for x in range(16)] for left in (230, 500)]
    rows = Counter(((610 + y * 15) * height + 500) // 1000 for y in range(16))
    values = [[], []]
    previous = bytearray(stride - 1)
    for y in range(max(rows) + 1):
        start = y * stride
        kind = data[start]
        row = bytearray(data[start + 1:start + stride])
        if kind == 2:
            row = bytearray((current + up) & 255 for current, up in zip(row, previous))
        elif kind:
            for i, current in enumerate(row):
                left = row[i - channels] if i >= channels else 0
                up = previous[i]
                corner = previous[i - channels] if i >= channels else 0
                predictor = left if kind == 1 else (left + up) // 2 if kind == 3 else _paeth(left, up, corner)
                row[i] = (current + predictor) & 255
        if y in rows:
            for positions, result in zip(offsets, values):
                for offset in positions:
                    red, green, blue = row[offset:offset + 3]
                    result.extend([(2126 * red + 7152 * green + 722 * blue + 5000) // 10_000] * rows[y])
        previous = row
    for result in values:
        result.sort()
    return (width, height), [{"p10": result[25], "p90": result[230]} for result in values]
