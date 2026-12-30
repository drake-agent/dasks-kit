// Card alarms: the agent holding a card sets an alarm and ends its turn; the board fires it as a card message, renews
// the claim, and keeps the claim from lapsing while the alarm is pending. A user decision on the card rings it early.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { alarmTick, ackAlarm, cancelAlarm, cardAlarms, createAlarm, firedFor, parseWhen, readAlarms, ringAlarms, MAX_PENDING } from '../src/lib/alarms.ts';
import { alarmsFile } from '../src/lib/alarm-store.ts';
import { looksSecret, postMessage, readMessages } from '../src/lib/messages.ts';
import { readActivity } from '../src/lib/collab.ts';
import { updateTask } from '../src/lib/write.ts';
import { task, tempRepo } from './helpers.ts';
import { asHuman, humanDecides, humanSecrets, serve, until } from './state-support.ts';

const CARD = 'beta.t-alarm';
const ME = 'human-claude@laptop';
const NOW = new Date('2026-11-20T10:00:00Z');
const at = (min: number) => new Date(NOW.getTime() + min * 60_000);
const claimed = (over: Record<string, unknown> = {}) => task({ id: CARD, status: 'doing', claimed_by: ME, claimed_at: '2026-11-20T09:55:00Z', claim_seen: '2026-11-20T09:55:00Z', ...over } as any);
/** What the server passes the alarm code: card messages from board-alarm and the message secret check. */
const io = (root: string) => ({ post: (card: string, to: string, request_id: string, text: string, now: Date) => { postMessage(root, card, { request_id, to, kind: 'fyi', text }, 'board-alarm', now); }, secret: looksSecret });
const status = (fn: () => unknown) => { try { fn(); return 0; } catch (e: any) { return e.status ?? -1; } };

test('parseWhen: in or at, 1 minute to 24 hours ahead, nothing else', () => {
  const t = NOW.getTime();
  assert.equal(parseWhen({ in: '10m' }, t), t + 10 * 60_000);
  assert.equal(parseWhen({ in: '2h' }, t), t + 2 * 3600_000);
  assert.equal(parseWhen({ at: '2026-11-20T19:30:00+09:00' }, t), t + 30 * 60_000);
  for (const b of [{}, { in: '10m', at: '2026-11-20T10:30:00Z' }, { in: '0m' }, { in: '1441m' }, { in: '25h' }, { in: '10' }, { in: 10 },
    { at: '2026-11-20T10:00:30Z' }, { at: '2026-11-21T10:01:00Z' }, { at: '2026-11-20 10:30' }, { at: 'tomorrow' }])
    assert.equal(status(() => parseWhen(b as any, t)), 422, JSON.stringify(b));
});

