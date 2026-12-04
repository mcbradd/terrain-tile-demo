"""Project recorded asset work onto the exact portable catalog served by the site."""

from collections import Counter
from hashlib import sha256
from pathlib import Path
import re
import shutil

from tilepipe import asset_contract
from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_archive import ReleaseError, digest_file, require_digest, safe_path
from tilepipe.release_privacy import scan_candidate

INPUT_DIRECTORY = Path("data/public_asset_evidence")
HERO = "ent_generator_portable_a"
SCAN = "ent_scan_avocado_a"
_ID = re.compile(r"ent_[a-z0-9]+_[a-z0-9]+_[a-z0-9]+")
_NATIVE_SOURCE = (HERO, SCAN)
_LIFECYCLE = (
    ("register", "FAIL", "Rejected portable export"),
    ("promote", "FAIL", "Promotion refused"),
    ("register", "PASS", "Corrected revision validated"),
    ("promote", "PASS", "Promoted and invalidated dependents"),
    ("rollback", "PASS", "Rolled back exact prior bytes"),
)
_ARTIFACT = re.compile(r"data/asset-evidence/(?:revision-[1-5]|perforce-[a-z-]+|native-generator(?:-r[1-9][0-9]*)?)\.json")


def _read(path: Path) -> dict:
    return parse_json(path.read_bytes())


def _write(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(canonical_bytes(value) + b"\n")


def _positive(value) -> int:
    if type(value) is not int or value < 1:
        raise ReleaseError("a version or changelist must be a positive integer")
    return value


def _id(value: str) -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise ReleaseError("asset ID is unavailable")
    return value


def _reference(value) -> dict:
    return {"id": _id(value["id"]), "revision": _positive(value["revision"]), "digest": require_digest(value["digest"])}


def _exact_copy(source: Path, target: Path, expected: str) -> None:
    if source.is_symlink() or source.is_junction() or digest_file(source) != require_digest(expected):
        raise ReleaseError("public artifact bytes differ from the captured identity")
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, target)


def _workflow_row(name: str, title: str, detail: str, record: dict, directory: Path, *, change=None) -> dict:
    result = directory / f"{name}.json"
    _write(result, record)
    row = {"label": title, "detail": detail, "artifact": "data/asset-evidence/" + result.name,
           "digest": digest_file(result)}
    if change is not None:
        row["changelist"] = _positive(change)
    return row


def _impact(rows):
    impacts = []
    for impact in rows:
        before, after = impact["before"], impact["after"]
        if (before, after) not in (("active", "broken"), ("broken", "active")):
            raise ReleaseError("unknown lifecycle dependency transition")
        impacts.append({"revision": _reference(impact["revision"]), "before": before, "after": after,
                        "export_sha256": require_digest(impact["export_sha256"]),
                        "validation_id": require_digest(impact["validation_id"])})
    return impacts


def _scene_uses(rows):
    return [{"type": "asset", "id": _id(row["id"])} for row in rows if row["type"] == "asset"]


