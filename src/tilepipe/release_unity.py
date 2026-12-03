"""Verify the licensed Unity input draft against an independent portable build."""

from hashlib import sha256
import math
from pathlib import Path
import re

from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_archive import MIB, ReleaseError, digest_file, extract_verified, inventory, require_digest, tree_files

UNITY_ASSETS = {"unity-web.zip", "unity-input-manifest.json", "unity-packages-lock.json", "unity-editor-evidence.json"}
UNITY_FILES = {"index.html", *(f"Build/web.{suffix}" for suffix in ("data", "framework.js", "loader.js", "wasm"))}
UNITY_PROJECT = Path("integrations/unity")
UNITY_EDITOR = "6000.3.9f1"
AOIS = ["anza_borrego_01", "st_helens_01"]
FULL_UNITY_BYTES = 64 * MIB
_PROJECT_DIRS = ("Assets/Editor", "Assets/Plugins", "Assets/TerrainCompanion", "Assets/Tests",
                 "Assets/WebGLTemplates", "Packages", "tools")
_SHA = re.compile(r"[a-f0-9]{40}")
_PLAYER_PREFIX = re.compile(r"/(?:[a-zA-Z0-9_-]+/)+unity/")
_MIME = {
    "index.html": "text/html",
    "Build/web.loader.js": "text/javascript",
    "Build/web.framework.js": "text/javascript",
    "Build/web.data": "application/octet-stream",
    "Build/web.wasm": "application/wasm",
}
_PACKED_SWATCHES = [(18, 52, 5, 33), (222, 176, 2, 115), (161, 70, 4, 203), (73, 229, 1, 251)]
_SRGB_SWATCHES = [(12, 80, 204), (31, 180, 11), (203, 52, 97), (127, 91, 249)]


def source_sha(value) -> str:
    if not isinstance(value, str) or not _SHA.fullmatch(value):
        raise ReleaseError("expected an exact verified Git source SHA")
    return value


def unity_project_identity(project: Path) -> dict:
    paths = ["ProjectSettings/ProjectVersion.txt"]
    for group in _PROJECT_DIRS:
        base = project / group
        # These are the portable directories mirrored by the licensed build helper.
        if base.exists():
            for record in tree_files(base):
                if not record["path"].endswith(".pyc"):
                    paths.append(f"{group}/{record['path']}")
        metadata = project / f"{group}.meta"
        if group.startswith("Assets/") and metadata.is_file():
            paths.append(metadata.relative_to(project).as_posix())
    records = []
    for path in sorted(paths):
        source = project / path
        if source.is_symlink() or source.is_junction():
            raise ReleaseError("linked Unity project input")
        text = source.read_bytes().decode("utf-8-sig").replace("\r\n", "\n")
        records.append({"path": path, "sha256": sha256(text.encode("utf-8")).hexdigest()})
    ledger = "".join(f'{row["sha256"]}  {row["path"]}\n' for row in records)
    return {"algorithm": "sha256-utf8-lf-sorted-v1", "sha256": sha256(ledger.encode()).hexdigest(), "files": records}


def _check(condition: bool, reason: str) -> None:
    if not condition:
        raise ReleaseError(reason)


def _linear_srgb(byte: int) -> float:
    value = byte / 255
    return value / 12.92 if value <= .04045 else ((value + .055) / 1.055) ** 2.4


def _check_shader_swatches(browser: dict) -> None:
    parity = browser["parity"]
    rgba = parity["rgba"]
    _check(browser["negativeVariantFixture"] is False and parity["contract"] == "portable-linear-swatches-v1" and
           parity["variant"] == "PARITY_SWATCH" and parity["passed"] is True and parity["failure"] == "" and
           parity["packedSamples"] == 4 and parity["linearChannels"] == 64 and isinstance(rgba, list) and
           len(rgba) == 80 and all(type(byte) is int and 0 <= byte <= 255 for byte in rgba),
           "Unity shader parity proof is missing or incomplete")
    errors = []
    for i, ((high, low, category, mask), color) in enumerate(zip(_PACKED_SWATCHES, _SRGB_SWATCHES)):
        _check(rgba[4 * i:4 * i + 4] == [high, low, category, 255], "Unity packed shader swatch differs")
        x, z = high / 127.5 - 1, low / 127.5 - 1
        y = math.sqrt(max(0, 1 - x * x - z * z))
        length = math.sqrt(2.25 * (x * x + z * z) + y * y)
        expected = (
            (.25 + high / 510, .25 + low / 510, category / 255, 1),
            (category / 510, 1 - .75 * low / 255, .75 + mask / 1020, 1),
            (*map(_linear_srgb, color), 1),
            (.5 + .75 * x / length, .5 + .5 * y / length, .5 + .75 * z / length, mask / 255),
        )
        for row, channels in enumerate(expected, 1):
            offset = 4 * (4 * row + i)
            errors.extend(abs(actual / 255 - target) for actual, target in zip(rgba[offset:offset + 4], channels))
    worst = max(errors)
    _check(worst <= 1 / 255 and type(parity["maxLinearError"]) in (float, int) and
           math.isclose(parity["maxLinearError"], worst, rel_tol=0, abs_tol=1e-12),
           "Unity linear shader swatches exceed tolerance or differ from the reported error")


