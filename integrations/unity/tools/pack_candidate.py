"""Assemble the four local Unity release input files from a verified build."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import zipfile
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "src"))

from tilepipe.release_archive import inventory
from tilepipe.release_unity import AOIS, FULL_UNITY_BYTES, UNITY_EDITOR, UNITY_FILES, verify_browser_evidence

SAFE_PATH = re.compile(r"[a-zA-Z0-9_.-]+(?:/[a-zA-Z0-9_.-]+)*")


def sha(content):
    return hashlib.sha256(content).hexdigest()


def require(test, reason):
    if not test:
        raise ValueError(reason)


def player_files(web, entries):
    observed = set()
    total = 0
    for entry in entries:
        name = entry["path"]
        parts = PurePosixPath(name).parts
        require(SAFE_PATH.fullmatch(name) and not {".", ".."}.intersection(name.split("/")) and
                name.casefold() not in observed, f"Unsafe or duplicate player path: {name}")
        path = web.joinpath(*parts)
        require(path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(web.resolve()),
                f"Missing or linked player file: {name}")
        data = path.read_bytes()
        total += len(data)
        require(total <= FULL_UNITY_BYTES, "Complete player exceeds 64 MiB")
        require(len(data) == entry["bytes"] and sha(data) == entry["sha256"], f"Player file changed: {name}")
        observed.add(name.casefold())
        yield name, data
    require(observed == {file.relative_to(web).as_posix().casefold() for file in web.rglob("*") if file.is_file()},
            "Player inventory differs from the Editor receipt")


def run(args):
    inputs = args.input.read_bytes()
    lock = args.lock.read_bytes()
    build = json.loads(args.build.read_bytes())
    test = json.loads(args.test.read_bytes())
    browser = json.loads(args.browser.read_bytes())
    require(build["web_built"] is True and build["editor"] == test["editor"] == UNITY_EDITOR and
            build["aois"] == browser["aois"] == AOIS, "Missing licensed build or both-AOI browser evidence")
    require(build["source_sha"] == json.loads(inputs)["source_sha"] and
            build["input_manifest_sha256"] == browser["inputManifestSha256"] == sha(inputs), "Portable input changed")
    require(build["package_lock_sha256"] == test["package_lock_sha256"] == sha(lock), "Package lock changed")
    require(build["project_source"]["sha256"] == test["project_source_sha256"], "Unity project source changed")
    require(test["passed"] > 0 and test["failed"] == test["skipped"] == 0, "EditMode results are incomplete")
    require(build["parity_variant_stripped"] is False, "Unity shader parity variant was stripped")
    entries = inventory(build["web_files"], max_files=len(UNITY_FILES), max_bytes=FULL_UNITY_BYTES)
    require(entries.keys() == UNITY_FILES, "Unity Web runtime file set differs from its approved layout")
    inventory_sha = sha(json.dumps(build["web_files"], sort_keys=True, separators=(",", ":")).encode())
    verify_browser_evidence(browser, entries, manifest_sha=sha(inputs), inventory_sha=inventory_sha)
    files = list(player_files(args.web, build["web_files"]))
    total = sum(len(data) for _, data in files)
    require(total == build["web_download_bytes"], "Web evidence disagrees with the player inventory")
    args.out.mkdir(parents=True, exist_ok=True)
    require(not any(args.out.iterdir()), "Use a fresh staging directory")
    archive = args.out / "unity-web.zip"
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=5) as zipped:
        for name, data in files:
            info = zipfile.ZipInfo(name)
            zipped.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)
    build.update({"schema": 1, "build_environment": "locally licensed Editor",
                  "archive_sha256": sha(archive.read_bytes()), "archive_bytes": archive.stat().st_size,
                  "archive_file": archive.name, "web_inventory_sha256": inventory_sha,
                  "editmode": test, "browser": browser})
    (args.out / "unity-input-manifest.json").write_bytes(inputs)
    (args.out / "unity-packages-lock.json").write_bytes(lock)
    (args.out / "unity-editor-evidence.json").write_text(json.dumps(build, indent=2) + "\n", encoding="utf-8")
    print(f"ARCHIVE_SHA256={build['archive_sha256']}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("input", "lock", "build", "test", "browser", "web", "out"):
        parser.add_argument("--" + flag, type=Path, required=True)
    run(parser.parse_args())
