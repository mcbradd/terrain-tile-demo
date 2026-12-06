# tilepipe contracts

This file is frozen after WP02. A change needs the orchestrator's approval and a Deviations record in
`docs/DECISIONS.md`. Section numbers refer to the build spec.

## 1. Shared rules

- Every command runs from the repo root. `root` below is that directory as a `Path`. `aoi` is an AOI id from
  `aois.toml`. When `--aoi` is omitted, the CLI uses the first AOI in `aois.toml`.
- Configuration is read only through `tilepipe.config` (section 3). No module hard-codes an AOI, profile, LOD,
  or look value.
- JSON files are written only with `config.write_json`. It sorts keys, indents by two spaces, rounds floats to 6
  places, refuses NaN and Infinity, and writes UTF-8 with LF line endings. Pass Python `int` and `float` values.
  Convert numpy scalars first; `np.float32` is not a `float`.
- Errors map to exit codes by exception class (4.3): `RuleFailure` 1, `UsageError` 2, `EnvError` 3,
  `GuardError` 4. The CLI catches `TilepipeError`, prints the message, and exits with `e.code`. A stub raises
  `NotImplementedError`, which the CLI reports with exit 2.
- Nothing under `dist/` contains a timestamp, hostname, or absolute path. Those go only in
  `build/<aoi>/build_info.json`.
- `B = build/<aoi>/`, `D = dist/<aoi>/`.

## 2. Pipeline stages

`tilepipe build [--from S] [--to S]` runs `config.STAGES` in order: prep, lod, bake, export, batch, scene,
manifest. `cli.build` times each stage and merges `{"stage_seconds": {stage: s}, "total_seconds": s, "host",
"finished_utc", "gdal_version", "blender_version"}` into `B/build_info.json`. A stage reads only committed inputs
and earlier outputs listed here.

`cli.tool_versions(root) -> dict` gives the two version strings. `gdal_version` is `rasterio.__gdal_version__`.
`blender_version` is `bpy.app.version_string` as recorded at entity export: `export_asset` writes it into the
partial `assets/entities/<entity>/export/entity.json`, and `entities.complete` drops it from the `dist/` copy (9.2).
Distinct values are sorted and joined with `", "`; `"not recorded"` if none. Blender is not run for this, so
`all` and `all --no-blender` record the same versions (VERIFICATION.md approved change 4).

| Stage | Function | Reads | Writes |
| --- | --- | --- | --- |
| fetch (not in build) | `tilepipe.fetch.fetch(root: Path, aoi: str) -> None` | `aois.toml`, network | `data/source/<aoi>_src.tif`, `data/source/<aoi>_src.json` |
| prep | `tilepipe.prep.run(root: Path, aoi: str) -> None` | `aois.toml`, `data/source/<aoi>_src.tif` | `B/h_full.npy`, `B/geo.json`, the two preview PNGs of 5.6 in `B/` |
| lod | `tilepipe.lod.run(root: Path, aoi: str) -> None` | `B/h_full.npy` | `B/lod_stats.json` |
| export | `tilepipe.lod.export(root: Path, aoi: str) -> None` | `B/h_full.npy`, `B/geo.json`, `B/lod_stats.json` | `D/terrain_<chunk>_lod<k>.glb`, 80 files |
| bake | `tilepipe.bake.run(root: Path, aoi: str) -> None` | `B/h_full.npy`, `B/geo.json` | `D/terrain_height.rg8.bin`, `D/terrain_nao.rgba8.bin` |
| batch | `tilepipe.batch.run(root: Path, aoi: str) -> None` | `B/lod_stats.json`, `D/terrain_*_lod*.glb`, `profiles/*.toml` | `D/terrain_<profile>_b<nn>.glb`, `B/selection.json` |
| scene | `tilepipe.scene.run(root: Path, aoi: str, regen: bool = False) -> None` | `B/h_full.npy`, `B/geo.json` | `scene/<aoi>_scene.json` (committed) |
| scatter (D-23) | `tilepipe.scatter.run(root: Path, aoi: str) -> None` | `biomes.toml`, `B/h_full.npy`, `B/geo.json`, `B/selection.json`, `scene/<aoi>_scene.json`, `profiles/*.toml`, `entity_lods.toml`, `data/source/<aoi>_streams.geojson` | `D/scatter_class.r8.bin`, `D/scatter_<mesh>.glb`, `D/scatter_<mesh>.f32.bin`, `B/scatter.json` |
| layers (D-26) | `tilepipe.layers.run(root: Path, aoi: str) -> None` | `B/geo.json`, `data/source/<aoi>_streams.geojson`, `data/source/<aoi>_streams.json` | `D/layer_streams.u16.bin`, `D/layer_track.f32.bin`, `B/track_wgs84.json`, `B/layers.json` |
| manifest | `tilepipe.manifest.run(root: Path, aoi: str) -> None` | all of the above, `profiles/*.toml`, `entity_lods.toml`, `look/*.json`, `assets/entities/*/export/`, `viewer/src/shaders/terrain.frag.glsl` | `D/tile.json`, `D/scene.json`, `D/outputs.sha256` |

