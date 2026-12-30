// The Node security floor: which versions pass, and the installer refusing one that does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NODE_FLOORS, nodeProblem } from '../src/lib/node-floor.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('node floor: each supported line needs its security release; other lines are refused', () => {
  for (const ok of ['22.23.4', 'v22.23.5', '22.24.0', '24.22.1', '24.30.0', '26.12.1', '28.0.0']) assert.equal(nodeProblem(ok), null, ok);
  for (const bad of ['22.23.1', '22.22.9', '24.22.0', '24.9.9', '26.8.1', '23.11.0', '25.5.0', '20.19.0', '27.0.0',
    '22.23.4-rc.0', '24.22.1-rc.1', '26.12.1-nightly20261001', '22.23', 'garbage']) assert.ok(nodeProblem(bad), bad);
  assert.match(nodeProblem('22.23.1')!, /22\.23\.4/);
});

test('package.json and the lockfile ask for the same Node as the floor: the patched lines, no odd or older one', () => {
  const engines = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).engines.node as string;
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8')).packages[''].engines.node, engines);
  // npm reads "^a.b.c" as the same major, at least b.c
  const lines = engines.split(' || ').map((r) => { const m = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(r); assert.ok(m, r); return m!.slice(1).map(Number); });
  const allowed = (v: string) => { const [a, b, c] = v.split('.').map(Number); return lines.some(([x, y, z]) => a === x && (b > y || (b === y && c >= z))); };
  const floors = Object.values(NODE_FLOORS);
  const below = floors.map((f) => { const [a, b, c] = f.split('.').map(Number); return c ? `${a}.${b}.${c - 1}` : `${a}.${b - 1}.99`; });
  const majors = Array.from({ length: 14 }, (_, i) => `${18 + i}.0.0`); // 18 to 31: npm has no way to say "every later even line"
  for (const v of [...floors, ...below, ...majors, '22.99.0', '24.99.0', '26.99.0']) assert.equal(allowed(v), nodeProblem(v) === null, v);
});

test('the check runs as a script from a path with spaces too', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks floor with space-'));
  try {
    const copy = path.join(dir, 'node-floor.ts');
    fs.copyFileSync(path.join(ROOT, 'src/lib/node-floor.ts'), copy);
    const r = spawnSync(process.execPath, ['--import', "data:text/javascript,Object.defineProperty(process.versions,'node',{value:'22.23.1'})", copy], { encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /lacks security fixes/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('install.sh refuses a node without its security fixes unless DASKS_ALLOW_UNPATCHED_NODE=1', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-nodefloor-'));
  const bin = path.join(home, 'bin');
  try {
    fs.mkdirSync(bin);
    // A node that reports an unpatched version but otherwise runs the real one.
    fs.writeFileSync(path.join(bin, 'node'), `#!/bin/bash\nexec "${process.execPath}" --import "data:text/javascript,Object.defineProperty(process.versions,'node',{value:'22.23.1'})" "$@"\n`, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` };
    delete env.DASKS_ALLOW_UNPATCHED_NODE;
    const run = (e: NodeJS.ProcessEnv) => spawnSync('bash', [path.join(ROOT, 'install.sh'), '--dry-run', '--no-claude-mcp', '--no-codex-mcp'], { env: e, encoding: 'utf8' });
    const refused = run(env);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /lacks security fixes in 22\.23\.4/);
    const allowed = run({ ...env, DASKS_ALLOW_UNPATCHED_NODE: '1' });
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(allowed.stdout, /without its security fixes/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
