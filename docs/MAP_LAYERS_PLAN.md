# Satellite photography and travel layers

Status: planned before implementation, 2026-12-04. Completion requires deployment and verification of the canonical public workbench.

## Outcome and scope

Add a photographic base map registered to the terrain and an independently enabled travel overlay with source-backed roads, railways and trails and readable names. Both existing areas and all three profiles must work. Public imagery may be satellite or orthophotography; the interface and provenance must identify the actual acquisition type, resolution and age. Never describe aerial photographs as satellite observations. Public USGS transportation records currently contain roads and trails, with no rail features found in either area. Empty rail coverage is a valid documented result, not permission to draw invented tracks.

The current request authorizes this additional scope, its necessary additive contracts, public-source acquisition and publication. Existing quality thresholds stay unchanged. Preserve unrelated uncommitted asset work in the original checkout. Implement in an isolated integration branch and package worktrees. No changes to human-authored decision rationale, existing terrain geometry or unrelated asset exports.

## Data and coordinate design

Prefer direct USGS public-domain imagery and USGS National Map transportation. Research agent must confirm endpoint responses and licensing before acquisition. Cache cropped source inputs and provenance with SHA-256, request parameters, source CRS, bounds, retrieval date, product/vintage where actually provided, attribution and precision limits. Retrieval timestamps belong in source provenance, never deterministic build outputs. Missing dates must be stated as unknown. Acquisition is explicit and network-enabled; ordinary build and viewer execution remain offline and same-origin.

The terrain is a 10,240 m UTM square. Local x = easting minus west edge; local z = north edge minus northing. Raster rows start north and pixel centers follow pixel-is-area conventions. Photographic texture uses this same frame for startup, refined terrain and all profiles. Test registration with independently constructed asymmetric reference samples, not metadata self-comparison. Source accuracy and rendered pixel resolution are distinct quantities.

Use an optional additive map context descriptor; old manifests remain valid. Store separate deterministic imagery and travel artifacts, sizes and hashes. Declared artifacts that are missing or corrupt must fail the build. A disabled layer causes no additional viewer requests. Enabled fetches are abortable and generation-safe; failure restores the existing usable base map and shows a clear status.

Imagery is mutually exclusive with Surface as a base. Reuse the existing terrain lighting, contours and geographic coordinates. Composite travel with the existing coverage texture where possible, so the worst enabled combination stays within four terrain texture samples. Count actual wire bytes, texture allocations and draws in the existing budget accounting. Target at most 750 KiB additional shipped layer payload per area initially; actual existing profile gates are authoritative. Choose bounded raster resolution and JPEG quality from measured results without weakening thresholds. Label priority and collision suppression must be deterministic, with clipping, hidden/disabled cleanup and safe source-text rendering.

## Ten-agent fleet

Ten distinct agents work in dependency waves, with at most three active subagents under the host limit. Root writes and maintains this plan, accepts contracts, reruns package checks, integrates accepted commits and owns the final live acceptance. Models below are the lowest judged appropriate for each assignment; escalate only on a documented failure or complexity finding.

| Agent | Responsibility | Model | Effort | Owns |
| --- | --- | --- | --- | --- |
| 01 | Architecture and additive pipeline integration | gpt-6.2-sol | medium | map context stage, CLI/fetch/manifest/site integration and contracts |
| 02 | Public-source research and acquisition | gpt-6.2-sol | medium | source crops, provenance, reproducible acquisition helper |
| 03 | Release preparation and publication | gpt-6.2-sol | medium | staging, inventories, source and Pages commits, live evidence |
| 04 | Imagery conversion | gpt-6.2-sol | medium | map imagery module and focused tests |
| 05 | Travel conversion | gpt-6.2-sol | medium | map travel module and focused tests |
| 06 | Registered layer rendering | gpt-6.2-sol | high | imagery/travel render modules, shaders, main scene bridge |
| 07 | Workbench controls | gpt-6.2-sol | medium | UI state, controls, labels/status/credits presentation and UI tests |
| 08 | Provenance and delivery documentation | gpt-6-luna | low | data license, provenance, user guide and build log updates |
| 09 | Independent regression coverage | gpt-6.2-sol | medium | integration, budget, failure and browser layer checks |
| 10 | Independent final verifier | gpt-6.2-sol | high | read-only full verification and defect reports |

Agents 01-03 have performed discovery only. No implementation story began before this plan. Each story below requires its listed tests and definition of done before acceptance. Package agents receive owned paths and contracts before edits. Separate packages use isolated branches and return commits for integration; dependent work starts from accepted predecessors.

## User stories and acceptance criteria

