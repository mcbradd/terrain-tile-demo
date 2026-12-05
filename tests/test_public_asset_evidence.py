"""Release asset evidence resolves to exact published files and recorded operations."""

from collections import Counter
from pathlib import Path
import shutil

import pytest

from tilepipe import config, entities
from tilepipe.evidence import parse_json
from tilepipe.public_asset_evidence import HERO, INPUT_DIRECTORY, SCAN, prepare_public_inputs, publish_asset_evidence, _known_record
from tilepipe.release_archive import ReleaseError, digest_file
from tilepipe.release_privacy import scan_candidate

ROOT = Path(__file__).resolve().parents[1]


def _read(path):
    return parse_json(path.read_bytes())


@pytest.fixture
def catalog(tmp_path):
    site = tmp_path / "site"
    lods = config.load_entity_lods(ROOT)
    limit = min(profile["budget"]["max_texture_dim"] for profile in config.load_profiles(ROOT).values())
    entries = []
    for source in sorted((ROOT / "assets/entities").glob("ent_*")):
        target = site / "data/entities" / source.name
        asset = entities.complete(source / "export", target, entity_lods=lods, max_texture_dim=limit)
        meta = lods["library"][source.name]
        thumb = f"{source.name}_thumb.png"
        entries.append({"id": source.name, "name": meta["name"], "version": meta["version"],
                        "entity_json": f"{source.name}/entity.json", "content_sha256": digest_file(target / "entity.json"),
                        "thumbnail": f"{source.name}/{thumb}", "thumbnail_sha256": digest_file(target / thumb),
                        "lods": [{**lod, "file": f'{source.name}/{lod["file"]}'} for lod in asset["lods"]],
                        "gates": {"source": "SKIP", "deliverable": "PASS"}})
    config.write_json(site / "data/entities/library.json", {"schema": 1, "entities": entries})
    return site


def test_current_catalog_and_recorded_history_are_separate_and_links_rehash(catalog):
    assert publish_asset_evidence(ROOT, catalog) == {"asset_revisions": True, "asset_workflows": True}
    rows = _read(catalog / "data/entities/revisions.json")["assets"]
    current = [row for row in rows if row["current"]]
    historic = [row for row in rows if not row["current"]]
    assert len(current) == 8
    ledger = _read(ROOT / INPUT_DIRECTORY / "recorded-catalog.json")
    assert {(row["id"], row["revision"]) for row in historic} == {
        (row["id"], row["revision"]) for row in ledger["historical"]
    }
    assert {8, 9, 10, 11, 13} <= {row["revision"] for row in historic if row["id"] == HERO}
    assert all(row["status"] == "Historical demonstration" and not row["direct_uses"] for row in historic)
    hero = next(row for row in current if row["id"] == HERO)
    authored = _read(ROOT / "assets/entities" / HERO / "asset.json")["revision"]
    assert hero["revision"] == authored
    # A new geometry revision must not inherit the historical native receipt.
    assert hero["validation"]["status"] == "portable_only"
    assert "file" not in hero["validation"]
    assert _read(catalog / "data/asset-evidence/native-generator.json")["asset"]["revision"] == 8
    assert not hero["dependencies"]
    scan = next(row for row in current if row["id"] == SCAN)
    assert not scan["compatibility"]["scene"] and not scan["direct_uses"]
    assert scan["revision"] == _read(ROOT / "assets/entities" / SCAN / "asset.json")["revision"]
    # Corrected geometry is a new revision, not the historical lifecycle demonstration.
    assert scan["validation"]["status"] == "portable_only"
    assert scan["provenance"]["kind"] == "scan_reference"
    locations = Counter()
    for row in current:
        for use in row["direct_uses"]:
            locations[use["id"]] += use["placement_count"]
    assert locations == {"anza_borrego_01": 26, "st_helens_01": 26}
    for row in rows:
        for ref in (row["descriptor"], row["thumbnail"], *row["lods"]):
            assert digest_file(catalog / "data/entities" / ref["file"]) == ref["sha256"]
        descriptor_file = catalog / "data/entities" / row["descriptor"]["file"]
        if brief := _read(descriptor_file).get("brief"):
            assert digest_file(descriptor_file.with_name(brief["file"])) == brief["sha256"]
        if row.get("downloads"):
            assert digest_file(catalog / row["downloads"]["source"]) == row["source_refs"][0]["sha256"]
    assert scan_candidate(catalog)["status"] == "pass"


