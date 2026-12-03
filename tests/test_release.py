"""Component fixtures for the exact archived runtime and supplemental publication."""

from hashlib import sha256
from pathlib import Path
import stat
import struct
import subprocess
import zlib
import sys
from zipfile import ZipFile, ZipInfo

import pytest

from tilepipe.evidence import EvidenceError, build_observation, canonical_bytes, parse_json
from tilepipe.release_archive import MIB, ReleaseError, digest_file, extract_verified, pack_tree, tree_files
from tilepipe.release_build import (
    MEDIA_FILES, PUBLIC_DOCS, _NATIVE, finalize_release, freeze_runtime, stage_source, verify_candidate_archive,
)
from tilepipe.release_github import (
    API, FREEZE_WORKFLOW, REPOSITORY, UNITY_DRAFT, GitHub, draft_asset_ids, trusted_run, verified_dispatch,
)
from tilepipe.release_images import MATCHED_UNITY_IMAGE_PATHS
from tilepipe.release_unity import AOIS, UNITY_FILES, unity_project_identity, verify_unity_draft

A, B = "a" * 40, "b" * 40
_GATES = {f"G{n}": "pass" for n in range(7)}


def write(root, name, data):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def doc(root, name, value):
    return write(root, name, canonical_bytes(value))


def sha(data):
    return sha256(data).hexdigest()


def git(root, *args):
    return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True).stdout.decode().strip()


@pytest.mark.parametrize("member", ["../asset", "folder/../asset", "/asset", "C:/asset", "folder\\asset", "COM1.txt", "item."])
def test_archive_disallows_unportable_or_traversal_member_names(tmp_path, member):
    archive = tmp_path / "archive.zip"
    with ZipFile(archive, "w") as zip_file:
        zip_file.writestr(member.replace("\\", "+"), b"x")
    if "\\" in member:
        archive.write_bytes(archive.read_bytes().replace(member.replace("\\", "+").encode(), member.encode()))
    with pytest.raises(ReleaseError, match="path"):
        extract_verified(archive, tmp_path / "out", [{"path": "asset", "bytes": 1, "sha256": sha(b"x")}],
                         max_files=1, max_bytes=1)
    assert not (tmp_path / "out").exists()


def test_archive_rejects_link_alias_overflow_and_hash(tmp_path):
    archive = tmp_path / "archive.zip"
    link = ZipInfo("asset")
    link.create_system = 3
    link.external_attr = stat.S_IFLNK << 16
    with ZipFile(archive, "w") as zip_file:
        zip_file.writestr(link, b"x")
    file = {"path": "asset", "bytes": 1, "sha256": sha(b"x")}
    with pytest.raises(ReleaseError, match="type"):
        extract_verified(archive, tmp_path / "out", [file], max_files=1, max_bytes=1)
    with pytest.raises(ReleaseError, match="ambiguous"):
        extract_verified(archive, tmp_path / "out", [file, {**file, "path": "ASSET"}], max_files=2, max_bytes=2)
    with pytest.raises(ReleaseError, match="size"):
        extract_verified(archive, tmp_path / "out", [{**file, "bytes": 2}], max_files=1, max_bytes=1)
    source = tmp_path / "source"
    write(source, "asset", b"y")
    clean = tmp_path / "clean.zip"
    pack_tree(source, clean)
    with pytest.raises(ReleaseError, match="digest"):
        extract_verified(clean, tmp_path / "out", [file], max_files=1, max_bytes=1)
    assert not (tmp_path / "out").exists()


