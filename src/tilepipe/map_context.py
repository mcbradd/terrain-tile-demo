"""Build and verify optional terrain imagery and travel artifacts from pinned crops."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from tilepipe import config, geo, hashing

FILES = {"imagery": "imagery.jpg", "travel": "travel.json"}
SOURCE_EXTENSIONS = {"imagery": ".tif", "travel": ".geojson"}
CREDIT_FIELDS = ("provider", "product", "attribution", "license", "license_url", "sha256")
IMAGERY_FIELDS = ("acquisition_type", "acquisition_year", "acquisition_dates", "native_resolution_m")


def source_paths(root: Path, aoi: str) -> dict[str, Path]:
    directory = root / "data" / "source"
    return {kind: directory / f"{aoi}_{kind}{extension}" for kind, extension in SOURCE_EXTENSIONS.items()}


def pinned_sources(root: Path, aoi: str) -> dict[str, tuple[Path, dict]]:
    """A wholly source-free AOI is valid. A partially present snapshot is a build error."""
    sources = source_paths(root, aoi)
    sidecars = {kind: path.with_suffix(".provenance.json") for kind, path in sources.items()}
    paths = [*sources.values(), *sidecars.values()]
    if not any(p.exists() for p in paths):
        return {}
    missing = [p.name for p in paths if not p.is_file()]
    if missing:
        raise config.RuleFailure(f"Missing pinned map source: {', '.join(missing)}")

    geometry = geo.tile_geometry(config.load_aoi(root, aoi))
    bounds = [geometry["E0"], geometry["N0"], geometry["E0"] + geo.TILE_M, geometry["N_top"]]
    inputs = {}
    for kind, path in sources.items():
        try:
            metadata = json.loads(sidecars[kind].read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise config.RuleFailure(f"Cannot read pinned map provenance: {sidecars[kind].name}") from exc
        if (not isinstance(metadata, dict) or metadata.get("schema_version") != 1
                or any(not isinstance(metadata.get(key), str) or not metadata[key].strip() for key in CREDIT_FIELDS)
                or metadata.get("bytes") != path.stat().st_size or metadata["sha256"] != hashing.sha256_file(path)):
            raise config.RuleFailure(f"Pinned map provenance does not match {path.name}")
        if kind == "travel" and (metadata.get("bounds") != bounds or metadata.get("source_crs") != "EPSG:4326"
                                 or metadata.get("bounds_crs") != f"EPSG:{geometry['epsg']}"):
            raise config.RuleFailure(f"Pinned map provenance has unexpected bounds or CRS: {sidecars[kind].name}")
        inputs[kind] = (path, metadata)
    return inputs


def check_outputs(dist: Path, block: dict) -> list[str]:
    """Return verified artifact names, using the fixed filenames before touching disk."""
    files = []
    for kind, name in FILES.items():
        descriptor = block.get(kind, {})
        if not isinstance(descriptor, dict) or descriptor.get("url") != name:
            raise config.RuleFailure(f"Invalid map artifact descriptor for {kind}")
        path = dist / name
        if not path.is_file():
            raise config.RuleFailure(f"Missing declared map artifact: {name}")
        if descriptor.get("bytes") != path.stat().st_size or descriptor.get("sha256") != hashing.sha256_file(path):
            raise config.RuleFailure(f"Declared map artifact does not match its size or SHA-256: {name}")
        files.append(name)
    return files


def check_binding(root: Path, aoi: str, frame: dict, epsg: int, block: dict | None) -> None:
    sources = pinned_sources(root, aoi)
    if bool(sources) != (block is not None):
        raise config.RuleFailure("Map context and pinned sources differ. Run the map_context build stage.")
    if block is None:
        return
    bounds = [frame["E0"], frame["N0"], frame["E0"] + geo.TILE_M, frame["N_top"]]
    for kind, (_, metadata) in sources.items():
        descriptor = block.get(kind, {})
        if descriptor.get("epsg") != epsg or descriptor.get("bounds") != bounds:
            raise config.RuleFailure(f"Map artifact does not match terrain bounds and CRS: {kind}")
        fields = CREDIT_FIELDS + IMAGERY_FIELDS if kind == "imagery" else CREDIT_FIELDS
        expected = {key: metadata.get(key, [] if key == "acquisition_dates" else None) for key in fields}
        if descriptor.get("source") != expected:
            raise config.RuleFailure(f"Map artifact does not match its pinned source: {kind}")
    image = block["imagery"]
    if image["width"] != image["height"] or image["resolution_m"] * image["width"] != geo.TILE_M:
        raise config.RuleFailure("Imagery dimensions and rendered resolution do not cover the terrain extent")


def run(root: Path, aoi: str) -> None:
    build, dist = config.build_dir(root, aoi), config.dist_dir(root, aoi)
    metadata_path = build / "map_context.json"
    sources = pinned_sources(root, aoi)
    if not sources:
        metadata_path.unlink(missing_ok=True)
        for name in FILES.values():
            (dist / name).unlink(missing_ok=True)
        return

    from tilepipe.map_imagery import build_imagery
    from tilepipe.map_travel import build_travel

    frame = json.loads((build / "geo.json").read_text(encoding="utf-8"))
    epsg = frame["epsg"]
    bounds = (frame["E0"], frame["N0"], frame["E0"] + geo.TILE_M, frame["N_top"])
    dist.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=dist) as scratch:
        staged = Path(scratch)
        imagery_path, imagery_meta = sources["imagery"]
        travel_path, travel_meta = sources["travel"]
        imagery = build_imagery(imagery_path, staged, epsg=epsg, bounds=bounds)
        imagery["source"]["sha256"] = imagery_meta["sha256"]
        try:
            travel = build_travel(travel_path, staged, epsg=epsg, bounds=bounds)
        except ValueError as exc:
            raise config.RuleFailure(f"Invalid pinned travel source: {exc}") from exc
        travel["source"] = {key: travel_meta[key] for key in CREDIT_FIELDS}
        block = {"schemaVersion": 1, "imagery": imagery, "travel": travel}
        for name in check_outputs(staged, block):
            (staged / name).replace(dist / name)
        staged_manifest = staged / metadata_path.name
        config.write_json(staged_manifest, block)
        staged_manifest.replace(metadata_path)
