"""Stage verified portable assets for the independent Unity project."""
import argparse
import hashlib
import json
from pathlib import Path
import struct
import subprocess

AOIS = ("anza_borrego_01", "st_helens_01")
HERO = "ent_generator_portable_a"
SCAN = "ent_scan_avocado_a"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def document(path):
    return json.loads(path.read_text(encoding="utf-8"))


def glb_document(data):
    if len(data) < 20 or struct.unpack_from("<III", data) != (0x46546C67, 2, len(data)):
        raise ValueError("Invalid GLB header")
    length, kind = struct.unpack_from("<II", data, 12)
    if kind != 0x4E4F534A or 20 + length > len(data):
        raise ValueError("Invalid GLB JSON chunk")
    return json.loads(data[20:20 + length])


def landmarks(data, gltf, accessor):
    """Read separated GLB source positions independently of Unity's importer."""
    view = gltf["bufferViews"][accessor["bufferView"]]
    json_length = struct.unpack_from("<I", data, 12)[0]
    binary_start = 20 + json_length
    length, kind = struct.unpack_from("<II", data, binary_start)
    if (kind != 0x004E4942 or view["buffer"] != 0 or accessor["componentType"] != 5126 or
            accessor["type"] != "VEC3" or not 0 < accessor["count"] or "sparse" in accessor):
        raise ValueError("Expected uncompressed portable vertex positions")
    offset = view.get("byteOffset", 0) + accessor.get("byteOffset", 0)
    stride = view.get("byteStride", 12)
    count = accessor["count"]
    if stride < 12 or offset < 0 or offset + (count - 1) * stride + 12 > length:
        raise ValueError("Invalid portable position accessor bounds")
    picks = sorted({0, count // 5, count // 2, count - 1})
    return [{"source_m": struct.unpack_from("<3f", data, binary_start + 8 + offset + index * stride)}
            for index in picks]


def fixture_bytes():
    # Analytically asymmetric points, normal and winding, independent of tilepipe's writer.
    positions = (1., 2., 3., 4., 2., 4., 1., 4., 5.)
    corner_normal = tuple(v / 19**0.5 for v in (-1., -3., 3.))
    tangent = (3 / 10**0.5, 0., 1 / 10**0.5, 1.)
    uv = (.1, .2, .8, .2, .1, .7)
    binary = struct.pack("<36f3H", *positions, *corner_normal * 3, *tangent * 3, *uv, 0, 1, 2)
    binary += b"\0" * (-len(binary) % 4)
    payload = {
        "asset": {"version": "2.0"}, "scene": 0,
        "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "NORMAL": 1, "TANGENT": 2,
                                                     "TEXCOORD_0": 3}, "indices": 4, "material": 0}]}],
        "materials": [{"pbrMetallicRoughness": {"baseColorFactor": [0.2, 0.4, 0.7, 1.],
                                             "metallicFactor": 0., "roughnessFactor": 1.}}],
        "buffers": [{"byteLength": len(binary)}],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 36, "target": 34962},
                        {"buffer": 0, "byteOffset": 36, "byteLength": 36, "target": 34962},
                        {"buffer": 0, "byteOffset": 72, "byteLength": 48, "target": 34962},
                        {"buffer": 0, "byteOffset": 120, "byteLength": 24, "target": 34962},
                        {"buffer": 0, "byteOffset": 144, "byteLength": 6, "target": 34963}],
        "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3",
                       "min": [1., 2., 3.], "max": [4., 4., 5.]},
                      {"bufferView": 1, "componentType": 5126, "count": 3, "type": "VEC3"},
                      {"bufferView": 2, "componentType": 5126, "count": 3, "type": "VEC4"},
                      {"bufferView": 3, "componentType": 5126, "count": 3, "type": "VEC2"},
                      {"bufferView": 4, "componentType": 5123, "count": 3, "type": "SCALAR"}],
    }
    text = json.dumps(payload, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    return (struct.pack("<IIIII", 0x46546C67, 2, 28 + len(text) + len(binary), len(text), 0x4E4F534A)
            + text + struct.pack("<II", len(binary), 0x004E4942) + binary)


class Stage:
    def __init__(self, output):
        self.output = output
        self.files = {}

    def write(self, data, relative):
        name = Path(relative)
        if name.is_absolute() or ".." in name.parts or name.as_posix() in self.files:
            raise ValueError(f"Unsafe or repeated stage path: {relative}")
        path = self.output / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        record = {"path": name.as_posix(), "sha256": digest(data), "bytes": len(data)}
        self.files[record["path"]] = record
        return record

    def copy(self, source, relative, expected=None):
        data = source.read_bytes()
        if expected is not None and (digest(data) != expected["sha256"] or len(data) != expected["bytes"]):
            raise ValueError(f"Portable manifest mismatch: {source.name}")
        return self.write(data, relative)

    def mesh(self, directory, file, relative, expected):
        if Path(file).name != file:
            raise ValueError("Mesh filename must be local")
        data = (directory / file).read_bytes()
        if digest(data) != expected["sha256"] or len(data) != expected["bytes"]:
            raise ValueError(f"Portable manifest mismatch: {file}")
        record = self.write(data, relative / file)
        gltf = glb_document(data)
        if len(gltf["meshes"]) != 1 or len(gltf["meshes"][0]["primitives"]) != 1:
            raise ValueError(f"Expected one portable mesh primitive: {file}")
        primitive = gltf["meshes"][0]["primitives"][0]
        pos = gltf["accessors"][primitive["attributes"]["POSITION"]]
        if primitive.get("mode", 4) != 4:
            raise ValueError(f"Expected triangle mode: {file}")
        mats = gltf.get("materials", [])
        material = mats[primitive["material"]] if "material" in primitive else {}
        pbr = material.get("pbrMetallicRoughness", {})
        slots = [name for owner, name in ((pbr, "baseColorTexture"), (pbr, "metallicRoughnessTexture"),
                                           (material, "normalTexture"), (material, "occlusionTexture"))
                 if name in owner]
        return {**record, "min": pos["min"], "max": pos["max"], "textures": slots,
                "triangles": gltf["accessors"][primitive["indices"]]["count"] // 3,
                "landmarks": landmarks(data, gltf, pos)}


def stage_aoi(writer, root, aoi, profile):
    port = root / "dist" / aoi
    tile = document(port / "tile.json")
    source_path = root / "data" / "source" / f"{aoi}_src.json"
    source = document(source_path)
    if tile["tile_id"] != aoi or tile["crs"]["vertical_datum"] != "NAVD88":
        raise ValueError(f"Wrong AOI or vertical datum: {aoi}")
    if tile["source"]["crop_sha256"] != source["crop_sha256"]:
        raise ValueError(f"Wrong source provenance: {aoi}")
    if tile["scene"] != "scene.json" or document(port / "scene.json")["aoi"] != aoi:
        raise ValueError(f"Wrong scene identity: {aoi}")
    if tile["frame"] != {"handedness": "right", "up": "+Y", "x": "east", "z": "south",
                         "origin": "NW corner, elevation 0", "front_face": "CCW"}:
        raise ValueError(f"Unsupported portable coordinate frame: {aoi}")
    relative = Path(aoi)
    for fname in ("tile.json", "scene.json"):
        writer.copy(port / fname, relative / fname)
    writer.copy(source_path, relative / "source.json")
    textures = []
    sidecars = list(tile["textures"])
    sidecars.append({**tile["scatter"]["mask"], "id": "class", "mip_levels": 1, "filter": "nearest", "wrap": "clamp"})
    for desc in sidecars:
        if Path(desc["file"]).name != desc["file"]:
            raise ValueError("Sidecar filename must be local")
        record = writer.copy(port / desc["file"], relative / desc["file"], desc)
        textures.append({**record, **{field: desc[field] for field in
                         ("id", "width", "height", "format", "mip_levels", "filter", "wrap")}})
    batches = [writer.mesh(port, entry["file"], relative, entry)
               for entry in tile["profiles"][profile]["batches"]]
    return {
        "id": aoi, "name": tile["name"], "epsg": tile["crs"]["epsg"], "datum": tile["crs"]["vertical_datum"],
        "east_origin_m": tile["origin"]["E0"], "north_origin_m": tile["origin"]["N_top"],
        "extent_m": tile["extent_m"], "table_scale": tile["table"]["scale"],
        "exaggeration": tile["table"]["exaggeration_default"],
        "height_min_m": tile["height"]["min"], "height_max_m": tile["height"]["max"],
        "grid_sha256": tile["terrain_geometry"]["grid_sha256"],
        "batches": batches, "textures": textures, "surface_classes": tile["scatter"]["classes"],
    }


def stage_entity(writer, root, name):
    port = root / "dist" / "entities" / name
    metadata = document(port / "entity.json")
    if metadata["schema"] != 2 or metadata["id"] != name:
        raise ValueError(f"Wrong textured entity identity: {name}")
    writer.copy(port / "entity.json", f"{name}/entity.json")
    finest = metadata["lods"][0]
    mesh = writer.mesh(port, finest["file"], Path(name), finest)
    required = {"baseColorTexture", "metallicRoughnessTexture", "normalTexture"}
    if not required.issubset(mesh["textures"]):
        raise ValueError(f"Missing required portable PBR channel: {name}")
    return mesh


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[3])
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--profile", default="workstation")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    if any(args.output.iterdir()):
        raise ValueError("Use an empty output directory for a new stage")
    writer = Stage(args.output)
    aois = [stage_aoi(writer, args.root, aoi, args.profile) for aoi in AOIS]
    hero = stage_entity(writer, args.root, HERO)
    scan = stage_entity(writer, args.root, SCAN)
    writer.write(fixture_bytes(), "fixture/asymmetric.glb")
    writer.copy(args.root / "look/opaque.json", "look/opaque.json")
    src = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=args.root, text=True).strip()
    manifest = {"schema": 1, "source_sha": src, "profile": args.profile, "aois": aois,
                "hero": hero, "scan": scan, "files": [writer.files[path] for path in sorted(writer.files)]}
    location = args.output / "input-manifest.json"
    location.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"INPUT_SHA256={digest(location.read_bytes())}")


if __name__ == "__main__":
    main()