Stage behavior notes:

- `scene.run` with `regen=False` writes the file if it is absent. If the file exists, it recomputes the placement
  in memory and raises `RuleFailure` unless the two are identical. `regen=True` overwrites (`tilepipe scene --regen`).
- `batch.run` raises `RuleFailure` if a profile's budget is unreachable at LOD 4 everywhere (7.6).
- `manifest.run` validates `tile.json` with `config.check_schema(doc, "tile", "tile.json")` before writing it.
- Guards raise `GuardError(guard_id, measured, expected)`.
- Extension stage `scatter` (Deviation D-23; extends SPEC 7, 9.1, 12, 13.5, 11.4) runs between scene and manifest:
  `cli.build_stages()` is `config.STAGES` with it inserted. `manifest.run` adds `B/scatter.json` to `tile.json` as
  the optional `scatter` block and the optional `scatter` entry of each profile. `web_payload_bytes` keeps its 9.1
  definition; rule SCT-03 adds the scatter files to it. Rules SCT-01 to SCT-05 live in
  `registry.EXTENSION_CATALOG`.
- Extension stage `layers` (Deviation D-26, section 8) runs between scatter and manifest. `manifest.run` adds
  `B/layers.json` to `tile.json` as the optional `layers` block. Rules LAY-01 to LAY-06 live in
  `registry.EXTENSION_CATALOG`. `fetch.fetch` also calls `layers.fetch_streams`, which writes the committed stream
  files; it is a no-op when they exist.

### 2.1 Intermediate file formats

`B/h_full.npy`: float32, shape `[1152, 1152]`, row 0 north, column 0 west (6.2).

`B/geo.json`:

```json
{"zone": 11, "epsg": 32611, "E0": 0.0, "N0": 0.0, "N_top": 0.0, "h_min": 0.0, "h_max": 0.0, "mgrs_center": "..."}
```

`mgrs_center` is `null` if P0.9 is cut.

`data/source/<aoi>_src.json` (provenance): at least `{"urls": [...], "retrieved_utc": "YYYY-MM-DDTHH:MM:SSZ",
"crop_sha256": "<hex>"}`. The manifest's `source` block reads it.

`B/lod_stats.json`: `e_max_m[k]` and `e_rms_m[k]` for `k = 0..4`. `skirt_depth_m[k]` is `D_k`.

```json
{"chunks": {"c0_0": {"e_max_m": [0.0, 0.0, 0.0, 0.0, 0.0], "e_rms_m": [0.0, 0.0, 0.0, 0.0, 0.0]}},
 "skirt_depth_m": [1.0, 0.0, 0.0, 0.0, 0.0]}
```

All 16 chunk ids are present.

`B/selection.json`: one entry per profile. The keys are a subset of the `tile.json` profile entry (9.1):
`tau_target_m`, `e_star_m`, `budget_forced`, `error_px_nominal`, `error_px_v3`, `selection`, `terrain_tris`,
`terrain_draws`, and `batches`. Each batch entry has `file`, `chunks`, `vertices`, `tris`, `index_type`, `bytes`,
and `aabb`. The manifest adds the batch `sha256` plus `texture_bytes`, `terrain_tex_samples`,
`web_payload_bytes`, and `entity_lod`.

`scene/<aoi>_scene.json`, with `D/scene.json` a byte copy. `x` and `z` are TL meters at the cell center, `cell`
is `[r, c]` of the tile cell, and `entity` is an id from `assets/entities/`. Instances are listed in placement order.

```json
{"schema": 1, "aoi": "<aoi>", "instances": [
  {"entity": "ent_vehicle_wheeled_a", "cell": [0, 0], "x": 5.0, "z": 5.0, "heading_deg": 0, "hover_table_m": 0.0}]}
```

