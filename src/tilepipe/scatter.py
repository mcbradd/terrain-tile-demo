"""Stage `scatter` (Deviation D-23): rule-driven surface classes and a seeded, budgeted scatter list.

Reads `biomes.toml`, `B/h_full.npy`, `B/geo.json`, `B/selection.json`, `scene/<aoi>_scene.json`, the profiles and
`entity_lods.toml` and the pinned stream flowlines. Writes into `D/`:

- `scatter_class.r8.bin`: one byte per tile cell, the class index of biomes.toml; row 0 is the north row (6.2).
- `scatter_<mesh>.glb`: the generated mesh, unit size, base at y = 0, in the GLB structure of 7.4.
- `scatter_<mesh>.f32.bin`: float32 little-endian, five per instance: x, y, z (TL m), heading_deg, scale.

and `B/scatter.json`, which the manifest merges into tile.json (`scatter`, and `scatter` in each profile).
Every random number comes from one `default_rng(20261113)` created per call of `generate` (6.7).
"""
import hashlib
import json
import math
import tempfile
import tomllib
from fractions import Fraction
from pathlib import Path

import numpy as np

from tilepipe import bake, config, geo, glb, layers, lod
from tilepipe.config import UsageError

SEED = 20261113
CELLS, CELL_M, CELL_KM2 = 1024, 10.0, 1e-4
MASK_FILE = "scatter_class.r8.bin"
STEM_TRIS = 16                      # SPEC 12.8 SCN-01: the one stem mesh drawn with the entities
JITTER_M, SCALE_RANGE = 4.0, (0.75, 1.25)
# Two overlay texels cover the painted stream stroke and its base-level filtering.
STREAM_CLEARANCE_M = 2 * CELL_M
LAYOUT = "float32 LE, 5 per instance: x, y, z (TL meters), heading_deg (clockwise from north), scale"
MAX_CLASSES = 8                     # the viewer's class color table
_CLASS_KEYS = {"name", "color_srgb", "scatter_slope_max_deg", "slope_deg_min", "slope_deg_max", "t_min", "t_max",
               "aspect_deg", "flow_cells_min"}
_MESH_KEYS = {"id", "shape", "color_srgb", "size_m", "table_size_m", "density_per_km2", "t_max"}
_HEX = "0123456789ABCDEF"


# ---------------------------------------------------------------- rules

def _bad(msg: str):
    raise UsageError(f"biomes.toml: {msg}")


def _color(v, where: str) -> str:
    if not (isinstance(v, str) and len(v) == 7 and v[0] == "#" and all(ch in _HEX for ch in v[1:])):
        _bad(f"{where}: color_srgb must be #RRGGBB in uppercase hex")
    return v


def _num(d: dict, k: str, where: str, lo: float = 0.0) -> float:
    v = d[k]
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v < lo:
        _bad(f"{where}: {k} must be a number >= {lo}")
    return float(v)


