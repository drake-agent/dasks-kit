// Real case: a CI job outside the required check's `needs` can fail while the pull request stays mergeable, and a skipped job
// reads as fine unless the gate asks for success. Also: test tools must never become something an installed kit needs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const ci = YAML.parse(read('.github/workflows/ci.yml'));
const runs = (job: any): string => job.steps.map((s: any) => s.run ?? '').join('\n');

test('the required check waits for every other job, and no job or step may fail quietly or be left out', () => {
  const { test: gate, ...jobs } = ci.jobs;
  assert.deepEqual([...gate.needs].sort(), Object.keys(jobs).sort());
  assert.equal(gate.if, 'always()', 'it reports even when a job failed');
  for (const [name, job] of Object.entries<any>(jobs)) {
    assert.equal(job.if, undefined, `${name} always runs`);
    for (const x of [job, ...job.steps]) assert.equal(x['continue-on-error'], undefined, name);
    for (const s of job.steps.filter((x: any) => x.run)) assert.equal(s.if, undefined, `${name}: ${s.run}`);
  }
});

test('the required check passes only when every job succeeded', () => {
  const script = runs(ci.jobs.test);
  const gate = (results: Record<string, string>) => spawnSync('bash', ['-e', '-c', script], {
    encoding: 'utf8', env: { ...process.env, NEEDS: JSON.stringify(Object.fromEntries(Object.entries(results).map(([k, result]) => [k, { result, outputs: {} }]))) },
  });
  const all = Object.fromEntries(ci.jobs.test.needs.map((n: string) => [n, 'success']));
  assert.equal(gate(all).status, 0, gate(all).stderr);
  for (const n of ci.jobs.test.needs) for (const bad of ['failure', 'cancelled', 'skipped']) {
    const r = gate({ ...all, [n]: bad });
    assert.notEqual(r.status, 0, `${n}=${bad}`);
    assert.match(r.stdout, new RegExp(`^${n}=${bad}$`, 'm'), 'the log names it');
  }
  assert.notEqual(gate({}).status, 0);
});

test('CI and the release run the types, the suite, the real browser and the Swift tests', () => {
  const release = runs(YAML.parse(read('.github/workflows/release.yml')).jobs.build);
  const all = Object.values<any>(ci.jobs).map(runs).join('\n');
  for (const cmd of [/npm run test:browser/, /playwright install [^\n]*chromium/, /cd secret && swift test/]) { assert.match(all, cmd); assert.match(release, cmd); }
  assert.match(all, /npm run typecheck/); assert.match(all, /npm test/); assert.match(release, /npm run verify/);
});

test('browser tooling is a pinned dev dependency: an installed kit gets only what it runs on', () => {
  const pkg = JSON.parse(read('package.json')), lock = JSON.parse(read('package-lock.json'));
  assert.deepEqual(Object.keys(pkg.dependencies), ['yaml']);
  assert.match(pkg.devDependencies['@playwright/test'], /^\d+\.\d+\.\d+$/, 'one exact version: its browser build goes with it');
  assert.deepEqual(lock.packages[''].devDependencies, pkg.devDependencies);
  const shipped = Object.entries<any>(lock.packages).filter(([k, p]) => k && !p.dev).map(([k]) => k);
  assert.deepEqual(shipped, ['node_modules/yaml'], 'npm ci --omit=dev');
});
