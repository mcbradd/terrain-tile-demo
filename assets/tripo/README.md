# Original Tripo LOD0 exports

These GLBs are the retained Tripo Studio P2.0 PBR downloads. `exports.json` binds each asset to its original job and SHA-256. Do not regenerate, decimate, repaint, resize, weld, or re-export these files.

The truck, mast, quadrotor, tank and generator now use the five specifically supplied `*_LOD0.glb` files. Their `source_file` fields preserve those exact filenames, including `Comminucations_Mast_LOD0.glb`. The `derived_lods` entries pin the already-generated Blender LOD1/LOD2 files in `assets/entities/*/export/`; publication copies these exact files and does not regenerate them. Fence and canopy retain their previous selections. The earlier five `tripo-pbr-*` alternatives are no longer selected.

`tilepipe site` publishes them byte for byte as LOD0 after staging the authored lower LODs. `tilepipe.tripo_originals` updates the publication descriptors, catalog identities, previews and nominal transfer/texture estimates. Each LOD carries its own material metadata. The viewer applies placement to the in-memory geometry using one uniform height scale, preserving original proportions; downloaded GLBs remain unchanged.

The workstation budget allows 2 GiB of estimated texture residency, 128 MiB of nominal transfer and 4096-pixel maps. The five supplied assets each contain three 2048-pixel maps (about 64 MiB including mip chains); fence and canopy retain their 4096-pixel maps. The 7,000-triangle LOD0 ceiling accommodates every original. Lower-profile limits, terrain limits and the deliberate 501/500 triangle failure fixture are unchanged. These are content budgets, not device performance measurements.

The original files pass glTF validation with zero errors. Each retains Tripo's missing-tangent warning (the viewer derives tangent space) and its FB_ngon_encoding extension notice. Historical Blender validation does not certify these originals; publication catalog gates are marked SKIP and lower-LOD error estimates are unavailable until remeasured against this LOD0. Authored `.blend` files remain the sources of the reduced LODs.

Verify a publication with `node tests/tripo_originals_smoke.mjs <site-url>`. It checks all seven exact hashes, real browser loading of every LOD, original map resolution, placement bounds and the deliberate failure/correction. Add `--capture` to refresh the previews.

License: LicenseRef-Tripo-Studio-Output-Terms, as recorded in the entity provenance.

The proportion correction in `proportions.json` binds each restored asset to its original GLB, measured dimensions, authored correction, and Blender source hash. `Avocado_reference.glb` is the retained Tripo input used to undo the avocado's earlier independent-axis fitting; it is a reference, not a replacement for its cleaned and textured authored LODs. All corrected authored LODs retain their triangle counts. Original-coordinate LOD0 and midpoint LOD1 use uniform height scaling in the viewer; authored LOD2 and all avocado LODs have the corrected proportions baked into their downloadable geometry. The generator uses the newer original-derived LOD2 with the same uniform viewer calibration; its retained authored source is also corrected. Cross-LOD extents permit the existing 5% simplification tolerance; scaling itself must remain uniform to 0.1%.

Run `node tests/asset_scale_audit.mjs <site-url> [receipt-path]` to check every loaded LOD against source proportions and cross-LOD dimensions.
