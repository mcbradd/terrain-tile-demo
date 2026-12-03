import importlib.util
from pathlib import Path
import sys

import pytest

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