def _lifecycle(source, output: Path) -> tuple[list, dict]:
    if source.get("kind") != "asset-lifecycle-replay" or source.get("status") != "PASS" or source["asset"] != HERO:
        raise ReleaseError("recorded asset lifecycle is unavailable")
    events = {event["event"]: event for event in source["events"]}
    selected = [events[identifier] for identifier in source["sequence"]]
    expected = [(action, status) for action, status, _label in _LIFECYCLE]
    if [(event["action"], event["status"]) for event in selected] != expected or len(selected) != len(_LIFECYCLE):
        raise ReleaseError("actual asset lifecycle sequence is incomplete")
    rejected, blocked, corrected, promotion, rollback = selected
    if (rejected["reason"] != "validation_rejected" or blocked["reason"] != "unknown_revision"
            or rejected["validation"]["failure"]["code"] != "asset_gate_failure"
            or corrected["revision"] != promotion["revision"] or promotion["previous"] != rollback["revision"]["revision"]
            or [row["revision"] for row in promotion["impact"]] != [row["revision"] for row in rollback["impact"]]):
        raise ReleaseError("lifecycle proof does not contain the actual rejected, corrected, and restored revisions")
    changed_revision = corrected["revision"]["revision"]
    prior_revision = rollback["revision"]["revision"]
    diff = source["diff"]
    if ((diff["before"], diff["after"]) != (prior_revision, changed_revision)
            or diff["material_before"]["base_color"]["sha256"] == diff["material_after"]["base_color"]["sha256"]):
        raise ReleaseError("portable revision change is not evidenced by actual material bytes")
    details = [
        "The staged tree contained a changed GLB that failed the source and portable validation path.",
        "The attempted revision had no eligible registered result. The active revision stayed selected.",
        "Blender's source checks and the exported GLB checks accepted the corrected enclosure finish.",
        f"The revision pointer moved to {changed_revision}. Its two recorded demonstration dependents became stale.",
        f"The pointer returned to revision {prior_revision} with the prior byte identities. Both dependents became active.",
    ]
    result = []
    for n, (event, (_action, _status, label), detail) in enumerate(zip(selected, _LIFECYCLE, details), 1):
        record = {"schema": 1, "kind": "recorded-asset-lifecycle-step", "asset": HERO, "event": _positive(event["event"]),
                  "action": event["action"], "status": event["status"], "detail": detail,
                  "checker_sha256": require_digest(event.get("checker_sha256") or rejected["validation"]["checker_sha256"])}
        if event.get("revision"):
            record["revision"] = _reference(event["revision"])
        if event.get("proof"):
            record["validation_id"] = require_digest(event["proof"])
        if event is rejected:
            record["staged_digest"] = require_digest(rejected["validation"]["staged_digest"])
            record["candidate"] = _reference(rejected["validation"]["candidate"])
            record["gate"] = "asset_gate_failure"
        if event in (promotion, rollback):
            record["dependency_scope"] = "Declared dependencies in the scripted revision demonstration"
            record["impact"] = _impact(event["impact"])
        if event is corrected:
            record["diff"] = {"triangle_delta": [int(x) for x in diff["triangle_delta"]],
                              "source_before": require_digest(diff["source_before"]),
                              "source_after": require_digest(diff["source_after"]),
                              "base_color_before": require_digest(diff["material_before"]["base_color"]["sha256"]),
                              "base_color_after": require_digest(diff["material_after"]["base_color"]["sha256"])}
        result.append(_workflow_row(f"revision-{n}", label, detail, record, output))
    catalog = {}
    for row in source["rollback_catalog"]["assets"]:
        reference = _reference(row)
        key = f'{row["id"]}/{row["revision"]}'
        source_ref, = row["source_refs"]
        catalog[key] = {
            **reference, "current_in_demonstration": row["current"] is True,
            "descriptor_sha256": require_digest(row["descriptor"]["sha256"]),
            "source_sha256": require_digest(source_ref["sha256"]),
            "validation_id": require_digest(row["validation"]["id"]),
            "checker_sha256": require_digest(row["validation"]["checker_sha256"]),
            "demonstration_dependencies": [_reference(ref) for ref in row["dependencies"]],
            "demonstration_direct_uses": _scene_uses(row["direct_uses"]),
            "demonstration_transitive_uses": _scene_uses(row["transitive_uses"]),
        }
    return result, catalog


def _submit_receipt(operation):
    trigger = operation["trigger"]
    verdict = trigger["validation"]
    record = {"pending_change": _positive(trigger["change"]), "outcome": trigger["status"],
              "exit_code": int(operation["exit"])}
    if operation.get("submitted_change"):
        record["submitted_change"] = _positive(operation["submitted_change"])
    if verdict.get("checker_sha256"):
        record["checker_sha256"] = require_digest(verdict["checker_sha256"])
    if verdict.get("staged_digest"):
        record["staged_digest"] = require_digest(verdict["staged_digest"])
    if verdict.get("candidate"):
        record["candidate"] = _reference(verdict["candidate"])
    failure = verdict.get("failure", {}).get("code")
    if failure is not None:
        if failure not in ("asset_gate_failure", "checker_timeout", "checker_error"):
            raise ReleaseError("unknown Perforce validation outcome")
        record["failure"] = failure
    return record


