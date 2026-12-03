// Independent legacy measurement smoke. W04 owns the later reference workload driver.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { measurementOutcome, runProcess, writeJson } from './verification_process.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  aoi: { type: 'string' }, browser: { type: 'string' }, out: { type: 'string' },
  'warmup-seconds': { type: 'string' }, 'sample-seconds': { type: 'string' },
} });
const warmup = Number(values['warmup-seconds'] ?? 5);
const sample = Number(values['sample-seconds'] ?? 45);
if (positionals.length !== 1 || !values.out || !values.aoi
    || !Number.isFinite(warmup) || warmup < 0 || !Number.isFinite(sample) || sample <= 0) {
  throw new Error('Use measurement_check.mjs <base> --aoi <id> --out <dir> [--warmup-seconds N --sample-seconds N]');
}

const args = [fileURLToPath(new URL('./device_check.mjs', import.meta.url)), positionals[0],
  '--measurement-worker', '--aoi', values.aoi, '--bench-out', join(values.out, 'bench.json')];
if (values.browser) args.push('--browser', values.browser);
const timeoutMs = (warmup + sample + 60) * 1000;
const { stdout, stderr, ...result } = await runProcess(process.execPath, args, {
  timeoutMs, output: join(values.out, 'measurement'),
});
process.stdout.write(stdout);
process.stderr.write(stderr);
const { status, reason } = measurementOutcome({ stdout, ...result });
writeJson(join(values.out, 'measurement.json'), {
  schema: 1, kind: 'legacy-measurement-smoke', aoi: values.aoi, status, reason,
  warmupSeconds: warmup, sampleSeconds: sample, timeoutMs, ...result,
  stdout: 'measurement.stdout.log', stderr: 'measurement.stderr.log',
});
if (status === 'unavailable') process.exitCode = 77;
else if (status !== 'passed') process.exitCode = 1;
