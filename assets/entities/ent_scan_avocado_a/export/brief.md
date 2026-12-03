# 3D Avocado 001

An inspection-only example of processing a published photogrammetry scan. The source is ambientCG’s [3D Avocado 001](https://ambientcg.com/view?id=3DAvocado001), distributed under its [CC0 1.0 license](https://docs.ambientcg.com/license/). Terrain Tile Demo processed the supplied scan with Codex.

The publisher's metric Blender file and converted OBJ both have a largest dimension of approximately 0.118 m. Blender uses +Z up. The exported files use +Y up, a ground-centered pivot and metre units. The scan keeps its source scale and appears in Assets for close inspection.

The source OBJ has 50,000 triangle faces. Processing welds near-identical vertices, removes degenerate elements and decimates to the three entity LOD budgets while retaining the UV layout. The base color and OpenGL normal maps come from the publisher. Roughness is authored from the occlusion input for this demo, with zero metalness. The 256 px embedded atlas retains the baked source color/normal detail at lower geometry cost. The descriptor's neutral base swatch is a uniform fallback. The rendered material uses the scan's color map.

To rebuild from the pinned archive staged locally, run `uv run python tools/scan_asset.py --archive <archive> --out <directory>`. The archive identity and scale audit are recorded in `asset.json` and carried in the exported descriptor.