def _perforce(source, output: Path) -> tuple[list, dict]:
    if (source.get("kind") != "p4-lifecycle-replay" or source.get("status") != "PASS"
            or source["branches"] != ["main", "development", "release"]
            or source["cleanup"] != {"listener_closed": True, "process_exited": True, "sandbox_removed": True}):
        raise ReleaseError("recorded Perforce result is incomplete")
    rejected = _submit_receipt(source["submit_rejected"])
    corrected = _submit_receipt(source["submit_corrected"])
    errors = {name: _submit_receipt(source["checker_failures"][name]) for name in ("error", "timeout")}
    historical = source["historical_dependency"]
    pinned = _submit_receipt(historical["pinned_submit"])
    lock = source["lock"]
    if (rejected["pending_change"] != corrected["submitted_change"] or rejected["outcome"] != "FAIL"
            or corrected["outcome"] != "PASS" or any(item["outcome"] != "FAIL" for item in errors.values())
            or pinned["outcome"] != "PASS" or lock["type"] != "binary+l"
            or (lock["owner_before"], lock["owner_after"]) != ("demo_author", "demo_reviewer")
            or "1 conflicting" not in source["merge_conflict"]["output"]
            or "can't edit exclusive file" not in lock["contender"]["output"]):
        raise ReleaseError("recorded Perforce operations do not show the required results")
    workspace = require_digest(source["submit_rejected"]["workspace_portable_sha256"])
    staged = require_digest(source["submit_rejected"]["staged_portable_sha256"])
    branch_head = require_digest(historical["head_sha256"])
    pinned_bytes = require_digest(historical["staged_sha256"])
    if workspace == staged or branch_head == pinned_bytes:
        raise ReleaseError("Perforce demonstration lacks its differing byte identities")
    actions = [
        ("perforce-checkout", "Exclusive checkout", "The reviewer was refused while the author held the Blender source lock, then acquired it after release.",
         {"file_type": "binary+l", "initial_owner": "demo_author", "owner_after_release": "demo_reviewer"}, None),
        ("perforce-branch", "Branch to development", "The fixture integrated the approved asset set from main into development.",
         _submit_receipt(source["branched"]), source["branched"]["submitted_change"]),
        ("perforce-rejected", "Server rejected pending export", "The server checked the shelved depot bytes. The author workspace already had a different portable file.",
         {**rejected, "workspace_sha256": workspace, "staged_portable_sha256": staged}, rejected["pending_change"]),
        ("perforce-checker", "Checker failure and timeout", "Both failure modes blocked submission before a corrected validation ran.",
         errors, rejected["pending_change"]),
        ("perforce-corrected", "Corrected the same pending change", "The corrected shelf passed source and portable checks before commit.",
         corrected, corrected["submitted_change"]),
        ("perforce-merge", "Resolved the text conflict", "Perforce reported one conflicting chunk. The resolved note was integrated with the approved asset bytes.",
         {"conflicting_chunks": 1, "conflict_sha256": require_digest(source["conflict_sha256"]),
          **_submit_receipt(source["merged"])}, source["merged"]["submitted_change"]),
        ("perforce-release", "Promoted exact release bytes", "The retained release inventory matched the staged candidate after submit.",
         {**_submit_receipt(source["promoted"]), "released_files": {
             "/".join(safe_path(path)): require_digest(digest) for path, digest in source["released_inventory"].items()},
          "cleanup": source["cleanup"]}, source["promoted"]["submitted_change"]),
        ("perforce-pinned", "Validated the pinned dependency", "The trigger used the declared historical depot revision while branch head had different bytes.",
         {**pinned, "head_sha256": branch_head, "pinned_sha256": pinned_bytes}, pinned["submitted_change"]),
    ]
    result = [_workflow_row(key, title, detail, {"schema": 1, "kind": "recorded-perforce-step",
                                                 "clients": ["demo_author", "demo_reviewer"], "result": record},
                            output, change=change) for key, title, detail, record, change in actions]
    diagram = {"schema": 1, "nodes": [{"id": branch, "title": branch.title()} for branch in source["branches"]],
               "edges": [{"from": a, "to": b, "operation": operation, "record": key,
                          "change": _positive(source[event]["submitted_change"])}
                         for a, b, operation, key, event in [
                             ("main", "development", "Branch", "perforce-branch", "branched"),
                             ("development", "main", "Resolved merge", "perforce-merge", "merged"),
                             ("main", "release", "Promotion", "perforce-release", "promoted")]],
               "checkout_record": "perforce-checkout",
               "validation_records": ["perforce-rejected", "perforce-checker", "perforce-corrected", "perforce-pinned"]}
    return result, diagram