def test_real_workflow_projection_binds_rejected_and_corrected_steps(catalog):
    publish_asset_evidence(ROOT, catalog)
    data = _read(catalog / "data/workflows.json")
    history = [_read(catalog / row["artifact"]) for row in data["revisionHistory"]]
    assert [row["status"] for row in history] == ["FAIL", "FAIL", "PASS", "PASS", "PASS"]
    assert [entry["after"] for entry in history[3]["impact"]] == ["broken", "broken"]
    assert [entry["after"] for entry in history[4]["impact"]] == ["active", "active"]
    for row in [*data["revisionHistory"], *data["perforceWorkflow"]]:
        assert digest_file(catalog / row["artifact"]) == row["digest"]
    p4 = {Path(row["artifact"]).stem: _read(catalog / row["artifact"])["result"] for row in data["perforceWorkflow"]}
    rejected, corrected = p4["perforce-rejected"], p4["perforce-corrected"]
    assert rejected["workspace_sha256"] != rejected["staged_portable_sha256"]
    assert rejected["pending_change"] == corrected["submitted_change"]
    assert rejected["checker_sha256"] == corrected["checker_sha256"]
    assert p4["perforce-pinned"]["head_sha256"] != p4["perforce-pinned"]["pinned_sha256"]
    assert [edge["change"] for edge in data["perforceDiagram"]["edges"]] == [2, 6, 7]


def test_rehashed_native_record_with_a_different_source_is_rejected(catalog, tmp_path):
    root = tmp_path / "changed"
    shutil.copytree(ROOT / INPUT_DIRECTORY, root / INPUT_DIRECTORY)
    recorded = root / INPUT_DIRECTORY / "recorded-catalog.json"
    ledger = _read(recorded)
    revision = max(row["revision"] for row in ledger["revisions"].values()
                   if row["id"] == HERO and row.get("native_record"))
    record = ledger["revisions"][f"{HERO}/{revision}"]
    reference = record["native_record"]
    path = root / INPUT_DIRECTORY / "artifacts" / Path(reference["file"]).name
    proof = _read(path)
    proof["source_sha256"] = ledger["revisions"][f"{HERO}/8"]["source_sha256"]
    config.write_json(path, proof)
    reference["sha256"] = digest_file(path)
    config.write_json(recorded, ledger)
    with pytest.raises(ReleaseError, match="native record no longer matches"):
        _known_record(ledger["revisions"], {"id": HERO, "source_blend_sha256": record["source_sha256"]},
                      revision, record["descriptor_sha256"], root / INPUT_DIRECTORY)


def test_changed_public_proof_archive_is_rejected(catalog, tmp_path):
    root = tmp_path / "changed"
    shutil.copytree(ROOT / INPUT_DIRECTORY, root / INPUT_DIRECTORY)
    path = root / INPUT_DIRECTORY / "artifacts/revision-1.json"
    path.write_bytes(path.read_bytes() + b"\n")
    with pytest.raises(ReleaseError, match="captured identity"):
        publish_asset_evidence(root, catalog)


def test_public_projection_rejects_different_corrected_bytes_before_copying(tmp_path):
    source, correct, different = (char * 64 for char in ("a", "b", "c"))
    names = ["entity.json", f"{HERO}_thumb.png", *(f"{HERO}_LOD{lod}.glb" for lod in range(3))]
    descriptor, thumbnail, *lods = [
        {"file": f"revisions/{HERO}/9/{name}", "sha256": correct} for name in names
    ]
    lifecycle = tmp_path / "lifecycle.json"
    perforce = tmp_path / "perforce.json"
    out = tmp_path / "public"
    config.write_json(lifecycle, {
        "diff": {"source_after": source, "export_descriptor_after": descriptor["sha256"]},
        "rollback_catalog": {"assets": [
            {"id": HERO, "current": False, "descriptor": descriptor, "thumbnail": thumbnail, "lods": lods}
        ]},
    })
    inventory = {f"{HERO}/{HERO}.blend": source, **{f"{HERO}/export/{name}": correct for name in names}}
    inventory[f"{HERO}/export/{HERO}_LOD0.glb"] = different
    config.write_json(perforce, {"released_inventory": inventory})
    with pytest.raises(ReleaseError, match="corrected generator bytes differ"):
        prepare_public_inputs(lifecycle, perforce, out)
    assert not out.exists()