@pytest.fixture
def frozen_tree(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "--quiet")
    git(repo, "config", "user.name", "Fixture")
    git(repo, "config", "user.email", "fixture@example.invalid")
    for name in PUBLIC_DOCS:
        write(repo, name, b"Public documentation\n")
    write(repo, "viewer/src/engine.js", b"const runtime = 1;\n")
    git(repo, "add", ".")
    git(repo, "commit", "--quiet", "-m", "Initial approved runtime")
    commit = git(repo, "rev-parse", "HEAD")
    source = tmp_path / "source"
    stage_source(repo, commit, source)
    site = tmp_path / "site"
    write(site, "index.html", b"<html>Runtime fixture</html>")
    write(site, "config.json", b"{}")
    write(site, ".nojekyll", b"")
    for aoi in AOIS:
        doc(site, f"data/{aoi}/tile.json", {"tile_id": aoi, "profiles": dict.fromkeys(
            ("workstation", "mobile_ar", "integrated_laptop"), {})})
    for name in UNITY_FILES:
        write(site / "unity", name, name.encode())
    portable = doc(tmp_path, "raw-portable.json", {"schema": 1, "source_sha": commit})
    engine_files = tree_files(site / "unity")
    unity = {"source_sha": commit, "manifest_sha256": digest_file(portable),
             "archive_sha256": sha(b"editor zip"), "package_lock_sha256": sha(b"lock"),
             "editor_evidence_sha256": sha(b"editor proof"), "web_inventory_sha256": sha(canonical_bytes(engine_files)),
             "web_download_bytes": sum(row["bytes"] for row in engine_files)}
    frozen = tmp_path / "frozen"
    receipt = freeze_runtime(source, site, portable, unity, frozen, commit=commit, run_id=61, run_attempt=1)
    return repo, source, frozen, receipt, commit


def png_chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def small_image(metadata=b""):
    return (b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
            + metadata + png_chunk(b"IDAT", zlib.compress(b"\0\x11\x22\x33")) + png_chunk(b"IEND", b""))


def supplement(tmp_path, proof, commit, *, caption=b"caption", change=None, images=()):
    outer = tmp_path / "outer"
    for name in MEDIA_FILES - {"media/capture.json"}:
        write(outer, name, caption if name.endswith(".vtt") else name.encode())
    for name in _NATIVE:
        doc(outer, name, {"status": "fixture"})
    media = {"schema": 1, "codec": "h264", "width": 1920, "height": 1080, "duration_seconds": 1,
             "content_id": proof["content_id"],
             "files": {name: digest_file(outer / name) for name in MEDIA_FILES - {"media/capture.json"}}}
    if change == "media_binding":
        media["content_id"] = sha(b"stale")
    doc(outer, "media/capture.json", media)
    sample = "evidence/samples/short.json"
    doc(outer, sample, {"frames": [16, 17, 16]})
    vector = parse_json((Path(__file__).parent / "fixtures/evidence/v1/contract.json").read_bytes())
    record = {**vector["observations"][0]["record"], "content_id": proof["content_id"], "source_commit": commit,
              "artifacts": [], "raw_samples": [{"path": sample, "sha256": digest_file(outer / sample)}]}
    for name in sorted(images):
        image = small_image(png_chunk(b"tEXt", b"Author\0Private name")) if change == "image_metadata" else small_image()
        write(outer, name, image)
        reference = {"path": name, "sha256": sha(image)}
        if change == "image_sample":
            record["raw_samples"].append(reference)
        elif change != "image_unclaimed":
            record["artifacts"].append(reference)
    plan = {"short": {"kind": "measured", "context": {key: record[key] for key in (
        "aoi", "profile", "workload_id", "workload_hash", "checker_hash", "environment", "measurement_scope")},
        "required_artifacts": [sample, *(sorted(images) if change != "image_unclaimed" else ())]}}
    if change == "workload":
        record["workload_hash"] = sha(b"wrong workload")
    if change == "checker":
        record["checker_hash"] = sha(b"wrong checker")
    loc = "evidence/observations/short.json"
    doc(outer, loc, build_observation(record))
    if change == "samples":
        doc(outer, sample, {"frames": [110, 21, 18]})
    draft = tmp_path / "draft"
    draft.mkdir()
    archive = draft / "release-evidence.zip"
    files = pack_tree(outer, archive)
    manifest = {"schema": 1, "kind": "release-evidence", "content_id": proof["content_id"],
                "freeze_manifest_sha256": proof["content_manifest_sha256"], "archive_sha256": digest_file(archive),
                "files": files, "observations": {} if change == "missing" else {"short": loc}}
    path = doc(draft, "release-evidence-manifest.json", manifest)
    return draft, digest_file(path), plan