def _rule_results(rows, family: str) -> list[dict]:
    output = []
    for row in rows:
        if re.fullmatch(family, row["rule"]) and row["status"] in ("PASS", "FAIL", "WARN", "SKIP"):
            item = {"rule": row["rule"], "status": row["status"]}
            for key in ("measured", "limit"):
                if type(row.get(key)) in (int, float):
                    item[key] = row[key]
            output.append(item)
    return output


def prepare_public_inputs(lifecycle: Path, perforce: Path, output: Path, *, retained: Path | None = None) -> None:
    """Export only reviewed schemas and exact portable files from local workflow results."""
    if output.exists() and any(output.iterdir()):
        raise ReleaseError("stage recorded evidence into an empty directory")
    raw_lifecycle, raw_perforce = (_read(path) for path in (lifecycle, perforce))
    historical = [row for row in raw_lifecycle["rollback_catalog"]["assets"] if row["current"] is not True]
    if len(historical) != 1 or historical[0]["id"] != HERO or len(historical[0]["lods"]) != 3:
        raise ReleaseError("exactly one portable historical generator revision is required")
    corrected, = historical
    corrected_files = [corrected["descriptor"], corrected["thumbnail"], *corrected["lods"]]
    expected = {f"{HERO}/{HERO}.blend": require_digest(raw_lifecycle["diff"]["source_after"])}
    for ref in corrected_files:
        name = safe_path(ref["file"])[-1]
        digest = raw_lifecycle["diff"]["export_descriptor_after"] if ref is corrected["descriptor"] else ref["sha256"]
        expected[f"{HERO}/export/{name}"] = require_digest(digest)
    released = raw_perforce["released_inventory"]
    if not all(released.get(name) == digest for name, digest in expected.items()):
        raise ReleaseError("Lifecycle and Perforce corrected generator bytes differ")
    artifacts = output / "artifacts"
    revisions, catalog = _lifecycle(raw_lifecycle, artifacts)
    p4, diagram = _perforce(raw_perforce, artifacts)
    _write(output / "workflows.json", {
        "schema": 1, "scope": "Recorded local workflow on exact asset files",
        "revisionHistory": revisions, "perforceWorkflow": p4, "perforceDiagram": diagram,
    })
    initial = raw_perforce["initial"]["trigger"]["validation"]
    check, = (check for check in initial["checks"] if check["id"] == HERO)
    proof = check["result"]
    if initial["status"] != "PASS" or proof["status"] != "PASS":
        raise ReleaseError("actual generator source and portable check is unavailable")
    rules = _rule_results(proof["source"]["checks"], r"ENT-[0-9]{2}") + _rule_results(
        proof["portable"]["checks"], r"(?:ENTD|GLB)-[0-9]{2}")
    if len(rules) != 23 or any(rule["status"] == "FAIL" for rule in rules):
        raise ReleaseError("incomplete native generator rule results")
    native = {"schema": 1, "kind": "recorded-asset-source-and-portable-check", "status": "pass",
              "scope": "Headless Blender and portable checks on a server-staged authored asset",
              "asset": _reference(check), "checker_sha256": require_digest(initial["checker_sha256"]),
              "staged_digest": require_digest(initial["staged_digest"]),
              "source_sha256": require_digest(proof["source"]["sha256"]),
              "portable_sha256": require_digest(proof["portable"]["sha256"]), "rules": rules}
    current = catalog[f'{HERO}/{check["revision"]}']
    if (not current["current_in_demonstration"] or current["source_sha256"] != native["source_sha256"]
            or current["descriptor_sha256"] != native["portable_sha256"]):
        raise ReleaseError("native generator proof differs from the lifecycle rollback identity")
    native_name = f'native-generator-r{check["revision"]}.json' if retained is not None else "native-generator.json"
    _write(artifacts / native_name, native)
    current["native_record"] = {
        "file": f"data/asset-evidence/{native_name}",
        "sha256": digest_file(artifacts / native_name),
        "checker_sha256": native["checker_sha256"],
    }
    prefix = f"revisions/{HERO}/{_positive(corrected['revision'])}/"
    for ref in corrected_files:
        name = ref["file"]
        if not name.startswith(prefix) or "/" in name.removeprefix(prefix):
            raise ReleaseError("historical file lies outside its exact revision")
        _exact_copy(lifecycle.parent / name, output / name, ref["sha256"])
    _copy_revision_brief(lifecycle.parent, output, corrected["descriptor"]["file"])
    history = {"id": HERO, "revision": corrected["revision"], "descriptor": corrected["descriptor"],
               "thumbnail": corrected["thumbnail"], "lods": [{key: lod[key] for key in ("n", "file", "sha256", "tris")}
                                                             for lod in corrected["lods"]]}
    prior_history = _retain_generator_history(retained, output, catalog) if retained is not None else []
    _write(output / "recorded-catalog.json", {"schema": 1, "revisions": catalog, "historical": [*prior_history, history]})
    if scan_candidate(output)["status"] != "pass":
        raise ReleaseError("selected public workflow files failed privacy screening")