`D/outputs.sha256`: one line per file in `D/` except itself, sorted by POSIX relative path, written as
`<sha256 hex><two spaces><path>\n`.

## 3. Shared modules

`tilepipe.config` is implemented by WP02 and frozen.

```python
STAGES: tuple[str, ...]
class TilepipeError(Exception): code: int        # UsageError 2, RuleFailure 1, EnvError 3, GuardError 4
class GuardError(TilepipeError): def __init__(self, guard: str, measured, expected)
def load_schema(name: str) -> dict                # name: tile|validation|profile|entity|look|aois
def schema_errors(instance, name: str) -> list[str]
def check_schema(instance, name: str, what: str) -> None   # raises UsageError
def load_aois(root: Path) -> dict[str, dict]
def default_aoi(root: Path) -> str
def load_aoi(root: Path, aoi: str) -> dict        # record plus "id"
def load_profile(path: Path) -> dict
def load_profiles(root: Path) -> dict[str, dict]  # sorted by name
def load_entity_lods(root: Path) -> dict          # d["lod"][n]
def load_looks(root: Path) -> dict[str, dict]     # {"additive": ..., "opaque": ...}
def build_dir(root: Path, aoi: str) -> Path
def dist_dir(root: Path, aoi: str) -> Path
def dumps_json(obj) -> str
def write_json(path: Path, obj) -> None
```

The following are stubs from WP02, implemented by the named package:

```python
# geo.py (WP03)
def tile_geometry(aoi: dict) -> dict   # {"zone","epsg","E0","N0","N_top"} per 5.3
# png.py (WP03)
def write_png(path: Path, image: np.ndarray) -> None   # uint8, HxW (gray), HxWx3 or HxWx4
# glb.py (WP04)
def write_glb(path: Path, positions: np.ndarray, indices: np.ndarray) -> int   # float32 (N,3); uint16|uint32 (3M,); returns bytes written
def parse_glb(data: bytes) -> tuple[dict, bytes]                # (JSON chunk, BIN chunk), any GLB
def read_mesh(path: Path) -> tuple[np.ndarray, np.ndarray]      # (positions, indices) of a terrain GLB
# batch.py (WP04)
def tau(profile: dict) -> float                                 # 8.3, meters
def error_px(e_m: float, profile: dict, exaggeration: float) -> float   # 8.3 inverse
def select(lod_stats: dict, tau_m: float, terrain_tris_max: int) -> dict
    # {"selection": {chunk: k}, "e_star_m", "budget_forced", "terrain_tris"}; used by batch.run and TER-08
# hashing.py (WP06)
def sha256_file(path: Path) -> str
def write_outputs_sha256(dist: Path) -> None
```

## 4. Commands

| Command | Function | Reads | Writes |
| --- | --- | --- | --- |
| `preflight` | `cli.preflight(root) -> int` (WP01) | toolchain | `build/preflight.json` |
| `entities [--no-blender]` | `tilepipe.entities.run(root, no_blender: bool = False) -> int` (WP11) | `assets/entities/`, `entity_lods.toml` | `dist/entities/<entity>/entity.json` and `<entity>_LOD<n>.glb`, `build/entities/ent_results.json` |
| `validate [--skip-entities] [--determinism]` | `tilepipe.validate.runner.run(root, aoi, skip_entities=False, determinism=False) -> int` (WP07) | everything | `D/validation.json`, `B/validation.junit.xml`, `site/report/index.html` |
| `site` | `tilepipe.site.build(root, aoi) -> None` (WP10) | `dist/`, `viewer/` | `site/` |
| `serve` | `tilepipe.site.serve(root, port=8000) -> None` (WP10) | `site/` | none |
| `all [--no-blender]` | `cli._dispatch`: build, entities, validate, site; stops at the first nonzero code | | |
| `scene --regen` | `tilepipe.scene.run(root, aoi, regen=True)` (WP06) | | `scene/<aoi>_scene.json` |
| `profile set-share <profile> <share>` | `tilepipe.presubmit.set_share(root, profile, share) -> None` (WP12). The CLI checks that the profile exists and the share is in (0, 1] | `profiles/<profile>.toml` | same file, with the content share and every derived budget line rewritten |
| `presubmit <files...>` | `tilepipe.presubmit.run(root, files: list[Path]) -> int` (WP12) | `.blend`, `.glb` | stdout |
| `measurements [files...]` (D-27) | `tilepipe.report.measurements.add(root, src) -> Path`, `render_measurements(root, out_dir=None) -> Path` | device `bench.json` files, `docs/measurements/*.json`, `profiles/*.toml` | `docs/measurements/<device>.json`, `site/report/measurements.html` |
| `licenses` | `tilepipe.licenses.run(root) -> None` (WP12) | package metadata | `docs/PROVENANCE.md` table |

