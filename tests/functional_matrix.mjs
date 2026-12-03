// Run each browser case under its own watchdog, then check the complete set of results.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runProcess, writeJson } from './verification_process.mjs';

const functionalTimeoutMs = 120_000;
const entry = fileURLToPath(new URL('./wp10_check.mjs', import.meta.url));
const token = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function coreCases() {
  const aois = [...readFileSync(new URL('../aois.toml', import.meta.url), 'utf8').matchAll(/^\[([\w-]+)\]/gm)]
    .map((match) => match[1]);
  const profiles = readdirSync(new URL('../profiles', import.meta.url)).filter((file) => file.endsWith('.toml'))
    .map((file) => basename(file, '.toml')).sort();
  return aois.flatMap((aoi) => [
    ...profiles.map((profile) => ({ aoi, profile, scenario: 'probe' })),
    { aoi, profile: 'workstation', scenario: 'controls' },
    { aoi, profile: 'workstation', scenario: 'tour' },
  ]).map((item) => ({ browser: 'chromium', layout: 'desktop', input: 'fine', ...item }));
}

export function makeManifest(phase, cases) {
  if (!['candidate', 'live'].includes(phase) || !cases.length) throw new Error('Expected phase and nonempty cases');
  const names = new Set();
  const entries = cases.map(({ browser, scenario, layout, input, aoi, profile }) => {
    const parts = [browser, scenario, layout, input, aoi, profile];
    if (!parts.every((value) => typeof value === 'string' && token.test(value))) {
      throw new Error('Invalid case identity');
    }
    const id = parts.join('__');
    if (names.has(id)) throw new Error('Duplicate expected case ' + id);
    names.add(id);
    return { id, browser, scenario, layout, input, aoi, profile };
  });
  const manifest = { schema: 1, phase, cases: entries };
  return { ...manifest, matrixId: digest(manifest) };
}

function verifyManifest(manifest) {
  const expected = makeManifest(manifest.phase, manifest.cases);
  if (JSON.stringify(expected) !== JSON.stringify(manifest)) throw new Error('Expected manifest was changed');
}

export async function runShard(manifest, id, { baseUrl, out, attempt = 1, retryReason, software = true }) {
  verifyManifest(manifest);
  const item = manifest.cases.find((candidate) => candidate.id === id);
  if (!item) throw new Error('Unknown shard ' + id);
  if (!Number.isSafeInteger(attempt) || attempt < 1 || (attempt > 1 && !retryReason?.trim())) {
    throw new Error('A retry requires an ordered attempt and a reason');
  }
  if (!baseUrl || !out) throw new Error('Shard requires base URL and output directory');
  const stem = join(out, id + '.attempt-' + attempt);
  if (existsSync(stem + '.json')) throw new Error('Attempt already recorded');
  if (attempt > 1 && !existsSync(join(out, id + '.attempt-' + (attempt - 1) + '.json'))) {
    throw new Error('Previous attempt is missing');
  }
  const args = [entry, baseUrl, '--case', item.scenario, '--aoi', item.aoi, '--profile', item.profile,
    '--browser', item.browser, '--skip-bench', '--diagnostics', stem];
  if (software) args.push('--software');
  const { stdout, stderr, ...processResult } = await runProcess(process.execPath, args, {
    timeoutMs: functionalTimeoutMs, output: stem,
  });
  const status = processResult.timedOut ? 'timeout'
    : processResult.error || processResult.exitCode === 77 ? 'setup_error'
      : processResult.exitCode === 0 ? 'passed' : 'failed';
  const result = {
    ...item, phase: manifest.phase, matrixId: manifest.matrixId, status, attempt,
    retryReason: retryReason ?? null, ...processResult,
    stdout: basename(stem) + '.stdout.log', stderr: basename(stem) + '.stderr.log',
  };
  writeJson(stem + '.json', result);
  if (status !== 'passed') {
    process.stdout.write(stdout);
    process.stderr.write(stderr);
  }
  return result;
}

export function aggregate(manifest, attempts) {
  verifyManifest(manifest);
  const errors = [];
  const cases = [];
  const expectedIds = new Set(manifest.cases.map((item) => item.id));
  for (const result of attempts) {
    if (!expectedIds.has(result.id)) errors.push('Unexpected result ' + result.id);
  }
  for (const item of manifest.cases) {
    const records = attempts.filter((result) => result.id === item.id).sort((a, b) => a.attempt - b.attempt);
    if (!records.length) errors.push('Missing result ' + item.id);
    for (const [index, result] of records.entries()) {
      const identityMatches = Object.entries(item).every(([key, value]) => result[key] === value)
        && result.matrixId === manifest.matrixId && result.phase === manifest.phase;
      const ordered = result.attempt === index + 1
        && (index === 0 || (result.retryReason?.trim() && records[index - 1].status !== 'passed'));
      if (!identityMatches || !ordered) errors.push('Invalid or duplicate attempt ' + item.id);
    }
    const last = records.at(-1);
    if (last && last.status !== 'passed') errors.push(item.id + ': ' + last.status);
    cases.push({ id: item.id, status: last?.status ?? 'missing', attempts: records });
  }
  return { schema: 1, phase: manifest.phase, matrixId: manifest.matrixId, passed: errors.length === 0, errors, cases };
}

async function main() {
  const { values } = parseArgs({ options: {
    phase: { type: 'string' }, list: { type: 'boolean' }, out: { type: 'string' },
    expected: { type: 'string' }, 'base-url': { type: 'string' },
    'case-shard': { type: 'string' }, aggregate: { type: 'string' },
    attempt: { type: 'string' }, 'retry-reason': { type: 'string' },
  } });
  if (values.list) {
    writeJson(values.out, makeManifest(values.phase, coreCases()));
    return;
  }
  const manifest = json(values.expected);
  if (values.aggregate) {
    const attempts = readdirSync(values.aggregate).filter((name) => /\.attempt-\d+\.json$/.test(name))
      .map((name) => json(join(values.aggregate, name)));
    const result = aggregate(manifest, attempts);
    writeJson(values.out ?? join(values.aggregate, 'aggregate.json'), result);
    if (!result.passed) throw new Error(result.errors.join('\n'));
    return;
  }
  const result = await runShard(manifest, values['case-shard'], {
    baseUrl: values['base-url'], out: values.out, attempt: Number(values.attempt ?? 1),
    retryReason: values['retry-reason'],
  });
  if (result.status !== 'passed') throw new Error(result.id + ': ' + result.status);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