def _copy_revision_brief(source: Path, output: Path, descriptor_file: str) -> None:
    path = Path(*safe_path(descriptor_file))
    brief = _read(output / path)["brief"]
    if brief["file"] != "brief.md":
        raise ReleaseError("unexpected generator brief path")
    brief_path = path.with_name(brief["file"])
    _exact_copy(source / brief_path, output / brief_path, brief["sha256"])


def _retain_generator_history(retained: Path, output: Path, catalog: dict) -> list:
    old = _read(retained / "recorded-catalog.json")
    if old.get("schema") != 1:
        raise ReleaseError("unknown retained asset evidence schema")
    for row in old["historical"]:
        revision = _positive(row["revision"])
        key = f"{HERO}/{revision}"
        if row["id"] != HERO or key in catalog:
            raise ReleaseError("retained generator revision collides with the current recording")
        record = old["revisions"][key]
        if row["descriptor"]["sha256"] != record["descriptor_sha256"]:
            raise ReleaseError("retained generator descriptor differs from its recorded identity")
        for ref in [row["descriptor"], row["thumbnail"], *row["lods"]]:
            path = safe_path(ref["file"])
            if len(path) != 4 or list(path[:3]) != ["revisions", HERO, str(revision)]:
                raise ReleaseError("retained file lies outside its exact revision")
            name = "/".join(path)
            _exact_copy(retained / name, output / name, ref["sha256"])
        _copy_revision_brief(retained, output, row["descriptor"]["file"])
        if native := record.get("native_record"):
            if not _ARTIFACT.fullmatch(native["file"]):
                raise ReleaseError("unexpected retained native asset evidence path")
            path = Path("artifacts") / Path(native["file"]).name
            if (output / path).is_file():
                raise ReleaseError("retained native record collides with the current recording")
            _exact_copy(retained / path, output / path, native["sha256"])
        catalog[key] = record
    return old["historical"]


def _placement_uses(root: Path) -> dict:
    places = {}
    for path in sorted((root / "scene").glob("*_scene.json")):
        scene = _read(path)
        aoi = scene["aoi"]
        if not re.fullmatch(r"[a-z0-9][a-z0-9_]{1,63}", aoi) or path.name != f"{aoi}_scene.json":
            raise ReleaseError("invalid AOI scene identity")
        for asset, number in Counter(_id(row["entity"]) for row in scene["instances"]).items():
            places.setdefault(asset, []).append({"type": "scene", "id": aoi, "placement_count": number})
    return places


