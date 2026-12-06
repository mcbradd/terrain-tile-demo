# Release preparation

GitHub Pages serves the root of the `gh-pages` branch at `/terrain-tile-demo/`. The runtime freezer, candidate finalizer, attempt observer, and authenticated publisher have separate jobs.

Hosted core CI and the freezer run `tilepipe preflight --scope core`: native Blender binary/export checks are explicitly outside that scope, while Node, pinned Python/npm packages, a committed GLB and disk/media prerequisites are checked. The default `tilepipe preflight` retains the full native authoring checks. Native Blender acceptance remains a separate required release proof.

## Freeze the runtime

Target a specific main commit and prepare the four licensed Unity input files in a fresh unpublished draft. Inspect the draft and asset IDs before dispatching `freeze-runtime.yml` on main. The intake job reads only the selected draft release and approved asset IDs. The build job independently stages the portable inputs for both AOIs, verifies the Editor and package fingerprints, checks the complete Unity Web archive, exercises the exact player in Chromium, and freezes a single combined runtime.

The successful freeze exposes the `frozen-runtime` archive and a separate `freeze-attestation`. The attestation binds the original Actions artifact ID and digest after Actions assigns them. Download the archive by authenticated run ID, check the detached manifest digest, and serve its restored bytes under the Pages project prefix for device measurements and recording. The source SHA is recorded separately from the runtime identity.

## Prepare supplemental evidence

Place public-safe files in a fresh exact tree. Native evidence uses `evidence/native/{blender,lifecycle,p4,privacy,startup,playback,captions-evidence}.json`. C01 observations use `evidence/observations/<role>.json` and structured raw samples use `evidence/samples/<name>.json` or subdirectories with lowercase identifiers. Use the checker identity that produced each actual native and raw result.

The media bundle contains `media/walkthrough.mp4`, `media/captions.vtt`, `media/poster.jpg`, `media/transcript.html`, `media/chapters.json`, and `media/capture.json`. The capture record has `schema: 1`, `content_id`, `codec: "h264"`, `width: 1920`, `height: 1080`, actual `duration_seconds`, and a `files` map of the other five media paths to SHA-256. Record playback, timeline correspondence, and privacy findings in the relevant typed evidence records.

`assemble_walkthrough.py --plan <local-edit-plan> --candidate <frozen-plus-evidence-tree> --out <new-directory>` encodes actual captured clips as silent 1080p H.264 and creates captions, chapters, a transcript, poster and evidence ledger. The private edit plan identifies the frozen source/content, all six chapter IDs, hash-pinned local clips and trims, and captions with exact C01 claim references. The assembler rejects changed clips, stale or fixture observations, unbound claims and invalid timing. It publishes clip hashes rather than local filenames. Encoding succeeds separately from semantic, actual-browser and complete visual review; it cannot fabricate those verdicts.

The supplemental draft contains exactly `release-evidence.zip` and `release-evidence-manifest.json`. The manifest has `schema: 1`, `kind: "release-evidence"`, `content_id`, `freeze_manifest_sha256`, `archive_sha256`, `files` as an array of `{path, bytes, sha256}`, and `observations` mapping each required role to its C01 JSON path. Post the two files as a new unpublished draft targeting the candidate source SHA. Use its numeric release ID and the exact manifest digest to dispatch `release-candidate.yml`.

## Supply independent acceptance inputs

The producer prepares `tools/release/candidate-gates.json` on trusted main using the measurement plan for this freeze, the frozen selection/config identities, and the named reference environments. Build the plan independently of the final evidence draft. The release workflow accepts only the role and evidence kind pairs defined by `REQUIRED_ROLES` in `build.py`. Each role has `kind`, `required_artifacts` as exact publication paths, and `context` with the C01 `aoi`, `profile`, `workload_id`, `workload_hash`, `checker_hash`, `environment`, and `measurement_scope`. That scope identifies the active surface where relevant. Finalization supplies the frozen `content_id` itself.

Prepare `tools/release/candidate-policy.json` independently on trusted main as well. It contains `schema:1`, the authenticated freeze's `content_id` and `source_sha`, the complete G6 `performance` plan, and `experience.browser_versions` with exact stable Chrome, Edge and Firefox versions. The performance plan covers all 30 short cases, six derived worst-case sustained runs, exact-source iteration and 20 disposal cycles. Runtime inventory and manifest bindings come from the authenticated freeze, not from a submitted observation. Missing policy remains a release blocker; do not fill missing measurements with fixture values.

Generate the policy from the independently authenticated freeze and a separate setup file.

```powershell
uv run --locked python tools/release/prepare_policy.py --frozen <downloaded-freeze> --source-inputs <staged-source> --trusted-freeze <authenticated-run.json> --runtime-manifest-sha256 <manifest-digest> --setup <independent-reference-setup.json> --out <new-candidate-policy.json>
```

The setup file supplies schema 1 and these fields before measurement:

