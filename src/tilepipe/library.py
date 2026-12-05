"""Entity library (Deviation D-25): LOD screen-space error, library manifest, and catalog page.

`dist/entities/library.json` indexes every exported entity with its version, content hash, thumbnail, and per-LOD
triangles and error, so a viewer or engine reads one file. `tilepipe site` renders it as `site/library/index.html`.

LOD error is measured the way 8.3 measures terrain error: a ground error in meters projected to pixels at the
viewing case. For a token, the ground error is scaled to the table by `token_table_size_m / largest dimension`, and
each LOD n is viewed at entity_lods.toml's `view_distance_m` and `ppd` for n (8.4).
"""
import html
import json
import math
from pathlib import Path

import numpy as np

from tilepipe import config, glb
from tilepipe.entity_budget import triangle_limits
from tilepipe.hashing import sha256_file

GENERATOR = "tilepipe 1.0.0"
LIBRARY = "library.json"
BLOCK = 256   # vertices per distance block, bounds memory to BLOCK x triangles x 3


def _closest(p: np.ndarray, a: np.ndarray, b: np.ndarray, c: np.ndarray) -> np.ndarray:
    """Distance from each point p (P,3) to each triangle (T,3 each), shape (P, T). Ericson 5.1.5, vectorized."""
    p = p[:, None, :]
    ab, ac, ap = b - a, c - a, p - a
    d1, d2 = (ab * ap).sum(-1), (ac * ap).sum(-1)
    bp = p - b
    d3, d4 = (ab * bp).sum(-1), (ac * bp).sum(-1)
    cp = p - c
    d5, d6 = (ab * cp).sum(-1), (ac * cp).sum(-1)
    va, vb, vc = d3 * d6 - d5 * d4, d5 * d2 - d1 * d6, d1 * d4 - d3 * d2
    with np.errstate(divide="ignore", invalid="ignore"):
        den = va + vb + vc
        v, w = np.nan_to_num(vb / den), np.nan_to_num(vc / den)
        q = a + ab * v[..., None] + ac * w[..., None]                                   # interior
        t_ab = np.nan_to_num(d1 / (d1 - d3))
        t_ac = np.nan_to_num(d2 / (d2 - d6))
        t_bc = np.nan_to_num((d4 - d3) / ((d4 - d3) + (d5 - d6)))
    regions = [  # later entries win, so vertex regions override edge regions, edges override the interior
        ((va <= 0) & (d4 - d3 >= 0) & (d5 - d6 >= 0), b + (c - b) * t_bc[..., None]),
        ((vb <= 0) & (d2 >= 0) & (d6 <= 0), a + ac * t_ac[..., None]),
        ((vc <= 0) & (d1 >= 0) & (d3 <= 0), a + ab * t_ab[..., None]),
        ((d6 >= 0) & (d5 <= d6), np.broadcast_to(c, q.shape)),
        ((d3 >= 0) & (d4 <= d3), np.broadcast_to(b, q.shape)),
        ((d1 <= 0) & (d2 <= 0), np.broadcast_to(a, q.shape)),
    ]
    for mask, pt in regions:
        q = np.where(mask[..., None], pt, q)
    return np.linalg.norm(p - q, axis=-1)


def _one_sided(pts: np.ndarray, pos: np.ndarray, idx: np.ndarray) -> float:
    tri = pos[idx.reshape(-1, 3)]
    a, b, c = tri[:, 0], tri[:, 1], tri[:, 2]
    pts = np.unique(pts, axis=0)
    return max(float(_closest(pts[i:i + BLOCK], a, b, c).min(axis=1).max()) for i in range(0, len(pts), BLOCK))


def lod_error_m(lod0: tuple[np.ndarray, np.ndarray], lod: tuple[np.ndarray, np.ndarray]) -> float:
    """Two-sided vertex-to-surface distance between two (positions, indices) meshes, meters."""
    (p0, i0), (p1, i1) = ((np.asarray(p, np.float64), np.asarray(i, np.int64)) for p, i in (lod0, lod))
    return max(_one_sided(p0, p1, i1), _one_sided(p1, p0, i0))


