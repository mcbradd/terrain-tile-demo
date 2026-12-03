import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { aggregate, coreCases, makeManifest } from './functional_matrix.mjs';
import { measurementOutcome, runProcess } from './verification_process.mjs';

const manifest = makeManifest('candidate', coreCases().slice(0, 2));
const artifacts = (testContext) => {
  const output = mkdtempSync(join(tmpdir(), 'tilepipe-functional-'));
  testContext.after(() => rmSync(output, { recursive: true, force: true }));
  return output;
};

const record = (item, overrides = {}) => ({
  ...item, phase: manifest.phase, matrixId: manifest.matrixId, attempt: 1, status: 'passed', ...overrides,
});
const run = (script, output, timeoutMs = 5000) => runProcess(process.execPath, ['-e', script], { timeoutMs, output });

test('core cases cover every configured AOI/profile without timing cases', () => {
  const cases = coreCases();
  const probes = cases.filter((item) => item.scenario === 'probe');
  assert.equal(probes.length, 6);
  assert.deepEqual([...new Set(probes.map((item) => item.aoi))].sort(), ['anza_borrego_01', 'st_helens_01']);
  assert.deepEqual([...new Set(probes.map((item) => item.profile))].sort(), ['integrated_laptop', 'mobile_ar', 'workstation']);
  assert(cases.every((item) => ['probe', 'controls', 'tour'].includes(item.scenario)));
});

test('missing, duplicate, cross-phase, and unsuccessful functional attempts fail closed', () => {
  const [a, b] = manifest.cases.map((item) => record(item));
  assert(aggregate(manifest, [a, b]).passed);
  assert.match(aggregate(manifest, [a]).errors.join('\n'), /Missing result/);
  assert.match(aggregate(manifest, [a, a, b]).errors.join('\n'), /duplicate attempt/);
  assert.match(aggregate(manifest, [{ ...a, phase: 'live' }, b]).errors.join('\n'), /Invalid or duplicate/);
  assert.match(aggregate(manifest, [{ ...a, status: 'timeout' }, b]).errors.join('\n'), /timeout/);
  assert.match(aggregate(manifest, [{ ...a, status: 'setup_error' }, b]).errors.join('\n'), /setup_error/);
  assert.throws(() => aggregate({ ...manifest, phase: 'live' }, [a, b]), /manifest was changed/);
});

test('a retry must be ordered, explained and follow a failed attempt', () => {
  const [a, b] = manifest.cases.map((item) => record(item));
  const previous = { ...a, status: 'failed' };
  const retry = { ...a, attempt: 2, retryReason: 'Corrected fixture startup' };
  assert(aggregate(manifest, [previous, retry, b]).passed);
  assert(!aggregate(manifest, [a, retry, b]).passed);
  assert(!aggregate(manifest, [previous, { ...retry, retryReason: '' }, b]).passed);
  assert(!aggregate(manifest, [previous, { ...retry, attempt: 3 }, b]).passed);
});

test('reproduce combined PASS-then-stall and retain independent functional verdict after separation', async (t) => {
  const output = artifacts(t);
  const old = await run("console.log('PASS browser control'); console.error('waiting for bench'); setInterval(()=>{},1000)",
    join(output, 'combined'), 1000);
  assert(old.timedOut);
  assert.match(old.stdout, /PASS browser control/);
  assert.match(old.stderr, /waiting for bench/);
  const functional = await run("console.log('PASS browser control')", join(output, 'functional'));
  assert.equal(functional.exitCode, 0);
  const bench = await run("console.error('waiting for bench'); setInterval(()=>{},1000)", join(output, 'measurement'), 1000);
  assert.equal(measurementOutcome(bench).status, 'timeout');
  assert.match(readFileSync(join(output, 'functional.stdout.log'), 'utf8'), /PASS browser control/);
  assert.match(readFileSync(join(output, 'measurement.stderr.log'), 'utf8'), /waiting for bench/);
});

test('GPU unavailability does not alter the functional aggregate', async (t) => {
  const output = artifacts(t);
  const result = await run("console.log('UNAVAILABLE: GPU timer extension absent'); process.exitCode=77",
    join(output, 'unavailable'));
  assert.deepEqual(measurementOutcome(result), {
    status: 'unavailable', reason: 'UNAVAILABLE: GPU timer extension absent',
  });
  assert(aggregate(manifest, manifest.cases.map((item) => record(item))).passed);
  assert.equal(measurementOutcome({ ...result, stdout: '' }).status, 'failed');
});

test('a timed-out child cannot suppress unrelated cases, and its output identifies the failing process', async (t) => {
  const output = artifacts(t);
  const result = await run("console.error('functional hung'); setInterval(()=>{},1000)", join(output, 'hung'), 1000);
  assert(result.timedOut);
  assert(result.signal || result.exitCode !== 0);
  const [a, b] = manifest.cases.map((item) => record(item));
  const collected = aggregate(manifest, [{ ...a, status: 'timeout' }, b]);
  assert(!collected.passed);
  assert.equal(collected.cases[1].status, 'passed');
  assert.match(readFileSync(join(output, 'hung.stderr.log'), 'utf8'), /functional hung/);
});

test('Windows browser watchdog stops the actual Chromium process beneath a hung Node runner',
  {skip: process.platform !== 'win32'}, async (t) => {
    const marker = join(artifacts(t), 'chromium.pid');
    const tag = 'terrain-watchdog-probe-' + randomUUID();
    const script = `
      import {chromium} from 'playwright';
      import {writeFileSync} from 'node:fs';
      const server = await chromium.launchServer({timeout:6000,args:[${JSON.stringify('--'+tag)}]});
      const pid = server.process().pid;
      writeFileSync(${JSON.stringify(marker)},String(pid));
      console.log('Chromium ready',pid);
      setInterval(() => {},1000);
    `;
    function alive(pid) {
      try {
        process.kill(pid,0);
        return true;
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        return false;
      }
    }
    try {
      const result = await runProcess(process.execPath,['tools/release/browser_watchdog.mjs','8000',
        '--input-type=module','-e',script],{timeoutMs:16000});
      assert.equal(result.timedOut,false,'outer guard was not needed');
      assert.equal(result.exitCode,124,result.stdout + result.stderr);
      assert.match(result.stderr,/Browser watchdog expired after 8000 ms/);
      const pid = Number(readFileSync(marker,'utf8'));
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      assert.match(result.stdout,new RegExp('Chromium ready '+pid+'\\b'));
      for (let attempt=0; attempt<20 && alive(pid); attempt++) await pause(100);
      assert.equal(alive(pid),false,'the reported Chromium descendant is still alive');
    } finally {
      if (existsSync(marker)) {
        const pid = Number(readFileSync(marker,'utf8'));
        if (Number.isSafeInteger(pid) && pid > 0 && alive(pid)) {
          // Confirm the unique launch argument before cleanup in case Windows reused the PID.
          const query = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
            `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`],
          {encoding:'utf8',windowsHide:true,timeout:5000});
          if (query.status === 0 && query.stdout.includes(tag)) {
            spawnSync('taskkill',['/PID',String(pid),'/T','/F'],{windowsHide:true,timeout:5000});
          }
        }
      }
    }
  });
