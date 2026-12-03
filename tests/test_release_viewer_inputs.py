"""The freeze stages the visitor capture's complete runtime source."""

from pathlib import Path
import subprocess

from tilepipe.release_build import stage_source

ROOT = Path(__file__).resolve().parents[1]


def test_frozen_source_contains_the_visitor_capture_transitive_inputs(tmp_path):
    origin = tmp_path / "origin"
    origin.mkdir()
    runtime = (
        "viewer/src/ui/visitor_capture.js",
        "tools/capture/performance/session.mjs",
        "tools/capture/performance/queries.mjs",
        "tools/capture/performance/resources.mjs",
        "tools/capture/performance/validation.mjs",
    )
    capture_checker = "tools/capture/performance/raw_acceptance.mjs"
    for name in (*runtime, capture_checker):
        dest = origin / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes((ROOT / name).read_bytes())

    def git(*args):
        return subprocess.check_output(["git", "-C", str(origin), *args], text=True).strip()

    git("init", "-q")
    git("-c", "core.autocrlf=false", "add", ".")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "Snapshot")
    staged = tmp_path / "source"
    stage_source(origin, git("rev-parse", "HEAD"), staged)

    for name in runtime:
        assert (staged / name).read_bytes() == (origin / name).read_bytes()
    assert not (staged / capture_checker).exists()