test('create: only the holder of a claimed open card, bounded, never a secret', () => {
  const { root, cleanup } = tempRepo([claimed(), task({ id: 'beta.t-free', status: 'todo' }), task({ id: 'beta.t-shut', status: 'done', result: 'r' } as any)]);
  try {
    assert.equal(status(() => createAlarm(root, 'beta.t-free', { in: '10m', prompt: 'p' }, ME, io(root), NOW)), 409, 'unclaimed');
    assert.equal(status(() => createAlarm(root, 'beta.t-shut', { in: '10m', prompt: 'p' }, ME, io(root), NOW)), 409, 'closed');
    assert.equal(status(() => createAlarm(root, CARD, { in: '10m', prompt: 'p' }, 'codex@laptop', io(root), NOW)), 403, 'not the holder');
    assert.equal(status(() => createAlarm(root, CARD, { in: '10m', prompt: '' }, ME, io(root), NOW)), 422);
    assert.equal(status(() => createAlarm(root, CARD, { in: '10m', prompt: 'x'.repeat(2001) }, ME, io(root), NOW)), 422);
    assert.equal(status(() => createAlarm(root, CARD, { in: '10m', prompt: 'a\u0001b' }, ME, io(root), NOW)), 422);
    assert.equal(status(() => createAlarm(root, CARD, { in: '10m', prompt: 'token ghp_' + 'a'.repeat(36) }, ME, io(root), NOW)), 422);
    assert.equal(status(() => createAlarm(root, CARD, { in: '10m', prompt: 'p', status: 'done' }, ME, io(root), NOW)), 422, 'no other fields');
    const a = createAlarm(root, CARD, { in: '10m', prompt: 'check CI, merge if green' }, ME, io(root), NOW);
    assert.match(a.id, /^a-[0-9a-f]{8}$/);
    assert.equal(a.by, ME); assert.equal(a.state, 'pending'); assert.equal(Date.parse(a.at), at(10).getTime());
    // the session's other name on the same machine is the same holder
    createAlarm(root, CARD, { in: '20m', prompt: 'second' }, 'claude-code@laptop', io(root), NOW);
    createAlarm(root, CARD, { in: '30m', prompt: 'third' }, ME, io(root), NOW);
    assert.equal(status(() => createAlarm(root, CARD, { in: '40m', prompt: 'fourth' }, ME, io(root), NOW)), 409, `at most ${MAX_PENDING} pending`);
    assert.deepEqual(cardAlarms(root, CARD).map((x) => x.prompt), ['check CI, merge if green', 'second', 'third'], 'soonest first');
    assert.ok(readActivity(root, CARD).some((r) => r.actor === 'board-alarm' && new RegExp(`alarm ${a.id} set by ${ME}`).test(r.note ?? '')), 'an activity row says so (not a sign of life of the holder)');
    // cancel: the holder or the user, a pending one only
    assert.equal(status(() => cancelAlarm(root, CARD, a.id, 'codex@laptop')), 403);
    assert.equal(cancelAlarm(root, CARD, a.id, ME).id, a.id);
    assert.equal(status(() => cancelAlarm(root, CARD, a.id, ME)), 404);
    assert.equal(cardAlarms(root, CARD).length, 2);
  } finally { cleanup(); }
});

test('a runner claim: any agent on the runner\'s machine writes as its holder', () => {
  const { root, cleanup } = tempRepo([claimed({ claimed_by: 'runner@mini' })]);
  try {
    assert.equal(status(() => createAlarm(root, CARD, { in: '10m', prompt: 'p' }, 'human-claude-runner@laptop', io(root), NOW)), 403);
    const a = createAlarm(root, CARD, { in: '10m', prompt: 'check the CI run' }, 'human-claude-runner@mini', io(root), NOW);
    assert.equal(a.by, 'runner@mini', 'by is the claim holder, never the sender');
  } finally { cleanup(); }
});

test('tick: a due alarm is a card message to its holder, the claim is renewed, it fires once', () => {
  const { root, cleanup } = tempRepo([claimed({ claimed_by: 'runner@mini' })]);
  try {
    const a = createAlarm(root, CARD, { in: '10m', prompt: 'check CI' }, 'runner@mini', io(root), NOW);
    assert.deepEqual(alarmTick(root, io(root), at(5)).fired, [], 'not due yet');
    const v0 = Number(updateTask(root, CARD, {}, 'nobody', {}).version ?? 0);
    const r = alarmTick(root, io(root), at(11));
    assert.deepEqual(r.fired, [a.id]);
    const msgs = readMessages(root, CARD);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].to, 'runner@mini'); assert.equal(msgs[0].from, 'board-alarm');
    assert.equal(msgs[0].text, `alarm ${a.id}: check CI`);
    const t = updateTask(root, CARD, {}, 'nobody', {});
    assert.ok(Number(t.version) > v0, 'the fire is a card write');
    assert.equal(Date.parse(t.claim_seen ?? ''), at(11).getTime(), 'the claim is renewed');
    assert.equal(cardAlarms(root, CARD)[0].state, 'fired');
    assert.deepEqual(firedFor(root, 'mini').map((x) => x.id), [a.id]);
    assert.deepEqual(firedFor(root, 'other'), []);
    // a second tick (or a restart) does not fire it again
    assert.deepEqual(alarmTick(root, io(root), at(12)).fired, []);
    assert.equal(readMessages(root, CARD).length, 1);
    // the runner acks it: gone
    assert.equal(status(() => ackAlarm(root, CARD, a.id, 'runner@other')), 403);
    assert.equal(ackAlarm(root, CARD, a.id, 'runner@mini').id, a.id);
    assert.deepEqual(readAlarms(root), []);
  } finally { cleanup(); }
});

