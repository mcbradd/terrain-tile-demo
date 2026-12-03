"""Measure five isolated cold and warm iterations of the normal terrain build."""

import argparse
from datetime import datetime, timezone
import hashlib
from importlib.metadata import version
import json
import math
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import statistics
import subprocess
import sys
import sysconfig
import tarfile
from tempfile import TemporaryDirectory
import time
import tomllib

REPO = Path(__file__).resolve().parents[2]
SOURCE_PATHS = (
    "aois.toml", "assets/entities", "biomes.toml", "blender/offline", "data/source",
    "entity_lods.toml", "look", "package-lock.json", "package.json", "profiles",
    "pyproject.toml", "scene", "src", "tests", "tools/validate_gltf.mjs", "uv.lock", "viewer/src/shaders",
)
PAIRS = 5
GENERATED_EXCLUSIONS = {"outputs.sha256", "validation.json"}


def sha256(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def inventory(root, exclude=()):
    return {file.relative_to(root).as_posix(): sha256(file)
            for file in sorted(root.rglob("*")) if file.is_file() and file.name not in exclude}


def write_json(path, contents):
    path.write_text(json.dumps(contents, indent=2, sort_keys=True, allow_nan=False) + "\n",
                    encoding="utf-8", newline="\n")


def measure(values):
    if len(values) < 2 or any(not math.isfinite(value) for value in values):
        raise ValueError("A timing comparison requires at least two finite samples")
    return {"samples": len(values), "min": min(values), "max": max(values),
            "mean": statistics.mean(values), "median": statistics.median(values),
            "sample_variance_s2": statistics.variance(values), "sample_stddev_s": statistics.stdev(values)}


def verify_outputs(directory):
    """Check every durable byte independently of the build's checksum writer."""
    ledger = directory / "outputs.sha256"
    expected = {}
    for line in ledger.read_text(encoding="ascii").splitlines():
        digest, separator, name = line.partition("  ")
        path = PurePosixPath(name)
        if (not separator or not re.fullmatch(r"[a-f0-9]{64}", digest) or not name or path.is_absolute()
                or any(part in ("", ".", "..") for part in name.split("/")) or "\\" in name
                or name in expected):
            raise ValueError(f"Malformed output checksum ledger: {line}")
        expected[name] = digest
    actual = inventory(directory, GENERATED_EXCLUSIONS)
    if not actual or expected != actual:
        errors = sorted(name for name in expected.keys() | actual.keys() if expected.get(name) != actual.get(name))
        raise ValueError(f"Output inventory differs from the build ledger: {errors}")
    return sha256(ledger), actual


def stage_source(repository, ref, scratch):
    git = ["git", "-C", str(repository)]
    source_sha = subprocess.check_output([*git, "rev-parse", "--verify", f"{ref}^{{commit}}"], text=True).strip()
    archive = scratch / "source.tar"
    subprocess.run([*git, "archive", "--format=tar", "-o", str(archive), source_sha, *SOURCE_PATHS], check=True)
    root = scratch / "inputs"
    root.mkdir()
    with tarfile.open(archive) as file:
        file.extractall(root, filter="data")
    return source_sha, root


def setup_toolchain(root, installed_root):
    dependencies = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))["project"]["dependencies"]
    installed = {}
    for requirement in dependencies:
        name, pin = requirement.split("==", 1)
        actual = version(name)
        if pin != actual:
            raise ValueError(f"{name} uses {actual}, expected pinned {pin}")
        installed[name] = actual

    lock = json.loads((root / "package-lock.json").read_bytes())
    name = "gltf-validator"
    package = installed_root / "node_modules" / name
    installed_validator = json.loads((package / "package.json").read_bytes())["version"]
    if installed_validator != lock["packages"][f"node_modules/{name}"]["version"]:
        raise ValueError("Installed glTF validator does not match the pinned Node lock")
    shutil.copytree(package, root / "node_modules" / name)
    location = subprocess.check_output([
        sys.executable, "-c",
        "from pathlib import Path; import tilepipe; print(Path(tilepipe.__file__).resolve().relative_to(Path.cwd()).as_posix())",
    ], cwd=root, env={**os.environ, "PYTHONPATH": str(root / "src"), "PYTHONDONTWRITEBYTECODE": "1"}, text=True).strip()
    if location != "src/tilepipe/__init__.py":
        raise RuntimeError("The measured runtime did not resolve the staged Python source")
    return {
        "python": platform.python_version(),
        "python_packages": installed,
        "node": subprocess.check_output(["node", "--version"], text=True).strip(),
        "gltf_validator": installed_validator,
        "gltf_validator_files": inventory(root / "node_modules" / name),
        "uv_lock_sha256": sha256(root / "uv.lock"),
        "package_lock_sha256": sha256(root / "package-lock.json"),
        "tilepipe_package": location,
    }


