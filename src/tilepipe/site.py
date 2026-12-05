"""Commands `site` and `serve` (SPEC 13.9). Signatures are frozen: see contracts.md.

`build` bundles viewer/src with esbuild (the settings tests/viewer_check.mjs uses) and copies the viewer files,
look files, and every complete dist/<aoi>/ into site/. `serve` hosts site/ on 127.0.0.1.
"""
import functools
import json
import shutil
import subprocess
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from tilepipe import config
from tilepipe.config import EnvError, UsageError

KEEP = ("report", "config.json")  # report: kept when the AOI has no validation.json; config.json: set by [HUMAN] at G7
MIME = {".glb": "model/gltf-binary", ".bin": "application/octet-stream", ".js": "text/javascript",
        ".npy": "application/octet-stream", ".json": "application/json", ".map": "application/json", ".css": "text/css", ".html": "text/html",
        ".jpg": "image/jpeg"}
BUDGET_KEYS = ("terrain_tris_max", "frame_tris_max", "draw_calls_max", "texture_bytes_max")
VISITOR_CAPTURE_SOURCES = (
    "tools/capture/performance/session.mjs", "tools/capture/performance/queries.mjs",
    "tools/capture/performance/resources.mjs", "tools/capture/performance/validation.mjs",
)

# Reads one JSON options object on stdin. A node script is the one way to use esbuild's API from Python, and it
# is the same API tests/viewer_check.mjs calls.
_BUNDLE_JS = "import {build} from 'esbuild';" \
    "let s='';for await(const c of process.stdin)s+=c;" \
    "const opts=JSON.parse(s);await build({...opts,bundle:true,format:opts.format??'iife',target:'es2020',minify:true,sourcemap:true," \
    "loader:{'.glsl':'text'},logLevel:'warning'});"


def _label(name: str) -> str:
    """HUD label from the profile name: `mobile_ar` is `Mobile AR`, `integrated_laptop` is `Integrated Laptop`."""
    return " ".join(w.upper() if len(w) <= 2 else w.capitalize() for w in name.split("_"))


def _profile_info(root: Path) -> dict:
    """Per-profile facts for the viewer. tile.json does not carry them (Deviations D-08, D-09, D-27): class
    description, budget limits, `[look] default`, `[hud] order`, texture samples (the viewer's anisotropy), and the
    HUD label."""
    return {name: {"description": p["class"]["description"], "budget": {k: p["budget"][k] for k in BUDGET_KEYS},
                   "look": p["look"]["default"], "order": p.get("hud", {}).get("order", 0),
                   "samples": p["budget"]["terrain_tex_samples_max"], "label": _label(name),
                   "projection": {"distance_m": p["lod"]["view_distance_m"], "exaggeration": p["lod"]["exaggeration"],
                                  "ppd": p["lod"]["ppd"], "target_px": p["lod"]["pixel_error"]}}
            for name, p in config.load_profiles(root).items()}


def _bundle(root: Path, out: Path) -> None:
    node = shutil.which("node")
    if not node:
        raise EnvError("node was not found on PATH")
    opts = {"entryPoints": [str(root / "viewer" / "src" / "hud.js")], "outfile": str(out / "app.js"),
            "define": {"__TILEPIPE_PROFILES__": json.dumps(_profile_info(root), sort_keys=True)}}
    r = subprocess.run([node, "--input-type=module", "-e", _BUNDLE_JS], cwd=root, input=json.dumps(opts),
                       capture_output=True, text=True)
    log = root / "build" / "logs" / "esbuild.log"   # 3.3 rule 7; no timestamps, so the log is reproducible
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text(f"exit {r.returncode}" + chr(10) + f"{r.stdout}{r.stderr}", encoding="utf-8", newline=chr(10))
    if r.returncode:
        raise EnvError(f"esbuild failed:\n{r.stdout}{r.stderr}")


def _copy(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)


def _workbench(root: Path, out: Path, hosted: dict) -> None:
    """Share one shell across root, Assets and Evidence routes."""
    source = root / "viewer" / "src" / "ui"
    styles = ("theme.css", "components/components.css", "scene/workbench.css", "scene/inspector.css",
              "scene/budget-comparison.css", "assets/assets.css",
              "evidence/evidence.css", "display/display.css")
    styles_text = "\n".join((source / name).read_text(encoding="utf-8") for name in styles)
    (out / "workbench.css").write_text(styles_text, encoding="utf-8", newline="\n")
    shell = (out / "index.html").read_text(encoding="utf-8")
    for route in ("library", "report", *(f"report/{aoi}" for aoi in hosted)):
        target = out / route / "index.html"
        target.parent.mkdir(parents=True, exist_ok=True)
        base = "../" * (route.count("/") + 1)
        target.write_text(shell.replace('<base href="./">', f'<base href="{base}">', 1),
                          encoding="utf-8", newline="\n")


