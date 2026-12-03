"""Transactional asset revisions, active dependency compatibility, and operation history."""

from collections import defaultdict
from contextlib import closing, contextmanager
from pathlib import Path
import sqlite3
from types import MappingProxyType

from tilepipe.asset_checks import validate_candidate, validation_digest
from tilepipe.asset_stage import StagedAsset, digest_bytes, revision_digest
from tilepipe.evidence import canonical_bytes, parse_json

_SCHEMA = """
CREATE TABLE IF NOT EXISTS revisions (
    id TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL,
    metadata BLOB NOT NULL, files BLOB NOT NULL, proof BLOB NOT NULL,
    PRIMARY KEY (id, revision)
);
CREATE TABLE IF NOT EXISTS blobs (digest TEXT PRIMARY KEY, bytes BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS current (id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS deprecated (id TEXT NOT NULL, revision INTEGER NOT NULL, replacement TEXT,
                                       PRIMARY KEY (id, revision));
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, result BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS validation_proofs (
    sequence INTEGER PRIMARY KEY, id TEXT NOT NULL, revision INTEGER NOT NULL,
    checker_sha256 TEXT NOT NULL, status TEXT NOT NULL, proof BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS validation_checker ON validation_proofs (checker_sha256, sequence);
"""


def _output(action: str, asset: str | None, status: str, **details) -> dict:
    return {"schema": 1, "action": action, "id": asset, "status": status, **details}


