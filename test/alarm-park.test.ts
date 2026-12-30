// The runner's side of card alarms (src/lib/alarm-park.ts): a build that ends with `RESULT: alarm <id>` is parked
// (claim kept, slot freed) and resumed in the same agent session when the board fires that alarm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { alarmOf, alarmParker, MAX_RESUMES, parkedCards, parkedRunFor, pickSteps, readParked, resumePrompt, type Parked } from '../src/lib/alarm-park.ts';
import { runnerRules } from '../src/lib/runner-prompts.ts';

const rec = (card = 'beta.t-one') => ({ tool: 'claude', run_id: 'run-1', attempt: 1, job: 'runner-x', machine: 'mini', since: '2026-11-20T10:00:00Z', deadline: '2026-11-20T22:00:00Z',
  log: '/tmp/x.log', touches: [], repo: '/tmp/repo', dir: `/tmp/wt/${card}`, branch: `dasks/${card}`, base: 'origin/main', start_sha: 'a'.repeat(40), pid: 0, phase: 'building' } as any);
const parked = (over: Partial<Parked> = {}): Parked => ({ card: 'beta.t-one', session: 's-1', alarm: 'a-0000000a', resumes: 0, state: 'parked', at: '2026-11-20T10:00:00Z', title: 'One', record: rec(), ...over });

test('alarmOf reads only the RESULT alarm line', () => {
  assert.equal(alarmOf('RESULT: alarm a-0123abcd waiting on CI'), 'a-0123abcd');
  assert.equal(alarmOf('RESULT: built x'), null);
  assert.equal(alarmOf('RESULT: alarm 123'), null);
  assert.match(resumePrompt('a-0123abcd', 'check CI'), /^Alarm a-0123abcd: check CI/);
  assert.match(runnerRules('beta.t-one', 'dasks/beta.t-one', 'origin/main'), /RESULT: alarm <id>/, 'the build prompt tells the agent how to wait');
});

test('pickSteps: resume on a fired alarm when a slot is free; check, wait or release otherwise', () => {
  const fired = [{ id: 'a-0000000a', card: 'beta.t-one', prompt: 'check CI', by: 'runner@mini', state: 'fired' }];
  assert.deepEqual(pickSteps([parked()], fired, new Set(), 1).map((s) => s.kind), ['resume']);
  assert.deepEqual(pickSteps([parked()], fired, new Set(), 0).map((s) => s.kind), ['ack'], 'no free slot: ack now (the board would expire a fired alarm), start later');
  assert.deepEqual(pickSteps([parked({ state: 'acked', prompt: 'p' })], [], new Set(), 0).map((s) => s.kind), ['wait'], 'acked, no slot: wait (with an alive beat)');
  assert.deepEqual(pickSteps([parked()], fired, new Set(['beta.t-one']), 1).map((s) => s.kind), [], 'a live run of the card: nothing');
  assert.deepEqual(pickSteps([parked()], [], new Set(), 1).map((s) => s.kind), ['check'], 'not fired: look whether it is still there');
  assert.deepEqual(pickSteps([parked({ resumes: MAX_RESUMES })], fired, new Set(), 1).map((s) => s.kind), ['release'], 'resume cap');
  assert.deepEqual(pickSteps([parked({ state: 'acked', prompt: 'p' })], [], new Set(), 1).map((s) => s.kind), ['resume'], 'acked before a restart: start it');
  const two = pickSteps([parked(), parked({ card: 'beta.t-two', alarm: 'a-0000000b' })], [...fired, { ...fired[0], id: 'a-0000000b', card: 'beta.t-two' }], new Set(), 1);
  assert.equal(two.filter((s) => s.kind === 'resume').length, 1, 'one free slot, one resume');
});