def invoke(workspace, output, label, *args, expected_exit=0):
    launcher = Path(sysconfig.get_path("scripts")) / ("tilepipe.exe" if os.name == "nt" else "tilepipe")
    environment = {name: value for name, value in os.environ.items()
                   if name not in {"PYTHONPATH", "TILEPIPE_OFFLINE"}}
    environment["PYTHONPATH"] = str(workspace / "src")
    environment["PYTHONDONTWRITEBYTECODE"] = "1"
    if args[0] != "validate":
        environment["TILEPIPE_OFFLINE"] = "1"
    output.mkdir(parents=True, exist_ok=True)
    log = output / f"{label}.log"
    with log.open("wb") as stream:
        started = time.perf_counter()
        process = subprocess.run([str(launcher), *args], cwd=workspace, env=environment,
                                 stdout=stream, stderr=subprocess.STDOUT, timeout=300)
        elapsed = time.perf_counter() - started
    result = {"command": ["tilepipe", *args], "wall_seconds": elapsed, "exit_code": process.returncode,
              "log": log.name, "log_sha256": sha256(log)}
    write_json(output / f"{label}-command.json", result)
    if process.returncode != expected_exit:
        raise RuntimeError(f"{label} exited {process.returncode}. See {log}")
    return result


def capture(workspace, output, aoi, expected_inputs, state):
    intermediate, durable = workspace / "build" / aoi, workspace / "dist" / aoi
    has_outputs = intermediate.exists() and durable.exists()
    if (state == "cold" and (intermediate.exists() or durable.exists())) or (state == "warm" and not has_outputs):
        raise ValueError(f"Workspace does not start with the declared {state} cache state")
    build = invoke(workspace, output, "build", "build", "--aoi", aoi)
    ledger_hash, files = verify_outputs(durable)
    info = json.loads((intermediate / "build_info.json").read_bytes())
    shutil.copyfile(intermediate / "build_info.json", output / "build_info.json")
    shutil.copyfile(durable / "outputs.sha256", output / "outputs.sha256")
    validation = invoke(workspace, output, "validate", "validate", "--aoi", aoi)
    shutil.copyfile(durable / "validation.json", output / "validation.json")
    if verify_outputs(durable) != (ledger_hash, files):
        raise ValueError("Validation changed the terrain output bytes")
    if inventory(workspace / "dist/entities") != expected_inputs:
        raise ValueError("Prebuilt portable entity inputs changed during the build")
    result = {
        "start_state": state, "build": build, "validation": validation,
        "recorded_stage_seconds": info["stage_seconds"], "recorded_stage_sum_seconds": info["total_seconds"],
        "build_info_sha256": sha256(output / "build_info.json"),
        "validation_sha256": sha256(output / "validation.json"),
        "outputs_ledger_sha256": ledger_hash, "output_file_count": len(files),
    }
    write_json(output / "case.json", result)
    return result, files


