"""Extract the portable material contract from embedded GLB bytes.

This module is usable from Blender's Python as well as the ordinary build.
"""

import hashlib
import struct

TEXTURE_ROLES = {
    "base_color": ("srgb", "rgba"),
    "normal": ("linear", "rgb_tangent_xyz"),
    "metallic_roughness": ("linear", "g_roughness_b_metallic"),
    "occlusion": ("linear", "r_occlusion"),
}
SAMPLER = {"mag": 9729, "min": 9987, "wrap_s": 10497, "wrap_t": 10497}


def atlas_residency(material: dict) -> int:
    """Estimated RGBA8 storage for this atlas and all generated mip levels."""
    width, height = (material["atlas"][dimension] for dimension in ("width", "height"))
    pixels = width * height
    while width > 1 or height > 1:
        width, height = max(1, width // 2), max(1, height // 2)
        pixels += width * height
    maps = {(image["sha256"], image["color_space"]) for image in material["maps"].values()}
    return pixels * 4 * len(maps)


def _item(items: list, index: int) -> dict:
    if type(index) is not int or not 0 <= index < len(items):
        raise ValueError("invalid glTF reference")
    return items[index]


def _image(doc: dict, binary: bytes, source: int) -> tuple[bytes, tuple[int, int]]:
    image = _item(doc["images"], source)
    if "uri" in image or image.get("mimeType") != "image/png":
        raise ValueError("portable atlas textures must be embedded PNGs")
    view = _item(doc["bufferViews"], image["bufferView"])
    start = view.get("byteOffset", 0)
    size = view["byteLength"]
    if (type(start) is not int or type(size) is not int or view["buffer"] != 0 or
            start < 0 or size < 33 or start + size > len(binary)):
        raise ValueError("invalid embedded PNG buffer range")
    data = binary[start:start + size]
    if data[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR":
        raise ValueError("invalid embedded PNG header")
    width, height, depth, flavor = struct.unpack_from(">IIBB", data, 16)
    if not width or not height or depth != 8 or flavor not in (2, 6):
        raise ValueError("expected an 8-bit RGB or RGBA atlas")
    return data, (width, height)


def _sampler(doc: dict, binding: dict) -> dict:
    index = binding.get("sampler")
    if index is None:
        return SAMPLER.copy()
    values = _item(doc["samplers"], index)
    return {key: values.get(gltf_key, default) for key, gltf_key, default in (
        ("mag", "magFilter", 9729), ("min", "minFilter", 9987),
        ("wrap_s", "wrapS", 10497), ("wrap_t", "wrapT", 10497),
    )}


def _attributes(doc: dict, prim: dict) -> None:
    attrs = prim["attributes"]
    positions = _item(doc["accessors"], attrs["POSITION"])["count"]
    for field, accessor_type in (("TEXCOORD_0", "VEC2"), ("TANGENT", "VEC4"), ("NORMAL", "VEC3")):
        if field not in attrs:
            raise ValueError(f"missing {field} for tangent-space PBR")
        accessor = _item(doc["accessors"], attrs[field])
        if (accessor.get("type"), accessor.get("componentType"), accessor.get("count")) != (
            accessor_type, 5126, positions
        ) or "sparse" in accessor:
            raise ValueError(f"invalid {field} accessor for tangent-space PBR")


def _extract(doc: dict, binary: bytes) -> dict:
    if doc.get("extensionsUsed") or len(doc["buffers"]) != 1 or "uri" in doc["buffers"][0]:
        raise ValueError("expected a self-contained core glTF material")
    if len(doc["meshes"]) != 1 or len(doc["meshes"][0]["primitives"]) != 1 or len(doc["materials"]) != 1:
        raise ValueError("expected exactly one mesh, primitive and material")
    prim = doc["meshes"][0]["primitives"][0]
    if prim.get("material") != 0 or prim.get("mode", 4) != 4:
        raise ValueError("PBR primitive must use the assigned triangle material")
    _attributes(doc, prim)

    material = doc["materials"][0]
    pbr = material["pbrMetallicRoughness"]
    roles = {"base_color": pbr["baseColorTexture"], "normal": material["normalTexture"],
             "metallic_roughness": pbr["metallicRoughnessTexture"]}
    if "occlusionTexture" in material:
        roles["occlusion"] = material["occlusionTexture"]
    if "emissiveTexture" in material or material.get("alphaMode", "OPAQUE") != "OPAQUE":
        raise ValueError("unsupported texture or alpha use in a portable PBR material")
    dimensions, samplers, maps, allocations = set(), [], {}, {}
    for role, reference in roles.items():
        if reference.get("texCoord", 0) != 0 or reference.get("extensions"):
            raise ValueError("atlas maps must share UV set 0")
        texture_id = reference["index"]
        texture = _item(doc["textures"], texture_id)
        image, size = _image(doc, binary, texture["source"])
        dimensions.add(size)
        sampler = _sampler(doc, texture)
        samplers.append(sampler)
        digest = hashlib.sha256(image).hexdigest()
        color_space, channels = TEXTURE_ROLES[role]
        maps[role] = {"sha256": digest, "mime": "image/png", "color_space": color_space, "channels": channels}
        if allocations.setdefault((digest, color_space), texture_id) != texture_id:
            raise ValueError("shared packed map must reference one texture allocation")
    if len(dimensions) != 1:
        raise ValueError("all PBR maps must have the same atlas dimensions")
    if any(sampler != samplers[0] for sampler in samplers):
        raise ValueError("all PBR maps must have the same sampler")
    if len(set(allocations.values())) != len(doc["textures"]):
        raise ValueError("portable PBR GLB contains undeclared textures")
    if {texture["source"] for texture in doc["textures"]} != set(range(len(doc["images"]))):
        raise ValueError("portable PBR GLB contains undeclared images")
    width, height = dimensions.pop()
    return {"model": "gltf_metallic_roughness", "atlas": {"width": width, "height": height, "uv_set": 0},
            "sampler": samplers[0], "maps": maps}


def extract_material(doc: dict, binary: bytes) -> dict:
    """Require core glTF PBR resources and return their measured portable descriptor."""
    try:
        return _extract(doc, binary)
    except (KeyError, IndexError, TypeError, struct.error) as exc:
        raise ValueError(f"invalid or missing portable PBR resources: {exc}") from exc