The report renderer (WP08) is called by the validate runner as
`tilepipe.report.render.render(root: Path, aoi: str, validation: dict) -> Path`. `validation` is the
`validation.json` document, and the function returns the path written.

`build/entities/ent_results.json` holds a JSON list of result records (section 5) for every ENT rule on every
entity and fixture, written by the Blender source gate. The validate runner merges it into `validation.json`. If
the file is absent, the runner records the ENT rules as SKIP with a reason.

`build/<aoi>/bench.json` is written by the viewer's bench mode (13.8). SCN-04 and PERF-01 read it.

## 5. Validator

`tilepipe.validate.registry` is implemented by WP02 and frozen.

- `CATALOG` lists every rule ID of section 12 as `(id, severity, scope_kind, doc)`. `RULES: dict[str, Rule]` is
  built from it. Each rule starts as a stub returning SKIP with reason `not implemented`.
- A check has the signature `check(ctx: Context, scope: str) -> Result`. The runner calls it once per scope of
  the rule's kind: `tile`; `profile:<name>` for each profile; `entity:<id>` for each entity; `fixture:<id>` for
  each fixture (ENT rules only); `repo`.
- Rule modules attach checks with `@registry.implements("TER-01")`. That sets `RULES["TER-01"].stub = False`.
  `registry.stubs()` lists the IDs still unimplemented. The runner imports every `rules_*.py` before it runs.
- `Context(root, aoi, profiles, looks, entity_lods, options, cache)`. `options` holds `skip_entities`,
  `determinism`, and `no_blender`. `cache` is a free dict for memoized artifacts.
- `Result` fields in order: `rule, severity, status, scope, measured, limit, unit, message, fix_hint`.
  `Result.to_dict()` gives the record of `validation.json`.
- Build results only with these helpers. They make the message follow 12.1:
  - `result(rule_id, scope, status, measured, limit, unit="", op="<=", fix_hint="")`
  - `check_result(rule_id, scope, ok, measured, limit, unit="", op="<=", fix_hint="")`. It returns PASS, or the
    rule's severity on failure.
  - `skip(rule_id, scope, reason)`. The message is `<RULE> SKIP <scope>: <reason>.`, and `measured` and `limit`
    are null.
- `validation.json` is `{"schema": 1, "aoi", "results": [record...], "summary": {scope: {"pass", "fail", "warn",
  "skip"}}}` and validates against `validation.schema.json`.
- `validation.junit.xml`: one `testsuite` per scope, one `testcase` per rule, and a `failure` element carrying the
  message for FAIL status.

## 6. Schemas

`src/tilepipe/schema/` contains seven schemas, all JSON Schema draft 2020-12 with `additionalProperties: false` on
every object. Maps such as `profiles`, `selection`, and `summary` use `patternProperties`.

| Schema | Instance |
| --- | --- |
| `aois.schema.json` | `aois.toml` parsed with `tomllib` |
| `profile.schema.json` | each `profiles/*.toml`. The `name` must equal the file stem |
| `look.schema.json` | each `look/*.json`. `mode` must equal the file stem. `bg_gain` and `display_gain` are required for additive and absent for opaque |
| `tile.schema.json` | `dist/<aoi>/tile.json`, with exactly 2 textures, 16 chunks, 5 LODs per chunk, and 16 selection entries. `mgrs` is optional |
| `entity.schema.json` | `dist/entities/<entity>/entity.json`, with exactly 3 LODs |
| `validation.schema.json` | `dist/<aoi>/validation.json` |
| `track.schema.json` | `build/<aoi>/track_wgs84.json`, the synthetic track of stage layers (D-26). Checked by LAY-02, not META-03 |

`entity_lods.toml` has no JSON schema. `config.load_entity_lods` checks its shape, and META-04 checks its values.

Look files store the ramp as `[{"t": 0.0, "srgb": "#6B6A5E"}, ...]` in ascending `t`, with uppercase hex colors.

## 7. Entity library (Deviation D-25, additive)

Spec sections 9.2, 11, 12.7, 13.9. Nothing above changes: no field, rule, threshold, or LOD limit is altered, the
three scene entities keep their bytes, and the demo scene, its budgets, and `tile.json` are unchanged.