def finalize(frozen_tree, tmp_path, *, change=None, caption=b"caption", checker=None, commit=None, run=61, images=()):
    repo, source, frozen, proof, original = frozen_tree
    draft, evidence_sha, plan = supplement(tmp_path, proof, original, change=change, caption=caption, images=images)
    return finalize_release(repo, source, frozen, draft, tmp_path / "candidate", commit=commit or original,
                            runtime_manifest_sha=proof["content_manifest_sha256"], evidence_manifest_sha=evidence_sha,
                            trusted_freeze={"id": run, "attempt": 1, "source_sha": original}, run_id=72, run_attempt=1,
                            check_candidate=checker or (lambda page, witness: _GATES), plan=plan)


def test_freeze_finalize_exact_runtime_and_outer_only_revisions(tmp_path, frozen_tree):
    first = finalize(frozen_tree, tmp_path / "first", caption=b"original caption")
    verified = verify_candidate_archive(tmp_path / "first/candidate", tmp_path / "restored",
                                        trusted_finalize={"id": 72, "attempt": 1, "source_sha": frozen_tree[-1]})
    assert verified == first
    info = parse_json((tmp_path / "restored/release-info.json").read_bytes())
    assert info == {"schema": 1, "contentId": first["content_id"],
                    "sourceCommit": frozen_tree[-1], "freezeRunId": 61}
    index = parse_json((tmp_path / "restored/data/evidence.json").read_bytes())
    manifest = parse_json((tmp_path / "restored/release-manifest.json").read_bytes())
    assert {"data/evidence.json", "release-info.json"} <= {row["path"] for row in manifest["files"]}
    assert index["schema"] == 1 and len(index["contexts"]) == 2
    second = finalize(frozen_tree, tmp_path / "second", caption=b"corrected caption")
    assert first["release_id"] != second["release_id"]
    assert first["content_id"] == second["content_id"]
    repo, source, _archive, _proof, _commit = frozen_tree
    write(repo, "README.md", b"Corrected public documentation\n")
    write(repo, "tools/browser/prepare_finalizer_browsers.ps1", b"hosted-only browser pin\n")
    write(repo, ".github/workflows/release-candidate.yml", b"# outer hosted browser setup\n")
    git(repo, "add", "README.md", "tools/browser/prepare_finalizer_browsers.ps1", ".github/workflows/release-candidate.yml")
    git(repo, "commit", "--quiet", "-m", "Document checked runtime")
    new = git(repo, "rev-parse", "HEAD")
    next_stage = tmp_path / "docs-only-source"
    stage_source(repo, new, next_stage)
    assert tree_files(next_stage) == tree_files(source)
    frozen_tree = (repo, next_stage, *frozen_tree[2:])
    third = finalize(frozen_tree, tmp_path / "third", caption=b"original caption", commit=new)
    assert third["source_sha"] == new and third["release_id"] != first["release_id"]
    assert third["content_id"] == first["content_id"]


def test_public_workflow_inputs_invalidate_frozen_runtime(tmp_path, frozen_tree):
    repo, _, archive, proof, original = frozen_tree
    write(repo, "data/public_asset_evidence/workflows.json", b'{"revision":2}')
    git(repo, "add", "data/public_asset_evidence/workflows.json")
    git(repo, "commit", "--quiet", "-m", "Change published workflow inputs")
    current = git(repo, "rev-parse", "HEAD")
    source = tmp_path / "changed-workflow-source"
    stage_source(repo, current, source)
    assert (source / "data/public_asset_evidence/workflows.json").read_bytes() == b'{"revision":2}'
    with pytest.raises((ReleaseError, EvidenceError)):
        finalize((repo, source, archive, proof, original), tmp_path / "stale", commit=current)