def load_rules(root: Path) -> dict:
    """`biomes.toml`, shape-checked. No JSON schema: like entity_lods.toml, the loader checks it (contracts 6)."""
    try:
        d = tomllib.loads((Path(root) / "biomes.toml").read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise UsageError("missing config file: biomes.toml") from None
    except tomllib.TOMLDecodeError as e:
        raise UsageError(f"biomes.toml: {e}") from None
    if set(d) != {"schema", "class", "mesh"} or d["schema"] != 1:
        _bad("needs exactly schema = 1, [[class]] and [[mesh]]")
    classes, meshes = d["class"], d["mesh"]
    if not 1 <= len(classes) <= MAX_CLASSES:
        _bad(f"1 to {MAX_CLASSES} classes")
    names = [c.get("name") for c in classes]
    if len(set(names)) != len(names) or not all(isinstance(n, str) and n.isidentifier() for n in names):
        _bad("class names must be unique identifiers")
    for c in classes:
        w = f"class {c['name']}"
        if not set(c) <= _CLASS_KEYS or not {"color_srgb", "scatter_slope_max_deg"} <= set(c):
            _bad(f"{w}: keys must be within {sorted(_CLASS_KEYS)}, with color_srgb and scatter_slope_max_deg")
        _color(c["color_srgb"], w)
        for k in set(c) - {"name", "color_srgb", "aspect_deg"}:
            _num(c, k, w)
        if "aspect_deg" in c:
            a = c["aspect_deg"]
            if not (isinstance(a, list) and len(a) == 2 and all(isinstance(v, (int, float)) and 0 <= v <= 360 for v in a)):
                _bad(f"{w}: aspect_deg must be [from, to] in 0..360")
    if set(classes[-1]) - {"name", "color_srgb", "scatter_slope_max_deg"}:
        _bad("the last class must have no condition, so every cell gets a class")
    ids = [m.get("id") for m in meshes]
    if not meshes or len(set(ids)) != len(ids) or not all(isinstance(i, str) and i.isidentifier() for i in ids):
        _bad("mesh ids must be unique identifiers")
    for m in meshes:
        w = f"mesh {m['id']}"
        if not set(m) <= _MESH_KEYS or not _MESH_KEYS - {"t_max"} <= set(m):
            _bad(f"{w}: keys must be {sorted(_MESH_KEYS)} (t_max optional)")
        if m["shape"] not in SHAPES:
            _bad(f"{w}: shape must be one of {sorted(SHAPES)}")
        _color(m["color_srgb"], w)
        for k in ("size_m", "table_size_m") + (("t_max",) if "t_max" in m else ()):
            _num(m, k, w)
        dens = m["density_per_km2"]
        if not isinstance(dens, dict) or not set(dens) <= set(names):
            _bad(f"{w}: density_per_km2 keys must be class names")
        for k in dens:
            _num(dens, k, w)
    return d


# ---------------------------------------------------------------- generated meshes (unit size, base at y = 0)

def _outward(pos: np.ndarray, tris: list[tuple[int, int, int]]) -> np.ndarray:
    """Wind every face counter-clockwise seen from outside a convex, origin-free shape (6.4 front faces)."""
    c = pos.mean(axis=0)
    out = []
    for a, b, d in tris:
        n = np.cross(pos[b] - pos[a], pos[d] - pos[a])
        out.append((a, b, d) if np.dot(n, pos[a] + pos[b] + pos[d] - 3 * c) > 0 else (a, d, b))
    return np.array(out, dtype=np.uint16).ravel()


def _unit(pos: np.ndarray) -> np.ndarray:
    pos = pos - [0.0, pos[:, 1].min(), 0.0]
    pos[:, [0, 2]] -= (pos[:, [0, 2]].max(axis=0) + pos[:, [0, 2]].min(axis=0)) / 2
    return (pos / np.ptp(pos, axis=0).max()).astype(np.float32)


def rock_mesh(rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray]:
    """Icosahedron, each vertex pushed in or out by up to 20%, squashed to 60% height: 12 vertices, 20 tris."""
    p = (1 + 5 ** 0.5) / 2
    v = np.array([[-1, p, 0], [1, p, 0], [-1, -p, 0], [1, -p, 0], [0, -1, p], [0, 1, p], [0, -1, -p], [0, 1, -p],
                  [p, 0, -1], [p, 0, 1], [-p, 0, -1], [-p, 0, 1]], dtype=np.float64)
    v = v / np.linalg.norm(v, axis=1, keepdims=True) * rng.uniform(0.8, 1.2, (12, 1)) * [1.0, 0.6, 1.0]
    faces = [(0, 11, 5), (0, 5, 1), (0, 1, 7), (0, 7, 10), (0, 10, 11), (1, 5, 9), (5, 11, 4), (11, 10, 2),
             (10, 7, 6), (7, 1, 8), (3, 9, 4), (3, 4, 2), (3, 2, 6), (3, 6, 8), (3, 8, 9), (4, 9, 5), (2, 4, 11),
             (6, 2, 10), (8, 6, 7), (9, 8, 1)]
    return _unit(v), _outward(v, faces)


def shrub_mesh(rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray]:
    """Hexagonal bipyramid, rim radius jittered by up to 15%: 8 vertices, 12 tris."""
    a = np.arange(6) * np.pi / 3
    r = 0.5 * rng.uniform(0.85, 1.15, 6)
    rim = np.stack([r * np.cos(a), np.full(6, 0.35), r * np.sin(a)], axis=1)
    v = np.vstack([rim, [[0.0, 1.0, 0.0], [0.0, 0.0, 0.0]]])
    faces = [(i, (i + 1) % 6, 6) for i in range(6)] + [(i, (i + 1) % 6, 7) for i in range(6)]
    return _unit(v), _outward(v, faces)


SHAPES = {"rock": rock_mesh, "shrub": shrub_mesh}


# ---------------------------------------------------------------- per-cell fields and classes

def fields(h_full: np.ndarray, h_min: float, h_max: float) -> dict[str, np.ndarray]:
    """slope_deg, aspect_deg, t, flow_cells for the tile cells, each (1024, 1024)."""
    n = bake.normals(h_full).astype(np.float64)
    h = h_full[bake.PAD:-bake.PAD, bake.PAD:-bake.PAD].astype(np.float64)
    return {"slope_deg": np.degrees(np.arccos(np.clip(n[..., 1], -1, 1))),
            "aspect_deg": np.degrees(np.arctan2(n[..., 0], -n[..., 2])) % 360.0,   # downslope (east, north)
            "t": (h - h_min) / (h_max - h_min), "flow_cells": flow_cells(h)}


def flow_cells(h: np.ndarray) -> np.ndarray:
    """D8 flow accumulation: each cell drains to its steepest lower neighbor; cells with none keep their flow.

    Cells are visited from highest to lowest, so every donor is done before its receiver. Ties sort stably.
    """
    rows, cols = h.shape
    pad = np.pad(h, 1, constant_values=np.inf)
    idx = np.arange(h.size).reshape(h.shape)
    best, rec = np.zeros(h.shape), idx.copy()
    for dr in (-1, 0, 1):
        for dc in (-1, 0, 1):
            if dr == dc == 0:
                continue
            drop = (h - pad[1 + dr:1 + dr + rows, 1 + dc:1 + dc + cols]) / (CELL_M * math.hypot(dr, dc))
            better = drop > best
            best = np.where(better, drop, best)
            rec = np.where(better, idx + dr * cols + dc, rec)
    acc, receiver = [1] * h.size, rec.ravel().tolist()
    for i in np.argsort(-h.ravel(), kind="stable").tolist():
        r = receiver[i]
        if r != i:
            acc[r] += acc[i]
    return np.array(acc, dtype=np.int64).reshape(h.shape)


def _in_aspect(a: np.ndarray, rng_deg: list) -> np.ndarray:
    lo, hi = rng_deg
    return (a >= lo) & (a <= hi) if lo <= hi else (a >= lo) | (a <= hi)


def classify(f: dict[str, np.ndarray], classes: list[dict]) -> np.ndarray:
    """uint8 (1024, 1024) class index: the first class whose every condition holds."""
    out = np.full(f["t"].shape, 255, dtype=np.uint8)
    for k, c in enumerate(classes):
        ok = out == 255
        for key, field, op in (("slope_deg_min", "slope_deg", np.greater_equal),
                               ("slope_deg_max", "slope_deg", np.less_equal), ("t_min", "t", np.greater_equal),
                               ("t_max", "t", np.less_equal), ("flow_cells_min", "flow_cells", np.greater_equal)):
            if key in c:
                ok &= op(f[field], c[key])
        if "aspect_deg" in c:
            ok &= _in_aspect(f["aspect_deg"], c["aspect_deg"])
        out[ok] = k
    return out


# ---------------------------------------------------------------- budget

def tris_budget(profile: dict, terrain_tris: int, entity_tris: int) -> int:
    """Scatter triangles one profile can draw: frame_tris_max less the reserve share, terrain, entities, stems."""
    frame = profile["budget"]["frame_tris_max"]
    reserve = math.floor(Fraction(str(frame)) * Fraction(str(profile["share"]["reserve"])))
    return frame - reserve - terrain_tris - entity_tris - STEM_TRIS


def entity_tris_bound(root: Path, aoi: str, profile: dict) -> int:
    """Entity triangles of the scene at the profile's LOD, from the entity_lods.toml limit (an upper bound, 8.4),
    so the stage does not depend on whether `tilepipe entities` has run."""
    scene = json.loads((root / "scene" / f"{aoi}_scene.json").read_text(encoding="utf-8"))
    from tilepipe.entity_budget import planned_limits

    cfg = config.load_entity_lods(root)
    lod = profile["entities"]["lod"]
    return sum(planned_limits(cfg, entry["entity"])[lod] for entry in scene["instances"])


# ---------------------------------------------------------------- generation

def _glb_bytes(pos: np.ndarray, idx: np.ndarray) -> bytes:
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / "m.glb"
        glb.write_glb(p, pos, idx)
        return p.read_bytes()


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def clears_streams(points: np.ndarray, radii: np.ndarray, lines: list[np.ndarray]) -> np.ndarray:
    """Test each displayed rock footprint against the stream corridor in tile meters."""
    clear = np.ones(len(points), dtype=bool)
    reach = STREAM_CLEARANCE_M + radii
    for line in lines:
        for start, end in zip(line[:-1], line[1:]):
            delta = end - start
            length_sq = delta @ delta
            if not length_sq:
                continue
            nearby = np.flatnonzero(clear & np.all(
                (points >= np.minimum(start, end) - reach[:, None])
                & (points <= np.maximum(start, end) + reach[:, None]), axis=1))
            offset = points[nearby] - start
            along = np.clip((offset @ delta) / length_sq, 0.0, 1.0)
            distance = np.linalg.norm(offset - along[:, None] * delta, axis=1)
            clear[nearby] = distance > reach[nearby]
    return clear


def generate(root: Path, aoi: str) -> tuple[dict[str, bytes], dict]:
    """({dist file name: bytes}, B/scatter.json document). Pure: reads inputs, writes nothing."""
    b = config.build_dir(root, aoi)
    try:
        h_full = np.load(b / "h_full.npy")
        tile_geo = json.loads((b / "geo.json").read_text(encoding="utf-8"))
        sel = json.loads((b / "selection.json").read_text(encoding="utf-8"))
    except FileNotFoundError as e:
        raise UsageError(f"scatter needs {Path(e.filename).name}: run the earlier stages first") from e
    rules, profiles = load_rules(root), config.load_profiles(root)
    rng = np.random.default_rng(SEED)
    f = fields(h_full, tile_geo["h_min"], tile_geo["h_max"])
    cls = classify(f, rules["class"])
    names = [c["name"] for c in rules["class"]]
    hn = lod.h_node(h_full).astype(np.float64)

    files: dict[str, bytes] = {MASK_FILE: cls.tobytes()}
    meshes, rows, tris_of = [], [], []
    for mi, m in enumerate(rules["mesh"]):
        pos, idx = SHAPES[m["shape"]](rng)
        meshes.append((m, pos, idx))
        tris_of.append(len(idx) // 3)
        for k, name in enumerate(names):
            dens = float(m["density_per_km2"].get(name, 0.0))
            ok = (cls == k) & (f["slope_deg"] <= rules["class"][k]["scatter_slope_max_deg"])
            if "t_max" in m:
                ok &= f["t"] <= m["t_max"]
            cand = np.flatnonzero(ok)
            n = min(len(cand), int(math.floor(dens * len(cand) * CELL_KM2 + 0.5)))
            if n == 0:
                continue
            cells = rng.choice(cand, size=n, replace=False)
            r, c = cells // CELLS, cells % CELLS
            jx, jz = rng.uniform(-JITTER_M, JITTER_M, n), rng.uniform(-JITTER_M, JITTER_M, n)
            x, z = CELL_M * c + CELL_M / 2 + jx, CELL_M * r + CELL_M / 2 + jz
            y = _bilinear(hn, x / CELL_M, z / CELL_M)
            heading, scale = rng.uniform(0.0, 360.0, n), rng.uniform(*SCALE_RANGE, n)
            rows.append(np.column_stack([np.full(n, mi), x, y, z, heading, scale]))
    inst = np.vstack(rows) if rows else np.zeros((0, 6))
    order = rng.permutation(len(inst))
    inst = inst[order]
    # Filter after shuffling to preserve seeded placements and the relative order of surviving rows.
    clear = np.ones(len(inst), dtype=bool)
    for mi, (mesh, vertices, _) in enumerate(meshes):
        rock = inst[:, 0] == mi
        if mesh["shape"] != "rock" or not rock.any():
            continue
        lines = layers.stream_lines(root, aoi, tile_geo, geo.TILE_M)
        # Round-trip through the overlay encoding so we measure against the rendered centerlines.
        lines = layers.decode_streams(layers.encode_streams(lines, geo.TILE_M), geo.TILE_M)
        radius = np.linalg.norm(vertices[:, [0, 2]], axis=1).max()
        radii = radius * mesh["table_size_m"] * geo.TABLE_SCALE * inst[rock, 5]
        clear[rock] = clears_streams(inst[rock][:, [1, 3]], radii, lines)
    inst = inst[clear]
    cum = np.cumsum(np.array(tris_of, dtype=np.int64)[inst[:, 0].astype(int)]) if len(inst) else np.zeros(0)

    prof_doc, prefix = {}, {}
    for name, prof in profiles.items():
        terrain = int(sel[name]["terrain_tris"])
        lim = tris_budget(prof, terrain, entity_tris_bound(root, aoi, prof))
        prefix[name] = int(np.searchsorted(cum, lim, side="right")) if lim > 0 else 0
        prof_doc[name] = {"tris_max": int(lim)}
    keep = inst[:max(prefix.values(), default=0)]

    mesh_doc = []
    for mi, (m, pos, idx) in enumerate(meshes):
        data = _glb_bytes(pos, idx)
        rows_m = keep[keep[:, 0] == mi][:, 1:].astype("<f4")
        ib = rows_m.tobytes()
        gname, iname = f"scatter_{m['id']}.glb", f"scatter_{m['id']}.f32.bin"
        files[gname], files[iname] = data, ib
        mesh_doc.append({"id": m["id"], "file": gname, "tris": tris_of[mi], "vertices": len(pos), "bytes": len(data),
                         "sha256": _sha(data), "color_srgb": m["color_srgb"], "size_m": float(m["size_m"]),
                         "table_size_m": float(m["table_size_m"]), "instances_file": iname,
                         "instances": len(rows_m), "instances_bytes": len(ib), "instances_sha256": _sha(ib)})
    payload = sum(len(v) for v in files.values())
    for name in profiles:
        head = inst[:prefix[name], 0].astype(int)
        counts = {m["id"]: int((head == mi).sum()) for mi, (m, _, _) in enumerate(meshes)}
        prof_doc[name].update({"instances": counts, "tris": int(sum(counts[m["id"]] * tris_of[mi]
                                                                    for mi, (m, _, _) in enumerate(meshes))),
                               "draws": sum(1 for v in counts.values() if v), "bytes": payload})
    tile_doc = {
        "rules": "biomes.toml", "seed": SEED, "candidates": int(len(inst)), "instance_layout": LAYOUT,
        "classes": [{"index": k, "name": c["name"], "color_srgb": c["color_srgb"],
                     "scatter_slope_max_deg": float(c["scatter_slope_max_deg"]), "cells": int((cls == k).sum())}
                    for k, c in enumerate(rules["class"])],
        "mask": {"file": MASK_FILE, "format": "R8_UINT", "width": CELLS, "height": CELLS,
                 "bytes": len(files[MASK_FILE]), "sha256": _sha(files[MASK_FILE])},
        "meshes": mesh_doc,
    }
    return files, {"tile": tile_doc, "profiles": prof_doc}


def _bilinear(g: np.ndarray, fx: np.ndarray, fz: np.ndarray) -> np.ndarray:
    x0 = np.clip(np.floor(fx).astype(int), 0, g.shape[1] - 2)
    z0 = np.clip(np.floor(fz).astype(int), 0, g.shape[0] - 2)
    u, v = fx - x0, fz - z0
    return (g[z0, x0] * (1 - u) * (1 - v) + g[z0, x0 + 1] * u * (1 - v)
            + g[z0 + 1, x0] * (1 - u) * v + g[z0 + 1, x0 + 1] * u * v)


def read_instances(data: bytes) -> np.ndarray:
    """(N, 5) float32: x, y, z, heading_deg, scale."""
    return np.frombuffer(data, dtype="<f4").reshape(-1, 5)


def run(root: Path, aoi: str) -> None:
    files, doc = generate(root, aoi)
    d = config.dist_dir(root, aoi)
    d.mkdir(parents=True, exist_ok=True)
    for p in d.glob("scatter_*"):   # a mesh dropped from biomes.toml leaves no stale file behind
        if p.name not in files:
            p.unlink()
    for name, data in files.items():
        (d / name).write_bytes(data)
    config.write_json(config.build_dir(root, aoi) / "scatter.json", doc)
