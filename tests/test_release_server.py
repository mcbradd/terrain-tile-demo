from urllib.request import urlopen
from urllib.error import HTTPError

import pytest

from tilepipe.release_server import candidate_server
from tilepipe.release_archive import ReleaseError


def test_candidate_is_read_only_at_the_pages_prefix(tmp_path):
    (tmp_path / "index.html").write_bytes(b"exact fixture")
    with candidate_server(tmp_path, "/terrain-tile-demo/") as base:
        with urlopen(base) as response:
            assert response.read() == b"exact fixture"
            assert response.headers["Cache-Control"] == "no-store"
        with pytest.raises(HTTPError) as error:
            urlopen(base.replace("terrain-tile-demo/", "other/"))
        assert error.value.code == 404
    assert list(tmp_path.iterdir()) == [tmp_path / "index.html"]


def test_missing_prefix_is_rejected(tmp_path):
    with pytest.raises(ReleaseError), candidate_server(tmp_path, "/"):
        pass

def test_candidate_partial_media_and_head_match_exact_bytes(tmp_path):
    from urllib.request import Request

    media = tmp_path / "media"
    media.mkdir()
    (media / "walkthrough.mp4").write_bytes(b"0123456789")
    with candidate_server(tmp_path, "/terrain-tile-demo/") as base:
        url = base + "media/walkthrough.mp4"
        with urlopen(url) as response:
            assert response.status == 200
            assert response.headers["Accept-Ranges"] == "bytes"
            assert response.read() == b"0123456789"
        for header, content_range, expected in [
            ("bytes=2-4", "bytes 2-4/10", b"234"),
            ("bytes=4-", "bytes 4-9/10", b"456789"),
            ("bytes=-3", "bytes 7-9/10", b"789"),
            ("bytes=8-40", "bytes 8-9/10", b"89"),
        ]:
            with urlopen(Request(url, headers={"Range": header})) as response:
                assert response.status == 206
                assert response.headers["Content-Range"] == content_range
                assert response.headers["Content-Type"] == "video/mp4"
                assert response.read() == expected
        with urlopen(Request(url, method="HEAD", headers={"Range": "bytes=2-4"})) as response:
            assert response.status == 206
            assert response.headers["Content-Range"] == "bytes 2-4/10"
            assert response.headers["Content-Length"] == "3"
            assert response.read() == b""
        for header in ("bytes=10-", "bytes=7-2", "bytes=-0", "bytes=0-1,3-4", "unknown=0-1"):
            with pytest.raises(HTTPError) as error:
                urlopen(Request(url, headers={"Range": header}))
            assert error.value.code == 416
            assert error.value.headers["Content-Range"] == "bytes */10"


def test_candidate_nested_redirect_and_traversal_keep_project_boundary(tmp_path):
    walk = tmp_path / "walkthrough"
    walk.mkdir()
    (walk / "index.html").write_bytes(b"kept within Pages")
    (tmp_path / "private.txt").write_bytes(b"do not alias")
    with candidate_server(tmp_path, "/terrain-tile-demo/") as base:
        with urlopen(base + "walkthrough?aoi=alpha") as response:
            assert response.url == base + "walkthrough/?aoi=alpha"
            assert response.read() == b"kept within Pages"
        for path in ("../private.txt", "%2E%2E/private.txt", "walkthrough/%2e%2e/private.txt", "walkthrough%5c..%5cprivate.txt"):
            with pytest.raises(HTTPError) as error:
                urlopen(base + path)
            assert error.value.code == 404
