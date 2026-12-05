"""Run the existing source and portable gates against a C05 byte snapshot."""

import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
import zlib

from tilepipe import asset_contract, config, entities
from tilepipe.asset_stage import StageError, StagedAsset, digest_bytes, validate_staged_tree
from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.hashing import sha256_file

_PYTHON_CHECKER_FILES = (
    "asset_checks.py", "asset_contract.py", "asset_stage.py", "config.py", "entities.py", "entity_budget.py", "evidence.py",
    "glb.py", "hashing.py", "library.py", "portable_pbr.py", "validate/common.py", "validate/registry.py",
    "validate/rules_entd.py", "validate/rules_tex.py", "schema/assets/staged-tree.schema.json",
    "schema/entity.schema.json", "schema/entity/v2.schema.json", "schema/profile.schema.json",
)
_BLENDER_CHECKER_FILES = ("scripts/validate_blend.py", "tilepipe_tools/__init__.py",
                         "tilepipe_tools/pipeline.py", "tilepipe_tools/rules.py")
_CHECKER_MODULE_ROOT = Path(__file__).resolve().parent


def _python_checks() -> dict[str, str]:
    return {name: sha256_file(_CHECKER_MODULE_ROOT / name) for name in _PYTHON_CHECKER_FILES}


_LOADED_PYTHON_CHECKS = _python_checks()


