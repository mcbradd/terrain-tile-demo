"""Replay a real generator revision, failed gate, promotion, and safe rollback."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from tilepipe import config, entities
from tilepipe.asset_checks import AssetGate
from tilepipe.asset_cli import scene_uses
from tilepipe.asset_lifecycle import AssetStore
from tilepipe.asset_stage import digest_bytes, revision_digest, validate_staged_tree, write_staged_tree
from tilepipe.cli import _blender_cmd, blender_exe

GENERATOR = "ent_generator_portable_a"
DEPENDENT = "ent_mast_comms_a"
TRANSITIVE = "ent_uas_quad_a"


def record(root, asset_id, title, revision, dependencies=(), *, license="MIT"):
    paths = [p for p in root.rglob("*") if p.is_file() and p.suffix != ".blend1"]
    files = {p.relative_to(root).as_posix(): p.read_bytes() for p in paths}
    refs = [{"id": metadata["id"], "revision": metadata["revision"],
             "digest": revision_digest(metadata, {name: digest_bytes(data) for name, data in inputs.items()})}
            for metadata, inputs in dependencies]
    return {"id": asset_id, "revision": revision, "title": title, "license": license,
            "tags": ["lifecycle-demo"], "dependencies": refs}, files


def prepare_revision(temp: Path, blender: Path) -> tuple[dict, dict]:
    authoring = temp / "authoring"
    source = authoring / "assets/entities" / GENERATOR
    source.mkdir(parents=True)
    tools = ("entity_lods.toml",)
    for name in tools:
        shutil.copyfile(ROOT / name, authoring / name)
    shutil.copytree(ROOT / "profiles", authoring / "profiles")
    shutil.copytree(ROOT / "src", authoring / "src", ignore=shutil.ignore_patterns("__pycache__"))
    base = ROOT / "assets/entities" / GENERATOR
    settings = json.loads((base / "asset.json").read_text(encoding="utf-8"))
    revision = settings["revision"] + 1
    config.write_json(source / "asset.json", {**settings, "revision": revision})
    brief = (base / "brief.md").read_text(encoding="utf-8")
    (source / "brief.md").write_text(brief + "\nRevision finish: muted green enamel on the enclosure.\n", encoding="utf-8")
    blend = source / f"{GENERATOR}.blend"
    generate = Path(__file__).with_name("revise_generator.py")
    export = ROOT / "blender/scripts/export_blend.py"
    for command in (_blender_cmd(blender, generate, str(blend)),
                    _blender_cmd(blender, export, "--blend", str(blend), "--profiles", str(authoring / "profiles"),
                                 "--out-dir", str(source / "export"))):
        result = subprocess.run(command, cwd=temp, capture_output=True, text=True, timeout=120)
        if result.returncode:
            raise RuntimeError(f"revision authoring failed (exit {result.returncode})\n{result.stdout}\n{result.stderr}")
    return record(source, GENERATOR, "Portable generator", revision)


def require(result, *, status="PASS", reason=None):
    if result["status"] != status or reason is not None and result.get("reason") != reason:
        raise RuntimeError(f"unexpected lifecycle result: {result}")
    return result


def read_shared_revision(path: Path, digest: str, gate: AssetGate) -> tuple[dict, dict]:
    """Read the exact checked generator revision supplied by the lifecycle replay."""
    def bound_gate(asset):
        if asset.id != GENERATOR or asset.digest != digest or asset.record["dependencies"]:
            return {"status": "FAIL", "detail": "Shared generator revision identity differs"}
        return gate(asset)

    verdict, assets = validate_staged_tree(path, bound_gate)
    if verdict["status"] != "PASS" or len(assets) != 1:
        raise ValueError("Shared generator revision did not match the checked lifecycle input")
    asset, = assets
    return asset.record, dict(asset.files)


def publish(store: AssetStore, snapshot: dict, out: Path) -> None:
    lods = config.load_entity_lods(ROOT)
    max_texture_dim = min(p["budget"]["max_texture_dim"] for p in config.load_profiles(ROOT).values())
    for item in snapshot["assets"]:
        asset = store.revision_bytes(item["id"], item["revision"])
        target = out / "revisions" / item["id"] / str(item["revision"])
        with TemporaryDirectory(prefix="tilepipe-portable-") as temp:
            staging = Path(temp)
            for name, payload in asset.files.items():
                if name.startswith("export/"):
                    (staging / Path(name).name).write_bytes(payload)
            entities.complete(staging, target, entity_lods=lods, max_texture_dim=max_texture_dim)
        assert digest_bytes((target / "entity.json").read_bytes()) == item["descriptor"]["sha256"]
    config.write_json(out / "revisions.json", snapshot)


def run(out: Path, *, revision_output: Path | None = None) -> dict:
    if out.exists() and any(out.iterdir()):
        raise ValueError("choose an empty output directory")
    if revision_output is not None and (revision_output.exists() or revision_output == out):
        raise ValueError("choose a new shared revision output directory")
    out.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="tilepipe-lifecycle-") as temp:
        scratch = Path(temp)
        blender = Path(blender_exe())
        gate = AssetGate(ROOT, blender)
        store = AssetStore(scratch / "revisions.db", gate)
        placement = scene_uses(ROOT)
        assets = ROOT / "assets/entities"
        prior_revision = json.loads((assets / GENERATOR / "asset.json").read_text(encoding="utf-8"))["revision"]
        prior = record(assets / GENERATOR, GENERATOR, "Portable generator", prior_revision)
        dependency = record(assets / DEPENDENT, DEPENDENT, "Communications mast", 1, [prior])
        parent = record(assets / TRANSITIVE, TRANSITIVE, "Quadrotor", 1, [dependency])
        scan_source = assets / "ent_scan_avocado_a"
        scan_revision = json.loads((scan_source / "asset.json").read_text(encoding="utf-8"))["revision"]
        scan = record(scan_source, "ent_scan_avocado_a", "3D Avocado 001", scan_revision, license="CC0-1.0")
        changed = prepare_revision(scratch, blender)
        revision = changed[0]["revision"]

        def register(label, candidate, *dependencies):
            stage = scratch / label
            stage.mkdir()
            write_staged_tree(stage, candidate[0]["id"], [candidate, *dependencies])
            return store.register(stage)

        require(register("prior", parent, dependency, prior))
        require(register("scan", scan))
        require(store.promote(scan[0]["id"], scan_revision, None, usage_domain="inspection_only"))
        for key, number in ((GENERATOR, prior_revision), (DEPENDENT, 1), (TRANSITIVE, 1)):
            require(store.promote(key, number, None))
        original = store.revision_bytes(GENERATOR, prior_revision)
        bad_files = {**changed[1], f"export/{GENERATOR}_LOD0.glb": b"invalid portable bytes"}
        rejected = require(register("bad-export", (changed[0], bad_files)), status="FAIL", reason="validation_rejected")
        blocked = require(store.promote(GENERATOR, revision, prior_revision), status="FAIL", reason="unknown_revision")
        corrected = require(register("corrected", changed))
        promotion = require(store.promote(GENERATOR, revision, prior_revision, schemas=(2,)))
        broken = store.catalog(placement)
        rollback = require(store.rollback(GENERATOR, prior_revision, revision, schemas=(2,)))
        restored = store.revision_bytes(GENERATOR, prior_revision)
        assert restored.digest == original.digest and restored.files == original.files
        current = store.catalog(placement)
        before_doc = json.loads(original.files["export/entity.json"])
        after_doc = json.loads(changed[1]["export/entity.json"])
        before, after = before_doc["material"]["maps"], after_doc["material"]["maps"]
        assert before["base_color"]["sha256"] != after["base_color"]["sha256"]
        assert len(promotion["impact"]) == len(rollback["impact"]) == 2
        report = {"schema": 1, "kind": "asset-lifecycle-replay", "status": "PASS", "asset": GENERATOR,
                  "attribution": "Scripted lifecycle demonstration on real source/export bytes",
                  "dependency_scope": "Declared demonstration dependencies; scene usage is read from the committed AOIs.",
                  "sequence": [rejected["event"], blocked["event"], corrected["event"], promotion["event"], rollback["event"]],
                  "events": store.events(), "where_used": store.where_used(GENERATOR, placement),
                  "diff": {"before": before_doc["revision"], "after": after_doc["revision"],
                           "triangle_delta": [b["tris"] - a["tris"] for a, b in zip(before_doc["lods"], after_doc["lods"])],
                           "source_before": before_doc["source_blend_sha256"], "source_after": after_doc["source_blend_sha256"],
                           "export_descriptor_after": digest_bytes(changed[1]["export/entity.json"]),
                           "material_before": before, "material_after": after},
                  "promotion_catalog": broken, "rollback_catalog": current}
        publish(store, current, out)
        config.write_json(out / "workflow.json", report)
        if revision_output is not None:
            revision_output.mkdir(parents=True, exist_ok=False)
            write_staged_tree(revision_output, GENERATOR, [changed])
        return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--revision-output", type=Path, help="Keep the exact checked corrected staged tree for P4 replay")
    args = parser.parse_args()
    report = run(args.out.resolve(), revision_output=args.revision_output.resolve() if args.revision_output else None)
    print(f'{report["status"]}: {len(report["events"])} recorded lifecycle operations')
