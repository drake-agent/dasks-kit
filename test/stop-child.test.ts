// The scripts' server shutdown: the folder is removed only after the server is gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stopChild } from '../scripts/stop-child.ts';

const node = (code: string): ChildProcess => spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
const started = (c: ChildProcess) => once(c.stdout!, 'data');

test('stopChild returns after the child\'s last write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-stop-child-')), last = path.join(dir, 'last');
  try {
    const c = node(`process.on('SIGTERM', () => setTimeout(() => { require('fs').writeFileSync(${JSON.stringify(last)}, 'x'); process.exit(0); }, 200)); setInterval(() => {}, 1000); console.log('up');`);
    await started(c);
    await stopChild(c);
    assert.equal(c.exitCode, 0);
    assert.ok(fs.existsSync(last));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('stopChild kills a child that ignores SIGTERM', async () => {
  const c = node("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('up');");
  await started(c);
  await stopChild(c, 100);
  assert.equal(c.signalCode, 'SIGKILL');
});

test('stopChild returns at once for no child, one that ended and one that never started', { timeout: 10_000 }, async () => {
  await stopChild(null);
  const ended = node('process.exit(3)');
  await once(ended, 'exit');
  await stopChild(ended);
  const killed = node('setInterval(() => {}, 1000)');
  killed.kill('SIGKILL');
  await once(killed, 'exit');
  await stopChild(killed);
  const never = spawn(path.join(os.tmpdir(), 'dasks-no-such-program'));
  const failed = once(never, 'error');
  await stopChild(never);
  await failed;
  await stopChild(never);
});
