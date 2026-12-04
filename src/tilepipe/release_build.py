"""Freeze runtime bytes once and assemble a separate checked publication."""

from hashlib import sha256
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory

from tilepipe.evidence import (
    build_content_manifest, build_release_manifest, canonical_bytes, manifest_id, observation_state,
    parse_json, require_clean_source, verify_content_manifest, verify_observation, verify_release_manifest,
)
from tilepipe.release_archive import (
    MIB, ReleaseError, digest_file, extract_verified, inventory, pack_tree, require_digest, safe_path, tree_files,
)
from tilepipe.release_github import FINALIZE_WORKFLOW, FREEZE_WORKFLOW, REPOSITORY, exact_sha, numeric_id
from tilepipe.release_images import IMAGE_PATH, MAX_ENCODED_BYTES, validate_image
from tilepipe.release_state import APP_POINTERS
from tilepipe.release_unity import AOIS, UNITY_FILES
from tilepipe.site import VISITOR_CAPTURE_SOURCES
from tilepipe.evidence_index import build_evidence_index, release_info

MAX_RUNTIME_FILES = 5_000
MAX_RUNTIME_BYTES = 1024 * MIB
MAX_EVIDENCE_FILES = 1_000
MAX_EVIDENCE_BYTES = 256 * MIB
FROZEN_FILES = {"frozen-runtime.zip", "freeze-receipt.json", "content-manifest.json", "portable-manifest.json"}
SUPPLEMENT_NAMES = {"release-evidence.zip", "release-evidence-manifest.json"}
MEDIA_FILES = {
    "media/walkthrough.mp4", "media/captions.vtt", "media/poster.jpg", "media/transcript.html",
    "media/chapters.json", "media/capture.json",
}
PUBLIC_DOCS = {"README.md", "docs/PROVENANCE.md", "docs/DECISIONS.md", "docs/VERIFICATION.md",
               "docs/VERIFICATION_GUIDE.md", "docs/TEAM_PRACTICE.md", "docs/BUILD_LOG.md"}
_SOURCE_DIRS = ("src/tilepipe/", "viewer/", "assets/entities/", "assets/studio/", "profiles/", "look/", "data/source/", "data/public_asset_evidence/", "scene/",
                "integrations/unity/", "blender/", "tools/launcher/", "tools/validate_gltf.mjs")
_SOURCE_FILES = {"aois.toml", "biomes.toml", "entity_lods.toml", "package.json", "package-lock.json",
                 "pyproject.toml", "uv.lock", ".python-version", "assets/room.jpg", "assets/fallback.jpg",
                 *VISITOR_CAPTURE_SOURCES}
_CHECKER_ONLY = ("integrations/unity/README.md",)
_PROFILES = {"workstation", "mobile_ar", "integrated_laptop"}
_OBSERVATION = re.compile(r"evidence/observations/[a-z0-9][a-z0-9_-]*\.json")
_SAMPLE = re.compile(r"evidence/samples/[a-z0-9][a-z0-9_-]*(?:/[a-z0-9][a-z0-9_-]*)*\.json")
_NATIVE = {"evidence/native/blender.json", "evidence/native/lifecycle.json", "evidence/native/p4.json",
           "evidence/native/privacy.json", "evidence/native/startup.json", "evidence/native/playback.json",
           "evidence/native/captions-evidence.json"}


def _doc_hash(value) -> str:
    return sha256(canonical_bytes(value)).hexdigest()


def _json(path: Path, value) -> None:
    with path.open("xb") as file:
        file.write(canonical_bytes(value))


def _git(repo: Path, *args: str) -> bytes:
    result = subprocess.run(["git", *args], cwd=repo, capture_output=True, timeout=30)
    if result.returncode:
        raise ReleaseError("could not read exact committed release inputs")
    return result.stdout


def stage_source(repo: Path, commit: str, output: Path) -> None:
    """Copy the approved tracked runtime inputs directly from Git's byte inventory."""
    exact_sha(commit)
    require_clean_source(repo, commit)
    output.mkdir()
    for row in _git(repo, "ls-tree", "-r", "-z", commit).split(b"\0"):
        if not row:
            continue
        info, encoded = row.split(b"\t", 1)
        mode, kind, obj = info.decode("ascii").split()
        name = encoded.decode("utf-8")
        if name not in _SOURCE_FILES and (not name.startswith(_SOURCE_DIRS) or name in _CHECKER_ONLY):
            continue
        path = output.joinpath(*safe_path(name))
        if mode not in ("100644", "100755") or kind != "blob":
            raise ReleaseError("authored release input is a symbolic link or submodule")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(_git(repo, "cat-file", "blob", obj))