- Entities: `make_entities.py` also builds `ent_tank_water_a`, `ent_generator_portable_a`, `ent_fence_segment_a`,
  and `ent_canopy_shade_a`, generic civilian objects from primitives. They are library items, not placed in the scene.
- LOD generator: `blender/tilepipe_tools/lodgen.py` decimates LOD 0 to `min(tris_max[n], tris(LOD n-1) // 2)`.
  The panel button `Generate LODs` (operator `tilepipe.generate_lods`) runs it on the active collection.
- Thumbnails: `export_blend.py` renders `<entity>_thumb.png` (Workbench, 256 px, fixed camera, no stamps) next to
  the GLBs. `entities.complete` copies it to `dist/entities/<entity>/`.
- `entity_lods.toml` gains `[library.<entity>]` tables with `name` and `version`.
- `dist/entities/library.json` (`tilepipe.library.write`, schema `library.schema.json`) lists every exported entity
  with name, class, version, `content_sha256` (of its entity.json), thumbnail and hash, and per LOD `tris`,
  `tris_max`, `error_m`, `error_px`, `error_px_max`, `sha256`, plus source and deliverable gate status.
  The optional `usage_domain` is `scene` or `inspection_only`; current builds copy the descriptor domain, with
  legacy entity descriptors treated as scene assets. This labels inspection-only scans before revision enrichment.
- LOD error: two-sided vertex-to-surface distance between LOD n and LOD 0, scaled to the token and projected per 8.3
  at the LOD's `view_distance_m` and `ppd`. The limit is the `pixel_error` of the profiles with that `ppd`.
- Rules: ENTD-07 checks that LOD error against that limit. ENTD-08 checks that the library.json entry matches the
  files and that `version >= 1`. Validation scopes add every exported entity after the scene entities.
- Site: `tilepipe site` copies library.json and thumbnails and writes `site/library/index.html`, one card per
  entity, same-origin links only. The report's Entities section links to it.
- Why: the coverage review asks for a browsable, versioned library with automatic LODs.

## 8. Deviation D-26 (X3): map layers on the tile

- Spec section: 5, 6.1, 9.1, 12, 13.4, 13.5, 17.2, 17.3.
- Change: one public-domain vector layer and one replayed moving-data layer, both in the tile's frame and under
  rules. All of it is additive: no existing field, rule, threshold, or budget changes.
- Vector layer. `tilepipe fetch` queries the USGS National Hydrography Dataset flowlines ("Flowline - Large Scale"
  of `https://hydro.nationalmap.gov/arcgis/rest/services/nhd/MapServer`, found by name) inside the DEM's source
  window, in NAD83 like the DEM. It commits `data/source/<aoi>_streams.geojson` and `<aoi>_streams.json`
  (query URL, layer, SHA-256 and size of each raw response page, SHA-256 of the crop, credit, retrieval time).
  The committed file is a crop like the DEM's: per flowline only the runs of segments that touch the tile, every
  vertex exactly as served, no attributes, one feature per line with sorted keys (`layers.crop_to_tile`,
  `layers.dumps_features`). The raw pages stay in the gitignored `data/cache/`. The NHD service is a live query,
  so the committed file is the pin, exactly as the DEM crop is. Stage `layers` projects it with the same PROJ path as the DEM, clips it to
  the tile, thins it to one vertex per 10 m cell, and quantizes TL meters to uint16.
- Moving-data layer. A generic replayed position log: one fix every 10 s at walking pace along a seeded closed loop
  near the tile center, from the one seed of 6.7. The stage writes it in WGS84 (`B/track_wgs84.json`), then
  projects it back through the same code path as any GPS log would take. It is labeled synthetic in the file,
  `tile.json`, the HUD, and `DATA_LICENSE.md`. It depicts no vehicle and no scenario (17.2).
- Viewer. Off by default and nothing is fetched until the checkbox is turned on. Streams and the route are drawn
  into one RG8 1024 by 1024 overlay texture that `shaders/layers_overlay.glsl` reads inside the terrain shader
  (`layer_shader.js` splices it into an unchanged `terrain.frag.glsl`), so they follow the true surface at every
  LOD and add no draw. Red stores streams and green stores the route. Earlier RGBA8 tile manifests retain their
  declared layout. The marker is one point primitive: 1 draw, 0 triangles. Play and pause control the replay.
  The Cursor panel shows the marker's UTM, MGRS, and elevation from the same readout code as the pointer.
