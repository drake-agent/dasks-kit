// Review triage (src/lib/triage.ts, src/lib/pr-status.ts, GET /api/review-triage): every card in review with a PR in
// one bucket, in the order a person clears them. PR status is read by the server with gh (a fake gh here), never by the
// browser; reviews come from the board's review-run records.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildTriage, triageItem, type TriageCard } from '../src/lib/triage.ts';
import { ciOf, parsePrView, prReady, type PrStatus, PrStatusCache } from '../src/lib/pr-status.ts';
import { task, tempRepo } from './helpers.ts';
import { serve, until } from './state-support.ts';

const NOW = new Date('2026-11-03T12:00:00Z');
const HEAD = 'a'.repeat(40), OLD = 'b'.repeat(40);
const card = (id: string, over: Partial<TriageCard> = {}): TriageCard => ({ id, title: id, goal: 'web', priority: 'p2', updated: '2026-11-03T10:00:00Z', pr: `https://github.com/o/r/pull/${id.length}`, ...over });
const pr = (over: Partial<Extract<PrStatus, { ok: true }>> = {}): PrStatus => ({ ok: true, at: NOW.toISOString(), state: 'OPEN', head: HEAD, ci: 'green', updated_at: '2026-11-03T09:00:00Z', ...over });
const clean = { head: HEAD, verdict: 'clean', open: 0, ts: '2026-11-03T10:00:00Z' };

test('buckets: each rule, first match wins', () => {
  const b = (st: PrStatus | undefined, reviews: any[], c = card('web.t-a')) => triageItem(c, st, reviews, NOW, 3).bucket;
  assert.equal(b(pr(), [clean]), 'ready');
  assert.equal(b(pr({ ci: 'none' }), [clean]), 'ready', 'no checks + clean review');
  assert.equal(b(pr({ state: 'MERGED', ci: 'red' }), []), 'ready', 'merged: only the card is left to close');
  assert.equal(b(pr({ ci: 'red' }), [clean]), 'fix');
  assert.equal(b(pr(), [{ ...clean, verdict: 'open', open: 2 }]), 'fix');
  assert.equal(b(pr({ state: 'CLOSED' }), [clean]), 'fix');
  assert.equal(b(pr({ ci: 'pending' }), [clean]), 'ci');
  assert.equal(b(undefined, [clean]), 'ci', 'status not read yet');
  assert.equal(b({ ok: false, at: '', error: 'gh is not installed' }, []), 'ci');
  assert.equal(b(pr(), []), 'review');
  assert.equal(b(pr(), [{ ...clean, head: OLD }]), 'review', 'a clean review of an older head does not count');
  assert.equal(b(pr(), [{ ...clean, head: OLD, verdict: 'open', open: 1 }]), 'review', 'findings on an older head: the new head needs its review');
  const old = card('web.t-a', { updated: '2026-10-20T00:00:00Z' });
  assert.equal(b(pr({ updated_at: '2026-10-20T00:00:00Z' }), [], old), 'stale');
  assert.equal(b(pr({ updated_at: '2026-10-20T00:00:00Z', ci: 'red' }), [], old), 'fix', 'a fix outranks stale');
  assert.equal(b(pr({ updated_at: '2026-10-20T00:00:00Z' }), [{ ...clean, ts: '2026-11-03T08:00:00Z' }].map((r) => ({ ...r, head: OLD })), old), 'review', 'a recent review is activity');
});

test('buildTriage: clearing order, priority then longest wait inside a bucket; cards without a GitHub PR left out', () => {
  const cards = [card('web.t-late', { priority: 'p2', updated: '2026-11-02T00:00:00Z' }), card('web.t-urgent', { priority: 'p0' }), card('web.t-early', { priority: 'p2', updated: '2026-11-01T00:00:00Z' }), card('web.t-nopr', { pr: '' })];
  const t = buildTriage(cards, () => pr(), () => [], NOW, 3);
  assert.deepEqual(t.order, ['ready', 'fix', 'ci', 'review', 'stale']);
  assert.equal(t.total, 3);
  assert.deepEqual(t.buckets.review.map((x) => x.id), ['web.t-urgent', 'web.t-early', 'web.t-late']);
});