def _runtime_paths(root: Path, files: list[dict]) -> None:
    names = {entry["path"] for entry in files}
    if names & APP_POINTERS or any(name.startswith(("status/", "releases/")) for name in names):
        raise ReleaseError("mutable deployment paths are outside the immutable runtime")
    if any(name.startswith("evidence/images/") for name in names):
        raise ReleaseError("publication evidence PNGs belong in the separate supplement")
    required = {"index.html", ".nojekyll", "config.json", *(f"unity/{path}" for path in UNITY_FILES),
                *(f"data/{aoi}/tile.json" for aoi in AOIS), "portable-manifest.json"}
    if not required <= names:
        raise ReleaseError("the runtime is missing an AOI or required Unity player file")
    if {name.removeprefix("unity/") for name in names if name.startswith("unity/")} != UNITY_FILES:
        raise ReleaseError("the runtime contains an unverified Unity player file")
    for aoi in AOIS:
        tile = parse_json((root / "data" / aoi / "tile.json").read_bytes())
        if tile.get("tile_id") != aoi or set(tile.get("profiles", ())) != _PROFILES:
            raise ReleaseError("frozen AOI does not contain all three intended profiles")


def freeze_runtime(source_inputs: Path, runtime: Path, portable_manifest: Path, unity: dict, output: Path, *,
                   commit: str, run_id: int, run_attempt: int) -> dict:
    """Make an immutable artifact from a verified Unity payload and a single staged runtime."""
    exact_sha(commit)
    numeric_id(run_id)
    numeric_id(run_attempt)
    if (unity.get("source_sha") != commit or not isinstance(unity.get("web_download_bytes"), int)
            or not 0 < unity["web_download_bytes"] <= 64 * MIB):
        raise ReleaseError("freeze requires Unity verification for this exact source")
    for key in ("manifest_sha256", "archive_sha256", "package_lock_sha256", "editor_evidence_sha256", "web_inventory_sha256"):
        require_digest(unity.get(key), f"Unity {key}")
    portable_bytes = portable_manifest.read_bytes()
    portable_doc = parse_json(portable_bytes)
    if sha256(portable_bytes).hexdigest() != unity["manifest_sha256"] or portable_doc.get("source_sha") != commit:
        raise ReleaseError("the frozen portable manifest differs from the independently verified Unity inputs")
    portable_data = canonical_bytes({key: value for key, value in portable_doc.items() if key != "source_sha"})
    portable_hash = sha256(portable_data).hexdigest()
    files = tree_files(runtime)
    if any(entry["path"] in FROZEN_FILES or entry["path"].startswith("release-manifest.") for entry in files):
        raise ReleaseError("a runtime cannot contain preexisting release manifests")
    if sum(entry["bytes"] for entry in files if entry["path"].startswith("unity/")) != unity["web_download_bytes"]:
        raise ReleaseError("frozen Unity runtime differs from the verified full companion size")
    unity_files = [{**entry, "path": entry["path"].removeprefix("unity/")}
                   for entry in files if entry["path"].startswith("unity/")]
    if _doc_hash(unity_files) != unity["web_inventory_sha256"]:
        raise ReleaseError("staged Unity runtime differs from the verified companion inventory")
    output.mkdir()
    with TemporaryDirectory(prefix="freeze-runtime-", dir=output.parent) as temp:
        tree = Path(temp) / "runtime"
        shutil.copytree(runtime, tree)
        (tree / "portable-manifest.json").write_bytes(portable_data)
        _runtime_paths(tree, tree_files(tree))
        manifest = build_content_manifest(source_inputs, tree)
        _json(tree / "content-manifest.json", manifest)
        manifest_sha = digest_file(tree / "content-manifest.json")
        (tree / "content-manifest.sha256").write_text(manifest_sha + "\n", encoding="ascii")
        archive = output / "frozen-runtime.zip"
        runtime_files = pack_tree(tree, archive)
        inventory(runtime_files, max_files=MAX_RUNTIME_FILES, max_bytes=MAX_RUNTIME_BYTES)
        receipt = {"schema": 1, "kind": "frozen-runtime", "source_sha": commit, "content_id": manifest["content_id"],
                   "content_manifest_sha256": manifest_sha, "portable_manifest_sha256": portable_hash,
                   "runtime_archive_sha256": digest_file(archive), "runtime_files": runtime_files, "unity": unity,
                   "producer": {"repository": REPOSITORY, "workflow": FREEZE_WORKFLOW,
                                "run_id": run_id, "run_attempt": run_attempt}}
        _json(output / "freeze-receipt.json", receipt)
        _json(output / "content-manifest.json", manifest)
        (output / "portable-manifest.json").write_bytes(portable_data)
    return receipt