class AssetStore:
    def __init__(self, path: Path, gate):
        self.path = path
        self.gate = gate
        with closing(self._connect()) as db:
            db.executescript(_SCHEMA)

    def _connect(self):
        db = sqlite3.connect(self.path, isolation_level=None, timeout=30)
        db.row_factory = sqlite3.Row
        return db

    @contextmanager
    def _transaction(self, *, write=False):
        with closing(self._connect()) as db:
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            with db:
                yield db

    @staticmethod
    def _event(db, result):
        event = db.execute("INSERT INTO events(result) VALUES (?)", (canonical_bytes(result),)).lastrowid
        return {**result, "event": event}

    @staticmethod
    def _current(db):
        return {row["id"]: row["revision"] for row in db.execute("SELECT * FROM current ORDER BY id")}

    @staticmethod
    def _revisions(db):
        return {(row["id"], row["revision"]): row for row in db.execute("SELECT * FROM revisions ORDER BY id, revision")}

    @staticmethod
    def _deprecated(db):
        return {(row["id"], row["revision"]): row["replacement"] for row in db.execute("SELECT * FROM deprecated")}

    @staticmethod
    def _ref(row):
        return {key: row[key] for key in ("id", "revision", "digest")}

    def _checker(self):
        try:
            return self.gate.checker_identity()
        except (OSError, RuntimeError):
            return None

    @staticmethod
    def _proofs(db, checker):
        latest = {}
        for row in db.execute("SELECT * FROM validation_proofs WHERE checker_sha256=? ORDER BY sequence", (checker,)):
            key = (row["id"], row["revision"])
            if row["status"] == "PASS":
                latest[key] = parse_json(row["proof"])
            else:
                latest.pop(key, None)
        return latest

    @staticmethod
    def _record_proof(db, asset, checker, status, proof):
        db.execute("INSERT INTO validation_proofs(id, revision, checker_sha256, status, proof) VALUES (?, ?, ?, ?, ?)",
                   (asset["id"], asset["revision"], checker, status, canonical_bytes(proof)))

    def register(self, staged: Path) -> dict:
        verdict, assets = validate_candidate(staged, self.gate)
        candidate = verdict["candidate"]
        asset_id = candidate["id"] if candidate else None
        with self._transaction(write=True) as db:
            checker = verdict.get("checker_sha256")
            current_checker = self._checker()
            existing = self._revisions(db)
            if verdict["status"] != "PASS":
                row = existing.get((asset_id, candidate["revision"])) if candidate else None
                failure = verdict.get("failure", {}).get("code")
                if (row and row["digest"] == candidate["digest"] and checker and checker == current_checker
                        and failure in {"asset_gate_failure", "inspection_dependency_in_scene"}):
                    self._record_proof(db, candidate, checker, "FAIL", verdict)
                return self._event(db, _output("register", asset_id, "FAIL", reason="validation_rejected", validation=verdict))
            if not checker or checker != current_checker:
                return self._event(db, _output("register", asset_id, "FAIL", reason="stale_validation"))
            for asset in assets:
                row = existing.get((asset.id, asset.record["revision"]))
                if row and row["digest"] != asset.digest:
                    return self._event(db, _output("register", asset_id, "FAIL", reason="immutable_revision_conflict",
                                                   conflict={"stored": self._ref(row), "proposed_digest": asset.digest}))
            proof = validation_digest(verdict)
            for asset, check in zip(assets, verdict["checks"]):
                files = {name: digest_bytes(data) for name, data in asset.files.items()}
                for name, data in asset.files.items():
                    db.execute("INSERT OR IGNORE INTO blobs VALUES (?, ?)", (files[name], data))
                entry = {"id": proof, "result": check["result"], "checker_sha256": checker}
                db.execute("INSERT OR IGNORE INTO revisions VALUES (?, ?, ?, ?, ?, ?)",
                           (asset.id, asset.record["revision"], asset.digest, canonical_bytes(asset.record),
                            canonical_bytes(files), canonical_bytes(entry)))
                self._record_proof(db, asset.record, checker, "PASS", entry)
            return self._event(db, _output("register", asset_id, "PASS", revision=candidate, proof=proof,
                                           checker_sha256=checker, staged_digest=verdict["staged_digest"]))

    @staticmethod
    def _status(active, rows, deprecated, proofs):
        statuses = {}

        def assess(asset):
            if asset in statuses:
                return statuses[asset]
            key = (asset, active[asset])
            row = rows[key]
            if key in deprecated:
                statuses[asset] = "deprecated"
                return statuses[asset]
            statuses[asset] = "broken"  # Fail closed if an invalid active cycle is encountered.
            if key not in proofs:
                return statuses[asset]
            for ref in parse_json(row["metadata"])["dependencies"]:
                dep = ref["id"]
                if (active.get(dep) != ref["revision"] or rows[dep, active[dep]]["digest"] != ref["digest"]
                        or assess(dep) != "active"):
                    return statuses[asset]
            statuses[asset] = "active"
            return statuses[asset]

        for asset in active:
            assess(asset)
        return statuses

    @staticmethod
    def _verified_bytes(db, row):
        files = parse_json(row["files"])
        asset = parse_json(row["metadata"])
        if revision_digest(asset, files) != row["digest"]:
            return False
        for digest in files.values():
            blob = db.execute("SELECT bytes FROM blobs WHERE digest=?", (digest,)).fetchone()
            if not blob or digest_bytes(blob["bytes"]) != digest:
                return False
        return True

    def _availability(self, db, rows, deprecated, row, checked):
        key = (row["id"], row["revision"])
        if key in checked:
            return True
        if key in deprecated or not self._verified_bytes(db, row):
            return False
        checked.add(key)
        for ref in parse_json(row["metadata"])["dependencies"]:
            if not self._availability(db, rows, deprecated, rows[ref["id"], ref["revision"]], checked):
                return False
        return True

    def _select(self, action, asset, revision, expected, schemas, usage_domain):
        with self._transaction(write=True) as db:
            active, rows, deprecated = self._current(db), self._revisions(db), self._deprecated(db)
            previous = active.get(asset)

            def reject(reason):
                return self._event(db, _output(action, asset, "FAIL", reason=reason, current=previous,
                                               expected_current=expected, requested_revision=revision))

            if previous != expected:
                return reject("current_conflict")
            if previous is not None and revision == previous:
                return reject("already_current")
            if action == "promote" and previous is not None and revision < previous:
                return reject("use_rollback_for_prior_revision")
            if action == "rollback":
                if previous is None or revision >= previous:
                    return reject("rollback_must_select_prior_revision")
                if revision not in self._promoted(db, asset):
                    return reject("rollback_target_was_never_promoted")
            key = (asset, revision)
            if key not in rows:
                return reject("unknown_revision")
            if key in deprecated:
                return reject("deprecated_revision")

            row = rows[key]
            checker = self._checker()
            proofs = self._proofs(db, checker)
            if key not in proofs:
                return reject("stale_validation")
            proof = proofs[key]["result"]
            if proof["portable"]["descriptor"]["schema"] not in schemas or proof["usage_domain"] != usage_domain:
                return reject("incompatible_consumer")
            before = self._status(active, rows, deprecated, proofs)
            updated = {**active, asset: revision}
            after = self._status(updated, rows, deprecated, proofs)
            if after[asset] != "active" or not self._availability(db, rows, deprecated, row, set()):
                return reject("broken_revision")
            if self._checker() != checker:
                return reject("stale_validation")
            db.execute("INSERT INTO current VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision",
                       (asset, revision))
            changes = self._impact(before, after, updated, rows, proofs)
            return self._event(db, _output(action, asset, "PASS", previous=previous, revision=self._ref(row),
                                           checker_sha256=checker, proof=proofs[key]["id"],
                                           compatibility={"descriptor_schemas": sorted(schemas), "usage_domain": usage_domain},
                                           impact=changes))

    @staticmethod
    def _impact(before, after, active, rows, proofs):
        changes = []
        for asset in sorted(before.keys() & after.keys()):
            if before[asset] == after[asset]:
                continue
            key = (asset, active[asset])
            row = rows[key]
            proof = proofs.get(key) or parse_json(row["proof"])
            changes.append({"revision": AssetStore._ref(row), "before": before[asset], "after": after[asset],
                            "export_sha256": proof["result"]["portable"]["sha256"],
                            "validation_id": proof["id"]})
        return changes

    @staticmethod
    def _promoted(db, asset):
        return {
            event["revision"]["revision"] for row in db.execute("SELECT result FROM events")
            if (event := parse_json(row["result"]))["action"] in ("promote", "rollback")
            and event["id"] == asset and event["status"] == "PASS"
        }

    def promote(self, asset: str, revision: int, expected: int | None, *, schemas=(1, 2), usage_domain="scene") -> dict:
        return self._select("promote", asset, revision, expected, schemas, usage_domain)

    def rollback(self, asset: str, revision: int, expected: int, *, schemas=(1, 2), usage_domain="scene") -> dict:
        return self._select("rollback", asset, revision, expected, schemas, usage_domain)

    def deprecate(self, asset: str, revision: int, expected: int | None, replacement: str | None = None) -> dict:
        with self._transaction(write=True) as db:
            active, rows, deprecated = self._current(db), self._revisions(db), self._deprecated(db)
            key = (asset, revision)
            reason = None
            if active.get(asset) != expected:
                reason = "current_conflict"
            elif key not in rows:
                reason = "unknown_revision"
            elif key in deprecated:
                reason = "deprecated_revision"
            proofs = self._proofs(db, self._checker())
            before = self._status(active, rows, deprecated, proofs)
            if replacement is not None and reason is None:
                if replacement == asset or before.get(replacement) != "active":
                    reason = "invalid_replacement"
                else:
                    source = parse_json(rows[key]["proof"])["result"]
                    target = proofs[replacement, active[replacement]]["result"]
                    if (source["usage_domain"], source["portable"]["descriptor"]["class"]) != (
                            target["usage_domain"], target["portable"]["descriptor"]["class"]):
                        reason = "incompatible_replacement"
            if reason:
                return self._event(db, _output("deprecate", asset, "FAIL", reason=reason))
            db.execute("INSERT INTO deprecated VALUES (?, ?, ?)", (asset, revision, replacement))
            after = self._status(active, rows, {**deprecated, key: replacement}, proofs)
            return self._event(db, _output("deprecate", asset, "PASS", revision=self._ref(rows[key]), replacement=replacement,
                                           impact=self._impact(before, after, active, rows, proofs)))

    @staticmethod
    def _used_by(rows, active):
        reverse = defaultdict(set)
        for asset, revision in active.items():
            for ref in parse_json(rows[asset, revision]["metadata"])["dependencies"]:
                reverse[ref["id"]].add(asset)
        return reverse

    @staticmethod
    def _uses(asset, reverse, scene_uses):
        immediate = reverse.get(asset, set())
        reached = {asset}
        pending = list(immediate)
        while pending:
            parent = pending.pop()
            if parent not in reached:
                reached.add(parent)
                pending.extend(reverse.get(parent, ()))
        direct = [{"type": "asset", "id": identifier} for identifier in sorted(immediate - {asset})]
        direct += [{"type": "scene", "id": identifier} for identifier in sorted(scene_uses.get(asset, ()))]
        transitive = [{"type": "asset", "id": identifier} for identifier in sorted(reached - immediate - {asset})]
        linked_scenes = {scene for identifier in reached - {asset} for scene in scene_uses.get(identifier, ())}
        transitive += [{"type": "scene", "id": identifier} for identifier in sorted(linked_scenes - set(scene_uses.get(asset, ())))]
        return {"direct_uses": direct, "transitive_uses": transitive}

    def where_used(self, asset: str, scene_uses=None) -> dict:
        with self._transaction() as db:
            active, rows = self._current(db), self._revisions(db)
            if not any(identifier == asset for identifier, _revision in rows):
                return _output("where-used", asset, "FAIL", reason="unknown_asset")
            return _output("where-used", asset, "PASS", **self._uses(asset, self._used_by(rows, active), scene_uses or {}))

    def events(self) -> list[dict]:
        with self._transaction() as db:
            return [{**parse_json(row["result"]), "event": row["id"]} for row in db.execute("SELECT * FROM events ORDER BY id")]

    def catalog(self, scene_uses=None) -> dict:
        """Project read-only metadata with stable revision refs and relative immutable URLs."""
        with self._transaction() as db:
            active, rows, deprecated = self._current(db), self._revisions(db), self._deprecated(db)
            graph = self._used_by(rows, active)
            proofs = self._proofs(db, self._checker())
            statuses = self._status(active, rows, deprecated, proofs)
            entries = []
            for key, row in rows.items():
                asset_id, revision = key
                current = active.get(asset_id) == revision
                proof = proofs.get(key) or parse_json(row["proof"])
                checks = proof["result"]
                portable = checks["portable"]["descriptor"]
                metadata = parse_json(row["metadata"])
                base = f"revisions/{asset_id}/{revision}"
                thumbnail = checks["thumbnail"]
                status = "deprecated" if key in deprecated else statuses[asset_id] if current else "registered"
                bounds = portable["bbox_m"]
                entries.append({
                    **metadata, "digest": row["digest"], "current": current, "status": status,
                    "class": portable["class"], "usage_domain": checks["usage_domain"],
                    "compatibility": {"descriptor_schema": portable["schema"], "scene": checks["usage_domain"] == "scene"},
                    "descriptor": {"file": f"{base}/entity.json", "sha256": checks["portable"]["sha256"],
                                   "schema": portable["schema"]},
                    "thumbnail": {"file": f"{base}/{thumbnail['file']}", "sha256": thumbnail["sha256"]},
                    "lods": [{**lod, "file": f"{base}/{lod['file']}"} for lod in portable["lods"]],
                    "bbox_m": bounds, "units": "m", "replacement": deprecated.get(key),
                    "source_refs": [{"file": checks["source"]["file"], "sha256": checks["source"]["sha256"]}],
                    "provenance": portable.get("provenance", {"kind": "legacy", "license": metadata["license"]}),
                    "validation": {"id": proof["id"], "status": "PASS" if key in proofs and status != "broken" else "stale",
                                   "checker_sha256": proof.get("checker_sha256")},
                    **self._uses(asset_id, graph if current else {}, scene_uses or {} if current else {}),
                })
            return {"schema": 1, "kind": "asset-revisions", "assets": entries}

    def revision_bytes(self, asset: str, revision: int) -> StagedAsset:
        """Retrieve independently rehashed immutable source and portable bytes."""
        with self._transaction() as db:
            row = db.execute("SELECT * FROM revisions WHERE id=? AND revision=?", (asset, revision)).fetchone()
            if row is None or not self._verified_bytes(db, row):
                raise ValueError("unknown or damaged asset revision")
            files = {name: db.execute("SELECT bytes FROM blobs WHERE digest=?", (digest,)).fetchone()["bytes"]
                     for name, digest in parse_json(row["files"]).items()}
            return StagedAsset(parse_json(row["metadata"]), row["digest"], MappingProxyType(files))
