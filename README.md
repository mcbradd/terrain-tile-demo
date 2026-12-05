# Terrain Workbench

**Bradd McBrearty · Technical art, content pipelines, and real-time visualization**

When a landscape moves from a workstation to a smaller device, what detail earns its place? I built Terrain Workbench to make that decision visible. Change the budget, inspect the art, and follow the evidence behind a release decision.

**[Open the live workbench](https://mcbradd.github.io/terrain-tile-demo/)** · [Browse all eight assets](https://mcbradd.github.io/terrain-tile-demo/library/) · [Follow the workflow evidence](https://mcbradd.github.io/terrain-tile-demo/report/#perforce-workflow)

[![Terrain Workbench showing Anza-Borrego in the browser](docs/img/workbench-anza.jpg)](https://mcbradd.github.io/terrain-tile-demo/)

## Take the five-minute tour

The live **Quick guide** is self-paced. You can also follow these three stops directly.

### 1. Explore and compare

Start in Anza-Borrego, then switch **Place** to Mount St. Helens. Open **Features** to compare Terrain, Slope, and aerial imagery, and turn on travel routes. The elevation comes from USGS, and the photography is USDA NAIP. The queried transportation records include roads and trails. Neither area returned rail features.

Keep the view still and open **Compare budgets** under **Presentation**. Select **Mobile AR**, then apply it with **Use Mobile AR**. Look along a ridge as the scene settles. Which detail would you pay to keep? I designed the three presets as content budgets for different hardware classes. The error shown is a calculated screen-space bound. No headset performance was measured.

### 2. Inspect and compare

[Open Assets](https://mcbradd.github.io/terrain-tile-demo/library/) and pick any model. I organized the eight-entry library so you can review geometry, materials, and source records in one place. Compare levels of detail at the same angle, then change the lighting and look at what happens to the silhouette and surface response.

Back in the scene, **Features → Asset display scale** lets you compare real-world map proportions with a magnified overview. At 1×, a five-meter object is just 0.625 mm long on the 1:8,000 table. I used a shared display multiplier so objects stay in proportion to each other as they become easier to read.

### 3. Follow the change

Open **Evidence**, then **Asset revision history** and **Perforce workflow**. Look for the rejected export, the corrected submission, and the rollback. I designed the gate around the bytes on the shelf, because a working copy can change after submission. The recorded exercise uses a local depot and synthetic clients.

## What I would bring to an XR content team

I designed the content pipeline, art direction, interaction, budgets, and acceptance criteria around decisions an art lead, an engineer, and a stakeholder can review together. The same path connects geospatial sources, terrain shaders, Blender and portable exports, a searchable asset library, and release evidence. On a team, I would use those checks to make asset intake, build review, defect triage, and release sign-off decisions easy to explain and repeat.

I used AI assistance for code implementation. The [source and asset credits](docs/PROVENANCE.md) document the public data, source art, and authoring tools. The [technical decisions](docs/DECISIONS.md) and [verification notes](docs/VERIFICATION.md) explain the tradeoffs and what I verified.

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
