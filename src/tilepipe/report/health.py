"""Pipeline health page: site/report/health.html from the committed history file docs/health_history.json.

Each record is one validate run: commit, date, AOI, PASS/WARN/FAIL/SKIP counts, FAIL rows that fixtures expect, and
build seconds. The history lives outside dist/ (SPEC 6.7, 17.13). The page is inline SVG, no script, no request.
"""
import json
from pathlib import Path

import jinja2
from markupsafe import Markup

from tilepipe import config

HISTORY = Path("docs") / "health_history.json"
KEEP_RUNS = 30   # the chart shows the newest runs; the file keeps them all
PANELS = (("PASS", "pass", "#7BD88F"), ("WARN", "warn", "#FFD166"), ("FAIL", "fail", "#FF6B6B"),
          ("Build seconds", "build_seconds", "#FF7A1A"))


def load(root: Path) -> list[dict]:
    f = root / HISTORY
    return json.loads(f.read_text(encoding="utf-8"))["runs"] if f.exists() else []


def record(root: Path, aoi: str) -> dict:
    """Append the current validate result (dist/<aoi>/validation.json plus build_info.json) to the history.

    A second record for the same commit and AOI replaces the first, so reruns do not add rows.
    """
    from tilepipe.report.render import _commit
    results = json.loads((config.dist_dir(root, aoi) / "validation.json").read_text(encoding="utf-8"))["results"]
    n = {s: sum(r["status"] == s for r in results) for s in ("PASS", "WARN", "FAIL", "SKIP")}
    info_f = config.build_dir(root, aoi) / "build_info.json"
    info = json.loads(info_f.read_text(encoding="utf-8")) if info_f.exists() else {}
    run = {"aoi": aoi, "commit": _commit(root), "date": (info.get("finished_utc") or "not recorded")[:10],
           "pass": n["PASS"], "warn": n["WARN"], "fail": n["FAIL"], "skip": n["SKIP"],
           "fail_expected_by_fixtures": sum(r["status"] == "FAIL" and r["scope"].startswith("fixture:")
                                            for r in results),
           "build_seconds": round(info.get("total_seconds", 0.0), 1)}
    runs = [r for r in load(root) if (r["commit"], r["aoi"]) != (run["commit"], aoi)] + [run]
    config.write_json(root / HISTORY, {"schema": 1, "runs": runs})
    return run


def _panel(runs: list[dict], title: str, key: str, color: str, x0: int) -> str:
    w, top, base = 210, 22, 120
    top_v = max([r[key] for r in runs] + [1])
    step = (w - 40) / len(runs)
    bw = min(40.0, step * 0.7)
    out = [f'<text x="{x0}" y="14" class="t">{title}</text>',
           f'<line x1="{x0 + 30}" y1="{base}" x2="{x0 + w}" y2="{base}" class="ax"/>',
           f'<text x="{x0 + 26}" y="{base}" class="l" text-anchor="end">0</text>',
           f'<text x="{x0 + 26}" y="{top + 4}" class="l" text-anchor="end">{top_v:g}</text>']
    for i, r in enumerate(runs):
        bh = (base - top) * r[key] / top_v
        x = x0 + 34 + i * step
        out.append(f'<rect x="{x:.1f}" y="{base - bh:.1f}" width="{bw:.1f}" height="{bh:.1f}" fill="{color}">'
                   f'<title>{r["commit"]}: {r[key]:g}</title></rect>')
        if len(runs) <= 8:
            out.append(f'<text x="{x + bw / 2:.1f}" y="{base + 14}" class="l" text-anchor="middle">{r["commit"]}</text>')
    return "".join(out)


def svg(runs: list[dict]) -> Markup:
    runs = runs[-KEEP_RUNS:]
    body = "".join(_panel(runs, t, k, c, 10 + i * 235) for i, (t, k, c) in enumerate(PANELS)) if runs else ""
    return Markup('<svg viewBox="0 0 950 150" width="950" height="150" role="img" aria-labelledby="hc-t hc-d">'
                  '<title id="hc-t">Validation results and build time per recorded run</title>'
                  '<desc id="hc-d">Four bar charts, oldest run on the left: PASS count, WARN count, FAIL count, '
                  'and build seconds. The table below lists the same numbers.</desc>'
                  f'{body}</svg>')


def render_health(root: Path, out_dir: Path | None = None) -> Path:
    env = jinja2.Environment(loader=jinja2.FileSystemLoader(Path(__file__).parent), autoescape=True,
                             trim_blocks=True, lstrip_blocks=True, undefined=jinja2.StrictUndefined)
    runs = load(root)
    html = env.get_template("health.html.j2").render(runs=runs, chart=svg(runs)).replace(chr(0x2014), "-")
    out = (out_dir or root / "site" / "report") / "health.html"
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", encoding="utf-8", newline="\n") as f:
        f.write(html)
    return out
