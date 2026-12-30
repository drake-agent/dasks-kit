import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeImportHold, openPrOverlap, plannedDirCoversFile, scheduleWithImportHolds } from '../src/lib/overlap-gate.ts';
import { importPairs } from '../src/lib/codemap/overlap.ts';
import type { MapView } from '../src/lib/codemap/map.ts';
import { isHeavyCard } from '../src/lib/build-queue.ts';
import { pickCards, type Candidate, type PickInput } from '../src/lib/runner-schedule.ts';

test('plannedDirCoversFile: exact glob semantics, directory bounds, framework routes, and malformed ranges', () => {
  assert.equal(plannedDirCoversFile('src/lib/*.ts', 'src/lib/auth.ts'), true);
  assert.equal(plannedDirCoversFile('src/lib/*.ts', 'src/lib/nested/auth.ts'), false);
  assert.equal(plannedDirCoversFile('src/lib/*.ts', 'src/lib/nested/README.md'), false);
  assert.equal(plannedDirCoversFile('src/lib/**/*.ts', 'src/lib/nested/auth.ts'), true);

  assert.equal(plannedDirCoversFile('src/lib', 'src/lib/a.ts'), true);
  assert.equal(plannedDirCoversFile('src/lib/', 'src/lib/a.ts'), true);
  assert.equal(plannedDirCoversFile('src/lib', 'src/libs/a.ts'), false);

  assert.equal(plannedDirCoversFile('app/[id]/page.tsx', 'app/[id]/page.tsx'), true);
  assert.equal(plannedDirCoversFile('app/[id]/page.tsx', 'app/i/page.tsx'), false);
  assert.equal(plannedDirCoversFile('app/[team-id]/page.tsx', 'app/[team-id]/page.tsx'), true);
  assert.equal(plannedDirCoversFile('app/[team-id]/', 'app/[team-id]/settings/page.tsx'), true);
  assert.equal(plannedDirCoversFile('app/[team-id]/', 'app/other/page.tsx'), false);

  assert.equal(plannedDirCoversFile('src/[ab].ts', 'src/a.ts'), true);
  assert.equal(plannedDirCoversFile('src/[ab].ts', 'src/c.ts'), false);
  assert.equal(plannedDirCoversFile('src/lib/[a-z0-9_]/index.ts', 'src/lib/a/index.ts'), true);
  assert.equal(plannedDirCoversFile('src/lib/[a-z0-9_]/index.ts', 'src/lib/9/index.ts'), true);

  assert.doesNotThrow(() => plannedDirCoversFile('src/[z-a]/index.ts', 'src/a/index.ts'));
  assert.equal(plannedDirCoversFile('src/[z-a]/index.ts', 'src/[z-a]/index.ts'), true);
});

test('codemap overlap: preserves literal framework bracket route paths in importPairs', () => {
  const view: MapView = {
    stale: false,
    map: {
      repo: '/r/web',
      built_at: '2026-12-06T00:00:00Z',
      truncated: false,
      sha: '1234567890abcdef1234567890abcdef12345678',
      files: ['app/[team-id]/page.tsx', 'src/lib/team.ts', 'src/lib/other.ts'],
      edges: [['app/[team-id]/page.tsx', 'src/lib/team.ts']],
    },
  };
  assert.deepEqual(importPairs(['app/[team-id]/page.tsx'], ['src/lib/team.ts'], view.map), [['app/[team-id]/page.tsx', 'src/lib/team.ts']]);
  const hit = activeImportHold(['src/lib/team.ts'], [{ card: 'web.t-1', touches: ['app/[team-id]/page.tsx'] }], view);
  assert.ok(hit);
  assert.equal(hit.other, 'web.t-1');
});

test('scheduleWithImportHolds & openPrOverlap: backfills around held cards', () => {
  const view: MapView = {
    stale: false,
    map: {
      repo: '/r/web',
      built_at: '2026-12-06T00:00:00Z',
      truncated: false,
      sha: '1234567890abcdef1234567890abcdef12345678',
      files: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      edges: [['src/a.ts', 'src/b.ts']],
    },
  };
  const res = scheduleWithImportHolds(
    [
      { id: 'web.t-1', touches: ['src/a.ts'] },
      { id: 'web.t-2', touches: ['src/b.ts'] },
      { id: 'web.t-3', touches: ['src/c.ts'] },
    ],
    [],
    view,
    2,
    true,
  );
  assert.deepEqual(res.picked.map((x) => x.id), ['web.t-1', 'web.t-3']);
  assert.deepEqual(res.held.map((x) => x.item.id), ['web.t-2']);

  const hits = openPrOverlap(['app/[team-id]/page.tsx'], [
    { number: 42, files: ['app/[team-id]/page.tsx', 'README.md'] },
    { number: 43, files: ['src/unrelated.ts'] },
  ]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].pr, 42);
});

test('build-queue & pickCards: heavy queue cap lets light cards backfill, and import holds defer conflicting cards', () => {
  assert.equal(isHeavyCard({ touches: ['Sources/App.swift'] }), true);
  assert.equal(isHeavyCard({ text: 'needs: simulator\n## Context\nRun UI tests\n' }), true);
  assert.equal(isHeavyCard({ text: 'ui: true\n## Context\nLayout check\n' }), true);
  assert.equal(isHeavyCard({ touches: ['src/lib/util.ts'], text: '## Context\nPure helper\n' }), false);

  const view: MapView = {
    stale: false,
    map: {
      repo: '/r/web',
      built_at: '2026-12-06T00:00:00Z',
      truncated: false,
      sha: 'abcdef0123456789abcdef0123456789abcdef01',
      files: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      edges: [['src/a.ts', 'src/b.ts']],
    },
  };
  const cand = (id: string, over: Partial<Candidate> = {}): Candidate => ({ id, goal: 'web', lane: 'claude', priority: 'p1', spec_state: 'ready', touches: [], ...over });
  const base: PickInput = {
    ready: [
      cand('web.t-heavy1', { touches: ['Sources/A.swift'], heavy: true }),
      cand('web.t-heavy2', { touches: ['Sources/B.swift'], heavy: true }),
      cand('web.t-light1', { touches: ['src/a.ts'] }),
      cand('web.t-light-imp', { touches: ['src/b.ts'] }),
      cand('web.t-light2', { touches: ['src/c.ts'] }),
      cand('web.t-broken', { touches: ['src/d.ts'], breaker: 'circuit-breaker: parked' }),
    ],
    running: [],
    cfg: { max_parallel: 3, daily_cap: 10 },
    startedToday: 0,
    tools: new Set(['claude', 'codex']),
    backoff: {},
    repos: new Map([['web', '/r/web']]),
    now: new Date('2026-12-06T00:00:00Z'),
    codemap: () => view,
    holdImportOverlap: true,
    splitHeavyQueue: true,
    maxHeavyParallel: 1,
  };
  const picked = pickCards(base);
  assert.deepEqual(picked.picked.map((p) => p.card), ['web.t-heavy1', 'web.t-light1', 'web.t-light2']);
  const why = Object.fromEntries(picked.skipped.map((s) => [s.card, s.why]));
  assert.match(why['web.t-heavy2'], /heavy build slot busy/);
  assert.match(why['web.t-light-imp'], /import overlap: 1 hop from web\.t-light1/);
  assert.match(why['web.t-broken'], /circuit-breaker/);
});