def verify_frozen(frozen: Path, source_inputs: Path, output: Path, *, manifest_sha: str, trusted: dict) -> dict:
    files = {entry["path"]: entry for entry in tree_files(frozen)}
    if files.keys() != FROZEN_FILES or files["content-manifest.json"]["sha256"] != require_digest(manifest_sha):
        raise ReleaseError("frozen artifact inventory or pinned manifest differs")
    receipt = parse_json((frozen / "freeze-receipt.json").read_bytes())
    expected_producer = {"repository": REPOSITORY, "workflow": FREEZE_WORKFLOW,
                         "run_id": trusted["id"], "run_attempt": trusted["attempt"]}
    if (receipt.get("schema") != 1 or receipt.get("kind") != "frozen-runtime" or receipt.get("producer") != expected_producer
            or receipt.get("source_sha") != trusted["source_sha"]
            or receipt.get("content_manifest_sha256") != manifest_sha
            or receipt.get("runtime_archive_sha256") != files["frozen-runtime.zip"]["sha256"]
            or receipt.get("portable_manifest_sha256") != files["portable-manifest.json"]["sha256"]):
        raise ReleaseError("freeze receipt does not bind the authenticated producer and bytes")
    extract_verified(frozen / "frozen-runtime.zip", output, receipt["runtime_files"],
                     max_files=MAX_RUNTIME_FILES, max_bytes=MAX_RUNTIME_BYTES)
    actual = tree_files(output)
    _runtime_paths(output, actual)
    if (digest_file(output / "content-manifest.json") != manifest_sha
            or digest_file(output / "portable-manifest.json") != receipt["portable_manifest_sha256"]
            or (output / "content-manifest.sha256").read_text(encoding="ascii").strip() != manifest_sha):
        raise ReleaseError("detached manifests differ inside the frozen tree")
    manifest = parse_json((output / "content-manifest.json").read_bytes())
    if verify_content_manifest(manifest, source_inputs, output) != receipt["content_id"]:
        raise ReleaseError("current relevant source inputs differ from the frozen runtime")
    return receipt


