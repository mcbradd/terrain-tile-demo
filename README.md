# Terrain Workbench

**Bradd McBrearty · Technical art, content pipelines, and real-time visualization**

When a landscape moves from a workstation to a smaller device, what detail earns its place? I built Terrain Workbench to make that decision visible. Change the budget, inspect the art, and follow the evidence behind a release decision.

**[Open the live workbench](https://mcbradd.github.io/terrain-tile-demo/)** · [Browse all eight assets](https://mcbradd.github.io/terrain-tile-demo/library/) · [Follow the workflow evidence](https://mcbradd.github.io/terrain-tile-demo/report/#perforce-workflow)

[![Terrain Workbench showing Anza-Borrego in the browser](docs/img/workbench-anza.jpg)](https://mcbradd.github.io/terrain-tile-demo/)

## Start with one decision

**One minute?** [Open the workbench](https://mcbradd.github.io/terrain-tile-demo/), choose **Quick guide → Next → Compare terrain budgets**, then select **Mobile AR** and choose **Use Mobile AR**. **Five minutes?** Follow that decision from terrain to asset review to release.

Use the self-paced **Quick guide** in the demo or follow these stops.

### 1. Explore and compare

Switch **Place** between Anza-Borrego and Mount St. Helens. Open **Features** to compare Terrain, Slope, aerial imagery, and travel routes. The elevation is USGS data and the photography is USDA NAIP. The queried transportation records cover roads and trails.

Open **Compare budgets** under **Presentation**. Select **Mobile AR**, then choose **Use Mobile AR**. Keep the camera still and look along a ridge as the scene settles. In the Anza-Borrego reference, terrain fit the triangle budget but its calculated error exceeded the target. I would review that view before approving a smaller-device release. No headset performance was measured.

I based the three hardware budget profiles on public guidance.

### 2. Inspect and compare

[Open Assets](https://mcbradd.github.io/terrain-tile-demo/library/) and pick any model. The eight models include seven field props and one inspection-only scan reference. Compare levels of detail at the same angle, then change the lighting and look at what happens to the silhouette and surface response. Open **Evidence** in a model's detail view to inspect its available source records.

In the scene, **Features → Asset display scale** compares real map proportions with a magnified overview. I used a shared multiplier so objects stay in proportion to each other.

### 3. Follow the change

Open **Evidence**, then **Asset revision history** and **Perforce workflow**. Look for the rejected export, the corrected submission, and the rollback. I designed the gate around the bytes on the shelf, because a working copy can change after submission. The recorded exercise uses a local depot and synthetic clients.

## What I would bring to an XR content team

On [**Tetris Beat**](https://bradd.artstation.com/resume), I brought a distributed technical art team around one stage format and a reusable effects toolkit. The team rebuilt the first three levels in five days and shipped on schedule. I also led creative direction and production on [Go Ape Ship!](https://store.steampowered.com/app/4037180/) from concept through launch.

I designed the pipeline, art direction, interaction, budgets, and acceptance criteria around a shared build review. I would ask art to judge readability at briefing size, engineering to check the measured cost, and production to make the release call with both results in hand. See how I would [assign ownership at each gate](docs/TEAM_PRACTICE.md).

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

Open the printed address. Remove `--no-blender` for native source and export gates with Blender 5.2. Builds use pinned local inputs. See the [verification guide](docs/VERIFICATION_GUIDE.md) and [data licenses](DATA_LICENSE.md).