def _gallery(root: Path, out: Path) -> None:
    """Publish the independently labeled component verification surface."""
    source = root / "viewer" / "src" / "ui"
    destination = out / "gallery"
    _copy(source / "gallery.html", destination / "index.html")
    for name in ("theme.css", "components/components.css", "scene/workbench.css", "scene/inspector.css",
                 "scene/budget-comparison.css"):
        _copy(source / name, destination / name)
    opts = {"entryPoints": [str(source / "gallery.js")], "outfile": str(destination / "gallery.js"),
            "format": "esm"}
    result = subprocess.run([shutil.which("node"), "--input-type=module", "-e", _BUNDLE_JS], cwd=root,
                            input=json.dumps(opts), capture_output=True, text=True)
    (root / "build" / "logs" / "gallery-esbuild.log").write_text(
        f"exit {result.returncode}\n{result.stdout}{result.stderr}", encoding="utf-8")
    if result.returncode:
        raise EnvError(f"gallery esbuild failed:\n{result.stdout}{result.stderr}")


def _walkthrough(root: Path, out: Path) -> None:
    source = root / "viewer" / "src" / "media"
    target = out / "walkthrough"
    _copy(source / "index.html", target / "index.html")
    _copy(source / "player.css", target / "player.css")
    _copy(source / "transcript.js", target / "transcript.js")
    opts = {"entryPoints": [str(source / "entry.js")], "outfile": str(target / "player.js")}
    result = subprocess.run([shutil.which("node"), "--input-type=module", "-e", _BUNDLE_JS], cwd=root,
                            input=json.dumps(opts), capture_output=True, text=True)
    (root / "build" / "logs" / "walkthrough-esbuild.log").write_text(
        f"exit {result.returncode}\n{result.stdout}{result.stderr}", encoding="utf-8")
    if result.returncode:
        raise EnvError(f"walkthrough esbuild failed:\n{result.stdout}{result.stderr}")


def _complete(dist: Path) -> list[str] | None:
    """Files of one AOI that the site hosts, or None if dist/<aoi>/ is not complete (13.9)."""
    tile_json = dist / "tile.json"
    if not tile_json.exists():
        return None
    tile = json.loads(tile_json.read_text(encoding="utf-8"))
    files = ["tile.json", "scene.json", *(t["file"] for t in tile["textures"]),
             *(b["file"] for p in tile["profiles"].values() for b in p["batches"])]
    if tile.get("terrain_geometry"):
        startup_path = dist / "startup.json"
        if not startup_path.is_file():
            return None
        startup = json.loads(startup_path.read_text(encoding="utf-8"))
        files += ["startup.json", *(b["file"] for b in startup["batches"]),
                  *(t["file"] for t in startup["textures"]),
                  *(level["file"] for chunk in tile["chunks"] for level in chunk["lods"])]
    sc = tile.get("scatter")   # extension stage scatter (Deviation D-23)
    if sc:
        files += [sc["mask"]["file"], *(f for m in sc["meshes"] for f in (m["file"], m["instances_file"]))]
    if tile.get("layers"):   # extension stage layers (Deviation D-26)
        files += [tile["layers"]["streams"]["file"], tile["layers"]["track"]["file"]]
    if "map_context" in tile:
        from tilepipe import map_context
        files += map_context.check_outputs(dist, tile["map_context"])
    return files if all((dist / f).exists() for f in files) else None


