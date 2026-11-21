"""Device measurements page (Deviation D-27): site/report/measurements.html from docs/measurements, one saved
bench.json per device. Its own page, so the report keeps its 12 sections (14.1). Inline SVG, no script, no request."""
import json
import re
from pathlib import Path

import jinja2

from tilepipe import config
from tilepipe.config import UsageError

DIR = Path("docs") / "measurements"
PERSONAL = re.compile(r"[A-Za-z]:[\\/]|/(?:Users|home)/|@[\w.-]+\.\w+")  # a drive path, a home path, an address
_REQUIRED = ("user_agent", "device_label", "canvas", "profiles")
_PROFILE_KEYS = ("live_tris", "live_draws", "frame_ms_p50", "frame_ms_p95", "frac_longer_than_1p5_median")


def _strings(v):
    if isinstance(v, str):
        yield v
    elif isinstance(v, dict):
        for x in v.values():
            yield from _strings(x)
    elif isinstance(v, list):
        for x in v:
            yield from _strings(x)


def check(doc: dict, what: str) -> None:
    """Raise UsageError unless `doc` is a bench.json with a device label, and holds no path or address."""
    if not isinstance(doc, dict) or any(k not in doc for k in _REQUIRED):
        raise UsageError(f"{what}: not a bench.json with {', '.join(_REQUIRED)}; rerun bench mode on the device")
    if not isinstance(doc["profiles"], dict) or not doc["profiles"]:
        raise UsageError(f"{what}: no profiles")
    for name, p in doc["profiles"].items():
        missing = [k for k in _PROFILE_KEYS if k not in p]
        if missing:
            raise UsageError(f"{what}: profile {name} lacks {', '.join(missing)}")
    bad = next((s for s in _strings(doc) if PERSONAL.search(s)), None)
    if bad:
        raise UsageError(f"{what}: a string looks like a path or an address and is not stored: {bad[:40]}")


def slug(label: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")[:60] or "device"


def add(root: Path, src: Path) -> Path:
    """Check a saved bench.json and store it as docs/measurements/<device label slug>.json (the same device replaces)."""
    doc = json.loads(src.read_text(encoding="utf-8"))
    check(doc, src.name)
    out = root / DIR / f"{slug(doc['device_label'])}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    config.write_json(out, doc)
    return out


def load(root: Path) -> list[dict]:
    d = root / DIR
    return [json.loads(f.read_text(encoding="utf-8")) for f in sorted(d.glob("*.json"))] if d.is_dir() else []


def _rows(root: Path, doc: dict) -> list[dict]:
    budgets = {n: p["budget"] for n, p in config.load_profiles(root).items()}
    rows = []
    for name, p in doc["profiles"].items():
        b = budgets.get(name)
        rows.append({"name": name, **p, "tris_max": b and b["frame_tris_max"], "draws_max": b and b["draw_calls_max"],
                     "gpu": f"{p['gpu_ms_p50']:g} / {p['gpu_ms_p95']:g}" if "gpu_ms_p50" in p else "unavailable"})
    return rows


def bars(sus: dict) -> dict:
    """Geometry for the chart of the p95 frame time per window, oldest on the left, so a rise shows as a trend."""
    w = sus["windows"]
    top = max([x["frame_ms_p95"] for x in w] + [1.0])
    step = 600 / max(len(w), 1)
    bw = min(40.0, step * 0.7)
    out = []
    for i, x in enumerate(w):
        h = 94 * x["frame_ms_p95"] / top
        px = 44 + i * step
        out.append({"x": round(px, 1), "y": round(120 - h, 1), "w": round(bw, 1), "h": round(h, 1),
                    "lx": round(px + bw / 2, 1), "label": f"{x['t_start_s']:g}",
                    "tip": f"{x['t_start_s']:g} s: p95 {x['frame_ms_p95']:g} ms"})
    return {"top": f"{top:g}", "bars": out, "labels": len(w) <= 24}


def render_measurements(root: Path, out_dir: Path | None = None) -> Path:
    env = jinja2.Environment(loader=jinja2.FileSystemLoader(Path(__file__).parent), autoescape=True,
                             trim_blocks=True, lstrip_blocks=True, undefined=jinja2.StrictUndefined)
    devices = [{"doc": d, "rows": _rows(root, d), "chart": bars(d["sustained"]) if d.get("sustained") else None}
               for d in load(root)]
    phone = any(re.search(r"Android|iPhone|Mobile", d["doc"]["user_agent"]) for d in devices)
    html = env.get_template("measurements.html.j2").render(devices=devices, phone_measured=phone).replace(chr(0x2014), "-")
    out = (out_dir or root / "site" / "report") / "measurements.html"
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", encoding="utf-8", newline=chr(10)) as f:
        f.write(html)
    return out