def _supplement(supplement: Path, stage: Path, *, manifest_sha: str, frozen: dict, plan: dict) -> dict:
    inventory_paths = {entry["path"]: entry for entry in tree_files(supplement)}
    if inventory_paths.keys() != SUPPLEMENT_NAMES or inventory_paths["release-evidence-manifest.json"]["sha256"] != require_digest(manifest_sha):
        raise ReleaseError("supplemental draft inventory or manifest digest differs")
    doc = parse_json((supplement / "release-evidence-manifest.json").read_bytes())
    if (doc.get("schema") != 1 or doc.get("kind") != "release-evidence" or doc.get("content_id") != frozen["content_id"]
            or doc.get("freeze_manifest_sha256") != frozen["content_manifest_sha256"]
            or doc.get("archive_sha256") != inventory_paths["release-evidence.zip"]["sha256"]):
        raise ReleaseError("evidence archive is stale or belongs to a different runtime")
    files = inventory(doc["files"], max_files=MAX_EVIDENCE_FILES, max_bytes=MAX_EVIDENCE_BYTES)
    if not MEDIA_FILES <= files.keys() or not _NATIVE <= files.keys() or any(
        path not in MEDIA_FILES | _NATIVE
        and not (_OBSERVATION.fullmatch(path) or _SAMPLE.fullmatch(path) or IMAGE_PATH.fullmatch(path))
        for path in files
    ):
        raise ReleaseError("supplemental publication files differ from the permitted media and evidence paths")
    if not 0 < files["media/walkthrough.mp4"]["bytes"] <= 60 * MIB:
        raise ReleaseError("encoded walkthrough exceeds its publication byte budget")
    image_paths = {path for path in files if IMAGE_PATH.fullmatch(path)}
    if any(not 0 < files[path]["bytes"] <= MAX_ENCODED_BYTES for path in image_paths):
        raise ReleaseError("evidence PNG exceeds its encoded byte limit")
    extract_verified(supplement / "release-evidence.zip", stage, doc["files"],
                     max_files=MAX_EVIDENCE_FILES, max_bytes=MAX_EVIDENCE_BYTES)
    if not plan or set(doc["observations"]) != set(plan):
        raise ReleaseError("required candidate evidence plan is missing or incomplete")
    observation_paths, claimed_images = set(), set()
    for role, requirement in plan.items():
        location = doc["observations"][role]
        if not isinstance(location, str) or not _OBSERVATION.fullmatch(location) or location in observation_paths:
            raise ReleaseError("observation reference is outside policy or reused")
        observation_paths.add(location)
        observation = parse_json((stage / location).read_bytes())
        record = observation["record"]
        identity = verify_observation(observation, stage)
        context = {**requirement["context"], "content_id": frozen["content_id"]}
        if (record["kind"] != requirement["kind"] or record["status"] != "pass"
                or observation_state(observation, context, stage) != "current"):
            raise ReleaseError(f"required candidate observation is stale or failed: {role}")
        expected_artifacts = set(requirement.get("required_artifacts", ()))
        observed = {entry["path"] for entry in record["artifacts"] + record["raw_samples"]}
        if not expected_artifacts <= observed or identity != observation["observation_id"]:
            raise ReleaseError(f"candidate observation lacks its declared evidence: {role}")
        claimed_images.update(entry["path"] for entry in record["artifacts"] if IMAGE_PATH.fullmatch(entry["path"]))
    if observation_paths != {path for path in files if _OBSERVATION.fullmatch(path)}:
        raise ReleaseError("unclaimed supplemental observation record")
    if claimed_images != image_paths:
        raise ReleaseError("publication evidence PNG is unclaimed by a verified observation artifact")
    for path in sorted(claimed_images):
        validate_image(stage / path)
    media = parse_json((stage / "media/capture.json").read_bytes())
    if (media.get("schema") != 1 or media.get("content_id") != frozen["content_id"]
            or media.get("codec") != "h264" or (media.get("width"), media.get("height")) != (1920, 1080)
            or not 0 < media.get("duration_seconds", 0) <= 180
            or media.get("files") != {path: files[path]["sha256"] for path in sorted(MEDIA_FILES - {"media/capture.json"})}):
        raise ReleaseError("encoded walkthrough evidence does not bind its media and frozen runtime")
    return doc