def mutate_dem(workspace, aoi):
    """Raise the valid source samples in this disposable workspace by one metre."""
    import numpy as np
    import rasterio

    path = workspace / "data/source" / f"{aoi}_src.tif"
    original = sha256(path)
    with rasterio.open(path, "r+") as grid:
        height = grid.read(1)
        valid = (grid.read_masks(1) != 0) & np.isfinite(height)
        height[valid] += 1
        grid.write(height, 1)
    changed = sha256(path)
    if not valid.any() or changed == original:
        raise ValueError("The synthetic source mutation did not change valid raster samples")
    provenance = path.with_suffix(".json")
    metadata = json.loads(provenance.read_bytes())
    if metadata["crop_sha256"] != original:
        raise ValueError("Original source provenance did not match the raster")
    metadata["crop_sha256"] = changed
    write_json(provenance, metadata)
    return {"path": path.relative_to(workspace).as_posix(), "before_sha256": original, "after_sha256": changed,
            "change": "Synthetic +1 m offset to the valid raster samples", "changed_samples": int(valid.sum()),
            "provenance_sha256": sha256(provenance)}


def mutation_replay(workspace, output, aoi, entities, baseline):
    output.mkdir()
    durable = workspace / "dist" / aoi
    original_tile = json.loads((durable / "tile.json").read_bytes())
    mutation = mutate_dem(workspace, aoi)
    stale = invoke(workspace, output, "stale-validate", "validate", "--aoi", aoi, expected_exit=1)
    stale_path = durable / "validation.json"
    shutil.copyfile(stale_path, output / "stale-validation.json")
    stale_rows = json.loads(stale_path.read_bytes())["results"]
    failures = sorted({row["rule"] for row in stale_rows if row["status"] == "FAIL"
                       and not row["scope"].startswith("fixture:")})
    if "GEO-01" not in failures:
        raise ValueError("The normal validator did not reject the stale terrain against the changed source")
    preparation = invoke(workspace, output, "mutation-prep", "build", "--aoi", aoi, "--to", "prep")
    scene = invoke(workspace, output, "mutation-scene", "scene", "--aoi", aoi, "--regen")
    built, after = capture(workspace, output / "rebuild", aoi, entities, "warm")
    repeat, second = capture(workspace, output / "repeat", aoi, entities, "warm")
    if after != second or after["tile.json"] == baseline["tile.json"]:
        raise ValueError("The changed build did not produce reproducible, distinct terrain payloads")
    tile = json.loads((durable / "tile.json").read_bytes())
    grid = sha256(workspace / "build" / aoi / "h_full.npy")
    old_grid = original_tile["terrain_geometry"]["grid_sha256"]
    if (tile["source"]["crop_sha256"] != mutation["after_sha256"]
            or tile["terrain_geometry"]["grid_sha256"] != grid or grid == old_grid):
        raise ValueError("The rebuilt terrain provenance does not identify the mutated source")
    result = {**mutation, "stale_validation": stale, "stale_failure_rules": failures,
              "stale_validation_sha256": sha256(output / "stale-validation.json"),
              "prep_before_regen": preparation, "scene_regen": scene, "rebuild": built, "repeat": repeat,
              "grid_before_sha256": old_grid, "grid_after_sha256": grid,
              "published_source_sha256": tile["source"]["crop_sha256"],
              "changed_output_paths": sorted(name for name in baseline.keys() | after.keys()
                                             if baseline.get(name) != after.get(name))}
    shutil.copyfile(durable / "tile.json", output / "mutated-tile.json")
    write_json(output / "mutation.json", result)
    return result


def aggregate(pairs):
    stages = pairs[0]["cold"]["recorded_stage_seconds"].keys()
    summary = {}
    for state in ("cold", "warm"):
        samples = [pair[state] for pair in pairs]
        summary[state] = {
            "build_wall_seconds": measure([item["build"]["wall_seconds"] for item in samples]),
            "validation_wall_seconds": measure([item["validation"]["wall_seconds"] for item in samples]),
            "stage_sum_seconds": measure([item["recorded_stage_sum_seconds"] for item in samples]),
            "stage_seconds": {stage: measure([item["recorded_stage_seconds"][stage] for item in samples])
                              for stage in stages},
        }
    summary["paired_warm_minus_cold_build_wall_seconds"] = measure([
        pair["warm"]["build"]["wall_seconds"] - pair["cold"]["build"]["wall_seconds"] for pair in pairs
    ])
    return summary


