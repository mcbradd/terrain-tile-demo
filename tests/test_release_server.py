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