def _known_record(source: dict, descriptor: dict, version: int, descriptor_sha: str, assets: Path) -> tuple[dict, bool]:
    key = f'{descriptor["id"]}/{version}'
    record = source.get(key)
    if not record:
        return {}, False
    binding = (record["descriptor_sha256"] == descriptor_sha
               and record["source_sha256"] == descriptor["source_blend_sha256"])
    validation = {"status": "recorded" if binding else "historical",
                  "id": require_digest(record["validation_id"]), "checker_sha256": require_digest(record["checker_sha256"])}
    if binding and record.get("native_record"):
        native = record["native_record"]
        path = assets / "artifacts" / Path(native["file"]).name
        proof = _read(path)
        if (digest_file(path) != native["sha256"] or proof["portable_sha256"] != descriptor_sha
                or proof["source_sha256"] != descriptor["source_blend_sha256"]
                or proof["asset"]["id"] != descriptor["id"] or proof["asset"]["revision"] != version
                or proof["checker_sha256"] != native["checker_sha256"]):
            raise ReleaseError("native record no longer matches the published entity descriptor")
        validation["file"] = native["file"]
        validation["native_checker_sha256"] = native["checker_sha256"]
    return {**record, "validation": validation}, binding


def _asset_data(root: Path, site: Path, inputs: Path, catalog: dict) -> dict:
    entities = site / "data/entities"
    library = _read(entities / "library.json")
    uses = _placement_uses(root)
    rows = []
    for entry in library["entities"]:
        asset = _id(entry["id"])
        descriptor_path = entities / "/".join(safe_path(entry["entity_json"]))
        descriptor = _read(descriptor_path)
        descriptor_sha = digest_file(descriptor_path)
        if descriptor["id"] != asset or descriptor_sha != entry["content_sha256"]:
            raise ReleaseError("catalog and public descriptor disagree")
        version = _positive(entry["version"])
        if version != descriptor.get("revision", version):
            raise ReleaseError("catalog version differs from portable revision")
        usage = asset_contract.usage_domain(descriptor)
        placements = uses.get(asset, [])
        if usage == asset_contract.INSPECTION and placements:
            raise ReleaseError("inspection-only asset appears in a published AOI")
        recorded, comparable = _known_record(catalog["revisions"], descriptor, version, descriptor_sha, inputs)
        if not comparable:
            digest = sha256(canonical_bytes({
                "kind": "published-asset-v1", "id": asset, "revision": version, "descriptor_sha256": descriptor_sha,
                "source_sha256": descriptor["source_blend_sha256"],
            })).hexdigest()
        else:
            digest = recorded["digest"]
        row = {"id": asset, "title": entry["name"], "class": descriptor["class"], "revision": version,
               "digest": digest, "current": True, "status": "Published", "usage_domain": usage,
               "tags": [descriptor["class"], "textured" if descriptor["schema"] == 2 else "legacy"],
               "compatibility": {"scene": usage == asset_contract.SCENE, "descriptor_schema": descriptor["schema"]},
               "descriptor": {"file": entry["entity_json"], "sha256": descriptor_sha, "schema": descriptor["schema"]},
               "thumbnail": {"file": entry["thumbnail"], "sha256": entry["thumbnail_sha256"]},
               "lods": entry["lods"], "bbox_m": descriptor["bbox_m"], "units": "m",
               "source_refs": [{"file": f"{asset}.blend", "sha256": descriptor["source_blend_sha256"]}],
               "provenance": descriptor.get("provenance", {"kind": "legacy", "license": "MIT"}),
               "direct_uses": placements, "transitive_uses": [], "dependencies": [],
               "validation": recorded.get("validation", {"status": "portable_only" if entry["gates"]["deliverable"] == "PASS" else "unavailable"})}
        if comparable:
            row["demonstration"] = {"dependencies": recorded["demonstration_dependencies"],
                                    "direct_uses": recorded["demonstration_direct_uses"],
                                    "transitive_uses": recorded["demonstration_transitive_uses"]}
        for ref in [row["thumbnail"], *row["lods"]]:
            if digest_file(entities / "/".join(safe_path(ref["file"]))) != require_digest(ref["sha256"]):
                raise ReleaseError("public asset file differs from the canonical catalog")
        if asset in _NATIVE_SOURCE:
            artifact = f"data/asset-evidence/sources/{asset}.blend"
            _exact_copy(root / "assets/entities" / asset / f"{asset}.blend", site / artifact,
                        descriptor["source_blend_sha256"])
            row["downloads"] = {"source": artifact, "source_kind": "exact",
                                "source_sha256": descriptor["source_blend_sha256"]}
        rows.append(row)
    for prior in catalog["historical"]:
        ref = catalog["revisions"][f'{prior["id"]}/{prior["revision"]}']
        if any(row["id"] == prior["id"] and row["revision"] == prior["revision"] for row in rows):
            continue
        paths = [prior["descriptor"], prior["thumbnail"], *prior["lods"]]
        for item in paths:
            name = "/".join(safe_path(item["file"]))
            if not name.startswith(f'revisions/{HERO}/'):
                raise ReleaseError("unexpected historical asset path")
            _exact_copy(inputs / name, entities / name, item["sha256"])
        _copy_revision_brief(inputs, entities, prior["descriptor"]["file"])
        descriptor = _read(entities / prior["descriptor"]["file"])
        if descriptor["id"] != prior["id"] or descriptor["revision"] != prior["revision"]:
            raise ReleaseError("historical portable revision differs from the recorded project")
        _copy_revision_brief(inputs, entities, prior["descriptor"]["file"])
        rows.append({
            **prior, "digest": ref["digest"], "current": False, "status": "Historical demonstration",
            "title": "Portable generator", "class": descriptor["class"], "usage_domain": descriptor["usage_domain"],
            "tags": ["generator", "textured"], "compatibility": {"scene": True, "descriptor_schema": 2},
            "bbox_m": descriptor["bbox_m"], "units": "m", "provenance": descriptor["provenance"],
            "source_refs": [{"file": f"{HERO}.blend", "sha256": ref["source_sha256"]}],
            "dependencies": [], "direct_uses": [], "transitive_uses": [],
            "validation": {"status": "historical", "id": ref["validation_id"], "checker_sha256": ref["checker_sha256"]},
        })
    return {"schema": 1, "kind": "asset-revisions", "current_count": len(library["entities"]), "assets": rows}