def run(args):
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    if any(out.iterdir()):
        raise ValueError("Use a fresh output directory")
    with TemporaryDirectory(prefix="isolation-", dir=out) as temp:
        scratch = Path(temp)
        source_sha, seed = stage_source(args.source_root.resolve(), args.source_sha, scratch)
        inputs = inventory(seed)
        tools = setup_toolchain(seed, (args.installed_root or args.source_root).resolve())
        setup = invoke(seed, out, "prepare-entities", "entities", "--no-blender")
        entities = inventory(seed / "dist/entities")
        if not entities or (seed / "build" / args.aoi).exists() or (seed / "dist" / args.aoi).exists():
            raise ValueError("Seed must have verified portable entities and no generated terrain")
        input_manifest = out / "inputs.json"
        write_json(input_manifest, {"source_files": inputs, "portable_entity_files": entities})
        artifact = {
            "schema": 1, "kind": "terrain-pipeline-iteration", "scope": "candidate-local",
            "status": "incomplete", "source_sha": source_sha, "aoi": args.aoi,
            "captured_utc": datetime.now(timezone.utc).isoformat(),
            "machine": {"label": args.machine, "os": platform.platform(), "architecture": platform.machine(),
                        "logical_cpus": os.cpu_count(), "processor_id": platform.processor()},
            "checker_sha256": sha256(Path(__file__)), "toolchain": tools, "preparation": setup,
            "input_manifest_sha256": sha256(input_manifest),
            "protocol": {
                "cold": "Fresh copied pinned source and verified portable entities; no AOI build or dist outputs.",
                "warm": "Repeat the same full build and validate commands with both AOI output directories retained.",
                "outside_timing": "Git snapshot, pinned dependencies, entity preparation and workspace copies.",
                "cache_limits": "No OS cache purge or system load isolation. Each subprocess starts fresh.",
                "resource_scope": "One AOI terrain build and validation, using reviewed portable entity exports.",
                "validation": "Normal tilepipe validate; offline/determinism suite and live renderer checks are separate.",
            },
            "pairs": [],
        }
        report = out / "pipeline-iteration.json"
        write_json(report, artifact)
        reference = None
        for index in range(1, PAIRS + 1):
            print(f"Terrain build pair {index}/{PAIRS}", flush=True)
            with TemporaryDirectory(prefix=f"pair-{index:02d}-", dir=scratch) as pair_directory:
                workspace = Path(pair_directory) / "checkout"
                shutil.copytree(seed, workspace)
                output = out / f"pair-{index:02d}"
                cold, cold_files = capture(workspace, output / "cold", args.aoi, entities, "cold")
                warm, warm_files = capture(workspace, output / "warm", args.aoi, entities, "warm")
                reference = cold_files if reference is None else reference
                if cold_files != reference or warm_files != reference:
                    raise ValueError(f"Pair {index} does not reproduce the original output bytes")
                artifact["pairs"].append({"number": index, "cold": cold, "warm": warm})
                write_json(report, artifact)
                if index == PAIRS:
                    print("Rebuilding the synthetic source mutation", flush=True)
                    artifact["mutation"] = mutation_replay(workspace, out / "mutation", args.aoi, entities, reference)
        artifact["summary"] = aggregate(artifact["pairs"])
        artifact["status"] = "pass"
        write_json(report, artifact)
        return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-root", type=Path, default=REPO)
    parser.add_argument("--source-sha", default="HEAD")
    parser.add_argument("--installed-root", type=Path, help="Checkout containing pinned Node dependencies")
    parser.add_argument("--aoi", required=True)
    parser.add_argument("--machine", required=True, help="Named workstation used for this observation")
    parser.add_argument("--out", type=Path, required=True)
    print(run(parser.parse_args()))
