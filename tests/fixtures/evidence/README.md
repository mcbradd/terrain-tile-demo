# Evidence interchange fixture

`v1/contract.json` is a synthetic two-AOI tree with expected detached manifests, seven observation kinds and verified artifact references. Consumers can read it directly without a running viewer, GPU, Unity project or release.

- Regenerate with `uv run --locked python tests/fixtures/evidence/build_fixture.py`.
- Verify independently with `node tests/fixtures/evidence/verify_fixture.mjs`.
- Run the full contract suite with `uv run --locked pytest -q tests/test_evidence.py`.

Content and release IDs hash canonical JSON containing `schema`, `kind` and `files` sorted by scope and path. Exclusions enumerate exact paths and reasons in the detached manifest. This keeps prose and caption changes out of the content ID while the release ID covers their published bytes. Supply the independently chosen exact exclusion inventory when verifying staged source and runtime trees. Use `require_clean_source` on the source checkout before assembling a promotable candidate.

Observation IDs hash `kind` and the observation record, whose artifact and raw sample arrays are sorted by path. The record carries source commit metadata separately from content identity. Match AOI, profile and workload ID along with content/checker/workload digests, environment and measurement scope. Incomplete or malformed expected context yields `unavailable`. `measurement_scope.active_surface_id` binds records for a particular committed surface. Check the kind and outcome even when applicability is `current`. Pass the artifact tree to the verification API when a consumer must verify the referenced bytes.