@pytest.mark.parametrize("change", ["source", "runtime", "information"])
def test_gate_rechecks_frozen_inputs_and_visible_identity(tmp_path, frozen_tree, change):
    from tilepipe.release_gate_inputs import verify_frozen_candidate
    finalize(frozen_tree, tmp_path / "sealed")
    candidate = tmp_path / "restored"
    verify_candidate_archive(tmp_path / "sealed/candidate", candidate,
                             trusted_finalize={"id": 72, "attempt": 1, "source_sha": frozen_tree[-1]})
    source, witness = frozen_tree[1], frozen_tree[3]
    verify_frozen_candidate(candidate, source, witness)
    if change == "source":
        write(source, "viewer/src/engine.js", b"changed")
    elif change == "runtime":
        write(candidate, "index.html", b"changed")
    else:
        doc(candidate, "release-info.json", {"schema": 1, "contentId": "0" * 64})
    with pytest.raises(ReleaseError):
        verify_frozen_candidate(candidate, source, witness)


def test_matched_images_are_sealed_only_with_the_checked_release(tmp_path, frozen_tree):
    first = finalize(frozen_tree, tmp_path / "plain")
    with_images = finalize(frozen_tree, tmp_path / "images", images=MATCHED_UNITY_IMAGE_PATHS)
    assert len(MATCHED_UNITY_IMAGE_PATHS) == 10
    assert with_images["content_id"] == first["content_id"]
    assert with_images["release_id"] != first["release_id"]
    verify_candidate_archive(tmp_path / "images/candidate", tmp_path / "matched",
                             trusted_finalize={"id": 72, "attempt": 1, "source_sha": frozen_tree[-1]})
    for name in MATCHED_UNITY_IMAGE_PATHS:
        assert (tmp_path / "matched" / name).read_bytes() == small_image()


@pytest.mark.parametrize(("change", "name", "message"), [
    ("image_unclaimed", "evidence/images/example.png", "unclaimed"),
    ("image_sample", "evidence/images/example.png", "unclaimed"),
    ("image_metadata", "evidence/images/example.png", "non-raster chunk"),
    (None, "evidence/images/person/private.png", "permitted media and evidence paths"),
    (None, "evidence/images/Example.PNG", "permitted media and evidence paths"),
])
def test_finalizer_rejects_out_of_scope_matched_image(tmp_path, frozen_tree, change, name, message):
    with pytest.raises(ReleaseError, match=message):
        finalize(frozen_tree, tmp_path / "images", change=change, images=[name])


@pytest.mark.parametrize(("change", "error"), [
    ("missing", "missing or incomplete"), ("workload", "stale or failed"), ("checker", "stale or failed"),
    ("samples", "artifact digest mismatch"), ("media_binding", "walkthrough evidence"),
])
def test_finalizer_refuses_wrong_supplemental_evidence(tmp_path, frozen_tree, change, error):
    with pytest.raises((ReleaseError, EvidenceError), match=error):
        finalize(frozen_tree, tmp_path / "attempt", change=change)


def test_wrong_frozen_run_or_source_and_verifier_mutation_fail(tmp_path, frozen_tree):
    with pytest.raises(ReleaseError, match="trusted|authenticated"):
        finalize(frozen_tree, tmp_path / "wrong-run", run=62)

    def mutate(page, _proof):
        write(page, "index.html", b"Something untested")
        return _GATES

    with pytest.raises(ReleaseError, match="wrote"):
        finalize(frozen_tree, tmp_path / "rewrite", checker=mutate)


def test_browser_gate_can_authenticate_sealed_candidate_before_deployment(tmp_path, frozen_tree):
    from tilepipe.evidence import verify_release_manifest

    def inspect(page, witness):
        manifest = parse_json((page / "release-manifest.json").read_bytes())
        assert verify_release_manifest(manifest, page) == manifest["release_id"]
        assert not (page / "status/deployed.json").exists()
        assert not (page / "status/verified-release.json").exists()
        return _GATES

    finalize(frozen_tree, tmp_path / "sealed-first", checker=inspect)
    write(frozen_tree[1], "viewer/src/engine.js", b"Changed source")
    with pytest.raises(EvidenceError, match="differs"):
        finalize(frozen_tree, tmp_path / "wrong-source")


