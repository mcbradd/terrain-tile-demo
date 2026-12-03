# Scene state contract fixtures

`v1/contract.json` is synthetic consumer data. It is never source-data evidence.
Run `node --test tests/replay.test.mjs tests/streaming.test.mjs tests/terrain_analysis.test.mjs`.

Replay APIs accept JSON text and explicit terrain context. A replacement is atomic;
errors retain the prior dataset. `replayAt` uses simulated UTC milliseconds, retains
the highest sequence per source/entity, and marks it stale only after **more than**
30,000 milliseconds. `advanceReplayClock` never advances a paused clock. Callers
must render labels as text and keep imported data solely in memory. Parsing performs
no fetch, telemetry, persistence, URL or history update.

`ChunkScheduler` accepts injected `load`/`dispose` operations. Call `begin` with
AOI/content identity; each request must carry the returned generation. The inventory
adapter verifies paths, bounds and hashes before setting `inBounds`. At most four
loads remain active, including aborted operations that have not yet settled. Only
explicitly retryable errors receive up to two retries. Coverage priority is an
explicit number, larger first. Results are `ready`, `unavailable`, `canceled`, or
`outside_source`. A ready decoded payload is **not** yet a committed terrain surface.
The renderer must check caps, matching edges, generation and active-surface identity
before attaching it; until then it retains valid coarser geometry of the same chunk.

Analysis grid nodes use tile-local X east/Z south and Y elevation in metres. The
origin is the first source node, not the tile origin. Canonical triangles have the
NE–SW diagonal. Supply the actual source grid hash and registration from the terrain
producer; the repeated-a hash above identifies no real dataset. Segment traversal
includes exact triangle intersections and output samples no more than half a cell
apart. NoData, outside-source and an uncertainty interval crossing zero return
indeterminate. Unknown vertical uncertainty is explicitly unknown confidence, even
when the mathematical terrain-only clearance is positive or negative.

These independent tests do not close renderer, resource, first-frame, real-grid,
browser privacy, accessibility, or live integration requirements.