test('tick: a fired alarm nobody acked expires; a holder change or a closed card drops a pending one', () => {
  const { root, cleanup } = tempRepo([claimed({ claimed_by: 'runner@mini' }), claimed({ id: 'beta.t-other' })]);
  try {
    const a = createAlarm(root, CARD, { in: '1m', prompt: 'p' }, 'runner@mini', io(root), NOW);
    alarmTick(root, io(root), at(2));
    assert.deepEqual(alarmTick(root, io(root), at(40)).expired, [a.id]);
    assert.deepEqual(readAlarms(root), []);
    assert.ok(readActivity(root, CARD).some((r) => r.actor === 'board-alarm' && /no run resumed it/.test(r.note ?? '')));
    const b = createAlarm(root, 'beta.t-other', { in: '5m', prompt: 'p' }, ME, io(root), NOW);
    updateTask(root, 'beta.t-other', {}, 'codex@laptop', { claim: { op: 'claim', who: 'codex@laptop', force: true } });
    assert.deepEqual(alarmTick(root, io(root), at(6)).dropped, [b.id]);
    assert.equal(readMessages(root, 'beta.t-other').length, 0, 'the new holder gets nothing');
  } finally { cleanup(); }
});

test('lease grace: a pending alarm keeps a quiet claim from being taken without force', () => {
  const quiet = { claim_seen: '2026-11-20T01:00:00Z', claimed_at: '2026-11-20T01:00:00Z' };
  const { root, cleanup } = tempRepo([claimed(quiet)]);
  try {
    // 9 h quiet with a 6 h lease: takeable...
    const take = (now: Date) => status(() => updateTask(root, CARD, {}, 'codex@laptop', { claim: { op: 'claim', who: 'codex@laptop' }, now }));
    createAlarm(root, CARD, { in: '120m', prompt: 'p' }, ME, io(root), NOW);
    // ... but not while the alarm is pending, nor in its grace after its time
    assert.equal(take(at(60)), 409, 'held by the pending alarm');
    assert.equal(take(at(130)), 409, 'held in the grace after the alarm time');
    fs.writeFileSync(alarmsFile(root), '{not json');
    assert.equal(take(at(60)), 409, 'an unreadable alarm store holds the claim (fail closed)');
    fs.writeFileSync(alarmsFile(root), JSON.stringify({ alarms: [] }));
    assert.equal(take(at(60)), 0, 'no alarm: the quiet claim lapses as before');
  } finally { cleanup(); }
});

test('ringAlarms: the holder\'s pending alarms ring now, as a message, with no card version bump', () => {
  const { root, cleanup } = tempRepo([claimed()]);
  try {
    const a = createAlarm(root, CARD, { in: '60m', prompt: 'merge once approved' }, ME, io(root), NOW);
    const v = updateTask(root, CARD, {}, 'nobody', {}).version;
    assert.deepEqual(ringAlarms(root, CARD, 'the user answered', io(root), at(1)), [a.id]);
    assert.equal(updateTask(root, CARD, {}, 'nobody', {}).version, v, 'no card write');
    const m = readMessages(root, CARD);
    assert.equal(m.length, 1); assert.equal(m[0].to, ME); assert.match(m[0].text, /merge once approved/);
    assert.deepEqual(ringAlarms(root, CARD, 'again', io(root), at(2)), [], 'rings once');
    assert.deepEqual(alarmTick(root, io(root), at(61)).fired, [], 'the tick does not fire it again');
    assert.equal(readMessages(root, CARD).length, 1);
  } finally { cleanup(); }
});

