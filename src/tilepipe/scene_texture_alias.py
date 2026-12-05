"""Bound scene texture residency without changing the original GLB geometry."""
import warnings

import numpy as np
from rasterio.errors import NotGeoreferencedWarning
from rasterio.io import MemoryFile

from tilepipe import glb, png

MAX_DIMENSION = 1024
_SAMPLE = np.arange(256, dtype=np.float32) / 255
_LINEAR = np.where(_SAMPLE <= 0.04045, _SAMPLE / 12.92, ((_SAMPLE + 0.055) / 1.055) ** 2.4)


def embedded_views(document: dict) -> dict[int, str]:
    material = document["materials"][0]
    pbr = material["pbrMetallicRoughness"]
    roles = {
        "base_color": pbr["baseColorTexture"],
        "metallic_roughness": pbr["metallicRoughnessTexture"],
        "normal": material["normalTexture"],
    }
    views = {}
    for role, binding in roles.items():
        image = document["images"][document["textures"][binding["index"]]["source"]]
        views[image["bufferView"]] = role
    if len(views) != len(roles) or len(document["images"]) != len(views):
        raise ValueError("Scene texture aliases require three distinct embedded PBR images")
    return views


def _average(pixels: np.ndarray, factor: int) -> np.ndarray:
    height, width, channels = pixels.shape
    return pixels.reshape(height // factor, factor, width // factor, factor, channels).mean(
        axis=(1, 3), dtype=np.float32)


def filter_image(payload: bytes, role: str, limit: int = MAX_DIMENSION) -> bytes | None:
    """Return a smaller PNG or None when the embedded image is already within budget."""
    with warnings.catch_warnings(), MemoryFile(payload) as memory:
        warnings.simplefilter("ignore", NotGeoreferencedWarning)
        with memory.open() as image:
            longest = max(image.width, image.height)
            if longest <= limit:
                return None
            factor = (longest + limit - 1) // limit
            if image.width % factor or image.height % factor or image.count not in (3, 4) or any(
                    dtype != "uint8" for dtype in image.dtypes):
                raise ValueError("Expected evenly divisible uint8 RGB or RGBA scene maps")
            pixels = image.read().transpose(1, 2, 0)

    if role == "base_color":
        linear = _average(_LINEAR[pixels[:, :, :3]], factor)
        rgb = 255 * np.where(linear <= 0.0031308, 12.92 * linear, 1.055 * linear ** (1 / 2.4) - 0.055)
    elif role == "normal":
        normal = _average(pixels[:, :, :3], factor) * (2 / 255) - 1
        length = np.linalg.norm(normal, axis=2, keepdims=True)
        normal = np.divide(normal, length, out=np.zeros_like(normal), where=length > 1e-6)
        normal[:, :, 2] = np.where(length[:, :, 0] > 1e-6, normal[:, :, 2], 1)
        rgb = (normal + 1) * 127.5
    else:
        return png.encode_png(np.rint(_average(pixels, factor)).astype(np.uint8))

    if pixels.shape[2] == 4:
        rgb = np.concatenate((rgb, _average(pixels[:, :, 3:], factor)), axis=2)
    return png.encode_png(np.rint(rgb).clip(0, 255).astype(np.uint8))


def build(data: bytes) -> bytes:
    """Repack only embedded image views. Accessors and every geometry byte stay identical."""
    document, binary = glb.parse_glb(data)
    views = document["bufferViews"]
    images = {image["bufferView"]: image for image in document["images"]}
    if len(document["buffers"]) != 1 or "uri" in document["buffers"][0] or any(
            "uri" in image for image in images.values()):
        raise ValueError("Scene texture aliases require one embedded GLB buffer")
    replacements = {}
    for index, role in embedded_views(document).items():
        start = views[index].get("byteOffset", 0)
        payload = binary[start:start + views[index]["byteLength"]]
        smaller = filter_image(payload, role)
        if smaller is not None:
            replacements[index] = smaller
            images[index]["mimeType"] = "image/png"
    if not replacements:
        return data

    output = bytearray()
    cursor = 0
    for index in sorted(range(len(views)), key=lambda i: views[i].get("byteOffset", 0)):
        view = views[index]
        start = view.get("byteOffset", 0)
        end = start + view["byteLength"]
        if start < cursor or end > len(binary) or view["buffer"] != 0:
            raise ValueError("Scene texture alias has invalid GLB buffer views")
        output.extend(binary[cursor:start])
        output.extend(b"\0" * (-len(output) % 4))
        view["byteOffset"] = len(output)
        payload = replacements.get(index, binary[start:end])
        view["byteLength"] = len(payload)
        output.extend(payload)
        cursor = end
    output.extend(binary[cursor:document["buffers"][0]["byteLength"]])
    document["buffers"][0]["byteLength"] = len(output)
    return glb.pack_glb(document, bytes(output))