- `reference` contains the named desktop `device`, Chromium `browser`, exact `browserVersion` and hardware `renderer`.
- `cases` contains every `caseId` in the form `aoi/profile/B0` through `B4`. Each entry supplies the planned settled `generation`, `camera` vectors `position`, `quaternion`, `projection` and `target`, and `resourceInventory` with the expected `passes` and `textureIds`.
- `iteration` selects the `aoi` for the five cold/warm pairs. `disposal` supplies the two distinct AOI/profile contexts `first` and `second` and a fixed `cacheAllowance` for `geometries`, `textures` and `renderTargets`.
- `experience.browser_versions` pins the independent stable `chrome`, `edge` and `firefox` checks.

Run the untimed setup probe against the authenticated, served freeze. Its inputs JSON contains the schema, reference, iteration, disposal and experience sections above. Keep the named hardware and stable-browser versions independently selected before the probe. The probe verifies the served files, exercises all 30 declared workload contexts using software WebGL, and emits a 'reference-setup.json' with the independently planned camera and the exact allocation IDs. It records three consistent frames per case and supplies no timing or hardware qualification.

```powershell
node tools/release/probe_reference_setup.mjs --base <project-base> --manifest <content-manifest.json> --manifest-sha256 <authenticated-digest> --checker-hash <reference-checker-hash> --inputs <reference-inputs.json> --out <new-probe-directory>
```

The policy command derives the workload hashes, budgets, selected surfaces, required asset paths and checker fingerprints. It does not launch a browser or qualify a device. Save reference raw captures under '<captures>/w04-<aoi>-<profile>-<b0..b4>/capture.json'. Rank only after all 30 short cases are independently admitted. Use separate capture directories ending in '-sustained' for the six selected runs. Place the verified packed iteration bundle and two raw switching traces in the named role directories.

```powershell
uv run --locked python tools/release/prepare_measurement_evidence.py rank --candidate <runtime> --policy <policy.json> --captures <captures> --scratch <fresh-scratch> --out <rankings.json>
uv run --locked python tools/release/prepare_measurement_evidence.py package --candidate <runtime> --policy <policy.json> --captures <captures> --scratch <fresh-scratch> --out <fresh-w04-staging>
```

Packaging recomputes raw acceptance, rechecks the exact losslessly compacted reference files, and emits 38 measured observations and their role contracts. Merge only the resulting 'evidence/' tree into the supplement. Use 'w04-role-contracts.json' with the independent verifier plan. A failed or incomplete short case leaves a diagnostic in scratch and gives no sustained ranking.

Capture interactive movement, rapid switching and debug views separately from the 30 short timing cases. Use the disposal plan's first AOI/profile, alternate profile and checker hash. Supply the authenticated detached manifest and digest. Store the resulting `streaming-diagnostics.json` under `evidence/samples/w04-switching-streaming/` alongside the 20-cycle `resource-disposal.json`; declare both as raw samples in the same C01 role.

```powershell
node tools/capture/streaming_diagnostics.mjs --base <served-project-url> --aoi <first-aoi> --profile <first-profile> --alternate-profile <second-profile> --content-manifest <manifest.json> --content-manifest-sha256 <manifest-digest> --checker-hash <disposal-checker-hash> --out <fresh-diagnostics-directory>
```

The diagnostic producer uses a software-rendered browser for interactive ordering, renderer counts and residency. It records both movement cases, rapid supersession, and separate wireframe and LOD tint frames. These traces do not supply reference-device timing.

`tools/release/check_candidate.py` runs the browser and full-artifact gates against the assembled candidate. Its CLI accepts `--candidate`, `--source-inputs`, `--source-commit`, `--freeze-receipt`, `--project-base`, and `--out`. It authenticates terminal core CI, rechecks source/runtime/evidence joins, geometry and art, native Blender, Unity replay, lifecycle and Perforce, the complete experience matrix, raw reference measurements, encoded media, and privacy. It emits exactly G0 through G6 only after every check passes. Outputs and diagnostic traces remain outside the publication tree.

The finalizer seals the candidate before browser verification, so Evidence can check its identity during tests. It verifies that the gates leave every byte unchanged. This seal does not imply deployment or live verification: mutable attempt, deployed and verified pointers remain separate. The finalization workflow retains failure diagnostics and provisions a hash-pinned native Firefox for stable-browser checks.

## Publish and verify the checked artifact

Use the same authenticated GitHub CLI session and Git HTTPS credential helper for the protected publisher. The `--source` value is the exact commit of the trusted successful finalization run. The retained receipt records that commit separately from the runtime's freeze source. The publisher authenticates the checked Actions archive before each command and verifies its sealed tree and both detached manifests.

