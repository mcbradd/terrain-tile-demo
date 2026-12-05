# Team practice

If a prop fails delivery, I want the artist to reproduce the failure in Blender and know what to fix. I'd split responsibility as shown below.

## Asset intake

I use four gates. Each one gives the next person a command they can run and an outcome they can verify.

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

A rule change needs a failing fixture and a passing case, so the rule itself is tested. A budget or threshold change is a recorded decision in `docs/DECISIONS.md` and needs the approver's entry in `docs/VERIFICATION.md`. I record who approved the change and why.

## Review cadence

- I review validator output alongside the visual result.
- I'd review the pipeline health page and open WARN rows weekly.
- A new rule, profile, or area is added by the three-step procedures in `docs/STANDARDS.md`.
- The verification guide records reproducible exercises for a budget change, an asset repair, and a second-area report. Dated results carry their author and scope.

## Definition of done

Here's what I'd ask for before accepting an asset or change.

- `uv run tilepipe validate` exits 0, and the only FAIL rows are the ones the fixtures expect.
- Every WARN has a named owner and a written reason.
- `uv run pytest` passes.
- The build is deterministic on the same machine: two builds give an identical `outputs.sha256`.
- Any number a person quotes carries a label: measured, assumed, or not measured.
- A published change also passes the frozen-runtime, evidence, and live-read checks. The previous verified artifact is retained for guarded rollback. [Release procedure](../tools/release/README.md)

## Measuring health

`uv run tilepipe health --record` records the commit, rule outcomes, expected failures, and build time. CI retains the report after validation. Compare build times on the same machine.

## Taking the depot workflow to production

I'd give teams development branches and protect main and release. Lock binary sources, merge text in development, and promote only a reviewed shelf that passes the server gate with pinned dependencies. Record the approved changelist and artifact digest together. Keep the last approved build and rehearse restoring it before release. The [local depot exercise](../tools/p4_demo/README.md) shows the checkout, merge, and submit decisions.

## Growing the team

I'd start a new artist with the [quickstart](STANDARDS.md). The [build log](BUILD_LOG.md) shows how I split the work into packages with an owner, an acceptance command, and a final rerun before merge.

No headset performance was measured.
