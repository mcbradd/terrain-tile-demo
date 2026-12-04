# Terrain Tile Pipeline Demo

[CI history](https://github.com/mcbradd/terrain-tile-demo/actions) · [Public demo](https://mcbradd.github.io/terrain-tile-demo/) · [Verification](docs/VERIFICATION.md)

Build two public USGS elevation crops into interactive terrain with three hardware budget profiles. The viewer shows projected model error, committed terrain coverage, and the evidence that applies to the selected area and profile. Blender validates source assets and their portable exports.

![Historical desktop render of Anza-Borrego](docs/img/h1_workstation_opaque.png)

## Reproduce

```powershell
uv sync --locked --no-build
npm ci
uv run --locked tilepipe all --aoi anza_borrego_01 --no-blender
uv run --locked tilepipe all --aoi st_helens_01 --no-blender
uv run --locked tilepipe serve
```

Open the address printed by `serve`. Omit `--no-blender` to run the source and export gates with Blender 5.2. The committed source crops allow offline builds for Anza-Borrego and Mount St. Helens. [Verification guide](docs/VERIFICATION_GUIDE.md)

## What it shows

- **Terrain and source evidence.** Scene starts with an interactive overview and refines to its canonical selection. Provenance, slope, coordinates, and cross-sections identify the data they use.
- **Three hardware profiles.** JSON outputs record the selected geometry and its error. Renderer observations distinguish submitted primitives, estimated GPU allocations, received bytes, and measured timing. The profiles are design budgets derived from public guidance.
- **Eight entities.** The library holds seven Tripo-generated PBR assets with three Blender-authored LODs each, plus one processed CC0 scan. Each terrain area places the generator, mast, truck, and quadrotor. The other assets are available in Asset Studio. [Asset provenance](docs/PROVENANCE.md)
- **Asset changes.** An isolated revision workflow records a rejected export, correction, promotion, and rollback. The companion Perforce replay shows exclusive checkout, a resolved merge, and server validation of the exact shelved bytes.
- **Engine companion and media.** The Unity companion is opt-in. Evidence links to the captioned walkthrough when a checked bundle is available for the viewed runtime.

## Measurement and release scope

No headset performance was measured. Physical phone timing, XR session results, and current live release verification are tracked separately from local builds and software-browser checks. The release workflows freeze runtime bytes before reference capture, then seal a checked publication with the matching evidence. [Release procedure](tools/release/README.md)

## Credits

Bradd McBrearty directed the project and its AI coding agents. USGS elevation and stream data are in the public domain. The library identifies the generator authoring and ambientCG scan processing separately. [Credits and licenses](DATA_LICENSE.md) · [Team practice](docs/TEAM_PRACTICE.md)