test('gh answers: checks to one word, a pr view to a status', () => {
  assert.equal(ciOf([]), 'none');
  assert.equal(ciOf([{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'StatusContext', state: 'SUCCESS' }]), 'green');
  assert.equal(ciOf([{ __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: '' }, { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }]), 'pending');
  assert.equal(ciOf([{ __typename: 'CheckRun', status: 'IN_PROGRESS' }, { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' }]), 'red');
  assert.equal(ciOf([{ __typename: 'StatusContext', state: 'PENDING' }]), 'pending');
  assert.equal(ciOf([{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'STALE' }]), 'pending', 'an expired check is not a pass');
  assert.equal(ciOf([{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'NEUTRAL' }, { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SKIPPED' }]), 'green');
  const ok = parsePrView(JSON.stringify({ state: 'OPEN', headRefOid: HEAD, statusCheckRollup: [], updatedAt: 'x' }), 'now');
  assert.deepEqual(ok, { ok: true, at: 'now', state: 'OPEN', head: HEAD, ci: 'none', updated_at: 'x' });
  assert.equal(parsePrView('nope', 'now').ok, false);
});

test('gh answers of another shape: never a state, a head or a pass by looking like one', () => {
  const check = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }, view = { state: 'OPEN', headRefOid: HEAD, statusCheckRollup: [check], updatedAt: '2026-11-03T09:00:00Z' };
  const read = (over: object) => parsePrView(JSON.stringify({ ...view, ...over }), 'now');
  const ci = (over: object) => { const r = read(over); return r.ok ? r.ci : r.error; };
  assert.equal(ci({}), 'green');
  assert.equal(parsePrView('{"state":["OPEN"],"headRefOid":"","statusCheckRollup":[{"status":["COMPLETED"],"conclusion":["SUCCESS"]}]}', 'now').ok, false);
  for (const over of [{ state: ['OPEN'] }, { state: null }, { state: 'DRAFT' }, { state: { OPEN: 1 } }, { headRefOid: '' }, { headRefOid: [HEAD] }, { headRefOid: 'main' }, { headRefOid: null }]) assert.match(ci(over), /without state or head/, JSON.stringify(over));
  for (const over of [{ statusCheckRollup: undefined }, { statusCheckRollup: {} }, { statusCheckRollup: 'SUCCESS' }]) assert.match(ci(over), /without the checks/, JSON.stringify(over));
  for (const none of [null, []]) assert.equal(ci({ statusCheckRollup: none }), 'none', 'a PR without checks');
  for (const odd of [{ ...check, __typename: ['CheckRun'] }, { ...check, status: ['COMPLETED'] }, { ...check, conclusion: ['SUCCESS'] }, { __typename: 'StatusContext', state: ['SUCCESS'] }, null, 'SUCCESS', [check], {}]) {
    assert.equal(ci({ statusCheckRollup: [check, odd] }), 'pending', JSON.stringify(odd));
    assert.equal(ci({ statusCheckRollup: [odd, { ...check, conclusion: 'FAILURE' }] }), 'red', 'a real failure still shows');
  }
  assert.deepEqual([ciOf(undefined), ciOf({}), ciOf('x')], ['pending', 'pending', 'pending']);
  assert.deepEqual(read({ state: 'merged', headRefOid: 'c'.repeat(64), updatedAt: 7 }), { ok: true, at: 'now', state: 'MERGED', head: 'c'.repeat(64), ci: 'green', updated_at: '' });
  for (const other of ['null', '[]', '"OPEN"', '1']) assert.equal(parsePrView(other, 'now').ok, false, other);
});

test('prReady: only gh\'s own words for an open PR that is no draft', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-ready-gh-')), gh = path.join(dir, 'gh');
  try {
    for (const [answer, want] of [['{"state":"OPEN","isDraft":false}', 'ready'], ['{"state":"OPEN","isDraft":true}', 'not'], ['{"state":"MERGED","isDraft":false}', 'not'], ['{"state":["OPEN"],"isDraft":false}', 'unknown'],
      ['{"state":"OPEN","isDraft":"false"}', 'unknown'], ['{"state":"OPEN"}', 'unknown'], ['[]', 'unknown'], ['null', 'unknown'], ['<html>', 'unknown']]) {
      fs.writeFileSync(gh, `#!/bin/sh\necho '${answer}'\n`, { mode: 0o755 });
      assert.equal(await prReady('https://github.com/o/r/pull/1', gh), want, answer);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('stored PR status: what the cache wrote is read back; an entry of another shape is dropped and read again', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-pr-cache-')), file = path.join(root, 'run/pr-status.json'), gh = path.join(root, 'gh'), calls = path.join(root, 'calls');
  const url = (n: number) => `https://github.com/o/r/pull/${n}`, at = new Date().toISOString();
  const good = { ok: true, at, state: 'OPEN', head: HEAD, ci: 'green', updated_at: '2026-11-03T09:00:00Z' };
  const store = (entries: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof entries === 'string' ? entries : JSON.stringify(entries)); return new PrStatusCache(root, () => gh); };
  fs.writeFileSync(gh, `#!/bin/sh\necho "$3" >> "${calls}"\necho '{"state":"OPEN","headRefOid":"${HEAD}","updatedAt":"x","statusCheckRollup":[{"__typename":"CheckRun","status":"QUEUED"}]}'\n`, { mode: 0o755 });
  try {
    const failed = { ok: false, at, error: 'gh is not installed' };
    const kept = store({ [url(1)]: good, [url(2)]: failed, [url(3)]: { ...good, state: 'MERGED', ci: 'none', updated_at: '' }, 'https://example.com/1': good });
    assert.deepEqual([kept.get(url(1)), kept.get(url(2)), kept.get(url(3))?.ok, kept.get('https://example.com/1')], [good, failed, true, undefined]);
    await kept.refresh([url(1), url(2)]);
    assert.equal(fs.existsSync(calls), false, 'still fresh: gh is not asked');

    const odd = [{ ...good, state: ['OPEN'] }, { ...good, state: 'open' }, { ...good, ci: ['green'] }, { ...good, ci: 'passed' }, { ...good, head: '' }, { ...good, head: [HEAD] }, { ...good, updated_at: 1 }, { ...good, ok: 'true' }, { ...good, ok: undefined },
      { ...good, at: 1 }, { ...good, at: 'soon' }, { ...good, at: '2999-01-01T00:00:00Z' }, { ok: false, at }, { ok: false, at, error: ['x'] }, [good], null, 'green'];
    const cache = store(Object.fromEntries(odd.map((v, i) => [url(i + 1), v])));
    odd.forEach((v, i) => assert.equal(cache.get(url(i + 1)), undefined, JSON.stringify(v)));
    await cache.refresh([url(1), url(2)]);
    assert.equal(fs.readFileSync(calls, 'utf8').trim().split('\n').length, 2);
    for (const n of [1, 2]) { const s = new PrStatusCache(root, () => null).get(url(n)); assert.equal(s?.ok && s.ci, 'pending', 'written and read back'); }
    for (const whole of ['[]', 'null', '"x"', '{"cut', '']) assert.equal(store(whole).get(url(1)), undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('server: a stored status and a gh answer of another shape never put a card with a clean review in ready', async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-triage-odd-')), now = new Date().toISOString(), url = (n: number) => `https://github.com/o/r/pull/${n}`;
  // PR 1: a list where the words belong; PR 2: no checks in the answer; PR 3: as gh answers.
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\ncase "$3" in\n  */pull/1) echo '{"state":["OPEN"],"headRefOid":"${HEAD}","statusCheckRollup":[{"status":["COMPLETED"],"conclusion":["SUCCESS"]}]}';;\n  */pull/2) echo '{"state":"OPEN","headRefOid":"${HEAD}"}';;\n  *) echo '{"state":"OPEN","headRefOid":"${HEAD}","updatedAt":"${now}","statusCheckRollup":[{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"}]}';;\nesac\n`, { mode: 0o755 });
  const rv = (id: string, n: number) => task({ id, status: 'review', pr: url(n), updated: now, body: '\n## Context\nx\n' });
  const { root, cleanup } = tempRepo([rv('beta.t-lists', 1), rv('beta.t-nochk', 2), rv('beta.t-green', 3)]);
  fs.mkdirSync(path.join(root, 'data/review-runs/beta'), { recursive: true }); fs.mkdirSync(path.join(root, 'run'), { recursive: true });
  for (const slug of ['t-lists', 't-nochk', 't-green']) fs.writeFileSync(path.join(root, `data/review-runs/beta/${slug}.jsonl`), JSON.stringify({ pass: 1, head: HEAD, verdict: 'clean', open: 0, ts: now }) + '\n');
  execFileSync('git', ['-C', root, 'add', 'data']); execFileSync('git', ['-C', root, 'commit', '-qm', 'reviews']);
  const stored = { ok: true, at: now, state: 'OPEN', head: HEAD, ci: 'green', updated_at: now };
  fs.writeFileSync(path.join(root, 'run/pr-status.json'), JSON.stringify({ [url(1)]: { ...stored, state: ['MERGED'] }, [url(2)]: { ...stored, ci: ['green'] }, [url(3)]: stored }));
  const srv = await serve(root, { DASKS_GH: path.join(bin, 'gh') });
  try {
    const read = async () => (await (await fetch(srv.url + '/api/review-triage')).json()).buckets as Record<string, { id: string; why: string }[]>;
    const first = await read();
    assert.deepEqual([first.ready.map((x) => x.id), first.ci.map((x) => x.id).sort()], [['beta.t-green'], ['beta.t-lists', 'beta.t-nochk']], 'a good stored status is used at once');
    let b = first;
    await until(async () => { b = await read(); return b.ci.length === 2 && b.ci.every((x) => /PR status unknown/.test(x.why)); }, 15000);
    assert.deepEqual(b.ready.map((x) => x.id), ['beta.t-green']);
  } finally { await srv.stop(); cleanup(); fs.rmSync(bin, { recursive: true, force: true }); }
});

test('server: GET /api/review-triage buckets review cards from gh (server side, cached) and the review records', async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-triage-gh-'));
  const calls = path.join(bin, 'calls');
  // A fake gh: PR 1 green, PR 2 red, anything else running. Each call is counted.
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$3" >> "${calls}"\ncase "$3" in\n  */pull/1) c='[{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"}]';;\n  */pull/2) c='[{"__typename":"CheckRun","status":"COMPLETED","conclusion":"FAILURE"}]';;\n  *) c='[{"__typename":"CheckRun","status":"QUEUED"}]';;\nesac\nprintf '{"state":"OPEN","headRefOid":"${HEAD}","updatedAt":"2026-11-03T09:00:00Z","statusCheckRollup":%s}' "$c"\n`, { mode: 0o755 });
  const now = new Date().toISOString();
  const rv = (id: string, pr: number) => task({ id, status: 'review', pr: `https://github.com/o/r/pull/${pr}`, updated: now, body: '\n## Context\nx\n' });
  const { root, cleanup } = tempRepo([rv('beta.t-green', 1), rv('beta.t-red', 2), rv('beta.t-wait', 3), rv('beta.t-norev', 1), task({ id: 'beta.t-todo', pr: 'https://github.com/o/r/pull/9' })]);
  fs.mkdirSync(path.join(root, 'data/review-runs/beta'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data/review-runs/beta/t-green.jsonl'), JSON.stringify({ pass: 1, head: HEAD, verdict: 'clean', open: 0, ts: now }) + '\n');
  execFileSync('git', ['-C', root, 'add', '-A']); execFileSync('git', ['-C', root, 'commit', '-qm', 'reviews']);
  const srv = await serve(root, { DASKS_GH: path.join(bin, 'gh') });
  try {
    let t: any;
    await until(async () => { t = await (await fetch(srv.url + '/api/review-triage')).json(); return t.buckets.ci.length === 1; }, 15000);
    assert.deepEqual(t.buckets.ready.map((x: any) => x.id), ['beta.t-green']);
    assert.deepEqual(t.buckets.fix.map((x: any) => x.id), ['beta.t-red']);
    assert.deepEqual(t.buckets.ci.map((x: any) => x.id), ['beta.t-wait']);
    assert.deepEqual(t.buckets.review.map((x: any) => x.id), ['beta.t-norev']);
    assert.equal(t.total, 4, 'a todo card with a PR is not in review');
    const n = fs.readFileSync(calls, 'utf8').trim().split('\n').length;
    await fetch(srv.url + '/api/review-triage');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fs.readFileSync(calls, 'utf8').trim().split('\n').length, n, 'cached: no new gh call within the TTL');
    assert.equal(n, 3, 'one gh call per distinct PR');
  } finally { await srv.stop(); cleanup(); fs.rmSync(bin, { recursive: true, force: true }); }
});

// gh writes its own state under HOME (~/.local/state/gh). One that outlived the server wrote into a folder already
// being removed (ENOTEMPTY).
test('server: a gh that still reads PR status ends when the server stops', async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-triage-stop-'));
  const pidFile = path.join(bin, 'pid');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`, { mode: 0o755 });
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-slow', status: 'review', pr: 'https://github.com/o/r/pull/1' })]);
  const srv = await serve(root, { DASKS_GH: path.join(bin, 'gh') });
  let pid = 0;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    await until(() => (pid = Number(fs.readFileSync(pidFile, 'utf8').trim())) > 0, 15000);
    await srv.stop();
    await until(() => !alive(), 3000).catch(() => assert.fail('gh outlived the server'));
  } finally {
    if (pid && alive()) process.kill(pid, 'SIGKILL');
    if (srv.proc.exitCode === null && srv.proc.signalCode === null) await srv.stop();
    cleanup(); fs.rmSync(bin, { recursive: true, force: true });
  }
});
