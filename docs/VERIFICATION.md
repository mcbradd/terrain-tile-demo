# Verification log

I scope each result to the revision, device or fixture that produced it. Use the [reproduction guide](VERIFICATION_GUIDE.md) to follow a check yourself.

## Portfolio validation on 2026-12-04

The integrated portfolio source at `49b12ca` passed 178 JavaScript tests. The full Python run exercised 866 cases: 861 passed, three failed, and two opt-in GPU timing cases were skipped. The stale topology ledger and two browser observation assumptions were corrected. Formal reruns passed all three affected cases, giving 864 passing cases and two declared skips across the retained reports. Source changes during the run also received focused checks; this is combined coverage, not one immutable full run. The original failure reports, rerun reports, and hash-bound provenance remain in the local release proof directory. The aggregated outcome report passed the required skip checker.

Both areas built and validated with zero failures. A fresh offline Anza-Borrego build passed OFF-01, and both fresh output manifests matched the integrated build byte-for-byte. All 65 entity deliverable checks passed. The public stage passed the portfolio, original GLB, evidence, XR, and eight-asset browser checks at desktop and 390/320-pixel widths. Its privacy scan found zero findings in 430 files, and every staged byte matched the prepared Pages Git tree.

The five supplied original LOD0 files remain unchanged. Their published limits now match the existing configured policy. Native certification for those original exports remains explicitly unavailable; historical native evidence applies only to its recorded source and revision. This portfolio validation does not qualify headset performance or the separate historical sealed-release process.

## Earlier hosted checks

Hosted core CI on source `9770031` finished with 837 passing tests and 12 declared skips. The earlier run on `a640229` had 833 passing tests, 12 declared skips and a report-reload timeout. The corrected test waits for the requested rendered context before checking the canonical URL. [Passing run](https://github.com/mcbradd/terrain-tile-demo/actions/runs/47147201281) · [Earlier run](https://github.com/mcbradd/terrain-tile-demo/actions/runs/47134049156)

Unity on `a640229` signaled readiness during its splash. The `9770031` software check captured a usable scene. Reference and production verification remain open.

All 30 short reference captures on frozen `9770031` passed independent checks. The first five-minute run yielded no admissible result. A headless replay reproduced the Playwright transfer failure without navigation. Bounded post-capture transport passed the 18,000-frame count, order and checksum test. The successor needs fresh measurements.

## Agent checks on 2026-12-03

| Scope | Observed result |
| --- | --- |
| Generator revision 6 and scan revision 3 | Blender cleared residual local image paths and re-exported all six GLBs and both thumbnails byte-identically. Their descriptors carry the new source SHA-256 values. Expanded binary screening covered all eight entity sources and the authoring template. |
| Asset revision workflow | Headless Blender and portable gates checked the exact staged bytes. The recorded correction promoted a revised enclosure finish and invalidated two declared demonstration dependencies. Rollback restored the prior byte identities. |
| Perforce workflow | Two synthetic clients exercised the exclusive checkout, merge conflict, server rejection, same-shelf correction, and release promotion on a disposable loopback server. |
| Model resource disposal | Chromium 159 software WebGL completed 20 actual AOI and profile switch-and-return cycles. The tested 1600 × 885 Mobile AR selection used an estimated 28,563,188 resident bytes. |
| Release tooling | Archive and state fixtures passed. Authenticated read-only retrieval verified an existing Actions archive against its published SHA-256. |

These checks cover the December 3 preparation run. Physical phone and headset performance remain unmeasured. [Reproduction steps](VERIFICATION_GUIDE.md) · [Historical runs](BUILD_LOG.md)

## Historical verification

On 2026-11-18, I commissioned a cross-check of the Anza-Borrego center against an independent MGRS converter. It returned 11SNS5307082470. The same session recorded Chrome 157, Edge 157, Playwright Firefox 159, and WebKit 27.2 checks on that version. The December 1 publication and earlier approval record remain in the dated build log.
