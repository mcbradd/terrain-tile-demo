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

The command derives the workload hashes, budgets, selected surfaces, required asset paths and checker fingerprints. It does not launch a browser or qualify a device. Select each sustained case from independently evaluated short traces using the fixed timing ranking. Build the six sustained observation contexts from those choices.

Capture interactive movement, rapid switching and debug views separately from the 30 short timing cases. Use the disposal plan's first AOI/profile, alternate profile and checker hash. Supply the authenticated detached manifest and digest. Store the resulting `streaming-diagnostics.json` under `evidence/samples/w04-switching-streaming/` alongside the 20-cycle `resource-disposal.json`; declare both as raw samples in the same C01 role.

```powershell
node tools/capture/streaming_diagnostics.mjs --base <served-project-url> --aoi <first-aoi> --profile <first-profile> --alternate-profile <second-profile> --content-manifest <manifest.json> --content-manifest-sha256 <manifest-digest> --checker-hash <disposal-checker-hash> --out <fresh-diagnostics-directory>
```

The diagnostic producer uses a software-rendered browser for interactive ordering, renderer counts and residency. It records both movement cases, rapid supersession, and separate wireframe and LOD tint frames. These traces do not supply reference-device timing.

`tools/release/check_candidate.py` runs the browser and full-artifact gates against the assembled candidate. Its CLI accepts `--candidate`, `--source-inputs`, `--source-commit`, `--freeze-receipt`, `--project-base`, and `--out`. It authenticates terminal core CI, rechecks source/runtime/evidence joins, geometry and art, native Blender, Unity replay, lifecycle and Perforce, the complete experience matrix, raw reference measurements, encoded media, and privacy. It emits exactly G0 through G6 only after every check passes. Outputs and diagnostic traces remain outside the publication tree.

The finalizer seals the candidate before browser verification, so Evidence can check its identity during tests. It verifies that the gates leave every byte unchanged. This seal does not imply deployment or live verification: mutable attempt, deployed and verified pointers remain separate. The finalization workflow retains failure diagnostics and provisions a hash-pinned native Firefox for stable-browser checks.

## Verify a checked artifact before publication

Use the existing authenticated GitHub CLI session to load `GH_TOKEN` locally. The retention command reads the terminal finalization run, verifies the downloaded Actions artifact and both detached manifests, and restages the exact sealed bytes.

```powershell
uv run --locked python tools/release/retain_checked.py --run <run-id> --source <source-sha> --out <new-directory>
```

The publisher keeps the verified archive and receipt for the current and previous verified releases, and keeps a pending candidate until verification or restoration closes. Store the small deployment and attempt pointers outside versioned release trees. The attempt observer updates only `status/attempt.json` using the branch file's compare-and-swap value and explicitly requests the legacy Pages build. Its workflow run number orders attempts, and reruns have their own sequence.

Use the selection's release ID and deployment generation for every pending, verification, and restoration transition. Record the actual branch commit after pushing, then verify a successful Pages build for that commit and live HTTPS bytes at the project prefix. If a build or smoke fails, restore the retained predecessor only while the failed generation still owns the selection. Confirm restoration against that predecessor's exact live bytes and actual build before recording rollback success.

```powershell
uv run --locked pytest -q tests/test_release.py tests/test_release_state.py tests/test_evidence.py
```

GitHub references. [Release assets](https://docs.github.com/en/rest/releases/assets) · [Actions artifacts](https://docs.github.com/en/rest/actions/artifacts) · [Pages build request](https://docs.github.com/en/rest/pages/pages#request-a-github-pages-build)
