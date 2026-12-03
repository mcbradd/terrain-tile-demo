"""Regenerate the C01 interchange vector with no app, GPU, or production site."""

import hashlib
import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "src"))
from tilepipe import evidence


def fixture() -> dict:
    source = {
        "viewer/terrain.glsl": "void main() {}\n",
        "data/alpha.elev": "0,1,2\n",
        "profiles/desktop.toml": "limit = 5\n",
        "data/beta.elev": "2,1,0\n",
        "package-lock.json": "{}\n",
        "docs/README.md": "Fixture procedure.\n",
    }
    runtime = {
        "index.html": "<main>Fixture</main>\n",
        "data/beta/tile.json": '{"aoi":"beta"}\n',
        "media/walkthrough.vtt": "WEBVTT\n",
        "evidence/raw/frames.json": "[16.667,17]\n",
        "reports/alpha/index.html": "<p>Fixture report</p>\n",
        "data/alpha/tile.json": '{"aoi":"alpha"}\n',
    }
    policy = {
        "source": {"docs/README.md": "documentation"},
        "runtime": {"media/walkthrough.vtt": "caption", "evidence/raw/frames.json": "observation",
                    "reports/alpha/index.html": "report"},
    }
    with TemporaryDirectory() as directory:
        root = Path(directory)
        for scope, files in (("source", source), ("runtime", runtime)):
            for relative, text in files.items():
                path = root / scope / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(text.encode())
        content = evidence.build_content_manifest(root / "source", root / "runtime",
                                                  source_exclusions=policy["source"],
                                                  runtime_exclusions=policy["runtime"])
        detached = evidence.canonical_bytes(content) + b"\n"
        path = root / "runtime" / "content-manifest.json"
        path.write_bytes(detached)
        release = evidence.build_release_manifest(root / "runtime")

    def digest(text: str) -> str:
        return hashlib.sha256(text.encode()).hexdigest()

    context = {
        "aoi": "alpha", "profile": "desktop", "workload_id": "B1",
        "content_id": content["content_id"], "checker_hash": digest("checker/1"),
        "workload_hash": digest("B1/definition"),
        "environment": {
            "renderer": "fixture", "device": "reference fixture", "browser": {"name": "test", "version": "1"},
            "viewport": {"width_px": 1920, "height_px": 1080, "dpr": 1},
            "visibility": "visible", "refresh_hz": 60, "power_state": None, "gpu_timing": "unavailable",
        },
        "measurement_scope": {
            "boundary": "whole-renderer", "active_surface_id": digest("alpha-surface"),
            "view_assumptions": {"distance_m": 0.75, "exaggeration": 1.5, "description": "Vue β"},
        },
    }
    raw = "evidence/raw/frames.json"
    report = "reports/alpha/index.html"
    record = {
        **context, "schema": 1, "source_commit": "a" * 40, "checker_version": "fixture/1",
        "captured_utc": "2026-12-02T22:00:00Z", "units": {"p95": "ms"},
        "thresholds": {"p95": {"op": "<=", "limit": 20}}, "values": {"p95": 16.667},
        "artifacts": [{"path": report, "sha256": digest(runtime[report])}],
        "raw_samples": [{"path": raw, "sha256": digest(runtime[raw])}],
    }
    kinds = {
        "measured": ("pass", "current"), "deterministic_check": ("fail", "current"),
        "agent_visual_review": ("warn", "current"), "synthetic_fixture": ("pass", "current"),
        "assumption": ("informational", "current"), "historical": ("pass", "historical"),
        "unavailable": ("unavailable", "unavailable"),
    }
    observations = []
    for kind, (status, applicability) in kinds.items():
        this = dict(record, kind=kind, status=status)
        if kind != "measured":
            this["raw_samples"] = []
        if kind == "unavailable":
            this["values"] = {"p95": None}
        observations.append({"expected_state": applicability, **evidence.build_observation(this)})
    return {"fixture_version": 1, "source": source, "runtime": runtime, "policy": policy,
            "content": content, "release": release, "detached_content": detached.decode(),
            "expected_context": context, "observations": observations}


if __name__ == "__main__":
    target = Path(__file__).with_name("v1") / "contract.json"
    target.parent.mkdir(exist_ok=True)
    target.write_text(json.dumps(fixture(), ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
