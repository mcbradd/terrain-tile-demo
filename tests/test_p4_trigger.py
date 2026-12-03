import importlib.util
from pathlib import Path
import sys

import pytest

from tilepipe.asset_stage import digest_bytes, revision_digest
from tilepipe.evidence import canonical_bytes

TOOLS = Path(__file__).resolve().parents[1] / "tools/p4_demo"
sys.path.insert(0, str(TOOLS))
spec = importlib.util.spec_from_file_location("asset_submit_trigger", TOOLS / "trigger.py")
trigger = importlib.util.module_from_spec(spec)
spec.loader.exec_module(trigger)

PREFIX = "//demo/development/assets/"
ASSET = "ent_generator_portable_a/"


def row(name, action, rev):
    return {"depotFile": f"{PREFIX}{name}", "action": action, "rev": rev}


def test_pending_file_overlay_pins_depot_versions():
    head = [row("staged-tree.json", "edit", 3), row(f"{ASSET}left.glb", "add", 2),
            row(f"{ASSET}right.glb", "add", 1), row(f"{ASSET}prior.glb", "delete", 5),
            row(f"{ASSET}current.glb", "edit", 2)]
    pending = [row("staged-tree.json", "edit", 4), row(f"{ASSET}left.glb", "move/delete", 3),
               row(f"{ASSET}right.glb", "delete", 2), row(f"{ASSET}changed.glb", "move/add", 1),
               row(f"{ASSET}fresh.glb", "add", 1)]
    assert trigger.overlay(head, pending, PREFIX, 43) == {
        "staged-tree.json": f"{PREFIX}staged-tree.json@=43",
        f"{ASSET}current.glb": f"{PREFIX}{ASSET}current.glb#2",
        f"{ASSET}changed.glb": f"{PREFIX}{ASSET}changed.glb@=43",
        f"{ASSET}fresh.glb": f"{PREFIX}{ASSET}fresh.glb@=43",
    }


@pytest.mark.parametrize("name", ["../staged-tree.json", "CON", f"{ASSET}..\\outside.blend", f"{ASSET}.../x.glb"])
def test_pending_paths_cannot_escape_allowlisted_tree(name):
    with pytest.raises(ValueError, match="path"):
        trigger.overlay([], [row(name, "add", 1)], PREFIX, 43)


@pytest.mark.parametrize("mode", ["timeout", "error"])
def test_checker_subprocess_failures_reject(tmp_path, mode):
    result = trigger._validate(tmp_path, mode)
    assert result == {"status": "FAIL", "failure": {"code": f"checker_{mode}"}}


@pytest.mark.parametrize("unrelated_pending", [False, True], ids=["unrelated-head", "unrelated-pending"])
def test_depot_stage_selects_historical_dependency_and_ignores_unrelated_head(unrelated_pending):
    candidate, dependency, unrelated = ("ent_generator_portable_a", "ent_fixture_canopy_a", "ent_fixture_fence_a")
    source = "fixture.txt"
    leaf = {"id": dependency, "revision": 1, "title": "Canopy", "license": "MIT", "tags": [], "dependencies": []}
    leaf_files = {source: digest_bytes(b"committed prior dependency")}
    prior_dependency = revision_digest(leaf, leaf_files)
    parent = {"id": candidate, "revision": 2, "title": "Generator", "license": "MIT", "tags": [],
              "dependencies": [{"id": dependency, "revision": 1, "digest": prior_dependency}]}
    candidate_file = f"{candidate}/{source}"
    dependency_file = f"{dependency}/{source}"
    manifest = {"schema": 1, "candidate": candidate, "assets": [parent, leaf],
                "files": {candidate_file: digest_bytes(b"pending generator"), dependency_file: leaf_files[source]}}
    historic = {"schema": 1, "candidate": dependency, "assets": [leaf], "files": {dependency_file: leaf_files[source]}}
    head = [row("staged-tree.json", "edit", 5), row(candidate_file, "edit", 1),
            row(dependency_file, "edit", 2), row(f"{unrelated}/{source}", "add", 1)]
    pending = [row("staged-tree.json", "edit", 6), row(candidate_file, "edit", 2)]

    class Depot:
        def records(self, *args, empty_ok=False):
            if args == ("changes", "-s", "submitted", f"{PREFIX}staged-tree.json"):
                return [{"change": 20}]
            if args == ("files", f"{PREFIX}staged-tree.json@20"):
                return [row("staged-tree.json", "add", 1)]
            if args == ("files", f"{PREFIX}{dependency}/...@20"):
                return [row(dependency_file, "add", 1)]
            raise AssertionError(args)

        def file(self, selector):
            return {
                f"{PREFIX}staged-tree.json@=43": canonical_bytes(manifest),
                f"{PREFIX}staged-tree.json#1": canonical_bytes(historic),
            }[selector]

    if unrelated_pending:
        pending.append(row(f"{unrelated}/{source}", "edit", 2))
        with pytest.raises(ValueError, match="outside the declared dependency closure"):
            trigger.resolve_tree(Depot(), head, pending, PREFIX, 43)
        return
    staged = trigger.resolve_tree(Depot(), head, pending, PREFIX, 43)
    assert staged == {
        "staged-tree.json": f"{PREFIX}staged-tree.json@=43",
        candidate_file: f"{PREFIX}{candidate_file}@=43",
        dependency_file: f"{PREFIX}{dependency_file}#1",
    }