| Story / agent | User story and dependencies | Definition of done | Tests required for completion |
| --- | --- | --- | --- |
| S01 / 02 | As an explorer I can identify the real public sources behind both maps. No dependency. | Both area crops cover the terrain, endpoint/license evidence recorded, transport classes and empty classes reported truthfully, inputs pinned; no runtime third-party requests. | Live endpoint and license checks; hashes; CRS/bounds coverage; source feature counts; rerun acquisition cache; failure produces no partial accepted crop. |
| S02 / 04 | As an explorer I see photographs correctly aligned with the terrain. Depends on accepted source contract from S01. | Deterministic north-first photographic texture, correct UTM reprojection and pixel centers, complete coverage, bounded JPEG bytes and honest resolution metadata. | Asymmetric corners and center; independent CRS transform; flipped/half-pixel regression; nodata/bad input rejection; repeat output digest; real crops for both areas. |
| S03 / 05 | As an explorer I see actual roads, railway lines and trails in the right places with their real names. Depends on S01 source contract. | Stable typed travel features clipped into local terrain coordinates; original names retained; deterministic interior label anchors; missing names and empty rail data supported; no fabricated features. | Crossing edges; outside exclusion; multiline/degenerate/duplicate input; named and unnamed features; rail fixture; empty class; independent coordinate roundtrip and deterministic output. |
| S04 / 01 | As a builder I reproduce both layers offline and ship all declared assets. Depends on S02/S03. | Additive optional descriptor and stage integrated into build, hashes, site, validation and profile accounting; old manifests still work; stale outputs cleared when disabled. | Schema and site tests; declared-missing and corrupt artifacts fail; both area build/validate; offline rebuild; output digest parity; every staged asset referenced and counted. |
| S05 / 06 | As an explorer I can switch to photography without losing terrain or existing overlays. Depends on S02/S04 contract. | Lazy hashed load and correct sRGB handling; startup/refined meshes and every profile registered; skirts clean; failure restores base; AOI switching aborts stale results and releases resources. | Shader compilation; asymmetric registration fixture; all profiles and LOD transitions; disabled request count zero; corrupt/404/rapid switching; disposal and texture budget checks. |
| S06 / 06 | As an explorer I see travel routes draped over terrain and their names at useful zoom levels. Depends on S03/S04 contract. | Class-distinct roads/rail/trails, shared overlay composition, terrain-anchored labels with bounded collision priority, no labels after layer off, no changes to replay semantics. | Rail and line-style fixture; known route registration; occlusion/offscreen and clipping; combined layers; flat/elevated views; mobile label overlap and resource disposal. |
| S07 / 07 | As an explorer I control the two layers and understand their data. Depends on agreed viewer bridge. | Accessible photographic base choice and travel toggle in existing Layers UI; persisted valid state, loading/error/empty status, actual source attribution and acquisition type; existing controls remain functional. | UI state tests; keyboard controls; old state migration; toggle/reset/AOI changes; source-text injection escaping; desktop and mobile screenshots and interaction. |
| S08 / 08 | As a reader I understand the limits and can reproduce the layers. Depends on S01-S07 evidence. | Source license/credits and acquisition type/age/resolution documented; road coverage limits and absent rails explicit; commands and plan/build log reflect actual implementation without unsupported accuracy claims. | Link and command review; docs tests; privacy/forbidden-term checks; compare documentation against shipped provenance and UI. |
| S09 / 09 | As a maintainer I can detect layer regressions independently of their implementation. Depends on S04-S07. | Automated checks exercise both areas and all profiles, orientation/registration, resource budgets, offline output, layer coexistence, failure recovery and responsive labels. | New focused suite plus existing Node suite and relevant Python tests; feature browser suite on exact staged tree; demonstrate registration assertion would reject a flip/offset fixture. |
| S10 / 10 | As the owner I know the candidate passed independent acceptance. Depends on S01-S09. | No unresolved material defects; all required checks pass with retained evidence; scope and any non-applicable checks explicit; staged bytes remain unchanged through browser checks. | Full locked pytest and CI results checker; full Node tests; both AOI builds and validation; determinism/offline/fresh checkout parity; existing native asset acceptance; shader checks; privacy scan; portfolio/layers/device/feature smoke and desktop/mobile visual inspection. |
| S11 / 03 + root | As an explorer I can use the completed layers on the public site. Depends on accepted S10. | Source changes pushed without unrelated work; exact checked public tree appended to current Pages branch; successful Pages build at expected commit; canonical live browser and representative byte checks pass. | Prepublication inventory equality; non-force push; Pages commit/build match; canonical portfolio and new-layer smoke for both areas; HTTP MIME/hash verification. If live fails, forward-revert the prior Pages snapshot and leave task incomplete. |

## Execution and release gates

Wave 1 completes source discovery/acquisition and the independent imagery/travel converters. Wave 2 integrates their pipeline contract and implements rendering and UI against that contract. Wave 3 handles documentation, independent tests and regression fixes. Wave 4 is independent verification, root reruns and release. Resolve path ownership and sequential dependencies before each dispatch. Record command exit codes and defect corrections, not merely agent assertions.

Required repository path: locked dependency setup; both `tilepipe all --aoi <area> --no-blender` builds; complete Node and Python suites with CI-results check; native asset acceptance as applicable; determinism/offline and fresh checkout checks; `tilepipe site`; fresh `stage_portfolio.py` directory; `scan_privacy.py`; exact-stage browser checks. Publication follows `tools/release/README.md` Portfolio publication, preserving its privacy and inventory checks. It does not claim the separate Unity candidate certification.

The final response links the live workbench and plan, summarizes tests and observed data limitations, and reports deployed commit identifiers. Local implementation alone is never completion.

## Validation-discovered repairs

S08a / agent 08: restore the existing documentation word-count gate without changing its threshold. Definition of done: retain all verification evidence and status, shorten redundant prose or move historical detail to a linked archive, and keep links valid. Tests before acceptance: unchanged docs suite, word counts, local link resolution, and diff review for evidence loss.

S09a / agent 09: repair the existing asset-studio browser fixture's missing environment request. Definition of done: fixture supplies the production project base and actual environment asset, preserving the no-console-error assertion. Tests before acceptance: reproduce the original 404 with its URL, pass the affected browser file, and include it in the full Node regression run.