- Rules. LAY-01 registration: the offset on a 10 m grid within 150 m that puts stream vertices lowest in the DEM
  (mean rank among cells within 50 m) is at most 20 m, so two independent USGS sources agree. Measured 10 m and
  0 m on the two AOIs; a 100 m shift measures about 100 m. LAY-02 track schema, strictly increasing time, every
  point 100 m inside. LAY-03 a fresh stage run is byte-identical. LAY-04 draws and frame triangles with scatter
  and marker within the existing budgets less reserve. LAY-05 overlay fetch count matches its comment, terrain
  plus overlay fetches within `terrain_tex_samples_max`, texture bytes with the overlay within budget. LAY-06
  payload with scatter and layer files within `web_payload_bytes_max`. MAP-02 accounts for both mipmapped overlay masks
  alongside the active base map. Mobile AR assumes a five-fetch ceiling for the fully enabled terrain shader.
- Why: the demo had one elevation layer and no changing state. This adds a second, independent source with a rule
  that tests its alignment, and a time-varying layer through the same geodesy, inside the frozen budgets.

## 9. Deviation D-27 (X5): third profile, device measurement, presenter mode

- Spec section: 8, 12.3, 13.5, 13.7, 13.8, 14.1, 17.5, 18 D1.
- Change: additive. No existing field, rule, threshold, or budget changes, `bench.json` keeps every field SCN-04 and
  PERF-01 read, and the report keeps its 12 headings and no script.
- Third profile: `profiles/integrated_laptop.toml`, class "Laptop integrated GPU, flat display or tethered headset".
  Anchor: the high end of the Quest range of 8.1 (1,000,000 triangles, 200 draw calls), times a content share of 0.40
  (`ASSUMED`), so `frame_tris_max` 400,000, `terrain_tris_max` 240,000, `entity_tris_max` 120,000, `draw_calls_max` 80.
  `ASSUMED`: class, share, `texture_bytes_max` 128 MiB, `ppd` 28, `terrain_tex_samples_max` 6. META-01 passes. Batch
  `chunk`, entity LOD 1, look `opaque`. Nothing else in the repository names it.
