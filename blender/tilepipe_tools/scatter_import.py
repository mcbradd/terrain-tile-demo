"""Import the scatter of a built tile (Deviation D-23) next to Import Tile, so artists preview biomes.toml rules
against real terrain. Reads `dist/<aoi>/tile.json` and its `scatter_*` files; writes nothing under `dist/`.

One mesh object per scatter mesh holds every instance the profile draws, at real scale (`size_m` times the
instance scale), in the frame of tile_import: tile (x, y up, z south) is Blender (x, -z, y).
"""
import json
import math
import struct
from pathlib import Path

import bpy
import numpy as np

from .tile_import import list_aois


def _glb_mesh(path: Path) -> tuple[np.ndarray, np.ndarray]:
    """(positions (N, 3) float32, triangles (M, 3)) of a scatter GLB, which has the structure of SPEC 7.4."""
    data = path.read_bytes()
    jlen = struct.unpack_from("<I", data, 12)[0]
    doc = json.loads(data[20:20 + jlen])
    binary = data[20 + jlen + 8:]
    acc, views = doc["accessors"], doc["bufferViews"]

    def read(i, dtype, width):
        v = views[acc[i]["bufferView"]]
        return np.frombuffer(binary, dtype=dtype, count=acc[i]["count"] * width, offset=v.get("byteOffset", 0))
    prim = doc["meshes"][0]["primitives"][0]
    pos = read(prim["attributes"]["POSITION"], "<f4", 3).reshape(-1, 3)
    idx = read(prim["indices"], "<u2" if acc[prim["indices"]]["componentType"] == 5123 else "<u4", 1)
    return pos, idx.reshape(-1, 3)


def _material(name: str, hex_srgb: str):
    mat = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    srgb = [int(hex_srgb[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    lin = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in srgb]
    mat.diffuse_color = (*lin, 1.0)
    return mat


def instance_points(pos: np.ndarray, inst: np.ndarray, size_m: float) -> np.ndarray:
    """(K * N, 3) Blender coordinates of N mesh vertices for K instances (x, y, z, heading_deg, scale)."""
    phi = math.pi - np.radians(inst[:, 3].astype(np.float64))        # yaw as tile_import and the viewer use
    c, s = np.cos(phi)[:, None], np.sin(phi)[:, None]
    k = (size_m * inst[:, 4].astype(np.float64))[:, None]
    bx, by, bz = pos[:, 0][None, :] * k, -pos[:, 2][None, :] * k, pos[:, 1][None, :] * k
    x = inst[:, 0:1] + bx * c - by * s
    y = -inst[:, 2:3] + bx * s + by * c
    z = inst[:, 1:2] + bz
    return np.stack([x, y, z], axis=-1).reshape(-1, 3)


def import_scatter(repo_root: Path, aoi: str | None = None, profile: str | None = None) -> dict:
    """Returns {"collection", "aoi", "profile", "objects", "instances": {mesh id: n}}. Raises FileNotFoundError."""
    repo_root = Path(repo_root)
    aois = list_aois(repo_root)
    aoi = aoi or (aois[0] if aois else None)
    if aoi not in aois:
        raise FileNotFoundError(f"no built tile for {aoi!r} under {repo_root / 'dist'}")
    dist = repo_root / "dist" / aoi
    tile = json.loads((dist / "tile.json").read_text(encoding="utf-8"))
    if "scatter" not in tile:
        raise FileNotFoundError(f"{aoi} was built without stage scatter; run `uv run tilepipe build`")
    profile = profile if profile in tile["profiles"] else next(iter(tile["profiles"]))   # "all" -> first profile
    counts = tile["profiles"][profile]["scatter"]["instances"]
    coll = bpy.data.collections.new(f"{aoi}_{profile}_scatter")
    bpy.context.scene.collection.children.link(coll)
    made = {}
    for m in tile["scatter"]["meshes"]:
        n = min(counts.get(m["id"], 0), m["instances"])
        pos, tris = _glb_mesh(dist / m["file"])
        inst = np.frombuffer((dist / m["instances_file"]).read_bytes(), dtype="<f4").reshape(-1, 5)[:n]
        pts = instance_points(pos, inst, m["size_m"])
        faces = (tris[None, :, :] + (np.arange(n) * len(pos))[:, None, None]).reshape(-1, 3)
        me = bpy.data.meshes.new(f"scatter_{m['id']}")
        me.from_pydata(pts.tolist(), [], faces.tolist())
        me.materials.append(_material(f"M_scatter_{m['id']}", m["color_srgb"]))
        me.update()
        obj = bpy.data.objects.new(f"scatter_{m['id']}", me)
        coll.objects.link(obj)
        made[m["id"]] = n
    return {"collection": coll.name, "aoi": aoi, "profile": profile, "objects": len(made), "instances": made}
