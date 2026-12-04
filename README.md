# Terrain Workbench

I built a browser-based terrain workbench to make the decisions behind a real-time scene visible. Explore two real places, change the geometry budget, and inspect what the pipeline built across three hardware budget profiles.

**[Open the live workbench](https://mcbradd.github.io/terrain-tile-demo/)** · [Inspect the generator](https://mcbradd.github.io/terrain-tile-demo/library/?aoi=anza_borrego_01&profile=integrated_laptop&item=ent_generator_portable_a) · [Live evidence](https://mcbradd.github.io/terrain-tile-demo/report/) · [Technical notes](docs/DECISIONS.md) · [Data and asset credits](docs/PROVENANCE.md)

[![Terrain Workbench showing Anza-Borrego in the browser](docs/img/workbench-anza.jpg)](https://mcbradd.github.io/terrain-tile-demo/)

### Try it in two minutes

Open **Quick guide** for four steps you can take at your own pace, or explore the terrain directly.

1. **Pick a place.** Start in Anza-Borrego, then switch to Mount St. Helens. Open the source details to see where the elevation came from and how it was prepared.
2. **Change the budget.** Compare profiles and look at terrain detail and reported geometric error. Each profile defines a target budget.
3. **Inspect a prop.** Open the asset library and compare the generator's levels of detail. The same asset family is used in the scene.

### What I built

**Three hardware profiles.** The profiles are design budgets derived from public guidance.

| Area | What you can inspect |
| --- | --- |
| Terrain | Two public USGS elevation crops, source records, slope and cross-sections |
| Real-time art | seven Tripo-generated PBR assets with Blender-processed levels of detail, plus one processed CC0 scan |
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

Open the address printed by the last command. Remove `--no-blender` to run the source and export gates with Blender 5.2. The two elevation crops ship with the repository. See the [verification guide](docs/VERIFICATION_GUIDE.md), [Unity integration notes](integrations/unity/README.md), and [data licenses](DATA_LICENSE.md) for the details.
