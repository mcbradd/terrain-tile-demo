# Terrain Workbench

I built a browser-based terrain workbench to make the decisions behind a real-time scene visible. Explore two real places, change the geometry budget, and inspect what the pipeline built across three hardware budget profiles.

**[Open the live workbench](https://mcbradd.github.io/terrain-tile-demo/)** · [Browse the asset library](https://mcbradd.github.io/terrain-tile-demo/library/) · [Live evidence](https://mcbradd.github.io/terrain-tile-demo/report/) · [Technical notes](docs/DECISIONS.md) · [Data and asset credits](docs/PROVENANCE.md)

[![Terrain Workbench showing Anza-Borrego in the browser](docs/img/workbench-anza.jpg)](https://mcbradd.github.io/terrain-tile-demo/)

### Try it in two minutes

Open **Quick guide** for four steps you can take at your own pace, or explore the terrain directly.

1. **Pick a place.** Start in Anza-Borrego, then switch to Mount St. Helens. Open the source details to see where the elevation came from and how it was prepared.
2. **Change the budget.** Compare profiles and look at terrain detail and reported geometric error. Each profile defines a target budget. In **Layers → Asset display scale**, choose **1×** for real-world proportions to the terrain or magnify all props together.
3. **Inspect a prop.** Choose a model from the asset library to compare its levels of detail, materials and source records.

### Scale on the table

Each terrain area spans 10.24 km and uses a 1:8,000 map scale. A 5 m truck is 0.625 mm long at 1× on the model. At the 40× overview setting it reads as 25 mm, alongside a 1.36 m quadrotor at 6.8 mm and a 3.1 m water tank at 15.5 mm tall. A shared multiplier preserves the proportions between those models. The terrain relief and the quadrotor's visual hover cue have separate scales.

### What I built

**Three hardware profiles.** The profiles are design budgets derived from public guidance.

| Area | What you can inspect |
| --- | --- |
| Terrain | Two public USGS elevation crops, source records, slope and cross-sections |
| Map layers | USDA NAIP aerial photography (2024 Anza-Borrego; 2023 Mount St. Helens) and USGS roads and trails; no rail records were found in either queried area |
| Real-time art | Eight Tripo-generated PBR assets with Blender-processed levels of detail. Seven are field props and one is an inspection-only scan reference. |
| Quality checks | Geometry and export validation, plus measurements with their scope identified |
| Asset workflow | A rejected export, its correction, and an example revision rollback |

I directed the project, including the pipeline design, art direction, and verification criteria. I used AI coding agents and image-to-model tools during production. The [verification notes](docs/VERIFICATION.md) describe the checks and their limits. No headset performance was measured.

### Build it locally

With Python, uv, and Node installed, run these commands from the repository root.

```powershell
uv sync --locked --no-build
npm ci
uv run --locked tilepipe all --aoi anza_borrego_01 --no-blender
uv run --locked tilepipe all --aoi st_helens_01 --no-blender
uv run --locked tilepipe serve
```

Open the address printed by the last command. Remove `--no-blender` to run the source and export gates with Blender 5.2. The two elevation crops ship with the repository. See the [verification guide](docs/VERIFICATION_GUIDE.md) and [data licenses](DATA_LICENSE.md) for the details.

Map imagery and travel inputs are also pinned in `data/source/`. Normal builds use those local files; `uv run --locked python tools/fetch_map_sources.py --refresh` explicitly reacquires them from the public sources. See [map provenance](docs/PROVENANCE.md) for acquisition dates, resolution, counts, and coverage limits.
