"""Bounded raster decoding tests for publication evidence."""

import struct
import zlib

import pytest

from tilepipe.release_archive import ReleaseError
from tilepipe.release_images import MAX_ENCODED_BYTES, validate_image


def chunk(kind, body):
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))


def raster(first=b"", after=b"", *, width=2, height=1, color=6, raw=b"\0" * 9, stream_tail=b"", split=False):
    signature = b"\x89PNG\r\n\x1a\n"
    header = chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, color, 0, 0, 0))
    compressed = zlib.compress(raw) + stream_tail
    body = (chunk(b"IDAT", compressed[:3]) + chunk(b"IDAT", compressed[3:])
            if split else chunk(b"IDAT", compressed))
    return signature + header + first + body + chunk(b"IEND", b"") + after


@pytest.mark.parametrize("filter_byte", range(5))
def test_exact_full_rgb_and_rgba_scanlines(tmp_path, filter_byte):
    path = tmp_path / "matched-view.png"
    path.write_bytes(raster(color=2, raw=bytes([filter_byte]) + b"\xff" * 6))
    assert validate_image(path) == (2, 1)
    path.write_bytes(raster(raw=bytes([filter_byte]) + b"\xff" * 8, split=True))
    assert validate_image(path) == (2, 1)


@pytest.mark.parametrize("data", [
    b"PNG signature alone", raster()[:-1], raster(after=b"some trailing bytes"),
    raster(raw=b"\0" * 8), raster(raw=b"\0" * 10), raster(raw=b"\x05" + b"\0" * 8),
    raster(raw=b"\0" * 100_000), raster(stream_tail=zlib.compress(b"extra zlib stream")),
    raster(width=4097), raster(width=4096, height=4096), raster(color=3),
    raster(first=chunk(b"tEXt", b"Author\0private")), raster(first=chunk(b"eXIf", b"private")),
    raster(first=chunk(b"iCCP", b"private")), raster(first=chunk(b"tIME", b"private")),
    raster(first=chunk(b"acTL", b"private")), raster(first=chunk(b"IDAT", b"") * 4097),
    raster()[:29] + b"\0" * 4 + raster()[33:],
])
def test_reject_malformed_bomb_metadata_and_appended_bytes(tmp_path, data):
    path = tmp_path / "matched-view.png"
    path.write_bytes(data)
    with pytest.raises(ReleaseError, match="evidence PNG"):
        validate_image(path)


def test_encoded_size_checked_before_loading(tmp_path):
    path = tmp_path / "matched-view.png"
    with path.open("wb") as stream:
        stream.truncate(MAX_ENCODED_BYTES + 1)
    with pytest.raises(ReleaseError, match="encoded byte limit"):
        validate_image(path)