test('server: routes, the due tick, the dead-claims report and the user decision ring', async () => {
  const repo = tempRepo([
    claimed(),
    claimed({ id: 'beta.t-rev', status: 'review', pr: 'https://github.com/example-org/demo/pull/7', pr_summary: 'adds it',
      body: '\n## Context\n- What: the PR is open\n- Why: built\n- Do: approve it\n- Recommend: approve\n- After: merged\n' }),
  ]);
  const secrets = humanSecrets();
  const s = await serve(repo.root, { ...secrets.env, DASKS_ALARM_TICK_MS: '100' });
  const json = async (r: Response) => ({ status: r.status, body: await r.json() as any });
  const req = (method: string, route: string, body?: unknown, actor = ME) => fetch(s.url + route, { method, headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': actor }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }).then(json);
  try {
    assert.equal((await req('POST', '/api/tasks/beta.t-nope/alarms', { in: '10m', prompt: 'p' })).status, 404);
    assert.equal((await req('POST', `/api/tasks/${CARD}/alarms`, { in: '10m', prompt: 'p' }, 'codex@laptop')).status, 403);
    const made = await req('POST', `/api/tasks/${CARD}/alarms`, { in: '10m', prompt: 'look at CI' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const id = made.body.id;
    const list = await req('GET', `/api/tasks/${CARD}/alarms`);
    assert.deepEqual(list.body.alarms.map((a: any) => a.id), [id]);
    const detail = await req('GET', `/api/tasks/${CARD}`);
    assert.equal(detail.body.alarms[0].id, id, 'the card detail carries its alarms (the panel row)');
    // An unreadable alarm file must not look like an empty schedule in the card panel.
    const original = fs.readFileSync(alarmsFile(repo.root));
    fs.writeFileSync(alarmsFile(repo.root), '{');
    const unavailable = await req('GET', `/api/tasks/${CARD}`);
    assert.equal(unavailable.status, 200);
    assert.equal(unavailable.body.alarms_unavailable, true);
    fs.writeFileSync(alarmsFile(repo.root), original);
    const restored = await req('GET', `/api/tasks/${CARD}`);
    assert.equal(restored.body.alarms_unavailable, undefined);
    assert.equal(restored.body.alarms[0].id, id);
    // the claim is quiet for days, but its alarm keeps it off the dead-claims report
    const dead = await req('GET', '/api/claims/dead?hours=0.01');
    assert.ok(!dead.body.some((x: any) => x.id === CARD), JSON.stringify(dead.body));
    assert.equal((await req('DELETE', `/api/tasks/${CARD}/alarms/${id}`, undefined, 'codex@laptop')).status, 403);
    assert.equal((await req('DELETE', `/api/tasks/${CARD}/alarms/${id}`)).status, 200);
    assert.equal((await req('DELETE', `/api/tasks/${CARD}/alarms/a-00000000`)).status, 404);
    // the tick: make one due by moving its time back, then wait for the message
    const due = await req('POST', `/api/tasks/${CARD}/alarms`, { in: '1m', prompt: 'wake up' });
    const f = alarmsFile(repo.root);
    const st = JSON.parse(fs.readFileSync(f, 'utf8'));
    st.alarms[0].at = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(f, JSON.stringify(st));
    await until(async () => (await req('GET', `/api/tasks/${CARD}/messages`)).body.messages.length === 1);
    const msg = (await req('GET', `/api/tasks/${CARD}/messages`)).body.messages[0];
    assert.equal(msg.text, `alarm ${due.body.id}: wake up`);
    assert.equal(msg.to, ME);
    const fired = await req('GET', '/api/alarms?state=fired&machine=laptop');
    assert.equal(fired.status, 200);
    assert.equal((await req('POST', `/api/tasks/${CARD}/alarms/${due.body.id}/ack`, {}, 'codex@laptop')).status, 403);
    assert.equal((await req('POST', `/api/tasks/${CARD}/alarms/${due.body.id}/ack`, {})).status, 200, 'the holder acks its own fired alarm');
    // a user decision on a claimed review card rings its holder's alarm in the same request
    const rev = await req('POST', '/api/tasks/beta.t-rev/alarms', { in: '120m', prompt: 'merge after the OK' });
    assert.equal(rev.status, 201, JSON.stringify(rev.body));
    const v = (await req('GET', '/api/tasks/beta.t-rev')).body.version;
    const d = await humanDecides(s.url, 'beta.t-rev', 'approve');
    assert.equal(d.status, 201, JSON.stringify(d.json));
    const m = (await req('GET', '/api/tasks/beta.t-rev/messages')).body.messages;
    assert.equal(m.length, 1, 'rung before the reply'); assert.match(m[0].text, /merge after the OK/);
    assert.equal((await req('GET', '/api/tasks/beta.t-rev')).body.version, v, 'no card version bump');
    void asHuman;
  } finally { await s.stop(); repo.cleanup(); secrets.cleanup(); }
});

void path;
