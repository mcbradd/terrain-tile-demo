# Verification log

I scope each result to the revision, device or fixture that produced it. Use the [reproduction guide](VERIFICATION_GUIDE.md) to follow a check yourself.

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
