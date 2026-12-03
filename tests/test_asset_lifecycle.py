import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys

import pytest

from tilepipe import asset_checks
from tilepipe.asset_checks import AssetGate
from tilepipe.asset_lifecycle import AssetStore
from tilepipe.asset_stage import StagedAsset, digest_bytes, revision_digest, write_staged_tree
from tools.asset_demo.run import GENERATOR, read_shared_revision

LEAF = "ent_fixture_leaf_a"
BRIDGE = "ent_fixture_bridge_a"
PARENT = "ent_fixture_parent_a"
ROOT = Path(__file__).resolve().parents[1]


def asset(asset_id=LEAF, revision=1, parents=(), *, data=None):
    record = {"id": asset_id, "revision": revision, "title": asset_id, "license": "MIT",
              "tags": ["fixture"], "dependencies": [{
                  "id": parent["id"], "revision": parent["revision"],
                  "digest": revision_digest(parent, {name: digest_bytes(data) for name, data in files.items()}),
              } for parent, files in parents]}
    return record, {"fixture.txt": data or str(revision).encode()}


def fixture_gate(asset):
    data = asset.files["fixture.txt"]
    domain = "inspection_only" if data == b"scan" else "scene"
    return {"status": "FAIL" if data == b"reject" else "PASS", "usage_domain": domain,
            "source": {"file": "fixture.txt", "sha256": digest_bytes(data)},
            "thumbnail": {"file": "thumb.png", "sha256": "a" * 64},
            "portable": {"descriptor": {"schema": 1 if data == b"1" else 2, "class": "fixture",
                                        "lods": [], "bbox_m": {"min": [0, 0, 0], "max": [1, 1, 1]}},
                         "sha256": digest_bytes(data)}}


class FixtureGate:
    def __init__(self, rules=Path(__file__)):
        self.rules = rules

    def checker_identity(self):
        return digest_bytes(self.rules.read_bytes())

    def __call__(self, revision):
        return fixture_gate(revision)


def test_changed_library_dependency_rebinds_the_native_checker(tmp_path, monkeypatch):
    source = tmp_path / "tilepipe"
    shutil.copytree(ROOT / "src/tilepipe", source, ignore=shutil.ignore_patterns("__pycache__"))
    monkeypatch.setattr(asset_checks, "_CHECKER_MODULE_ROOT", source)
    monkeypatch.setattr(asset_checks, "_LOADED_PYTHON_CHECKS", asset_checks._python_checks())
    blender = tmp_path / "fixture-blender"
    blender.write_bytes(b"fixture executable identity")
    gate = AssetGate(ROOT, blender)
    original = gate.checker_identity()

    dependency = source / "library.py"
    with dependency.open("ab") as stream:
        stream.write(b"\n# Change one ENTD-07 checker dependency.\n")
    with pytest.raises(RuntimeError, match="Loaded asset checker code changed on disk"):
        gate.checker_identity()

    # Fresh imports snapshot their current installed dependency hashes.
    monkeypatch.setattr(asset_checks, "_LOADED_PYTHON_CHECKS", asset_checks._python_checks())
    assert gate.checker_identity() != original


@pytest.mark.parametrize("change", ["digest", "tampered", "missing"])
def test_shared_generator_replay_rejects_wrong_or_incomplete_bytes(tmp_path, change):
    record, files = asset(GENERATOR, 9)
    root = tmp_path / "shared"
    root.mkdir()
    write_staged_tree(root, GENERATOR, [(record, files)])
    digest = revision_digest(record, {name: digest_bytes(data) for name, data in files.items()})
    assert read_shared_revision(root, digest, fixture_gate) == (record, files)

    staged_file = root / GENERATOR / "fixture.txt"
    if change == "digest":
        digest = "0" * 64
    elif change == "tampered":
        staged_file.write_bytes(b"tampered")
    else:
        staged_file.unlink()
    with pytest.raises(ValueError, match="checked lifecycle input"):
        read_shared_revision(root, digest, lambda _asset: pytest.fail("unbound bytes reached the native gate"))