def build(root: Path, aoi: str) -> None:
    dist, out = root / "dist", root / "site"
    aois = sorted(d.name for d in dist.iterdir() if d.is_dir() and d.name != "entities") if dist.is_dir() else []
    todo = {a: _complete(dist / a) for a in aois}
    if todo.get(aoi) is None:
        raise UsageError(f"dist/{aoi}/ is not complete; run `uv run tilepipe build` first")
    out.mkdir(exist_ok=True)
    for p in out.iterdir():
        if p.name not in KEEP:
            shutil.rmtree(p) if p.is_dir() else p.unlink()
    _bundle(root, out)
    _gallery(root, out)
    _walkthrough(root, out)
    for name in ("index.html", "styles.css", "layer-help.js", "layer-help.css"):
        _copy(root / "viewer" / name, out / name)
    (out / ".nojekyll").write_bytes(b"")
    cfg_path = out / "config.json"  # the viewer reads `aoi` from here when the URL has no ?aoi= (17.14, D-16),
    # and fetches assets/room.jpg only when `room` is true
    cfg = {"video_url": "", "repo_url": "", **(json.loads(cfg_path.read_text(encoding="utf-8")) if cfg_path.exists() else {})}
    # The normal workbench resolves route defaults from exactly this hosted catalog.
    hosted_tiles = {a: json.loads((dist / a / "tile.json").read_text(encoding="utf-8"))
                    for a, files in todo.items() if files is not None}
    hosted = {a: tile["name"] for a, tile in hosted_tiles.items()}
    contexts = {a: sorted(tile["profiles"]) for a, tile in hosted_tiles.items()}
    reports = {a: f"report/technical-{a}.html" for a in hosted if (dist / a / "validation.json").is_file()}
    for publication_only in ("evidence", "sourceCommit", "unity_path"):
        cfg.pop(publication_only, None)
    public_config = {**cfg, "aoi": aoi, "aois": hosted, "contexts": contexts, "reports": reports,
                     "walkthrough_path": "walkthrough/", "room": (root / "assets" / "room.jpg").exists(),
                     "asset_revisions": False, "asset_workflows": False}
    config.write_json(cfg_path, public_config)
    for name in ("room.jpg", "fallback.jpg"):  # [HUMAN] files; copied only when present
        if (root / "assets" / name).exists():
            _copy(root / "assets" / name, out / "assets" / name)
        else:
            print(f"site: assets/{name} is absent and is not created here")
    for name in ("softbox.hdr", "daylight.hdr"):
        source = root / "assets" / "studio" / name
        if source.is_file():
            _copy(source, out / "assets" / "studio" / name)
    for look in sorted((root / "look").glob("*.json")):
        _copy(look, out / "look" / look.name)
    for a, files in sorted(todo.items()):
        if files is None:
            print(f"site: skipped dist/{a}/ (incomplete)")
            continue
        for f in [*files, "validation.json"]:
            if (dist / a / f).exists():
                _copy(dist / a / f, out / "data" / a / f)
            else:
                print(f"site: dist/{a}/{f} is absent; run `uv run tilepipe validate`")
        from tilepipe.source_grid import publish
        publish(root, a, hosted_tiles[a], out / "data" / a)
    # Render inspected reports at the same depth as the legacy report for its relative links.
    from tilepipe.report.render import render
    for place, path in reports.items():
        validation = json.loads((dist / place / "validation.json").read_text(encoding="utf-8"))
        rendered = render(root, place, validation, root / "build" / "report-staging" / place)
        _copy(rendered, out / path)
        if place == aoi:
            _copy(rendered, out / "report" / "technical.html")
    from tilepipe.report.health import render_health   # own page, so the report keeps its 12 sections (14.1)
    render_health(root)
    from tilepipe.report.measurements import render_measurements   # device measurements page (D-27)
    render_measurements(root)
    ents = dist / "entities"
    if ents.is_dir():
        for f in sorted(ents.glob("*/entity.json")):
            for g in [f, *sorted(f.parent.glob("*.glb")), *sorted(f.parent.glob("*_thumb.png")),
                      *sorted(f.parent.glob("brief.md"))]:
                _copy(g, out / "data" / "entities" / f.parent.name / g.name)
        if (ents / "library.json").exists():   # entity library catalog (D-25)
            from tilepipe import library
            _copy(ents / "library.json", out / "data" / "entities" / "library.json")
            catalog = library.write_catalog(out)
            if catalog:
                catalog.replace(catalog.with_name("catalog.html"))
    else:
        print("site: dist/entities is absent; run `uv run tilepipe entities`. The viewer draws no entities.")
    from tilepipe.public_asset_evidence import publish_asset_evidence
    public_config.update(publish_asset_evidence(root, out))
    from tilepipe.tripo_originals import publish as publish_tripo_originals
    publish_tripo_originals(root, out)
    # Presentation previews are separate from immutable authoring/evidence thumbnails.
    preview_root = root / "assets" / "studio" / "previews"
    if (preview_root / "manifest.json").exists():
        previews = json.loads((preview_root / "manifest.json").read_text(encoding="utf-8"))
        for filename, key in (("library.json", "entities"), ("revisions.json", "assets")):
            index_path = out / "data" / "entities" / filename
            if not index_path.exists():
                continue
            index = json.loads(index_path.read_text(encoding="utf-8"))
            for row in index[key]:
                preview = previews.get(row["id"])
                descriptor_digest = row.get("content_sha256") or row.get("descriptor", {}).get("sha256")
                if preview and preview["descriptor_sha256"] == descriptor_digest:
                    name = preview["file"]
                    _copy(preview_root / name, out / "data" / "entities" / "studio-previews" / name)
                    row["studio_thumbnail"] = f"studio-previews/{name}"
            index_path.write_text(json.dumps(index, indent=2) + "\n", encoding="utf-8")
    config.write_json(cfg_path, public_config)
    _workbench(root, out, hosted)
    print(f"site: wrote {out.name}/")


class _Handler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, **MIME}

    def log_message(self, *args) -> None:  # one line per request is noise here
        pass


class _Server(ThreadingHTTPServer):
    allow_reuse_address = False  # on Windows reuse lets a second server share a busy port
    request_queue_size = 128  # the default backlog of 5 resets connections when a page opens ~20 at once on Windows

    def handle_error(self, request, client_address) -> None:  # a browser closing a connection is not an error
        pass


def make_server(root: Path, port: int = 8000) -> ThreadingHTTPServer:
    site = root / "site"
    if not (site / "index.html").exists():
        raise UsageError("site/ is empty; run `uv run tilepipe site` first")
    return _Server(("127.0.0.1", port), functools.partial(_Handler, directory=str(site)))


def serve(root: Path, port: int = 8000) -> None:
    server = make_server(root, port)
    print(f"Serving site/ at http://127.0.0.1:{server.server_address[1]}/ (Ctrl+C to stop)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
