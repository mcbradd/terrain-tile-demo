# Isolated P4 asset workflow

This fixture runs the Windows x64 P4 client and server versions pinned in `pins.json`. The harness checks both binaries against the vendor digests before starting them. The two synthetic clients fit the vendor's free self-hosted tier. [Perforce download checksums](https://ftp.perforce.com/perforce/r25.2/bin.ntx64/SHA256SUMS) · [Perforce plans](https://www.perforce.com/products/p4/pricing)

From the repository root, download the two standalone binaries from the URLs in `pins.json` into `build/p4/binaries`. Use the repository's pinned Python and Node dependencies and the configured headless Blender. The Windows trigger table uses interpreter, repository, and temporary paths without spaces or shell metacharacters.

```powershell
uv run --locked pytest -q tests/test_p4_trigger.py tests/test_asset_stage.py tests/test_asset_lifecycle.py
uv run --locked python tools/p4_demo/run.py --binaries build/p4/binaries --out build/evidence/p4
```

The fixture uses the classic depot paths `//demo/main`, `//demo/development`, and `//demo/release` as three branches. It verifies that the P4 process listens only on its allocated loopback endpoint. The clients first contest an exclusive `.blend` checkout and then resolve a text merge. Binary deliverables come from the checked Blender export, and release promotion integrates the accepted bytes.

The direct shelved submit sends the server's candidate through the content-stage trigger even when the author workspace already has the corrected file. The trigger uses exact pending depot revisions and pinned committed dependencies to assemble the staged tree. The C05 checker validates that tree's source, export and dependency bytes. Checker failure and timeout each block the submit before the same corrected change is accepted. [Perforce content-stage triggers](https://help.perforce.com/helix-core/server-apps/p4sag/2025.2/Content/P4SAG/scripting.triggers.submits.content.html) · [Perforce shelved submits](https://help.perforce.com/helix-core/server-apps/cmdref/2025.2/Content/P4Guide/shelve-changelists.html)

The fixture also submits an independent asset and advances a dependency in development. A subsequent submit pins the dependency's original revision. The trigger finds its declared metadata and inventory in a submitted branch snapshot, reads its immutable file revisions, and checks their bytes. The transcript records the different staged and depot-head hashes. An unrelated asset already in the depot stays outside the candidate's validation scope. A pending edit outside that scope rejects the submit.

The output contains a read-only `workflow.json` transcript and a `diagram.json` branch projection. The runner shuts down and verifies the listener is closed before it writes the evidence.
