// When a doing card counts as stale (the board page modules with a stub DOM).
import { loadUi, pageGlobals } from './app-source.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { task } from './helpers.ts';
import { stuckReport } from '../src/lib/stuck.ts';

const NOW = Date.parse('2026-10-23T12:00:00+09:00');
const H = 3600000;
const iso = (ms: number) => new Date(ms).toISOString();

/** The board page in a sandbox; `saved` answers localStorage.getItem, `writes` records setItem calls. */
async function loadApp(saved: Record<string, string> = {}) {
  const writes: [string, string][] = [];
  const app = await loadUi(pageGlobals('/#/board', { localStorage: { getItem: (k: string) => (Object.hasOwn(saved, k) ? saved[k] : null), setItem: (k: string, v: string) => { writes.push([k, String(v)]); }, removeItem() {} } }, NOW));
  return { app, writes, DICT: app.DICT };
}

const doing = (id: string, over: any = {}) => task({ id: `beta.t-${id}`, status: 'doing', updated: iso(NOW - H), ...over });
const RN = { claimed_by: 'runner@mini' };
const HUMAN = { claimed_by: 'human-claude@laptop' };

test('an edit-only bump does not un-stale a doing card', async () => {
  const { app } = await loadApp();
  assert.equal(app.isStale(doing('a', { started_at: iso(NOW - 30 * H), updated: iso(NOW - H) })), true, 'started 30 h ago, edited 1 h ago');
  assert.equal(app.isStale(doing('b', { started_at: iso(NOW - 147 * H), claimed_at: iso(NOW - 100 * H), updated: iso(NOW - 2 * 60000) })), true, '147 h card bumped 2 min ago');
});

test('a recent start claim or heartbeat keeps a doing card live', async () => {
  const { app } = await loadApp();
  assert.equal(app.isStale(doing('a', { started_at: iso(NOW - 2 * H), updated: iso(NOW - 2 * H) })), false, 'started 2 h ago');
  assert.equal(app.isStale(doing('b', { started_at: iso(NOW - 50 * H), claim_seen: iso(NOW - H), updated: iso(NOW - 50 * H) })), false, 'claim heartbeat 1 h ago');
  assert.equal(app.isStale(doing('c', { started_at: iso(NOW - 50 * H), claimed_at: iso(NOW - 3 * H), updated: iso(NOW - 50 * H) })), false, 'claimed 3 h ago');
});

test('a doing card without start or claim times falls back to updated', async () => {
  const { app } = await loadApp();
  assert.equal(app.isStale(doing('a', { updated: iso(NOW - 25 * H) })), true);
  assert.equal(app.isStale(doing('b', { updated: iso(NOW - 23 * H) })), false);
  assert.equal(app.isStale(task({ id: 'beta.t-r', status: 'review', updated: iso(NOW - 99 * H) })), false, 'only doing cards are stale');
});

test('the stalled mission card counts from the last sign of life', async () => {
  const { app } = await loadApp();
  const x = doing('a', { started_at: iso(NOW - 72 * H), claim_seen: iso(NOW - 30 * H), updated: iso(NOW - 60000) });
  const html = app.missionCard(x, true);
  assert.match(html, /data-stale="true"/);
  assert.ok(html.includes(app.t('stalled.since', { t: app.ago(iso(NOW - 30 * H)) })), 'stalled since the claim heartbeat (30 h)');
  assert.ok(!html.includes(app.t('stalled.since', { t: app.ago(iso(NOW - 60000)) })), 'never since the last field edit');
});

test('isRunnerCard reads the claim holder', async () => {
  const { app } = await loadApp();
  assert.equal(app.isRunnerCard(doing('a', RN)), true, 'the runner holds it');
  assert.equal(app.isRunnerCard(doing('c', HUMAN)), false, 'a human session holds it');
  assert.equal(app.isRunnerCard(doing('d')), false, 'no claim');
});

test('a runner card shows the runner working on its mission card', async () => {
  const { app } = await loadApp();
  const html = app.missionCard(doing('a', { ...RN, started_at: iso(NOW - 46 * H) }), true);
  assert.ok(html.includes(app.t('runner.running')), 'runner label');
  assert.match(html, /data-state="running"/);
  assert.ok(!html.includes('data-stale="true"'), 'not dimmed as stalled');
  assert.ok(!html.includes(app.t('doing.for', { t: app.ago(iso(NOW - 46 * H)) })), 'not shown as running');
});

test('a runner card shows the runner working on the kanban', async () => {
  const { app } = await loadApp();
  app.S.data = { tasks: [], goals: [], links: [], northstar: { title: '', why: '', horizon: '' }, rollup: { pct: 0, goals: [] } };
  const html = app.WORK.kanban([doing('rn', { ...RN, started_at: iso(NOW - 46 * H) }), doing('old', { started_at: iso(NOW - 46 * H) })], 6);
  const card = (id: string) => (html.match(new RegExp(`<div class="ds-kanban-card[^"]*" data-action="select" data-id="beta.t-${id}"[^>]*>[\\s\\S]*?</div>`)) || [''])[0];
  assert.ok(card('rn').includes(app.t('runner.running')), 'runner card meta');
  assert.ok(!card('rn').includes(' stale"'), 'runner card not dimmed');
  assert.ok(card('old').includes(app.t('stalled')), 'the other 46 h card is stalled');
});

test('runner label exists in both languages', async () => {
  const { DICT } = await loadApp();
  assert.equal(typeof DICT.ko['runner.running'], 'string');
  assert.equal(typeof DICT.en['runner.running'], 'string');
  assert.notEqual(DICT.ko['runner.running'], DICT.en['runner.running']);
});

test('stuck doing-stale age ignores field edits', async () => {
  const r = stuckReport({ tasks: [doing('a', { started_at: iso(NOW - 30 * H), updated: iso(NOW - H) }), doing('b', { started_at: iso(NOW - 30 * H), claim_seen: iso(NOW - H), updated: iso(NOW - 30 * H) })] }, new Date(NOW));
  const a = r.items.find((x) => x.id === 'beta.t-a');
  assert.equal(a?.reason, 'doing-stale');
  assert.equal(a?.age_hours, 30);
  assert.equal(r.items.find((x) => x.id === 'beta.t-b'), undefined, 'heartbeat 1 h ago: not stuck');
});

test('stuck keeps updated age for doing cards without start or claim times and for review', async () => {
  const r = stuckReport({ tasks: [doing('a', { updated: iso(NOW - 7 * H) }), task({ id: 'beta.t-r', status: 'review', started_at: iso(NOW - H), updated: iso(NOW - 30 * H) })] }, new Date(NOW));
  assert.equal(r.items.find((x) => x.id === 'beta.t-a')?.age_hours, 7);
  const rv = r.items.find((x) => x.id === 'beta.t-r');
  assert.equal(rv?.reason, 'review-stale'); assert.equal(rv?.age_hours, 30);
});

test('running order puts stale cards last by their real age', async () => {
  const { app } = await loadApp();
  const xs = [doing('stale', { started_at: iso(NOW - 40 * H), updated: iso(NOW - 60000) }), doing('fresh', { started_at: iso(NOW - 3 * H), updated: iso(NOW - 3 * H) })];
  assert.deepEqual(JSON.parse(JSON.stringify([...xs].sort(app.runningOrder).map((x: any) => x.id))), ['beta.t-fresh', 'beta.t-stale']);
});
