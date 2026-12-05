# Verify the terrain pipeline

These are the checks I'd start with if you want to go beyond the demo. Run them from the repository root. I've kept earlier results in the [verification log](VERIFICATION.md).

## Build both areas

The map inputs are pinned in `data/source/`, so normal builds and local viewer use are offline and same-origin. To explicitly refresh the public map source crops, use the separate acquisition command before building. The default acquisition command validates and reuses cached inputs; `--refresh` enables network requests.

```powershell
uv run --locked python tools/fetch_map_sources.py
uv run --locked python tools/fetch_map_sources.py --refresh
```

```powershell
uv sync --locked --no-build
npm ci
uv run --locked tilepipe preflight
uv run --locked tilepipe all --aoi anza_borrego_01 --no-blender
uv run --locked tilepipe all --aoi st_helens_01 --no-blender
uv run --locked tilepipe serve
```

Use Blender 5.2 for the full source path. Run `uv run --locked tilepipe entities` to validate and re-export the eight entities. The no-Blender build uses the checked-in exports. A successful validation exits 0. I use intentionally bad fixtures to make sure the validator catches real failures. An unexpected failure stops candidate preparation.

In the workbench, switch **Place** between Anza-Borrego and Mount St. Helens and **Content budget** among all three profiles. Inspect **Scene streaming** for the active coverage and projected error. Use **Evidence** to follow the validation report for the selected area. Repeat from the direct report route. Check that the area, profile, and selection survive Back.

To inspect the map layers, open **Features**. Choose **Satellite / aerial** under **Base map** to view the USDA NAIP aerial photography, or enable **Travel routes** for the USGS roads, railways, and trails. The imagery notice gives the acquisition type and year, native sampling, display texture resolution, and source credit. The travel notice reports when the queried source has no rail features. Use **Reset map layers** to restore the map layer defaults. The route records are not a live access, condition, or closure service.

## Reproduce a budget change

Use a disposable copy. Change the Mobile AR content share and run validation on a rebuilt area. The profile arithmetic and the scene-content limits appear in separate rows.

```powershell
uv run --locked tilepipe profile set-share mobile_ar 0.15
uv run --locked tilepipe build --aoi anza_borrego_01
uv run --locked tilepipe validate --aoi anza_borrego_01
```

Check the new profile values, the selected geometry, and the result against the tighter limit. Restore the original profile before preparing a release. [Profile checks](../tests/test_x5.py)

## Reproduce asset checks and revision decisions

In **Assets**, choose a model and inspect its geometry and available material channels. Open its Evidence tab to review validation results. Where a portable-rule fixture is available, run it and read the freshly evaluated result. A disposable Blender source copy with a changed object scale exercises ENT-03. Correct the scale in the copy, revalidate, and re-export before comparing the deliverable.

```powershell
uv run --locked pytest -q tests/test_offline_asset_export.py tests/test_asset_stage.py tests/test_asset_lifecycle.py
```

For the recorded revision exercise, follow the [fixture checkout and setup](../tools/p4_demo/README.md) first. Then run the lifecycle replay from the detached worktree so the source model and gate policy match the recorded fixture.

```powershell
uv run --locked python tools/asset_demo/run.py --out build/evidence/asset-replay
```

The replay records the rejected GLB, the corrected revision's source and export validation, its effect on declared demo dependencies, and the rollback. Actual placements in the two AOIs come from their scene files. The third-party scan belongs in the inspection route. Open **Evidence → Perforce workflow** for the separate depot result and reproducible runner. [Perforce fixture](../tools/p4_demo/README.md)

## Reproduce a second-area report

```powershell
uv run --locked tilepipe all --aoi st_helens_01 --no-blender
uv run --locked tilepipe serve
```

Select Mount St. Helens and open its report. Compare the report with `dist/st_helens_01/validation.json`, then select Anza-Borrego and check that its report opens. In **Source analysis**, compare the coordinate and cross-section provenance with the area's committed source record.

## Measure the frozen runtime

Use the named reference device and workload matrix for timing. Keep the frozen content ID, checker, workload, environment, and measured surface with the raw samples. The renderer resource test exercises actual draws in software WebGL and independently checks disposal. [Capture procedure](../tools/capture/PERFORMANCE.md)

```powershell
node tests/verify_resource_disposal.mjs --site site --out build/evidence/resource-disposal
```

For physical Android compatibility, enable USB debugging, connect the phone, and confirm it with `adb devices`. Serve the site and use `adb reverse tcp:8000 tcp:8000`. Open the loopback site in mobile Chrome and record the model, browser, display conditions, and tested behavior. A legacy diagnostic can be started with `?bench=1&sustain=300` and saved with `uv run tilepipe measurements`. Reference timing uses the bound workload runner.

## Verify the checked publication

I check both terrain areas, their reports, and the asset library against the build that actually reached Pages. Keep the deployed commit and compare the served files with the staged site. [Release procedure](../tools/release/README.md)
