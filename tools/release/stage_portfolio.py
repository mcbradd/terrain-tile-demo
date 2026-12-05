"""Stage the public portfolio site from a locally verified workbench build."""
import argparse
import json
from pathlib import Path
from shutil import copy2, copytree
from portfolio_field_scene import stage as stage_field_scenes

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("site", type=Path)
parser.add_argument("destination", type=Path)
args = parser.parse_args()
site, destination = args.site.resolve(), args.destination.resolve()
if destination == site or destination.is_relative_to(site) or destination.exists():
    parser.error("choose a new destination outside the generated site")

config = json.loads((site / "config.json").read_text(encoding="utf-8"))
if set(config["aois"]) != {"anza_borrego_01", "st_helens_01"}:
    parser.error("build both terrain areas before staging")
if not (site / "data/entities/library.json").is_file():
    parser.error("build the asset library before staging")
for key in ("video_url", "walkthrough_path"):
    config.pop(key, None)
config["portfolio"] = True
config["field_scenes"] = True
config["repo_url"] = "https://github.com/mcbradd/terrain-tile-demo"

destination.mkdir(parents=True)
for name in (".nojekyll", "app.js", "index.html", "styles.css", "workbench.css", "layer-help.js", "layer-help.css"):
    copy2(site / name, destination / name)
for name in ("assets", "data", "gallery", "library", "look", "report"):
    copytree(site / name, destination / name, ignore=lambda _, names: {
        entry for entry in names if Path(entry).suffix.lower() in {".mp4", ".webm", ".mov", ".map", ".vtt"}
    })
stage_field_scenes(Path(__file__).resolve().parents[2], destination / "data", config["aois"])
(destination / "config.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