def finalize_release(repo: Path, source_inputs: Path, frozen: Path, supplement: Path, output: Path, *,
                     commit: str, runtime_manifest_sha: str, evidence_manifest_sha: str, trusted_freeze: dict,
                     plan: dict, check_candidate, run_id: int, run_attempt: int) -> dict:
    """Use only immutable runtime bytes. A caller's independent gate rechecks the assembled result."""
    require_clean_source(repo, exact_sha(commit))
    _git(repo, "merge-base", "--is-ancestor", exact_sha(trusted_freeze["source_sha"]), commit)
    output.mkdir()
    with TemporaryDirectory(dir=output.parent, prefix="finalize-") as temp:
        scratch = Path(temp)
        page = scratch / "site"
        witness = verify_frozen(frozen, source_inputs, page, manifest_sha=runtime_manifest_sha, trusted=trusted_freeze)
        evidence = scratch / "evidence"
        supplement_doc = _supplement(supplement, evidence, manifest_sha=evidence_manifest_sha, frozen=witness, plan=plan)
        runtime_inventory = {entry["path"]: entry for entry in witness["runtime_files"]}
        for entry in tree_files(evidence):
            relative = entry["path"]
            target = page / relative
            if target.exists():
                raise ReleaseError(f"supplement would overwrite runtime: {relative}")
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(evidence / relative, target)
        for name in sorted(PUBLIC_DOCS):
            target = page / name
            if target.exists():
                raise ReleaseError(f"public documentation would overwrite runtime: {name}")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(_git(repo, "show", f"{commit}:{name}"))
        projections = {
            "data/evidence.json": build_evidence_index(page, supplement_doc["observations"], plan,
                                                       content_id=witness["content_id"]),
            "release-info.json": release_info(content_id=witness["content_id"],
                                               source_commit=witness["source_sha"],
                                               freeze_run_id=witness["producer"]["run_id"]),
        }
        for name, value in projections.items():
            target = page / name
            if target.exists():
                raise ReleaseError(f"evidence projection would overwrite runtime: {name}")
            target.parent.mkdir(parents=True, exist_ok=True)
            _json(target, value)
        # Seal the fully assembled bytes before browser verification so the
        # Evidence UI can authenticate this candidate. A seal is not deployment
        # verification; mutable deployed/verified pointers are still absent.
        manifest = build_release_manifest(page)
        _json(page / "release-manifest.json", manifest)
        (page / "release-manifest.sha256").write_text(digest_file(page / "release-manifest.json") + "\n", encoding="ascii")
        verify_release_manifest(manifest, page)
        before_gate = tree_files(page)
        gate = check_candidate(page, witness)
        if gate != {f"G{n}": "pass" for n in range(7)}:
            raise ReleaseError("the exact assembled candidate did not pass G0–G6")
        after_gate = tree_files(page)
        if before_gate != after_gate:
            raise ReleaseError("candidate verification wrote into the publication tree")
        final_files = {entry["path"]: entry for entry in after_gate}
        if any(final_files.get(path) != row for path, row in runtime_inventory.items()):
            raise ReleaseError("candidate finalization changed frozen runtime bytes")
        verify_release_manifest(manifest, page)
        archive = output / "checked-pages-candidate.zip"
        candidate_files = pack_tree(page, archive)
        release = {"schema": 1, "kind": "checked-pages-candidate", "source_sha": commit,
                   "producer": {"repository": REPOSITORY, "workflow": FINALIZE_WORKFLOW,
                                "run_id": numeric_id(run_id), "run_attempt": numeric_id(run_attempt)},
                   "content_id": witness["content_id"], "release_id": manifest_id(manifest),
                   "archive_sha256": digest_file(archive), "files": candidate_files, "gates": gate,
                   "freeze_manifest_sha256": runtime_manifest_sha, "evidence_manifest_sha256": evidence_manifest_sha}
        _json(output / "candidate-receipt.json", release)
    return release


def verify_candidate_archive(candidate: Path, output: Path, *, trusted_finalize: dict,
                             receipt_sha: str | None = None) -> dict:
    """Restore only an authenticated checked candidate with all outer bytes verified."""
    files = {entry["path"]: entry for entry in tree_files(candidate)}
    if files.keys() != {"checked-pages-candidate.zip", "candidate-receipt.json"}:
        raise ReleaseError("checked candidate artifact has unexpected files")
    if receipt_sha is not None and files["candidate-receipt.json"]["sha256"] != require_digest(receipt_sha):
        raise ReleaseError("checked candidate receipt differs from its retained identity")
    receipt = parse_json((candidate / "candidate-receipt.json").read_bytes())
    producer = {"repository": REPOSITORY, "workflow": FINALIZE_WORKFLOW,
                "run_id": trusted_finalize["id"], "run_attempt": trusted_finalize["attempt"]}
    if (receipt.get("schema") != 1 or receipt.get("kind") != "checked-pages-candidate"
            or receipt.get("producer") != producer or receipt.get("source_sha") != trusted_finalize["source_sha"]
            or receipt.get("archive_sha256") != files["checked-pages-candidate.zip"]["sha256"]
            or receipt.get("gates") != {f"G{n}": "pass" for n in range(7)}):
        raise ReleaseError("candidate does not bind the checked trusted finalization run and exact archive")
    extract_verified(candidate / "checked-pages-candidate.zip", output, receipt["files"],
                     max_files=MAX_RUNTIME_FILES + MAX_EVIDENCE_FILES,
                     max_bytes=MAX_RUNTIME_BYTES + MAX_EVIDENCE_BYTES)
    release_path = output / "release-manifest.json"
    content_path = output / "content-manifest.json"
    release = parse_json(release_path.read_bytes())
    content = parse_json(content_path.read_bytes())
    if (digest_file(content_path) != receipt["freeze_manifest_sha256"]
            or manifest_id(content) != receipt["content_id"]
            or verify_release_manifest(release, output) != receipt["release_id"]
            or (output / "release-manifest.sha256").read_text(encoding="ascii").strip() != digest_file(release_path)):
        raise ReleaseError("retained candidate disagrees with a detached release identity")
    return receipt