def error_px(e_m: float, largest_m: float, lod: dict, token_m: float) -> float:
    """8.3's inverse with the token scale: degrees(atan(e * token / largest / d)) * ppd."""
    return math.degrees(math.atan(e_m * token_m / largest_m / lod["view_distance_m"])) * lod["ppd"]


def pixel_error_max(profiles: dict, lod: dict) -> float:
    """The terrain tolerance (8.5 `pixel_error`) of the profiles whose display density equals the LOD's `ppd`, the
    strictest if several match, or the strictest of all profiles if none does. With the committed files LOD 0
    (25 ppd) gets workstation's 1.0 px and LOD 1 and 2 (30 ppd) get mobile_ar's 2.0 px."""
    same = [float(p["lod"]["pixel_error"]) for p in profiles.values() if float(p["lod"]["ppd"]) == float(lod["ppd"])]
    return min(same or [float(p["lod"]["pixel_error"]) for p in profiles.values()])


def largest_m(entity_doc: dict) -> float:
    b = entity_doc["bbox_m"]
    return max(hi - lo for lo, hi in zip(b["min"], b["max"]))


def lod_errors(files: list[Path], big: float, entity_lods: dict) -> list[tuple[float, float]]:
    """(error_m, error_px) per LOD GLB in `files`, LOD 0 first, for an entity whose largest dimension is `big`.
    LOD 0 is (0, 0)."""
    meshes = [glb.read_mesh(f) for f in files]
    out = []
    for n, m in enumerate(meshes):
        e = 0.0 if n == 0 else lod_error_m(meshes[0], m)
        out.append((e, error_px(e, big, entity_lods["lod"][n], entity_lods["token_table_size_m"])))
    return out


def _gate(records: list[dict]) -> str:
    st = {r["status"] for r in records}
    return next((s for s in ("FAIL", "WARN") if s in st), "PASS" if "PASS" in st else "SKIP")


def entry(root: Path, ent: str, gates: dict | None = None, profiles: dict | None = None) -> dict:
    """One library entry from dist/entities/<ent>/."""
    d = root / "dist" / "entities" / ent
    doc = json.loads((d / "entity.json").read_text(encoding="utf-8"))
    lods_cfg = config.load_entity_lods(root)
    profiles = profiles or config.load_profiles(root)
    meta = lods_cfg.get("library", {}).get(ent, {})
    limits = triangle_limits(lods_cfg, ent, doc.get("revision"))
    thumb = d / f"{ent}_thumb.png"
    errs = lod_errors([d / lod["file"] for lod in doc["lods"]], largest_m(doc), lods_cfg)
    return {
        "id": ent, "name": meta.get("name", ent), "class": doc["class"], "version": meta.get("version", 0),
        "usage_domain": doc.get("usage_domain", "scene"),
        "entity_json": f"{ent}/entity.json", "content_sha256": sha256_file(d / "entity.json"),
        "thumbnail": f"{ent}/{thumb.name}" if thumb.exists() else None,
        "thumbnail_sha256": sha256_file(thumb) if thumb.exists() else None,
        "bbox_m": doc["bbox_m"],
        "lods": [{"n": lod["n"], "file": f"{ent}/{lod['file']}", "tris": lod["tris"],
                  "tris_max": limits[lod["n"]], "error_m": round(e, 6), "error_px": round(px, 6),
                  "error_px_max": pixel_error_max(profiles, lods_cfg["lod"][lod["n"]]),
                  "sha256": lod["sha256"]} for lod, (e, px) in zip(doc["lods"], errs)],
        "gates": gates or {"source": "SKIP", "deliverable": "SKIP"},
    }


def write(root: Path, ids: list[str], records: list[dict]) -> Path:
    """Write dist/entities/library.json. `records` are source and deliverable gate results for these entities."""
    def gates(ent):
        rows = [r for r in records if r["scope"] == f"entity:{ent}"]
        return {"source": _gate([r for r in rows if r["rule"].startswith("ENT-")]),
                "deliverable": _gate([r for r in rows if r["rule"].startswith("ENTD-")])}
    doc = {"schema": 1, "generator": GENERATOR,
           "entities": [entry(root, e, gates(e)) for e in sorted(ids)]}
    config.check_schema(doc, "library", LIBRARY)
    path = root / "dist" / "entities" / LIBRARY
    config.write_json(path, doc)
    return path


