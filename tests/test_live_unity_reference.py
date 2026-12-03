from copy import deepcopy

import pytest

from tilepipe.release_archive import ReleaseError
from tilepipe.release_state import PROJECT_BASE
from tools.release.live_unity_reference import AOIS, PLAYER, check_live_unity_reference, reference_plan


@pytest.fixture
def reference_case():
    selection = {"contentId": "1"*64, "sourceCommit": "2"*40, "releaseId": "3"*64,
                 "deploymentGeneration": 8, "deploymentCommit": "4"*40, "deploymentTransition": "pending"}
    renderer = "ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 (0x00002684) Direct3D11 vs_5_0 ps_5_0, D3D11)"
    ref = {"device": "Windows reference desktop", "renderer": renderer,
           "browser": "Chromium", "browserVersion": "159.0.8154.6"}
    role = {"device": ref["device"], "renderer": renderer, "visibility": "visible",
            "browser": {"name": "Chromium", "version": ref["browserVersion"]},
            "viewport": {"width_px": 1280, "height_px": 760, "dpr": 1.0000000521540642}}
    policy = {"schema": 1, "content_id": selection["contentId"], "source_sha": selection["sourceCommit"],
              "experience": {"browser_versions": {"chrome": "158.0.8127.89"}},
              "performance": {"cases": [{"reference": ref}]}}
    roles = {"w06-reference-web": {"context": {"environment": role}}}
    plan = reference_plan(policy, roles, selection, "158.0.8127.89")
    files = [{"path": path, "sha256": str(index)*64, "bytes": 10} for index, path in enumerate(PLAYER, 5)]
    rows = [{"path": row["path"], "sha256": row["sha256"], "mime": sorted(PLAYER[row["path"]])[0], "encodedBytes": 8}
            for row in files]
    hardware = {"devices": [{"vendorId": 0x10DE, "deviceId": 0x2684}], "webgl": "enabled",
                "softwareRendering": False, "glRenderer": renderer}
    sample = {**plan["reference"]["viewport"], "hardware": hardware, "renderer": renderer,
              "rendererSource": "unmasked-webgl", "hasFocus": True, "visibility": "visible",
              "displays": [{"vendorId": 0x10DE, "deviceId": 0x2684}]}
    player = {"entry": rows[0], "files": [{**row, "identityScope": "actual browser and independent exact same-origin response"}
                                          for row in rows[1:]], "fullBytes": 50, "instrumentedEncodedBytes": 40,
              "startupEncodedBytes": 40, "postSwitchEncodedBytes": 0, "firstInteractiveMs": 23500,
              "defaultBuildRequests": 0, "postSwitchBuildRequests": 0,
              "shaping": {"mbps": 20, "rttMs": 100, "cache": "disabled"}, "returnContext": True, "aois": AOIS,
              "materials": ["class", "terrain"], "comparisons": ["studio", "workbench"],
              "parity": {"passed": True, "linearChannels": 64, "packedSamples": 4, "maxLinearError": 1/255},
              "startedOn": sample, "switchedOn": deepcopy(sample)}
    frames = [{"revision": i, "imageSha256": str(i)*64, "width": 1240, "height": 686,
               "regions": [{"p10": 8, "p90": 72}] * 2, "view": view, "grid": grid*64, "aoi": aoi,
               "material": material} for i, (aoi, material, grid, view) in enumerate((
                   (AOIS[0], "terrain", "a", "workbench"), (AOIS[0], "class", "a", "workbench"),
                   (AOIS[1], "class", "b", "workbench"), (AOIS[1], "terrain", "b", "workbench"),
                   (AOIS[1], "terrain", "b", "studio"), (AOIS[1], "terrain", "b", "workbench")), start=1)]
    player.update(firstFrameProof=frames[0], switchFrames=frames[1:4], comparisonFrames=frames[4:])
    proof = {"schema": 1, "status": "pass", "phase": "live", "baseUrl": PROJECT_BASE, "selection": deepcopy(selection),
             "planSha256": "f"*64, "reference": {"device": ref["device"], "browser": "Chrome", "version": "158.0.8127.89"},
             "player": player}
    return policy, roles, plan, files, proof


def test_live_policy_joins_named_desktop_to_predeclared_stable_chrome(reference_case):
    policy, roles, plan, _, _ = reference_case
    assert plan["reference"]["browserVersion"] != policy["performance"]["cases"][0]["reference"]["browserVersion"]
    with pytest.raises(ReleaseError, match="trusted checked policy"):
        reference_plan(policy, roles, plan["selection"], "159.0.8154.6")
    roles["w06-reference-web"]["context"]["environment"]["renderer"] = "SwiftShader"
    with pytest.raises(ReleaseError, match="trusted checked policy"):
        reference_plan(policy, roles, plan["selection"], "158.0.8127.89")


def test_live_reference_validates_all_actual_interaction_and_transport(reference_case):
    _, _, plan, files, proof = reference_case
    check_live_unity_reference(proof, plan, "f"*64, files)


@pytest.mark.parametrize("path,value,diagnostic", [
    (("baseUrl",), "http://127.0.0.1:8000/terrain-tile-demo/", "another Pages selection"),
    (("selection", "deploymentGeneration"), 7, "another Pages selection"),
    (("player", "switchedOn", "hasFocus"), False, "foreground hardware"),
    (("player", "startedOn", "hardware", "softwareRendering"), True, "foreground hardware"),
    (("player", "startedOn", "displays", 0, "deviceId"), 1, "foreground hardware"),
    (("player", "startedOn", "dpr"), 1.25, "foreground hardware"),
    (("player", "files", 0, "sha256"), "f"*64, "bytes, headers"),
    (("player", "files", 3, "mime"), "text/html", "bytes, headers"),
    (("player", "files", 1, "identityScope"), "independent exact same-origin response", "bytes, headers"),
    (("player", "postSwitchEncodedBytes"), 13, "shaped startup"),
    (("player", "defaultBuildRequests"), 1, "shaped startup"),
    (("player", "comparisons"), [], "shaped startup"),
    (("player", "firstInteractiveMs"), 60001, "shaped startup"),
])
def test_live_reference_rejects_stale_or_unqualified_proof(reference_case, path, value, diagnostic):
    _, _, plan, files, proof = reference_case
    target = proof
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value
    with pytest.raises(ReleaseError, match=diagnostic):
        check_live_unity_reference(proof, plan, "f"*64, files)