def test_trusted_dispatch_draft_asset_and_workflow_identity():
    event = {"repository": REPOSITORY, "ref": "refs/heads/main", "event_name": "workflow_dispatch", "event_sha": A, "requested_sha": A}
    assert verified_dispatch(**event) == A
    with pytest.raises(ReleaseError):
        verified_dispatch(**{**event, "ref": "refs/pull/8/merge"})
    release = {"draft": True, "id": 5, "url": f"{API}/repos/{REPOSITORY}/releases/5", "target_commitish": A,
               "assets": [{"id": n + 60, "name": name, "state": "uploaded", "size": 200}
                          for n, name in enumerate(UNITY_DRAFT)]}
    assert draft_asset_ids(release, 5, A, UNITY_DRAFT).keys() == UNITY_DRAFT.keys()
    for changed in ({**release, "draft": False}, {**release, "target_commitish": B},
                    {**release, "assets": release["assets"][:-1]}):
        with pytest.raises(ReleaseError):
            draft_asset_ids(changed, 5, A, UNITY_DRAFT)
    run = {"id": 80, "path": FREEZE_WORKFLOW, "head_branch": "main", "event": "workflow_dispatch",
           "status": "completed", "conclusion": "success", "head_sha": A, "run_attempt": 1,
           "repository": {"full_name": REPOSITORY}, "head_repository": {"full_name": REPOSITORY}}
    assert trusted_run(run, 80, FREEZE_WORKFLOW, event="workflow_dispatch")["source_sha"] == A
    with pytest.raises(ReleaseError):
        trusted_run({**run, "event": "pull_request"}, 80, FREEZE_WORKFLOW, event="workflow_dispatch")


def test_actions_archive_endpoint_uses_its_supported_media_type(monkeypatch, tmp_path):
    client = GitHub("test-credential")
    recorded = []
    monkeypatch.setattr(client, "_download", lambda *args, **kwargs: recorded.append((args, kwargs)))
    archive = tmp_path / "artifact.zip"
    client.download_artifact({"id": 33, "size": 27, "sha256": sha(b"zip")}, archive, 100)
    assert recorded == [(("actions/artifacts/33/zip", archive, 100, 27, sha(b"zip")),
                         {"accept": "application/vnd.github+json"})]


