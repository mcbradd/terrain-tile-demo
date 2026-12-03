import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = path + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  renameSync(temporary, path);
}

function stopTree(child) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true, timeout: 5000,
    });
    child.kill();
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}

export function runProcess(command, args, { timeoutMs, output, env = process.env }) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('A positive watchdog is required');
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (data) => stdout.push(data));
    child.stderr.on('data', (data) => stderr.push(data));
    let timedOut = false;
    let error = null;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) stopTree(child);
    }, timeoutMs);
    child.once('error', (err) => { error = err.message; });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      const result = {
        command: [command, ...args], exitCode, signal, timedOut, error,
        durationMs: Math.round(performance.now() - started),
        stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'),
      };
      if (output) {
        mkdirSync(dirname(output), { recursive: true });
        writeFileSync(output + '.stdout.log', result.stdout);
        writeFileSync(output + '.stderr.log', result.stderr);
      }
      resolve(result);
    });
  });
}

export function measurementOutcome({ stdout, timedOut, exitCode }) {
  const reason = stdout.split(/\r?\n/).find((line) => line.startsWith('UNAVAILABLE:')) ?? null;
  const status = timedOut ? 'timeout' : exitCode === 77 && reason ? 'unavailable'
    : exitCode === 0 ? 'passed' : 'failed';
  return { status, reason };
}
