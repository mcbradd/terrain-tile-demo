# Team practice

Agent-drafted operating proposal for a team. Bradd directed the coding agents. The verification log records actual fixture results and the gate table describes proposed team responsibilities.

## Asset intake

An asset moves through four gates in order. Each gate is a command with an exit code.

1. **Request.** The requester states the entity class, the triangle limit for each LOD, and the hardware profile. The limits come from `entity_lods.toml` and the profile files, not from the request.
2. **Source gate.** The artist runs the rules inside Blender while authoring. Naming, scale, front direction, and triangle counts are checked on the `.blend` file.
3. **Delivery gate.** `uv run tilepipe asset validate <staged-tree>` checks the exact source, exports, and pinned dependencies. The local P4 fixture runs the same validation against depot bytes during submit.
4. **Integration gate.** `uv run tilepipe all --no-blender` builds the tile, validates every scope, and assembles the site. CI runs the same steps on each push and pull request to `main`.

## Gate owners

| Gate | Owner | What the owner decides |
| --- | --- | --- |
| Request | Producer or lead | Which class, which profile, which deadline |
| Source gate | Artist | Fixes every FAIL before export |
| Delivery gate | Pipeline engineer | Rule changes, fix hints, new rules |
| Integration gate | Lead | Whether a WARN is accepted |

A rule change needs a failing fixture and a passing case, so the rule itself is tested. A budget or threshold change is a recorded decision in `docs/DECISIONS.md` and needs the approver's entry in `docs/VERIFICATION.md`. Nothing loosens silently.

## Review cadence

- Every change is reviewed against the validator output, not against a screenshot.
- A weekly pass reads the pipeline health page and the open WARN rows.
- A new rule, profile, or area is added by the three-step procedures in `docs/STANDARDS.md`.
- The verification guide records reproducible exercises for a budget change, an asset repair, and a second-area report. Dated results carry their author and scope.

## Definition of done

An asset or change is done when all of these hold.

- `uv run tilepipe validate` exits 0, and the only FAIL rows are the ones the fixtures expect.
- Every WARN has a named owner and a written reason.
- `uv run pytest` passes.
- The build is deterministic on the same machine: two builds give an identical `outputs.sha256`.
- Any number a person quotes carries a label: measured, assumed, or not measured.
- A published change also passes the frozen-runtime, evidence, and live-read checks. The previous verified artifact is retained for guarded rollback. [Release procedure](../tools/release/README.md)

## Measuring health

`uv run tilepipe health --record` appends one record to `docs/health_history.json`. The record holds the commit, the PASS, WARN, FAIL, and SKIP counts, the FAIL rows that fixtures expect, and the build seconds. The command then writes `site/report/health.html`, bar charts and a table with no script. CI runs the command after validate and keeps the file as a run artifact. A committed record is added by hand after review.

Build seconds come from whichever machine ran the build, so a chart that mixes machines shows noise. The first record in the file was measured on the author's machine on the day it was made. No history is invented for earlier runs.

## Growing the team

The artist quickstart in `docs/STANDARDS.md` onboards a new artist. The build log in `docs/BUILD_LOG.md` shows the pattern for splitting work: one package per owner, one acceptance command per package, one re-run before merge.

No headset performance was measured.
