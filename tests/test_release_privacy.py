import gzip
from hashlib import sha256
import json
from io import BytesIO
from zipfile import ZipFile

import pytest
import zstandard

from tilepipe.release_archive import ReleaseError
from tilepipe.release_privacy import scan_candidate


@pytest.mark.parametrize("payload", [
    b"JOB_DESCRIPTION.md", b"C:\\Users\\Example\\private.txt",
    "C:/Users/Example/private.txt".encode("utf-16-le"),
    b"C%3A%2FUsers%2FExample%2Fprivate.txt",
    b"\\u0043\\u003a\\u002fUsers/Example/private.txt",
    b"-----BEGIN PRIVATE KEY-----", b"ghp_" + b"a" * 36,
    b"Authorization: Bearer " + b"a" * 30,
])
def test_embedded_private_bytes_fail_without_echoing_them(tmp_path, payload):
    (tmp_path / "asset.bin").write_bytes(b"container\x00" + payload)
    result = scan_candidate(tmp_path)
    assert result["status"] == "fail"
    assert result["findings"]
    assert all(set(item) == {"location_sha256", "rule"} for item in result["findings"])


def test_archive_and_gzip_members_are_scanned(tmp_path):
    stream = BytesIO()
    with ZipFile(stream, "w") as archive:
        archive.writestr("captions.gz", gzip.compress(b"private sentinel fixture text"))
    (tmp_path / "bundle.zip").write_bytes(stream.getvalue())
    result = scan_candidate(tmp_path, forbidden_text=["private sentinel fixture text"])
    assert result["status"] == "fail"
    assert result["scanned_members"] == 3
    assert "private sentinel fixture text" not in json.dumps(result)


def test_expansion_cannot_skip_unscanned_bytes(tmp_path):
    (tmp_path / "large.gz").write_bytes(gzip.compress(b"a" * 10000))
    with pytest.raises(ReleaseError, match="limit"):
        scan_candidate(tmp_path, max_expanded_bytes=1000)


def test_public_credits_and_relative_sources_are_allowed(tmp_path):
    (tmp_path / "credits.txt").write_text("Bradd McBrearty. ambientCG CC0. src/tilepipe/cli.py")
    result = scan_candidate(tmp_path)
    assert result["status"] == "pass"
    assert "visual/audio review required" in result["scope"]


def test_concatenated_blender_frames_and_truncation(tmp_path):
    compress = zstandard.ZstdCompressor().compress
    data = compress(b"BLENDER fixture safe") + compress(b"C:/Users/Example/secret")
    path = tmp_path / "source.blend"
    path.write_bytes(data)
    assert scan_candidate(tmp_path)["status"] == "fail"
    path.write_bytes(data[:-2])
    with pytest.raises(ReleaseError, match="truncated"):
        scan_candidate(tmp_path)


def test_zstandard_expansion_is_bounded(tmp_path):
    (tmp_path / "source.blend").write_bytes(zstandard.ZstdCompressor().compress(b"a" * 100000))
    with pytest.raises(ReleaseError, match="limit"):
        scan_candidate(tmp_path, max_expanded_bytes=1000)


def test_packed_filepath_suffix_after_nul_is_private(tmp_path):
    compressor = zstandard.ZstdCompressor()
    header = compressor.compress(b"BLENDER relative-image filepath //textures/asset.png\x00")
    trailing_path = compressor.compress(b"\\AppData\\Local\\Temp\\asset-fixture\\asset.png\x00")
    (tmp_path / "source.blend").write_bytes(header + trailing_path)
    result = scan_candidate(tmp_path)
    assert result["status"] == "fail"
    assert {"location_sha256": sha256(b"source.blend!zstd").hexdigest(),
            "rule": "local-temp-path"} in result["findings"]