def test_changed_checker_requires_new_proof_for_promotion_and_rollback(tmp_path):
    rules = tmp_path / "checker.py"
    rules.write_text("# original trusted check\n", encoding="utf-8")
    store = AssetStore(tmp_path / "assets.db", FixtureGate(rules))

    def stage(number):
        location = tmp_path / f"check-{number}"
        location.mkdir()
        write_staged_tree(location, LEAF, [asset(revision=number)])
        return location

    first, second = stage(1), stage(2)
    original = store.register(first)
    assert store.promote(LEAF, 1, None)["status"] == "PASS"
    assert store.register(second)["status"] == "PASS"
    immutable = store.revision_bytes(LEAF, 1)

    rules.write_text("# updated trusted check\n", encoding="utf-8")
    assert store.promote(LEAF, 2, 1)["reason"] == "stale_validation"
    assert store.register(second)["status"] == "PASS"
    assert store.promote(LEAF, 2, 1)["status"] == "PASS"
    assert store.rollback(LEAF, 1, 2)["reason"] == "stale_validation"
    renewed = store.register(first)
    assert renewed["proof"] != original["proof"]
    assert renewed["revision"] == original["revision"]
    assert store.rollback(LEAF, 1, 2)["status"] == "PASS"
    assert store.revision_bytes(LEAF, 1) == immutable
    first_row = next(item for item in store.catalog()["assets"] if item["revision"] == 1)
    assert first_row["validation"]["id"] == renewed["proof"]
    assert [event["proof"] for event in store.events()
            if event["action"] == "register" and event["revision"]["revision"] == 1] == [
        original["proof"], renewed["proof"],
    ]


@pytest.mark.parametrize("corrupt", [
    lambda _png: b"not PNG data",
    lambda png: png[:-12],
])
def test_native_gate_rejects_invalid_thumbnail_bytes(tmp_path, monkeypatch, corrupt):
    asset_id = "ent_generator_portable_a"
    source = ROOT / "assets/entities" / asset_id
    files = {path.relative_to(source).as_posix(): path.read_bytes()
             for path in source.rglob("*") if path.is_file()}
    settings = json.loads(files["asset.json"])
    record, _ = asset(asset_id, settings["revision"])
    record["license"] = settings["provenance"]["license"]
    name = f"export/{asset_id}_thumb.png"
    gate = AssetGate(ROOT, tmp_path / "unused.exe")
    monkeypatch.setattr(gate, "_source_checks", lambda *_args: [])
    monkeypatch.setattr(gate, "_portable_checks", lambda *_args: [])
    assert gate(StagedAsset(record, "unused", files))["status"] == "PASS"
    altered = corrupt(files[name])
    export = json.loads(files["export/entity.json"])
    export["preview"]["sha256"] = digest_bytes(altered)
    sealed = {**files, name: altered, "export/entity.json": json.dumps(export).encode()}
    verdict = gate(StagedAsset(record, "unused", sealed))
    assert verdict["status"] == "FAIL"
    assert "thumbnail" in verdict["detail"]


def register(store, tmp_path, candidate, *dependencies):
    stage = tmp_path / f"stage-{len(list(tmp_path.glob('stage-*')))}"
    stage.mkdir()
    write_staged_tree(stage, candidate[0]["id"], [candidate, *dependencies])
    return store.register(stage)


def test_immutable_history_and_transitive_invalidation(tmp_path):
    store = AssetStore(tmp_path / "assets.db", FixtureGate())
    leaf = asset()
    bridge = asset(BRIDGE, parents=[leaf])
    parent = asset(PARENT, parents=[bridge])
    assert register(store, tmp_path, parent, bridge, leaf)["status"] == "PASS"
    assert store.promote(PARENT, 1, None)["reason"] == "broken_revision"
    for item in (LEAF, BRIDGE, PARENT):
        assert store.promote(item, 1, None)["status"] == "PASS"
    read = store.where_used(LEAF, {BRIDGE: {"desert"}, PARENT: {"mountain"}})
    assert read["direct_uses"] == [{"type": "asset", "id": BRIDGE}]
    assert read["transitive_uses"] == [{"type": "asset", "id": PARENT}, {"type": "scene", "id": "desert"},
                                       {"type": "scene", "id": "mountain"}]
    old_file = store.revision_bytes(LEAF, 1).files["fixture.txt"]
    assert register(store, tmp_path, asset(data=b"new contents"))["reason"] == "immutable_revision_conflict"
    assert store.revision_bytes(LEAF, 1).files["fixture.txt"] == old_file
    assert register(store, tmp_path, asset(revision=2, data=b"reject"))["status"] == "FAIL"
    assert store.promote(LEAF, 2, 1)["reason"] == "unknown_revision"
    assert register(store, tmp_path, asset(revision=2))["status"] == "PASS"
    promotion = store.promote(LEAF, 2, 1)
    assert promotion["status"] == "PASS"
    assert [(item["revision"]["id"], item["before"], item["after"]) for item in promotion["impact"]] == [
        (BRIDGE, "active", "broken"), (PARENT, "active", "broken")]
    assert any(e["status"] == "broken" and e["validation"]["status"] == "stale"
               for e in store.catalog()["assets"] if e["id"] == PARENT)
    assert store.rollback(LEAF, 1, 2, schemas=(2,))["reason"] == "incompatible_consumer"
    rollback = store.rollback(LEAF, 1, 2)
    assert rollback["status"] == "PASS"
    for stale, restored in zip(promotion["impact"], rollback["impact"]):
        assert stale["revision"] == restored["revision"]
        assert stale["export_sha256"] == restored["export_sha256"]
        assert stale["validation_id"] == restored["validation_id"]
        assert (restored["before"], restored["after"]) == ("broken", "active")
    assert store.revision_bytes(LEAF, 1).files["fixture.txt"] == old_file
    assert [event["event"] for event in store.events()] == list(range(1, len(store.events()) + 1))


