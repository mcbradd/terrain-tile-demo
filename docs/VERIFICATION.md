# Verification log

This is the current verification summary. The [full verification archive](VERIFICATION_ARCHIVE.md) preserves the previous report and its detailed evidence. Use the [reproduction guide](VERIFICATION_GUIDE.md) to repeat checks and the [build log](BUILD_LOG.md) for dated runs.

## Portfolio validation on 2026-12-04

Integrated source `49b12ca` passed 178 JavaScript tests. The Python evidence covers 866 cases: 861 passed, three initially failed, and two opt-in GPU timing cases were skipped. Formal reruns passed all three affected cases; retained reports aggregate 864 passes and two declared skips. Coverage combines source revisions, not one immutable full run. The required skip checker passed. Original failures, reruns, and hash-bound provenance remain in the local release proof directory.

Both areas built and validated with zero failures. A fresh offline Anza-Borrego build passed OFF-01; both fresh output manifests matched byte-for-byte. All 65 entity checks passed. The staged site passed portfolio, original GLB, evidence, XR, and eight-asset checks at desktop and 390/320-pixel widths. Privacy scan: zero findings in 430 files. Every staged byte matched the prepared Pages tree.

Five supplied original LOD0 files are unchanged and use the existing configured limits. Native certification for those exports is unavailable. Historical native evidence applies only to its recorded source and revision. This run does not qualify headset performance or the separate historical sealed-release process.

## Earlier hosted checks

Hosted run `9770031` passed with 837 tests and 12 skips; earlier `a640229` had 833 passes, 12 skips, and a report timeout. See the [passing run](https://github.com/mcbradd/terrain-tile-demo/actions/runs/47147201281) and [earlier run](https://github.com/mcbradd/terrain-tile-demo/actions/runs/47134049156). Unity, reference-capture, and transport-regression details are preserved in the [archive](VERIFICATION_ARCHIVE.md); production verification remains open.

## Agent checks on 2026-12-03

Checks covered Blender exports, asset revision and rollback, Perforce fixtures, software WebGL disposal, and release archive state. Chromium 159 completed 20 AOI/profile cycles (28,563,188 estimated resident bytes at 1600 × 885 Mobile AR). Read-only archive retrieval matched its SHA-256. Details are in the [archive](VERIFICATION_ARCHIVE.md). Physical phone and headset performance remain unmeasured.

## Historical verification

The 2026-11-18 independent Anza-Borrego center check returned MGRS `11SNS5307082470`. Browser checks on that version used Chrome 157, Edge 157, Playwright Firefox 159, and WebKit 27.2. Publication and approval details remain in the [dated build log](BUILD_LOG.md).