@pytest.fixture
def unity_inputs(tmp_path):
    project = tmp_path / "unity-project"
    write(project, "ProjectSettings/ProjectVersion.txt", b"6000.3.9f1\n")
    lock = write(project, "Packages/packages-lock.json", b'{"dependencies":{}}')
    write(project, "tools/Stage.py", b"current checker\n")
    project_id = unity_project_identity(project)
    lock_sha = digest_file(lock)
    draft = tmp_path / "unity-draft"
    portable = {"schema": 1, "source_sha": A, "profile": "workstation", "aois": [{"id": aoi} for aoi in AOIS],
                "files": [{"path": "fixture/portable.glb", "sha256": sha(b"GLB"), "bytes": 3}]}
    expected = doc(tmp_path, "independent.json", portable)
    manifest = doc(draft, "unity-input-manifest.json", portable)
    input_sha = digest_file(manifest)
    write(draft, "unity-packages-lock.json", lock.read_bytes())
    player = tmp_path / "unity-player"
    for name in UNITY_FILES:
        write(player, name, name.encode())
    archive = draft / "unity-web.zip"
    files = pack_tree(player, archive)
    total = sum(row["bytes"] for row in files)
    inv = sha(canonical_bytes(files))
    prefix = "/terrain-tile-demo/releases/candidate/unity/"
    destination = "/terrain-tile-demo/releases/candidate/?aoi=anza_borrego_01&profile=workstation&item=generator"
    mime = {".js": "text/javascript", ".html": "text/html", ".data": "application/octet-stream", ".wasm": "application/wasm"}
    startup = [{"path": row["path"], "bytes": row["bytes"], "status": 200, "mime": mime[Path(row["path"]).suffix]}
               for row in files]
    rgba = [
        18, 52, 5, 255, 222, 176, 2, 255, 161, 70, 4, 255, 73, 229, 1, 255,
        73, 90, 5, 255, 175, 152, 2, 255, 144, 99, 4, 255, 100, 178, 1, 255,
        2, 216, 200, 255, 1, 123, 220, 255, 2, 202, 242, 255, 0, 83, 254, 255,
        1, 20, 154, 255, 3, 116, 1, 255, 152, 9, 30, 255, 54, 27, 242, 255,
        23, 128, 55, 33, 231, 179, 181, 115, 171, 221, 53, 203, 70, 166, 235, 251,
    ]
    browser = {
        "inputManifestSha256": input_sha, "webInventorySha256": inv, "aois": AOIS,
        "materials": ["terrain", "class"], "wasmMime": "application/wasm",
        "checkedWebFiles": len(files), "fullWebBytes": total, "uniqueRequestedBytes": total, "firstInteractiveMs": 200,
        "shaping": {"downloadBitsPerSecond": 20_000_000, "latencyMs": 100, "cache": "disabled"},
        "prefix": prefix, "requestLedger": {"beforeStart": ["index.html"], "startup": startup, "postSwitch": []},
        "startupEncodedBytes": total, "totalEncodedBytes": total, "postSwitchEncodedBytes": 0,
        "returnNavigation": {"href": destination, "arrived": destination, "status": 200},
        "cancelProbe": {"serverResponse": {"path": "Build/web.data", "bytesSent": 4, "ended": False},
                        "state": "cancelled", "focusedControl": "start", "canvases": 0, "playerPresent": False,
                        "browserFailure": "net::ERR_ABORTED", "retry": {"state": "interactive", "aoi": AOIS[1], "canvases": 1}},
        "negativeVariantFixture": False,
        "parity": {"contract": "portable-linear-swatches-v1", "variant": "PARITY_SWATCH", "passed": True,
                   "packedSamples": 4, "linearChannels": 64, "maxLinearError": .0019607843137255943, "rgba": rgba, "failure": ""},
    }
    frames = [{"revision": i, "imageSha256": str(i) * 64, "width": 1240, "height": 686,
               "regions": [{"p10": 8, "p90": 72}] * 2, "view": "workbench", "grid": grid * 64,
               "aoi": aoi, "material": material} for i, (aoi, material, grid) in enumerate(
                   ((AOIS[0], "terrain", "a"), (AOIS[0], "class", "a"),
                    (AOIS[1], "class", "b"), (AOIS[1], "terrain", "b")), start=1)]
    browser["firstFrameProof"], browser["switchFrames"] = frames[0], frames[1:]
    browser["cancelProbe"]["retryFrameProof"] = {**frames[-1], "revision": 2, "imageSha256": "5"*64}
    evidence = {"schema": 1, "archive_file": "unity-web.zip", "editor": "6000.3.9f1", "web_built": True,
                "build_environment": "locally licensed Editor", "checks": 8, "source_sha": A, "aois": AOIS,
                "parity_variant_stripped": False,
                "input_manifest_sha256": input_sha, "package_lock_sha256": lock_sha, "project_source": project_id,
                "editmode": {"editor": "6000.3.9f1", "package_lock_sha256": lock_sha,
                             "project_source_sha256": project_id["sha256"], "passed": 1, "failed": 0, "skipped": 0},
                "web_files": files, "web_inventory_sha256": inv, "web_download_bytes": total, "browser": browser,
                "archive_sha256": digest_file(archive), "archive_bytes": archive.stat().st_size}
    doc(draft, "unity-editor-evidence.json", evidence)
    return draft, expected, project, input_sha, evidence


def test_exact_four_asset_unity_input_roundtrip(tmp_path, unity_inputs):
    draft, expected, project, input_sha, evidence = unity_inputs
    output = tmp_path / "unity"
    result = verify_unity_draft(draft, expected, project, output, commit=A, manifest_sha=input_sha)
    assert result["web_download_bytes"] == evidence["web_download_bytes"]
    assert tree_files(output) == evidence["web_files"]