def test_inspection_revision_cannot_satisfy_scene_dependency(tmp_path):
    store = AssetStore(tmp_path / "assets.db", FixtureGate())
    scan = asset(data=b"scan")
    assert register(store, tmp_path, scan)["status"] == "PASS"
    assert store.promote(LEAF, 1, None)["reason"] == "incompatible_consumer"
    assert store.promote(LEAF, 1, None, usage_domain="inspection_only")["status"] == "PASS"
    blocked = register(store, tmp_path, asset(BRIDGE, parents=[scan]), scan)
    assert blocked["validation"]["failure"]["code"] == "inspection_dependency_in_scene"


def test_deprecated_and_damaged_old_revisions_cannot_be_selected(tmp_path):
    store = AssetStore(tmp_path / "assets.db", FixtureGate())
    for revision in range(1, 4):
        assert register(store, tmp_path, asset(revision=revision))["status"] == "PASS"
    assert store.promote(LEAF, 1, None)["status"] == "PASS"
    assert store.promote(LEAF, 2, 1)["status"] == "PASS"
    assert store.deprecate(LEAF, 1, 2, "ent_fixture_missing_a")["reason"] == "invalid_replacement"
    assert store.deprecate(LEAF, 1, 2)["status"] == "PASS"
    assert store.rollback(LEAF, 1, 2)["reason"] == "deprecated_revision"
    with sqlite3.connect(store.path) as db:
        db.execute("UPDATE blobs SET bytes=? WHERE digest=?", (b"tampered bytes", digest_bytes(b"3")))
    assert store.promote(LEAF, 3, 2)["reason"] == "broken_revision"
    with pytest.raises(ValueError, match="damaged"):
        store.revision_bytes(LEAF, 3)


def test_two_os_processes_compare_and_swap_only_one_promotes(tmp_path):
    store = AssetStore(tmp_path / "assets.db", FixtureGate())
    for revision in range(1, 4):
        assert register(store, tmp_path, asset(revision=revision))["status"] == "PASS"
    assert store.promote(LEAF, 1, None)["status"] == "PASS"
    source = str(Path(__file__).resolve().parents[1] / "src")
    env = {**os.environ, "PYTHONPATH": source}
    program = """
import json
import sys
import time
from pathlib import Path
from tilepipe.asset_lifecycle import AssetStore
db, asset, revision, ready, start, checker = sys.argv[1:]
from tilepipe.asset_stage import digest_bytes
class Gate:
    def checker_identity(self):
        return digest_bytes(Path(checker).read_bytes())
store = AssetStore(Path(db), Gate())
Path(ready).touch()
until = time.monotonic() + 15
while not Path(start).exists() and time.monotonic() < until:
    time.sleep(.001)
assert Path(start).exists()
print(json.dumps(store.promote(asset, int(revision), 1)))
"""
    workers = []
    start = tmp_path / "start"
    import time

    try:
        for revision in (2, 3):
            ready = tmp_path / f"ready-{revision}"
            command = [sys.executable, "-c", program, str(store.path), LEAF, str(revision), str(ready), str(start),
                       str(Path(__file__).resolve())]
            workers.append((ready, subprocess.Popen(command, env=env, stdout=subprocess.PIPE,
                                                    stderr=subprocess.PIPE, text=True)))
        deadline = time.monotonic() + 15
        while not all(ready.exists() for ready, _process in workers) and time.monotonic() < deadline:
            time.sleep(.005)
        assert all(ready.exists() for ready, _process in workers)
        start.touch()
        answers = []
        for _ready, worker in workers:
            stdout, stderr = worker.communicate(timeout=20)
            assert worker.returncode == 0, stderr
            answers.append(json.loads(stdout))
    finally:
        for _ready, worker in workers:
            if worker.poll() is None:
                worker.kill()
                worker.communicate()
    assert {answer["status"] for answer in answers} == {"PASS", "FAIL"}
    assert next(answer for answer in answers if answer["status"] == "FAIL")["reason"] == "current_conflict"
    assert len([e for e in store.events() if e["action"] == "promote" and e["status"] == "PASS"]) == 2