def _validate_thumbnail(data: bytes) -> None:
    """Validate the exported 256px Workbench PNG and all of its scanlines."""
    error = "Invalid thumbnail PNG"
    if data[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" or len(data) < 33:
        raise StageError(error)
    width, height, depth, colour, compression, filtering, interlace = struct.unpack_from(">IIBBBBB", data, 16)
    if (width, height, depth, compression, filtering, interlace) != (256, 256, 8, 0, 0, 0) or colour not in (2, 6):
        raise StageError(error)
    cursor = 8
    compressed = bytearray()
    image_ended = False
    while cursor + 12 <= len(data):
        length, kind = struct.unpack_from(">I4s", data, cursor)
        end = cursor + 8 + length
        if end + 4 > len(data) or zlib.crc32(data[cursor + 4:end]) != struct.unpack_from(">I", data, end)[0]:
            raise StageError(error)
        if kind == b"IDAT":
            compressed.extend(data[cursor + 8:end])
        elif kind == b"IEND":
            image_ended = length == 0 and end + 4 == len(data)
            break
        elif kind == b"IHDR" and cursor != 8:
            raise StageError(error)
        cursor = end + 4
    stride = width * (4 if colour == 6 else 3) + 1
    expected = stride * height
    decoder = zlib.decompressobj()
    try:
        scanlines = decoder.decompress(compressed, expected + 1)
    except zlib.error as exc:
        raise StageError(error) from exc
    if (not image_ended or len(scanlines) != expected or not decoder.eof or decoder.unused_data
            or any(value > 4 for value in scanlines[::stride])):
        raise StageError(error)


class AssetGate:
    """Trusted installation and checker configuration, independent of the candidate."""

    def __init__(self, tool_root: Path, blender: Path, *, timeout: float = 120):
        self.tool_root = tool_root.resolve()
        self.blender = blender.resolve()
        self.timeout = timeout
        self.profiles = config.load_profiles(self.tool_root)
        self.lods = config.load_entity_lods(self.tool_root)
        self.max_texture_dim = min(profile["budget"]["max_texture_dim"] for profile in self.profiles.values())

    def checker_identity(self) -> str:
        from tilepipe.validate.rules_tex import GLTF_TOOL

        if self.profiles != config.load_profiles(self.tool_root) or self.lods != config.load_entity_lods(self.tool_root):
            raise RuntimeError("Asset checker policy changed since load")
        node = shutil.which("node")
        if node is None:
            raise FileNotFoundError("Node is unavailable")
        python_checks = _python_checks()
        if python_checks != _LOADED_PYTHON_CHECKS:
            raise RuntimeError("Loaded asset checker code changed on disk")
        gltf_module = GLTF_TOOL.parents[1] / "node_modules/gltf-validator"
        payload = {
            "kind": "asset-checker-v1",
            "timeout_seconds": self.timeout,
            "python_checks": python_checks,
            "blender_checks": {name: sha256_file(self.tool_root / "blender" / name) for name in _BLENDER_CHECKER_FILES},
            "profiles": {path.name: sha256_file(path) for path in sorted((self.tool_root / "profiles").glob("*.toml"))},
            "entity_lods": sha256_file(self.tool_root / "entity_lods.toml"),
            "gltf_checker": sha256_file(GLTF_TOOL),
            "gltf_package": {name: sha256_file(gltf_module / name)
                             for name in ("package.json", "index.js", "module.mjs", "gltf_validator.dart.js")},
            "executables": {"blender": sha256_file(self.blender), "node": sha256_file(Path(node)),
                            "python": sha256_file(Path(sys.executable))},
        }
        return digest_bytes(canonical_bytes(payload))

    def _source_checks(self, scratch: Path, blend: Path, asset_id: str) -> list[dict]:
        from tilepipe.validate.registry import CATALOG

        output = scratch / "source-checks.json"
        private_env = {**os.environ, **{
            f"BLENDER_USER_{part}": str(scratch / "blender-user" / part.lower())
            for part in ("CONFIG", "SCRIPTS", "DATAFILES", "EXTENSIONS")
        }}
        command = [str(self.blender), "--background", "--factory-startup", "--disable-autoexec", "--offline-mode",
                   "--python-exit-code", "1", "--python", str(self.tool_root / "blender/scripts/validate_blend.py"),
                   "--", "--blend", str(blend), "--profiles", str(scratch / "profiles"), "--out", str(output)]
        process = subprocess.run(command, cwd=scratch, env=private_env, capture_output=True, timeout=self.timeout)
        if not output.is_file():
            raise RuntimeError("Blender source gate did not produce results")
        records = parse_json(output.read_bytes())
        expected = {row[0] for row in CATALOG if row[0].startswith("ENT-")}
        if (len(records) != len(expected) or {row["rule"] for row in records} != expected
                or any(row["scope"] != f"entity:{asset_id}" for row in records)):
            raise StageError("source file must contain exactly the declared entity and its complete rule results")
        if bool(process.returncode) != any(row["status"] == "FAIL" for row in records):
            raise RuntimeError("Blender source gate exit did not agree with rule results")
        return records

    def _portable_checks(self, scratch: Path, asset_id: str) -> list[dict]:
        from tilepipe.validate import common, rules_entd, rules_tex  # noqa: F401 - register checks
        from tilepipe.validate.registry import RULES, Context

        ctx = Context(root=scratch, aoi="", profiles=self.profiles, entity_lods=self.lods)
        records = [RULES[rule].check(ctx, f"entity:{asset_id}").to_dict() for rule in entities.ENTD]
        paths = sorted(common.entity_dir(ctx, asset_id).glob("*.glb"))
        counts = rules_tex.run_validator(paths)
        if counts.keys() != {path.name for path in paths}:
            raise RuntimeError("Khronos checker did not report every portable LOD")
        records.append(common.violations(
            "GLB-01", f"entity:{asset_id}", [name for name, c in counts.items() if c["errors"] or c["warnings"]],
            "GLBs", "Correct the export and run the gate again.",
        ).to_dict())
        return records

    def __call__(self, asset: StagedAsset) -> dict:
        with TemporaryDirectory(prefix="tilepipe-asset-check-") as temp:
            scratch = Path(temp)
            try:
                return self._verify(scratch, asset)
            except (config.UsageError, config.RuleFailure, ValueError, KeyError, IndexError) as exc:
                # Upstream diagnostics may contain temporary paths.
                return {"status": "FAIL", "detail": str(exc).replace(str(scratch), ".")}

    def _verify(self, scratch: Path, asset: StagedAsset) -> dict:
        asset_id = asset.id
        source_name = f"{asset_id}.blend"
        descriptor_name = "export/entity.json"
        thumbnail_name = f"{asset_id}_thumb.png"
        descriptor = parse_json(asset.files[descriptor_name])
        if descriptor["id"] != asset_id or descriptor["class"] != asset_id.split("_")[1]:
            raise StageError("descriptor differs from the staged asset ID or class")
        if descriptor["source_blend_sha256"] != digest_bytes(asset.files[source_name]):
            raise StageError("source blend digest differs from the portable descriptor")
        expected = {source_name, descriptor_name, f"export/{thumbnail_name}"}
        lods = descriptor["lods"]
        if [(lod["n"], lod["file"]) for lod in lods] != [(n, f"{asset_id}_LOD{n}.glb") for n in range(3)]:
            raise StageError("portable LOD names and order must match the staged asset")
        expected.update(f"export/{lod['file']}" for lod in lods)
        if descriptor["schema"] == 2:
            expected.update({"asset.json", "brief.md", "export/brief.md"})
            settings = parse_json(asset.files["asset.json"])
            expected_settings = {key: descriptor[key] for key in ("revision", "usage_domain", "provenance")}
            if settings != expected_settings or settings["revision"] != asset.record["revision"]:
                raise StageError("source metadata, staged revision, and portable descriptor differ")
            if settings["provenance"]["license"] != asset.record["license"]:
                raise StageError("license differs from source provenance")
            if asset.files["brief.md"] != asset.files["export/brief.md"]:
                raise StageError("portable brief differs from source brief")
        elif type(descriptor["schema"]) is not int or descriptor["schema"] != 1:
            raise StageError("unsupported asset descriptor version")
        if asset.files.keys() != expected:
            raise StageError("source and portable inventory differs from the descriptor")
        thumbnail = asset.files[f"export/{thumbnail_name}"]
        _validate_thumbnail(thumbnail)

        source = scratch / "assets" / "entities" / asset_id
        for name, data in asset.files.items():
            output = source / name
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_bytes(data)
        shutil.copytree(self.tool_root / "profiles", scratch / "profiles")
        shutil.copyfile(self.tool_root / "entity_lods.toml", scratch / "entity_lods.toml")

        raw_portable = {key: value for key, value in descriptor.items() if key != "blender_version"}
        if raw_portable["schema"] == 2:
            asset_contract.validate_descriptor(raw_portable, self.lods, max_texture_dim=self.max_texture_dim)
        dist = scratch / "dist" / "entities" / asset_id
        portable = entities.complete(source / "export", dist, entity_lods=self.lods,
                                     max_texture_dim=self.max_texture_dim)
        for old, actual in zip(raw_portable["lods"], portable["lods"]):
            if any(old[key] != actual[key] for key in ("tris", "vertices", "bytes", "sha256") if key in old):
                raise StageError("portable LOD differs from declared metadata")

        lower, upper = (portable["bbox_m"][key] for key in ("min", "max"))
        dims = [hi - lo for lo, hi in zip(lower, upper)]
        domain = asset_contract.usage_domain(portable)
        if domain == asset_contract.SCENE and (
            min(dims) <= 0 or not 0.30 <= max(dims) <= 30.0
            or portable["display"]["table_size_m"] != self.lods["token_table_size_m"]
        ):
            raise StageError("scene asset must meet the scene size and token scale limits")
        source_checks = self._source_checks(scratch, source / source_name, asset_id)
        export_checks = self._portable_checks(scratch, asset_id)
        failure = any(row["status"] == "FAIL" for row in [*source_checks, *export_checks])
        return {
            "status": "FAIL" if failure else "PASS",
            "source": {"file": source_name, "sha256": digest_bytes(asset.files[source_name]), "checks": source_checks},
            "portable": {"descriptor": portable, "sha256": digest_bytes((dist / "entity.json").read_bytes()),
                         "checks": export_checks},
            "thumbnail": {"file": thumbnail_name, "sha256": digest_bytes(thumbnail)},
            "usage_domain": domain,
        }


def validate_candidate(root: Path, gate: AssetGate) -> tuple[dict, list[StagedAsset]]:
    """Require both native and portable checks and enforce scene usage across the closure."""
    try:
        checker = gate.checker_identity()
    except (OSError, RuntimeError):
        return {"schema": 1, "status": "FAIL", "staged_digest": None, "candidate": None, "checks": [],
                "failure": {"code": "checker_unavailable"}}, []
    result, assets = validate_staged_tree(root, gate)
    try:
        current = gate.checker_identity()
    except (OSError, RuntimeError):
        current = None
    if checker != current:
        result["status"] = "FAIL"
        result["failure"] = {"code": "checker_changed"}
        return result, []
    result["checker_sha256"] = checker
    if result["status"] == "PASS":
        domains = {check["id"]: check["result"]["usage_domain"] for check in result["checks"]}
        for asset in assets:
            if domains[asset.id] != asset_contract.SCENE:
                continue
            for ref in asset.record["dependencies"]:
                if domains[ref["id"]] != asset_contract.SCENE:
                    result["status"] = "FAIL"
                    result["failure"] = {"code": "inspection_dependency_in_scene", "asset": asset.id,
                                         "dependency": ref["id"]}
                    return result, []
    return result, assets


def validation_digest(result: dict) -> str:
    return digest_bytes(canonical_bytes({"kind": "asset-verdict-v1", "result": result}))