def verify_presented_frame(frame, *, aoi, material, view, grid=None):
    """Validate a source-scoped canvas receipt from the browser presentation fence."""
    _check(isinstance(frame, dict) and frame.get("aoi") == aoi and frame.get("material") == material
           and frame.get("view") == view and type(frame.get("revision")) is int and frame["revision"] > 0
           and all(type(frame.get(key)) is int and 64 <= frame[key] <= 4096 for key in ("width", "height")),
           "Unity did not capture the requested presented frame")
    digest = require_digest(frame.get("grid"), "Unity presented grid digest")
    _check(grid is None or grid == digest, "Unity presented frame uses a different source grid")
    require_digest(frame.get("imageSha256"), "Unity presented raster digest")
    regions = frame.get("regions")
    _check(isinstance(regions, list) and len(regions) == 2 and all(isinstance(row, dict)
           and type(row.get("p10")) is int and type(row.get("p90")) is int
           and 0 <= row["p10"] <= row["p90"] <= 255 and row["p90"] - row["p10"] >= 16 for row in regions),
           "Unity canvas proof depicts a splash or blank frame")


def verify_browser_frames(receipt):
    first, switches = receipt.get("firstFrameProof"), receipt.get("switchFrames")
    _check(isinstance(switches, list) and len(switches) == 3,
           "Unity did not capture all three presented AOI and material transitions")
    frames = [first, *switches]
    for frame, aoi, material in zip(frames, (AOIS[0], AOIS[0], AOIS[1], AOIS[1]),
                                   ("terrain", "class", "class", "terrain")):
        verify_presented_frame(frame, aoi=aoi, material=material, view="workbench")
    revisions = [row["revision"] for row in frames]
    _check(all(left < right for left, right in zip(revisions, revisions[1:]))
           and len({row["imageSha256"] for row in frames}) == len(frames)
           and frames[0]["grid"] == frames[1]["grid"] != frames[2]["grid"] == frames[3]["grid"],
           "Unity reused a frame or did not advance the presented source grid")


def verify_browser_evidence(browser: dict, entries: dict[str, dict], *, manifest_sha: str, inventory_sha: str) -> None:
    """Reconcile the local browser trace with the exact licensed player inventory."""
    counted = sum(entry["bytes"] for entry in entries.values())
    _check(browser["inputManifestSha256"] == manifest_sha and browser["webInventorySha256"] == inventory_sha and
           browser["aois"] == AOIS and browser["materials"] == ["terrain", "class"], "Unity browser result is stale or incomplete")
    _check(browser["wasmMime"] == "application/wasm" and browser["checkedWebFiles"] == len(entries) and
           browser["fullWebBytes"] == browser["uniqueRequestedBytes"] == counted and
           type(browser["firstInteractiveMs"]) is int and 0 < browser["firstInteractiveMs"] <= 60_000 and
           browser["shaping"] == {"downloadBitsPerSecond": 20_000_000, "latencyMs": 100, "cache": "disabled"},
           "Unity browser proof misses the required size, startup or serving conditions")
    verify_browser_frames(browser)
    ledger = browser["requestLedger"]
    _check(ledger["beforeStart"] == ["index.html"] and ledger["postSwitch"] == [],
           "Unity requested player files before opt-in or unexpected files after switches")
    expected = [{"path": name, "bytes": row["bytes"], "status": 200, "mime": _MIME[name]} for name, row in sorted(entries.items())]
    _check(isinstance(ledger["startup"], list) and sorted(ledger["startup"], key=lambda row: row["path"]) == expected and
           browser["startupEncodedBytes"] == browser["totalEncodedBytes"] == counted and browser["postSwitchEncodedBytes"] == 0,
           "Unity browser transfers differ from the complete player inventory")
    prefix = browser["prefix"]
    _check(isinstance(prefix, str) and _PLAYER_PREFIX.fullmatch(prefix) is not None, "Unity browser base path is invalid")
    destination = prefix.removesuffix("unity/") + "?aoi=anza_borrego_01&profile=workstation&item=generator"
    _check(browser["returnNavigation"] == {"href": destination, "arrived": destination, "status": 200},
           "Unity browser did not return to the same project and selection")
    cancel = browser["cancelProbe"]
    response = cancel["serverResponse"]
    _check(response["path"] == "Build/web.data" and type(response["bytesSent"]) is int and
           0 < response["bytesSent"] < entries["Build/web.data"]["bytes"] and response["ended"] is False and
           cancel["browserFailure"] == "net::ERR_ABORTED" and cancel["state"] == "cancelled" and
           cancel["focusedControl"] == "start" and cancel["canvases"] == 0 and cancel["playerPresent"] is False and
           cancel["retry"] == {"state": "interactive", "aoi": AOIS[1], "canvases": 1},
           "Unity browser lacked a cancelled HTTP response and successful alternate-AOI retry")
    verify_presented_frame(cancel.get("retryFrameProof"), aoi=AOIS[1], material="terrain", view="workbench",
                           grid=browser["switchFrames"][-1]["grid"])
    _check_shader_swatches(browser)


