# Provenance

## What I used and what I made

- I wrote the specification and directed AI coding agents through implementation and verification.
- I set the look values for the workbench.
- My prop library includes seven field equipment meshes made from original agent-generated reference images with Tripo Studio Smart Mesh P2.0 and PBR texturing. Blender supplies the editable sources, normalized portable atlases, and all three LODs. The truck, mast, quadrotor, and generator have matte top-facing surfaces. For the inspection-only avocado, I rendered ambientCG's CC0 3D Avocado 001 in Blender and used the image as the P2.0 reference. I fitted the generated model to the original measured scale. The asset descriptor records the scan archive, calibration, and Tripo derivative attribution. [Asset licenses](../DATA_LICENSE.md).
- Elevation data: U.S. Geological Survey, 3D Elevation Program, 1/3 arc-second DEM. Source URLs, retrieval time, and SHA-256 are in `data/source/`.
- Stream lines: U.S. Geological Survey, National Hydrography Dataset, public domain (D-26). The query URL, retrieval time, and SHA-256 are in `data/source/<aoi>_streams.json`.
- The replay track is synthetic. I use a fixed seed in the `layers` stage so it can be reproduced.

## How I check the work

- Rules: every rule has an ID, a severity, a measured value, and a limit. `uv run tilepipe validate` writes the results.
- Fixtures: every rule has a test asset or input built to break it.
- Tests: `uv run pytest` covers the code. Determinism is checked by building twice and comparing `outputs.sha256`.

I use headless Blender exports, portable validation, and a scripted revision exercise to check both the source and the handoff. The original generator revision replay remains available as historical evidence, with the same revision 8 and 9 digests. The revision replay attributes each result to its checker and exact asset bytes.

Software-browser resource checks and local engine checks have separate scopes. No headset performance was measured. [Verification log](VERIFICATION.md)

## Third-party packages

License strings read from installed package metadata by `tilepipe licenses`.

| Package | Version | License | Source |
| --- | --- | --- | --- |
| esbuild | 0.28.2 | MIT | npm |
| gltf-validator | 2.0.0-dev.3.10 | Apache-2.0 | npm |
| playwright | 1.65.1 | Apache-2.0 | npm |
| three | 0.187.0 | MIT | npm |
| jinja2 | 3.1.6 | BSD License | python |
| jsonschema | 4.26.0 | MIT | python |
| mgrs | 1.7.0 | BSD License | python |
| numpy | 2.5.4 | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 | python |
| pytest | 9.2.0 | MIT | python |
| rasterio | 1.5.2 | BSD-3-Clause | python |
| zstandard | 0.25.0 | BSD-3-Clause | python |
