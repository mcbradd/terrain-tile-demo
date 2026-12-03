# Unity terrain companion

This independent Unity project imports the portable terrain/demo artifacts and builds an optional Web player. It uses Unity 6000.3.9f1 with Web Build Support, URP 17.3.0 and Unity glTFast 6.21.0. The first restore requires access to Unity's package registry. Use a licensed local Editor, and commit the package manifest and resolved lock together.

## Build and test

Run the commands at the root of a checkout that contains built, validated artifacts for both AOIs and the portable PBR entities in `dist/`. Each output directory starts empty.

```powershell
$terrainUnity = 'C:/Program Files/Unity/Hub/Editor/6000.3.9f1/Editor/Unity.exe'
python integrations/unity/tools/stage_inputs.py --output integrations/unity/Build/input
pwsh -NoProfile -File integrations/unity/tools/test.ps1 -UnityExe $terrainUnity -Out integrations/unity/Build/tests
pwsh -NoProfile -File integrations/unity/tools/build-web.ps1 -UnityExe $terrainUnity -InputManifest integrations/unity/Build/input/input-manifest.json -Out integrations/unity/Build/verified -VerifyOnly
pwsh -NoProfile -File integrations/unity/tools/build-web.ps1 -UnityExe $terrainUnity -InputManifest integrations/unity/Build/input/input-manifest.json -Out integrations/unity/Build/candidate
node integrations/unity/tools/verify-web.mjs --directory integrations/unity/Build/candidate/web --receipt integrations/unity/Build/candidate/editor-evidence.json --out integrations/unity/Build/browser
node integrations/unity/tools/verify-recovery.mjs
```

To prepare the four files for trusted release intake, run the local packer against the same staged input, compiled player and evidence:

```powershell
uv run --locked python integrations/unity/tools/pack_candidate.py `
  --input integrations/unity/Build/input/input-manifest.json --lock integrations/unity/Packages/packages-lock.json `
  --build integrations/unity/Build/candidate/editor-evidence.json --test integrations/unity/Build/tests/editmode-evidence.json `
  --browser integrations/unity/Build/browser/web-smoke.json --web integrations/unity/Build/candidate/web `
  --out integrations/unity/Build/release-inputs
```

Install the repository's pinned Node dependencies and Playwright Chromium before the browser check. The build script invokes a licensed Editor in batch mode, executes `TerrainCompanion.Editor.TerrainCompanionBuild.BuildWeb`, and waits for its exit and receipt. The resulting Web payload has one table scene with both AOIs and the generator. The Web smoke verifies the file digests, MIME, opt-in start, AOI and material switches, and a local cold boot at 20 Mbit/s with 100 ms configured latency. Use `--prefix /terrain-tile-demo/releases/candidate/unity/` to exercise the same build beneath a release directory. The local smoke uses Chromium with software WebGL. Record the reference desktop and deployed checks separately. Native headset performance is unmeasured.

The companion page displays the complete hashed player download size. Start opts in to four same-origin downloads with byte progress. Cancel aborts pending downloads. If Unity initialization has started, cancel clears the canvas and releases a player that finishes later. Initialization has a 70-second recovery timeout. The visitor can leave for the walkthrough recording or evidence at any stage. Entry links can pass `aoi`, `profile`, `item` and a `return` path within the same snapshot's terrain viewer or reports. Recovery fixtures verify nested routing, canceled downloads, partial or unavailable files, unsupported WebGL, retry, and late initialization.

For the matched views, also pass `--viewer-base <served-project-base>/` and `--input integrations/unity/Build/input/input-manifest.json` to the browser check. Serve the matching viewer build with both validated AOIs and the same authored generator. The test checks the terrain grid digests and camera pose, captures Relief and Surface classes for both AOIs, and captures the LOD0 generator studio. The browser Studio uses an orbit of .68 rad azimuth, .32 rad elevation and 37° vertical FOV. Its floor grid, front arrow, contact cue and extra fill light are part of its browser presentation. The Unity studio uses the same source scale, camera pose and directional key with URP's lighting model.

For a post-freeze capture, point `--directory` at the restored `unity/` and `--input` at the restored `portable-manifest.json`. Supply the original licensed build receipt, the approved `--content-manifest` file and its independent `--content-manifest-sha256`, the trusted `--checker-hash`, and the served frozen project via `--viewer-base`. Set `--prefix` to the served Unity path. Add `--reference --device "<label>"` on the named active desktop for the release startup observation. The hosted replay uses the default software mode. Both modes with the frozen bindings validate all served files before and after capture, and check that the Evidence link preserves the selected item without downloading the player.

The player tests four exact packed height and class samples and 64 linear channel values in a small unlit render target. The maximum allowed linear error is 1/255. The fixture uses the same channel functions as the terrain and PBR passes. Release intake independently checks the raw samples and the byte, cancellation, retry and return observations against the built player. To exercise a missing variant, build into a separate output with `-StripParityFixture` and run the browser check there with `--expect-stripped-parity`. The packer refuses that candidate.

## Portable coordinates and textures

The staging manifest binds the source commit, AOI inputs and exact SHA-256 per file. It includes the selected workstation terrain batches with walls, scene/source metadata, normal/occlusion, packed height and class data, the portable generator, and the scan inspection asset. The Editor validates the synthetic asymmetric triangle against known coordinates, winding and normals independently of the terrain exporter. Then it checks the bounds, winding convention and scale against the staged real meshes. The scan is imported and checked in the Editor. The generator is displayed beside the table at a labeled inspection scale.

The source frame is right-handed, +X east, +Y up, and +Z south from the northwest corner with altitude zero. glTFast negates mesh X and compensates winding when it imports the GLB. The project uses this converted mesh directly. Table coordinates add half of the terrain extent to X and subtract half from Z, then divide by the declared scale. Height is referenced to the minimum at tabletop level. Exaggeration applies to this height offset. Source heights stay in NAVD88 metres. A clockwise heading is measured from north, with Unity forward pointing along source south at zero Unity yaw.

The Unity stage loads the raw linear sidecars with their declared byte order and mip levels, with clamp wrap. The shader computes texture coordinates from the source east and south positions. It decodes RG8 as `(high * 256 + low) / 65535` before converting to metres, and rounds R8 sampled point values to integer class IDs. The material verifies glTFast color-space tags and texture assignments for the authored assets.

The generator uses those same imported texture objects and glTF factors in a pinned URP forward pass. The pass reads base colour as sRGB, roughness from G, metalness from B, tangent normals from RGB and optional occlusion from R. The independent triangle also checks the imported UV row orientation and tangent direction. The companion uses one unshadowed directional key for the baseline comparison and keeps strict shader variant matching enabled in the player.

## Local evidence

Keep Unity logs, generated assets, package caches, test captures and outputs local. The Editor receipt contains sanitized build/file evidence and a hash of the portable input manifest and package lock. Keep the portable input manifest, test result and Web smoke result with the exact candidate. Only approved sanitized evidence and the exact compiled Web payload are eligible for release intake.

The build and EditMode receipts share a project digest. Each source file is decoded as UTF-8 and newlines are normalized to LF before hashing. The aggregate hashes ordinal-sorted lines in the form `sha256␠␠relative/path\n`. The build separately checks the raw staged manifest and package lock hashes. Pass `-ExpectedInputSha` and `-ExpectedLockSha` to require externally pinned digests before opening the Editor.

The local baseline covers Editor import, Web bootstrap, matched browser and Unity views, and shader-channel parity. Production reference timing, the main route's entry behavior, return-state restoration, release intake and live smoke belong to the integrated acceptance run. Native headset performance is unmeasured.