def _receipts(evidence, raw_manifest, manifest_sha, lock_sha, project) -> list[dict]:
    _check(type(evidence["schema"]) is int and evidence["schema"] == 1 and evidence["archive_file"] == "unity-web.zip",
           "unsupported Unity Editor receipt schema")
    _check(evidence["editor"] == UNITY_EDITOR and evidence["web_built"] is True and
           evidence["build_environment"] == "locally licensed Editor" and type(evidence["checks"]) is int
           and evidence["checks"] > 0 and evidence["parity_variant_stripped"] is False,
           "licensed Unity Web build proof is missing or shader variant was stripped")
    _check(evidence["source_sha"] == raw_manifest["source_sha"] and evidence["aois"] == AOIS,
           "Unity receipt belongs to a different source or AOI set")
    _check(evidence["input_manifest_sha256"] == manifest_sha and evidence["package_lock_sha256"] == lock_sha and
           evidence["project_source"] == project, "Unity receipt inputs do not match the trusted project or package lock")
    edit = evidence["editmode"]
    _check(edit["editor"] == UNITY_EDITOR and edit["package_lock_sha256"] == lock_sha and
           edit["project_source_sha256"] == project["sha256"] and type(edit["passed"]) is int and edit["passed"] > 0 and
           edit["failed"] == edit["skipped"] == 0, "Unity Editor test results are stale or incomplete")
    files = evidence["web_files"]
    entries = inventory(files, max_files=len(UNITY_FILES), max_bytes=FULL_UNITY_BYTES)
    _check(entries.keys() == UNITY_FILES, "Unity Web runtime file set differs from its approved layout")
    counted = sum(row["bytes"] for row in files)
    inventory_sha = sha256(canonical_bytes(files)).hexdigest()
    _check(evidence["web_inventory_sha256"] == inventory_sha and evidence["web_download_bytes"] == counted,
           "Unity Web size or inventory proof differs")
    verify_browser_evidence(evidence["browser"], entries, manifest_sha=manifest_sha, inventory_sha=inventory_sha)
    return files


def verify_unity_draft(draft: Path, expected_input: Path, project: Path, output: Path, *,
                       commit: str, manifest_sha: str) -> dict:
    """Accept exactly the four typed draft assets and independently verify bound bytes.

    The expected_input is made by the trusted hosted stage_inputs.py for the
    exact checkout and its built portable trees, never from the draft.
    """
    source_sha(commit)
    require_digest(manifest_sha, "Unity input-manifest digest")
    assets = {file["path"]: file for file in tree_files(draft)}
    _check(assets.keys() == UNITY_ASSETS, "Unity draft must contain exactly its four allowlisted assets")
    _check(assets["unity-input-manifest.json"]["sha256"] == manifest_sha, "Unity input manifest digest mismatch")
    try:
        raw_manifest = parse_json((draft / "unity-input-manifest.json").read_bytes())
        expected = parse_json(expected_input.read_bytes())
        _check(raw_manifest == expected and type(raw_manifest["schema"]) is int and raw_manifest["schema"] == 1 and
               raw_manifest["source_sha"] == commit and raw_manifest["profile"] == "workstation" and
               [row["id"] for row in raw_manifest["aois"]] == AOIS,
               "Unity portable inputs do not match the independently staged source")
        inventory(raw_manifest["files"], max_files=512, max_bytes=512 * MIB)
        lock_sha = digest_file(project / "Packages/packages-lock.json")
        _check(assets["unity-packages-lock.json"]["sha256"] == lock_sha, "Unity package lock differs")
        receipts = parse_json((draft / "unity-editor-evidence.json").read_bytes())
        files = _receipts(receipts, raw_manifest, manifest_sha, lock_sha, unity_project_identity(project))
        archive = assets["unity-web.zip"]
        _check(receipts["archive_sha256"] == archive["sha256"] and receipts["archive_bytes"] == archive["bytes"],
               "Unity archive differs from the licensed receipt")
        extract_verified(draft / "unity-web.zip", output, files, max_files=len(UNITY_FILES), max_bytes=FULL_UNITY_BYTES)
    except (KeyError, TypeError, UnicodeError) as exc:
        raise ReleaseError("incomplete or malformed Unity input proof") from exc
    return {"source_sha": commit, "manifest_sha256": manifest_sha, "archive_sha256": archive["sha256"],
            "package_lock_sha256": lock_sha, "editor_evidence_sha256": assets["unity-editor-evidence.json"]["sha256"],
            "web_inventory_sha256": receipts["web_inventory_sha256"], "web_download_bytes": receipts["web_download_bytes"]}