# ---------------------------------------------------------------- catalog page

_CSS = """body{margin:0;font:13px/1.5 system-ui,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#14161a}
main{max-width:1040px;margin:0 auto;padding:24px 16px 48px}h1{font-size:22px;margin:0 0 4px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:16px;margin-top:16px}
.card{border:1px solid #d5d8dc;border-radius:8px;padding:12px}.card img{display:block;margin:0 auto;width:192px;
height:192px;background:#f4f5f6;border-radius:6px}h2{font-size:15px;margin:8px 0 0}table{border-collapse:collapse;
width:100%;margin:6px 0}th,td{text-align:right;padding:2px 6px;border-bottom:1px solid #d5d8dc}th:first-child,
td:first-child{text-align:left}code{font-size:11px;word-break:break-all}.muted{color:#5d636b}
.chip{display:inline-block;padding:0 8px;border-radius:6px;font-weight:600}.PASS{background:#7BD88F}
.WARN{background:#FFD166}.FAIL{background:#FF6B6B}.SKIP{background:#d5d8dc}"""


def catalog_html(lib: dict) -> str:
    """Static page, one card per entity. Every URL is relative to site/library/; no off-origin request."""
    e = html.escape
    metric = lambda value, precision: 'Unavailable' if value is None else f'{value:.{precision}f}'
    cards = []
    for ent in lib["entities"]:
        img = (f'<img alt="{e(ent["name"])}, LOD 0" src="../data/entities/{e(ent["thumbnail"])}">'
               if ent["thumbnail"] else '<p class="muted">No thumbnail.</p>')
        rows = "".join(f'<tr><td>LOD {lod["n"]}</td><td>{lod["tris"]:,} / {lod["tris_max"]:,}</td>'
                       f'<td>{metric(lod["error_m"], 4)}</td><td>{metric(lod["error_px"], 2)} / {lod["error_px_max"]:g}</td></tr>' for lod in ent["lods"])
        g = ent["gates"]
        cards.append(
            f'<section class="card" id="{e(ent["id"])}">{img}<h2>{e(ent["name"])}</h2>'
            f'<div class="muted"><code>{e(ent["id"])}</code>, class {e(ent["class"])}, version {ent["version"]}</div>'
            f'<table><tr><th>LOD</th><th>Tris / limit</th><th>Error m</th><th>Error px / limit</th></tr>{rows}</table>'
            f'<div>Source gate <span class="chip {e(g["source"])}">{e(g["source"])}</span> '
            f'Deliverable gate <span class="chip {e(g["deliverable"])}">{e(g["deliverable"])}</span></div>'
            f'<div class="muted">Content hash <code>{e(ent["content_sha256"])}</code></div>'
            f'<div><a href="../data/entities/{e(ent["entity_json"])}">entity.json</a></div></section>')
    return ("<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n"
            "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
            f"<title>Entity library</title>\n<link rel=\"icon\" href=\"data:,\">\n<style>{_CSS}</style>\n</head>\n<body>\n<main>\n"
            "<h1>Entity library</h1>\n"
            f"<p>{len(lib['entities'])} assets. Tripo assets use unchanged Studio exports at LOD0 and authored reduced LODs. Each LOD shows "
            "triangles against its limit and its geometric error against LOD 0, in meters and in pixels at the "
            "LOD's viewing case (8.3, 8.4), checked by rule ENTD-07. Index: "
            "<a href=\"../data/entities/library.json\">library.json</a>. "
            "<a href=\"../report/\">Validation report</a>. <a href=\"../\">Viewer</a>.</p>\n"
            f"<div class=\"grid\">\n{chr(10).join(cards)}\n</div>\n</main>\n</body>\n</html>\n")


def write_catalog(site: Path) -> Path | None:
    """site/library/index.html from site/data/entities/library.json, or None when the library is absent."""
    src = site / "data" / "entities" / LIBRARY
    if not src.exists():
        return None
    out = site / "library" / "index.html"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(catalog_html(json.loads(src.read_text(encoding="utf-8"))), encoding="utf-8", newline="\n")
    return out
