import {runProcess} from '../../tests/verification_process.mjs';

const [limit,...args] = process.argv.slice(2);
const timeoutMs = Number(limit);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !args.length) throw new Error('Supply a watchdog and a Node entry point');
const result = await runProcess(process.execPath,args,{timeoutMs});
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
if (result.timedOut) {
  console.error(`Browser watchdog expired after ${timeoutMs} ms`);
  process.exitCode = 124;
} else {
  if (result.error) console.error(result.error);
  process.exitCode = result.exitCode ?? 1;
}
