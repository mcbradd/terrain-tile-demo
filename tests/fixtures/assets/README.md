# Portable asset contract vector

`v1/contract.json` contains synthetic records for the legacy untextured scene entity (schema 1), a textured scene entity (schema 2) and a small, inspection-only processed scan (schema 2). Each named case references a record. Apply its optional mutation to a copy, treating the path as object keys or zero-based array indices. Check the expected descriptor and terrain verdicts without loading a viewer, Blender, Unity, or a catalog. Fixture digests represent synthetic bytes.

- Regenerate with `uv run --locked python tests/fixtures/assets/build_fixture.py`.
- Verify with `uv run --locked pytest -q tests/test_pbr_asset_contract.py`.

Schema 2 material maps are embedded PNGs using one shared UV atlas and glTF metallic/roughness channel conventions. Map digests are SHA-256 of the encoded PNG bytes. `texture_bytes` estimates the full mip chain of the unique map allocations as RGBA8. `bytes` counts the encoded GLB file separately. The catalog verifies the descriptor digest and the chain of references to exact exported files. Source and deliverable verdicts are separate observations.
