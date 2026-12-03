# Renderer performance observations

Run from the repository root after building and serving the site. Invocation is explicit; the command does not upload results. Each run requires a new output directory so a failed or previous observation cannot be overwritten.

```powershell
node tools/capture/capture.mjs --base http://127.0.0.1:8000/ --aoi anza_borrego_01 --profile mobile_ar --workload B0 --suite functional --device 'Local software browser' --out build/audit/capture/example
```

The functional suite uses software WebGL to check the capture path. Its measured timings are retained but cannot certify a reference device. The reference suite opens a visible Chromium window on the normal GPU path, rejects a reported software renderer, and returns a failing exit code for unavailable or failed timing. It needs a foreground, unlocked desktop. Both suites request a 1920 × 1080 viewport at DPR 1 and retain the actual drawing-buffer dimensions separately.

Use `--suite reference --device '<actual machine label>'` for a reference attempt. The command records browser/renderer, host CPU and OS, visibility, observed animation cadence, camera, selected surface, effective overlays, actual entity submissions, CPU submission duration, scene counters and whole-frame counters. It measures 600 contiguous frame intervals after 60 warmup frames. Each interval retains its scheduled GPU query identity. Delayed queries are drained for a bounded period; missing, disjoint, unavailable and overflow samples remain in the denominator.

Run B0–B4 separately for both AOIs and all three profiles. B0 disables the entity overlay. B1–B4 request the real portable generator; consumer verification must check its submitted revision, LOD and count. Workload definitions live in `performance/workloads.mjs`. Add `--sustain 300` only after selecting the worst workload from complete short observations using the versioned ranking function. Sustained results retain ten 30-second windows.

`capture.json` is a raw observation, not a release certificate. Release acceptance additionally requires independent frozen-content and checker bindings, workload/resource reconciliation, and verified reference-environment conditions. Capture failure writes `failure.json`; partial or missing results do not satisfy release gates. The historical screenshot/bench commands remain available without `--suite` or `--base`.