- No code holds a profile list. `tilepipe site` embeds per profile the description, budget limits, `[look] default`,
  `terrain_tex_samples_max` (the viewer's anisotropy), and a HUD label from the name (`mobile_ar` is `Mobile AR`) with the
  esbuild define of D-09, so the table `PROFILE_LOOK` of D-08 and `ANISOTROPY` are gone from `main.js`. The viewer takes
  the profile list from `tile.json`. The HUD segments and keys `1` to `9` follow the optional profile field `[hud] order`
  (integer, default 0, lower first), then selected terrain triangles, largest first. The committed files give key `1`
  workstation, `2` mobile_ar (both as before X5), `3` integrated_laptop, which sets `order = 1`; `profile.schema.json`
  gained that one optional `hud` object, and a profile without it behaves as before. Boot (fine pointer) and the
  tour's other profile use the two ends of the triangle order alone, so they stay workstation and mobile_ar. Bench mode
  runs every profile in key order. `tests/test_x5.py` copies a fourth profile file into a temp tree and checks that config, META-01,
  batch, and the site embed pick it up, and that no code names a profile.
- Device measurement: bench mode adds optional fields only. Top level: `device_label` (WebGL renderer string, browser
  and major version, OS; no user or machine name), `gpu_timer` (`EXT_disjoint_timer_query_webgl2` or `unavailable`).
  Per profile: `frame_ms_p99`, `frame_ms_max`, and `gpu_ms_p50`, `gpu_ms_p95`, `gpu_samples` only where the extension
  exists (disjoint samples are dropped). `?bench=1&sustain=<seconds>` adds `sustained`: the profile the device chose on
  load, orbited for that long, with `window_s` (30, or `?window=`) and one record per window of frame percentiles and
  GPU percentiles, so a thermal drift shows as a trend. `tilepipe measurements <bench.json>` checks a saved file (device
  label present, no path or address in any string), stores it as `docs/measurements/<label slug>.json`, and writes
  `site/report/measurements.html` (also written by `tilepipe site`): measured against budget per device and profile,
  with the sustained windows as inline SVG. It is a separate page, like `health.html`. A phone or laptop is not a
  headset, and the page says so and keeps the sentence of 17.5.
- Presenter mode: `?present=1` hides the debug radio row, the slope and surface class checks, and the legend, turns
  the keys `W`, `O`, `S` off, does not start the timed tour, and steps the tour by hand with the right and left arrow
  keys (or Page Down and Page Up from a clicker). Each step sets its state absolutely, so it can be reached from either
  side. A pointer, a wheel turn, or Escape ends it; a right arrow past the last step or a left arrow before the first
  ends it and restores the initial profile and look. Without the flag nothing changes.
- Why: the coverage review asks for a profile created by copying a file, a measured-versus-budget table per device, and
  a clean view for live sessions.
- X7, stale bench and frame pacing. `tools/capture/capture.mjs` refuses to save a `bench.json` that lacks a profile
  `site/data/<aoi>/tile.json` lists (`tools/capture/benchcheck.mjs`), because a `site/` older than the tile measured
  two of three profiles and SCN-04 then failed. The SCN-04 message names the recapture command. Frame pacing:
  interleaved headed bench runs on the build machine showed that the GPU timer query of bench mode flushed each frame
  as a side effect, and with it off more frames ran longer than 1.5 times the median, so the bench paced better than a
  user's page. `main.js` now flushes after the composite pass on every frame for every user. The HUD's 250 ms track
  readout timer ran from load although the track is off by default; it now runs only while the layers are on. Bench
  mode keeps every feature as a default user has it. No field, rule, threshold, frame count, or severity changed.
  `tests/test_x7.py` and `tests/test_capture.py` keep both fixes and the refusal. The numbers are smoke from the build
  machine and are not evidence for any profile.

## 10. Deviation D-23 (X1): rule-driven surface scatter

- Spec section: 7, 9.1, 11.4, 12, 13.4, 13.5, 17.2, 17.3.
- Change: additive. No existing field, rule, threshold, or budget changes. The default scene, its payload, and the
  bench counts are those of the spec.
- Stage. `scatter` runs between scene and manifest (section 2). `biomes.toml` at the repo root holds the surface
  classes and the scatter meshes. Every class input is derived from the tile's own DEM: true-scale slope, aspect,
  normalized height, and D8 flow accumulation, so no class names an AOI. Classes are tested in file order and the
  first match wins; the last class takes the rest. Scatter meshes (rock, shrub) are generated in code with the seeded
  generator of 6.7, in the GLB structure of 7.4, and carry no source asset.
- Files. `D/scatter_class.r8.bin` is one byte per tile cell holding the class index, row 0 north (6.2).
  `D/scatter_<mesh>.glb` is the mesh at unit size with its base at y = 0. `D/scatter_<mesh>.f32.bin` holds five
  little-endian float32 per instance: x, y, z (TL m), heading in degrees clockwise from north, and scale.
  `B/scatter.json` is merged by `manifest.run` into `tile.json` as the optional `scatter` block and the optional
  `scatter` entry of each profile. `web_payload_bytes` keeps its 9.1 definition.
- Budget. Instances come from one shuffled list per mesh, in density per square kilometer of eligible cells. Each
  profile draws the longest prefix that fits `frame_tris_max` less the reserve share, less its terrain triangles,
  its entity triangles at the entity LOD limit, and the 16 stem triangles. Each scatter mesh is one draw.
- Viewer. Off by default and nothing fetched until a toggle is first turned on. `Surface classes` draws the class
  texture inside the terrain batches in place of terrain shading (`scatter_class.frag.glsl`, 2 fetches per
  fragment). `Scatter` draws one InstancedMesh per mesh. The HUD adds the scatter instances, triangles, and draws to
  the frame and draw bars while it is drawn. Requests stay same-origin under `data/<aoi>/`.
- Blender. The extension gains `Import Scatter`, which places the chosen profile's scatter at real scale from the
  built `dist/` tile and writes nothing under `dist/`.
- Rules. SCT-01 terrain, entities, stem, and scatter triangles within `frame_tris_max` less the reserve. SCT-02
  terrain, entity, stem, and one draw per scatter mesh within `draw_calls_max`. SCT-03 `web_payload_bytes` plus
  scatter bytes within `web_payload_bytes_max`. SCT-04 a fresh run of the stage reproduces its files and manifest
  block byte for byte. SCT-05 every instance stands on a class its mesh allows, no steeper than the class allows.
  All live in `registry.EXTENSION_CATALOG`.
- Why: the demo drew terrain and three entities. A rule-driven scatter shows the same budgets governing generated
  content, with the artist tuning one file and the rules holding the result inside every profile.

## 11. Deviation D-24 (X2): team practice page and pipeline health page

- Spec section: 14.1, 14.2, 17.9.
- Change: additive. The report keeps its 12 headings. No existing field, rule, threshold, or budget changes.
- Team practice. `docs/TEAM_PRACTICE.md` describes the four gates of asset intake (request, source gate, delivery
  gate, integration gate), their owners, the definition of done, and how health is measured. The review cadence
  and role split describe Bradd's proposed team practice.
- Health history. `docs/health_history.json` (`schema` 1) holds one record per validate run: `commit`, `date`,
  `aoi`, `pass`, `warn`, `fail`, `skip`, `fail_expected_by_fixtures`, and `build_seconds`. It lives outside `dist/`
  (6.7, 17.13). A second record for the same commit and AOI replaces the first. No history is invented for runs
  that did not happen.
- Command. `tilepipe health [--record]` appends the latest `validate` result when `--record` is given, then writes
  `site/report/health.html`. `tilepipe site` also writes the page. CI runs `health --record` after validate and
  keeps the file as a run artifact. A committed record is added by hand after review.
- Page. `site/report/health.html` is its own page, like `measurements.html`: bar charts of pass, warn, fail, and
  build seconds over the newest 30 runs, and a table, as inline SVG with no script and no request. The report
  links to it.
- Why: the coverage review asks how a team would run the gates. A separate page leaves the frozen report as it was.

## 12. Deviation D-26 (X6 addendum): LAY-01 sampling and the stated DEM accuracy

- Spec section: 5.7, 12.1.
- Change: additive. The 20 m tolerance, the severity, the search window, and every other rule are unchanged.
- Sampling. LAY-01 now counts the stream vertices its search uses, those at least 200 m inside the tile, and reports
  the count in its message. Before, a tile whose vertices all fell inside that margin gave an empty sample, a search
  that found offset 0 m, and a PASS. Fewer than 20 sampled vertices now gives status SKIP with the count and the
  minimum in its reason, as 12.1 allows for a rule that cannot be measured. A tile holding no flowline at all stays a
  FAIL.
- Tolerance. The 20 m limit is two DEM cells. The stated horizontal accuracy of the DEM (5.7) is plus or minus one
  10 m cell, and the stream vertices carry their own source error. The limit keeps that one-cell agreement and adds
  one more cell for the 10 m search step and rank noise. A measured offset of 10 m is therefore within the stated
  accuracy, and 0 m is not evidence of better accuracy than one cell.
- Why: a rule that passes on no data says nothing, and the tolerance has to be read against the accuracy the report
  states.

## 13. Optional imagery and travel

The `map_context` build stage runs after `layers` and before `manifest`.
`uv run --locked python tools/fetch_map_sources.py` verifies or acquires the
four pinned crop and provenance files per area in `data/source/`. Ordinary builds
use only these local files. A source-free area has no map context. A partial
snapshot or mismatched digest fails. The stage clears optional outputs when a
previously enabled area no longer has any map sources.

`tile.json` may contain `map_context` with `schemaVersion: 1`, `imagery` and
`travel`. Each descriptor carries a sibling filename in `url`, byte count,
SHA-256, EPSG code, outer UTM bounds in west, south, east, north order and
source attribution. Imagery adds dimensions, rendered resolution in meters,
and source acquisition and native resolution metadata. `imagery.jpg` is
north-first sRGB. Raster pixels sample cell centers within the outer bounds.
Travel adds feature counts by class and its simplification tolerance in meters.
`travel.json` contains `schemaVersion: 1` and named or unnamed rows with
`sourceId`, `kind`, `name`, `parts` and `labelAnchor`. Polyline vertices and
optional label anchors are tile-local `[x, z]` positions in meters, east and
south from the northwest corner.

The manifest and site build verify the declared assets before listing or
publishing them. MAP-01 verifies map artifacts against the pinned sources and
terrain bounds. MAP-02 checks each profile with the combined layer payload,
texture allocations and terrain shader samples. It includes the existing
scatter and moving marker draw costs. The photographic base and the surface
class base each add one sample and are mutually exclusive. The map features
share one coverage sample by upgrading the mask to RGBA8 while travel is active.

The published laptop profile can reference a scene-specific entity descriptor
by bare filename, byte count and SHA-256. These aliases retain the original
geometry and placement. Scene maps larger than 1024 pixels are reduced at
publication time. Color is averaged in linear light, normal vectors are
renormalized, and packed material channels are averaged independently. Studio
and catalog downloads use the original export descriptors and files. The site
builder checks each published profile with the selected assets, texture mip
allocations and the combined map layers.
