# Original Tripo LOD0 exports

These GLBs are the retained Tripo Studio P2.0 PBR downloads. `exports.json` binds each asset to its original job and SHA-256. Do not regenerate, decimate, repaint, resize, weld, or re-export these files.

`tilepipe site` publishes them byte for byte as LOD0 after staging the authored lower LODs. `tilepipe.tripo_originals` updates the publication descriptors, catalog identities, previews and nominal transfer/texture estimates. Each LOD carries its own material metadata. The viewer applies placement to the in-memory geometry so original coordinates fit the existing scene bounds; downloaded GLBs remain unchanged.

The workstation budget allows 2 GiB of estimated texture residency, 128 MiB of nominal transfer and 4096-pixel maps. The original seven assets each contain three 4096-pixel maps (about 256 MiB including mip chains). The 7,000-triangle LOD0 ceiling already accommodates every original. Lower-profile limits, terrain limits and the deliberate 501/500 triangle failure fixture are unchanged. These are content budgets, not device performance measurements.

The original files pass glTF validation with zero errors. Each retains Tripo's missing-tangent warning (the viewer derives tangent space) and its FB_ngon_encoding extension notice. Historical Blender validation does not certify these originals; publication catalog gates are marked SKIP and lower-LOD error estimates are unavailable until remeasured against this LOD0. Authored `.blend` files remain the sources of the reduced LODs.

Verify a publication with `node tests/tripo_originals_smoke.mjs <site-url>`. It checks all seven exact hashes, real browser loading of every LOD, original map resolution, placement bounds and the deliberate failure/correction. Add `--capture` to refresh the previews.

License: LicenseRef-Tripo-Studio-Output-Terms, as recorded in the entity provenance.