function fakeBoard(alarms: any[], holder = 'runner@mini') {
  const calls: string[] = [];
  let ackLost = false;
  const api = async (method: string, route: string) => {
    calls.push(`${method} ${route}`);
    if (/\/alive$/.test(route)) return { ok: true };
    if (ackLost && /\/ack$/.test(route)) { const id = route.split('/')[5]; alarms.splice(alarms.findIndex((a) => a.id === id), 1); throw new Error('fetch failed'); }
    const m = /^\/api\/tasks\/([^/]+)\/alarms$/.exec(route);
    if (m) return { card: m[1], alarms: alarms.filter((a) => a.card === m[1]) };
    if (route.startsWith('/api/alarms')) return { alarms: alarms.filter((a) => a.state === 'fired') };
    if (/\/ack$/.test(route)) { const id = route.split('/')[5]; const i = alarms.findIndex((a) => a.id === id); alarms.splice(i, 1); return { ok: true }; }
    if (/^\/api\/tasks\/[^/]+\?log=0$/.test(route)) return { claimed_by: holder, run_id: 'run-1' };
    throw new Error(`unexpected ${method} ${route}`);
  };
  return { api, calls, loseAck: () => { ackLost = true; } };
}

test('park, then resume on the fired alarm: ack first, then the same session starts again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-park-'));
  try {
    const alarms = [{ id: 'a-0000000a', card: 'beta.t-one', prompt: 'check CI', by: 'runner@mini', state: 'pending' }];
    const b = fakeBoard(alarms);
    const started: { p: Parked; prompt: string }[] = [], released: string[] = [];
    const io = { api: b.api, actor: 'runner@mini', machine: 'mini', file: path.join(dir, 'parked.json'), log: () => {}, live: () => new Set<string>(), free: () => 1,
      start: (p: Parked, prompt: string) => { started.push({ p, prompt }); }, release: async (p: Parked, note: string) => { assert.ok(parkedCards(path.join(dir, 'parked.json')).has(p.card), 'the entry stays until the release is done (no new run takes the worktree)'); released.push(`${p.card}: ${note}`); }, exists: () => true };
    const k = alarmParker(io);
    assert.equal(await k.park({ card: 'beta.t-one', session: 's-1', record: rec(), title: 'One' }, 'RESULT: alarm a-0000000f'), false, 'an alarm the board does not list: not parked');
    assert.equal(await k.park({ card: 'beta.t-one', session: 's-1', record: rec(), title: 'One' }, 'RESULT: alarm a-0000000a waiting'), true);
    assert.equal(readParked(io.file).length, 1);
    await k.tick();
    assert.equal(started.length, 0, 'not fired yet');
    alarms[0].state = 'fired';
    await k.tick();
    assert.equal(started.length, 1);
    assert.match(started[0].prompt, /check CI/);
    assert.equal(started[0].p.session, 's-1');
    assert.ok(b.calls.some((c) => c === 'POST /api/tasks/beta.t-one/alarms/a-0000000a/ack'), b.calls.join('\n'));
    assert.deepEqual(readParked(io.file), [], 'the resumed run is a live run again, not parked');
    // a parked run whose alarm was cancelled gives the card back
    await k.park({ card: 'beta.t-one', session: 's-1', record: rec(), title: 'One' }, 'RESULT: alarm a-0000000c');
    alarms.push({ id: 'a-0000000c', card: 'beta.t-one', prompt: 'p', by: 'runner@mini', state: 'pending' });
    assert.equal(await k.park({ card: 'beta.t-one', session: 's-1', record: rec(), title: 'One' }, 'RESULT: alarm a-0000000c'), true);
    alarms.length = 0;
    await k.tick();
    assert.deepEqual(released, ['beta.t-one: alarm a-0000000c is gone before a resume']);
    assert.deepEqual(readParked(io.file), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a parked run whose card has another holder now is dropped, never resumed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-park-'));
  try {
    const alarms = [{ id: 'a-0000000a', card: 'beta.t-one', prompt: 'p', by: 'runner@mini', state: 'pending' }];
    const b = fakeBoard(alarms, 'codex@laptop');
    const started: unknown[] = [], released: string[] = [];
    const k = alarmParker({ api: b.api, actor: 'runner@mini', machine: 'mini', file: path.join(dir, 'parked.json'), log: () => {}, live: () => new Set<string>(), free: () => 1,
      start: (p: Parked) => { started.push(p); }, release: async (p: Parked, note: string) => { released.push(note); }, exists: () => true });
    assert.equal(await k.park({ card: 'beta.t-one', session: 's-1', record: rec(), title: 'One' }, 'RESULT: alarm a-0000000a'), true);
    alarms[0].state = 'fired';
    await k.tick();
    assert.equal(started.length, 0);
    assert.deepEqual(released, ['the card has another holder'], 'given back through the run (its release names the run and cannot touch the new holder)');
    assert.deepEqual(readParked(path.join(dir, 'parked.json')), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('review fixes: a fired alarm is acked even with no free slot, and a lost ack reply still resumes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-park-'));
  try {
    const alarms = [{ id: 'a-0000000a', card: 'beta.t-one', prompt: 'check CI', by: 'runner@mini', state: 'pending' }];
    const b = fakeBoard(alarms);
    let free = 0;
    const started: string[] = [], released: string[] = [];
    const file = path.join(dir, 'parked.json');
    const k = alarmParker({ api: b.api, actor: 'runner@mini', machine: 'mini', file, log: () => {}, live: () => new Set<string>(), free: () => free,
      start: (p: Parked, prompt: string) => { started.push(prompt); }, release: async (_p: Parked, note: string) => { released.push(note); }, exists: () => true });
    assert.equal(await k.park({ card: 'beta.t-one', session: 's-1', record: rec(), title: 'One' }, 'RESULT: alarm a-0000000a'), true);
    assert.deepEqual([...parkedCards(file)], ['beta.t-one'], 'the runner does not start a parked card as a new run');
    alarms[0].state = 'fired';
    await k.tick();
    assert.equal(started.length, 0, 'no slot: not started');
    assert.ok(b.calls.includes('POST /api/tasks/beta.t-one/alarms/a-0000000a/ack'), 'but acked, so the board never expires it');
    assert.equal(readParked(file)[0].state, 'acked');
    await k.tick();
    assert.ok(b.calls.includes('POST /api/tasks/beta.t-one/alive'), 'waiting for a slot keeps the claim fresh');
    free = 1;
    await k.tick();
    assert.equal(started.length, 1); assert.match(started[0], /check CI/);
    assert.deepEqual(released, []);
    // a lost ack reply: the board removed the alarm, the runner saw an error; it still resumes, never gives the card back
    alarms.push({ id: 'a-0000000b', card: 'beta.t-one', prompt: 'again', by: 'runner@mini', state: 'pending' });
    assert.equal(await k.park({ card: 'beta.t-one', session: 's-1', record: rec(), title: 'One' }, 'RESULT: alarm a-0000000b'), true);
    alarms[0].state = 'fired';
    b.loseAck();
    await k.tick();
    assert.equal(started.length, 2, 'resumed'); assert.match(started[1], /again/);
    assert.deepEqual(released, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('merge review: a parked run names its run only on the parker\'s own calls, never on a new claim', () => {
  assert.equal(parkedRunFor('/api/tasks/beta.t-one/alarms/a-0000000a/ack', 'run-1'), 'run-1');
  assert.equal(parkedRunFor('/api/tasks/beta.t-one/alive', 'run-1'), 'run-1');
  assert.equal(parkedRunFor('/api/tasks/beta.t-one/release', 'run-1'), 'run-1');
  assert.equal(parkedRunFor('/api/tasks/beta.t-one/claim', 'run-1'), '', 'a new claim starts a new run');
  assert.equal(parkedRunFor('/api/tasks/beta.t-one', 'run-1'), '');
  assert.equal(parkedRunFor('/api/tasks/beta.t-one/spec', 'run-1'), '');
  assert.equal(parkedRunFor('/api/tasks/beta.t-one/release', ''), '');
});