Use one durable private retention directory for current, previous and pending checked archives. Use a fresh proof directory for each command, separate from the retention directory. Install the pinned Node dependencies and use compatible installed stable Chrome, Edge and Firefox. Set `TERRAIN_FIREFOX_BINARY` to the hash-verified Mozilla release-channel executable when the system install cannot run the pinned Playwright driver. The repository installer is `tools/browser/install_firefox.ps1`.

```powershell
uv run --locked python tools/release/publish_checked.py --run <run-id> --source <finalization-sha> --retention <archive-directory> --proof-out <fresh-directory> --retain-only
uv run --locked python tools/release/publish_checked.py --run <run-id> --source <finalization-sha> --retention <archive-directory> --proof-out <fresh-directory> --publish
```

`--retain-only` authenticates the archive and writes private provenance. After all candidate gates pass, `--publish` appends the exact checked tree to `gh-pages` using a guarded fast-forward, requests an actual Pages build, and verifies representative HTTPS bytes, MIME types, browser flows, the Unity player and walkthrough playback. It then confirms the verified pointer through actual Pages. The attempt observer still writes only `status/attempt.json` and orders attempts by authenticated workflow run and rerun sequence.

`--resume` continues the supplied candidate's existing generation after interruption. `--restore` requires the supplied candidate to own a pending generation. Recovery confirms the exact retained checked predecessor against live Pages under a new generation. For an initial unchecked legacy site, recovery restores the original public snapshot and records its scope as a legacy rescue.

### Rehearse the verified rollback

After verified A and distinct verified B have both been published, use B's exact finalization run and the same retention directory. Record the verified restore of A and then the verified redeployment of the original B archive.

```powershell
uv run --locked python tools/release/publish_checked.py --run <run-id-for-B> --source <finalization-sha-for-B> --retention <archive-directory> --proof-out <fresh-directory> --rehearse
uv run --locked python -m pytest -q tests/test_release_publish.py tests/test_release_state.py
```

When the current public tree is legacy, establish A from a successful full candidate and live check. An honest B can add the actual A rollout record to `docs/BUILD_LOG.md` as an outer publication change. Confirm unchanged frozen source inputs and runtime, bind a new evidence draft to B's finalization source with the same exact supplemental bytes, and run B's trusted candidate gate and live check. Require equal content IDs and distinct sealed release IDs and archive digests before the rehearsal. Keep both archives through the final G7 check.

GitHub references. [Release assets](https://docs.github.com/en/rest/releases/assets) · [Actions artifacts](https://docs.github.com/en/rest/actions/artifacts) · [Pages build request](https://docs.github.com/en/rest/pages/pages#request-a-github-pages-build)

## Portfolio publication

For routine presentation changes, I rebuild the static site from the existing terrain outputs, stage only the public workbench, and run the same smoke check before and after deployment. Geometry, texture, and pipeline changes still get their corresponding build and verification tests. The portfolio staging command leaves out video and the historical release metadata.

```powershell
uv run --locked tilepipe site --aoi anza_borrego_01
uv run --locked python tools/release/stage_portfolio.py site build/portfolio-public
uv run --locked python tools/release/scan_privacy.py --candidate build/portfolio-public --out build/portfolio-byte-scan.json
node tools/release/smoke_portfolio.mjs <http-url-serving-the-staged-directory>
```

Use a fresh staging path and scan report per release. Confirm the public tree against the staged inventory, append it to the current `gh-pages` tip, and repeat the smoke check on the canonical Pages URL. Keep the previous Pages commit for a forward revert if the public check fails.

### Portfolio field scenes

Staging generates `field-scene.json` for each public map from the processed USGS transportation and hydrography layers and the build's elevation grid. Run `node tools/release/smoke_field_scene.mjs <site-url>` on the staged and public sites.

Each map has nineteen fence segments and ten instances of each other terrain prop. Five utility trucks drive between connected intersections in different 1 km grid squares, and five serve field stations. Road trips prefer a connected return loop. Where the mapped network lacks a loop, turnarounds occur at mapped destination intersections. The mast rule chooses a high, moderately sloping elevation cell in each of ten map regions to depict temporary field communications.

Each map has five varied layouts. The smallest is one canopy inside three sides of a square, with the fourth side fully open for the service truck. The larger yards place equipment along the sides of the drive aisle. Placement screens the full displayed footprint against mapped travel routes and terrain slopes above 28°. Some stations cap their enlargement at 60× to stay inside the screened footprint.

Service trucks connect driveways by mapped road links and stop for three seconds at each camp. Trucks and quadrotors use the selected asset display scale while traveling and match the camp's scale while on site. Fence endpoints follow the display terrain. Run `node tools/release/smoke_asset_scale.mjs <site-url>` to check grouped scaling at each setting.

Quadrotors simulate trail surveys and favor routes to waypoints in a different map square. Selected survey trips can divert to generator-equipped camps for a simulated 12-second recharge. Each charger is assigned to one quadrotor, and a flight stays on its trail when a truck is scheduled to be in the yard during the landing, recharge, or takeoff.