@pytest.mark.parametrize(("change", "why"), [
    ("lock", "package lock"), ("checker", "project"), ("portable", "portable inputs"), ("archive", "archive"),
    ("size", "size"), ("browser", "stale"), ("extra", "four"), ("schema", "schema"),
])
def test_unity_draft_rejects_tampered_inputs(tmp_path, unity_inputs, change, why):
    draft, expected, project, input_sha, evidence = unity_inputs
    if change == "lock":
        write(project, "Packages/packages-lock.json", b"changed lock")
    elif change == "checker":
        write(project, "tools/Stage.py", b"changed checker")
    elif change == "portable":
        doc(tmp_path, expected.name, {**parse_json(expected.read_bytes()), "hero": "modified"})
    elif change == "archive":
        write(draft, "unity-web.zip", b"changed archive")
    elif change == "size":
        evidence["web_files"][0]["bytes"] = 64 * MIB + 1
    elif change == "browser":
        evidence["browser"]["webInventorySha256"] = sha(b"old web")
    elif change == "extra":
        write(draft, "extra.txt", b"extra")
    elif change == "schema":
        evidence["schema"] = 99
    doc(draft, "unity-editor-evidence.json", evidence)
    with pytest.raises(ReleaseError, match=why):
        verify_unity_draft(draft, expected, project, tmp_path / "unity", commit=A, manifest_sha=input_sha)


@pytest.mark.parametrize(("change", "why"), [
    ("missing", "malformed"), ("opt-in", "before opt-in"), ("post-switch", "after switches"),
    ("transfers", "inventory"), ("return", "same project"), ("cancel", "cancelled HTTP"),
    ("retry", "alternate-AOI"), ("cropped", "shader parity"), ("packed", "packed shader"),
    ("linear", "linear shader"), ("claimed", "reported error"),
])
def test_unity_draft_reconciles_raw_browser_proof(tmp_path, unity_inputs, change, why):
    draft, expected, project, input_sha, evidence = unity_inputs
    browser = evidence["browser"]
    if change == "missing":
        del browser["requestLedger"]
    elif change == "opt-in":
        browser["requestLedger"]["beforeStart"].append("Build/web.wasm")
    elif change == "post-switch":
        browser["requestLedger"]["postSwitch"] = browser["requestLedger"]["startup"][:1]
    elif change == "transfers":
        browser["requestLedger"]["startup"][0]["bytes"] += 1
    elif change == "return":
        browser["returnNavigation"]["arrived"] = "/foreign/"
    elif change == "cancel":
        browser["cancelProbe"]["serverResponse"]["ended"] = True
    elif change == "retry":
        browser["cancelProbe"]["retry"]["aoi"] = AOIS[0]
    elif change == "cropped":
        browser["parity"]["rgba"].pop()
    elif change == "packed":
        browser["parity"]["rgba"][0] += 1
    elif change == "linear":
        browser["parity"]["rgba"][48] += 8
    elif change == "claimed":
        browser["parity"]["maxLinearError"] = 0
    doc(draft, "unity-editor-evidence.json", evidence)
    with pytest.raises(ReleaseError, match=why):
        verify_unity_draft(draft, expected, project, tmp_path / "unity", commit=A, manifest_sha=input_sha)


@pytest.mark.parametrize("corrupt", [False, True])
def test_local_unity_packer_uses_same_release_proof(tmp_path, unity_inputs, corrupt):
    draft, expected, project, input_sha, evidence = unity_inputs
    if corrupt:
        evidence["browser"]["cancelProbe"]["serverResponse"]["ended"] = True
    editor = doc(tmp_path, "editor.json", evidence)
    test = doc(tmp_path, "editmode.json", evidence["editmode"])
    browser = doc(tmp_path, "browser.json", evidence["browser"])
    packaged = tmp_path / "packaged"
    command = Path(__file__).resolve().parents[1] / "integrations/unity/tools/pack_candidate.py"
    result = subprocess.run([sys.executable, str(command), "--input", str(draft / "unity-input-manifest.json"),
                             "--lock", str(project / "Packages/packages-lock.json"), "--build", str(editor),
                             "--test", str(test), "--browser", str(browser), "--web", str(tmp_path / "unity-player"),
                             "--out", str(packaged)], capture_output=True, text=True, timeout=10)
    if corrupt:
        assert result.returncode != 0
        assert "cancelled HTTP" in result.stderr
        assert not packaged.exists()
    else:
        assert result.returncode == 0, result.stderr
        assert verify_unity_draft(packaged, expected, project, tmp_path / "accepted", commit=A, manifest_sha=input_sha)