def publish_asset_evidence(root: Path, site: Path) -> dict[str, bool]:
    """Copy the exact lazy Assets and Evidence projections after the normal catalog."""
    inputs = root / INPUT_DIRECTORY
    if not inputs.is_dir() or not (site / "data/entities/library.json").is_file():
        return {"asset_revisions": False, "asset_workflows": False}
    catalog = _read(inputs / "recorded-catalog.json")
    workflows = _read(inputs / "workflows.json")
    if catalog.get("schema") != 1 or workflows.get("schema") != 1:
        raise ReleaseError("unknown public asset evidence schema")
    paths = [*workflows["revisionHistory"], *workflows["perforceWorkflow"],
             *(record["native_record"] | {"artifact": record["native_record"]["file"],
                                          "digest": record["native_record"]["sha256"]}
               for record in catalog["revisions"].values() if record.get("native_record"))]
    for row in paths:
        name = row["artifact"]
        if not _ARTIFACT.fullmatch(name):
            raise ReleaseError("unexpected public asset evidence path")
        _exact_copy(inputs / "artifacts" / Path(name).name, site / name, row["digest"])
    revisions = _asset_data(root, site, inputs, catalog)
    _write(site / "data/entities/revisions.json", revisions)
    _write(site / "data/workflows.json", workflows)
    return {"asset_revisions": True, "asset_workflows": True}
