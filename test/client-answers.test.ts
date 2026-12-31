// The client the `dasks` CLI and the MCP server share (mcp/board-client.mjs) reports a write as done only on the board's own
// reply. A login page or a proxy answers 200 too: that is an error, says the outcome is unknown, and is never sent again.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { BOARD_BUSY, client } from '../mcp/board-client.mjs';
import { HttpError, withRepoLock } from '../src/lib/write.ts';
import { tempRepo } from './helpers.ts';

const ROOT = path.resolve(import.meta.dirname, '..'), CARD = 'beta.t-test', ME = 'claude-code@test';
const PAGE = '<html>Sign in</html>', UNKNOWN = /whether it took effect is unknown/;
type Answer = { status?: number; type?: string; body?: string; location?: string };
const HTML: Answer = { type: 'text/html; charset=utf-8', body: PAGE };
const DOING = { id: CARD, status: 'doing', claimed_by: ME }, TODO = { id: CARD, status: 'todo', claimed_by: '' };
const json = (v: unknown, status = 200): Answer => ({ status, type: 'application/json; charset=utf-8', body: JSON.stringify(v) });

let answer: Answer = HTML, turns: Answer[] = [], asked: string[] = [], url = '';
const board = http.createServer((req, res) => {
  asked.push(`${req.method} ${req.url}`);
  req.resume();
  const a = req.url === '/login' ? HTML : answer;
  if (turns.length) answer = turns.shift()!;
  res.writeHead(a.status ?? 200, { ...(a.type ? { 'Content-Type': a.type } : {}), ...(a.location ? { Location: a.location } : {}) });
  res.end(a.body ?? '');
});
before(async () => { board.listen(0, '127.0.0.1'); await once(board, 'listening'); url = `http://127.0.0.1:${(board.address() as net.AddressInfo).port}`; });
after(() => { board.closeAllConnections(); board.close(); });
/** The board answers everything with `a` from now on. */
const answers = (a: Answer) => { answer = a; turns = []; asked = []; };

const env = () => ({ PATH: process.env.PATH, HOME: '/nonexistent', DASKS_URL: url, DASKS_ACTOR: ME });
async function cli(...args: string[]) {
  const p = spawn(process.execPath, [path.join(ROOT, 'mcp/board-cli.mjs'), ...args], { env: env() });
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  const [code] = await once(p, 'close');
  return { code, out, err };
}
/** One MCP server and its tool calls. */
function mcp() {
  const proc: ChildProcess = spawn(process.execPath, [path.join(ROOT, 'mcp/dasks-mcp.mjs')], { env: env(), stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '', next = 1;
  const waiting = new Map<number, (r: { isError?: boolean; content: { text: string }[] }) => void>();
  proc.stdout!.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) { const m = JSON.parse(buf.slice(0, i)); waiting.get(m.id)?.(m.result); }
  });
  return {
    stop: () => proc.kill(),
    call: (name: string, args: Record<string, unknown>) => new Promise<{ isError: boolean; text: string }>((resolve) => {
      const id = next++;
      waiting.set(id, (r) => resolve({ isError: r.isError === true, text: r.content[0].text }));
      proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    }),
  };
}
const CLI_WRITES = [['claim', CARD], ['finish', CARD, '--result', 'RESULT.md'], ['update', CARD, '--note', 'x'], ['release', CARD], ['new', 'beta', 'A card']];
const MCP_WRITES: [string, Record<string, unknown>][] = [['claim_task', { id: CARD }], ['finish_task', { id: CARD, result: 'RESULT.md' }], ['update_task', { id: CARD, note: 'x' }], ['release_task', { id: CARD }]];

test('dasks <write> --json on a login page: exit 1, nothing on stdout, sent once', async () => {
  for (const args of CLI_WRITES) {
    answers(HTML);
    const r = await cli(...args, '--json');
    assert.notEqual(r.code, 0, args[0]);
    assert.equal(r.out, '', args[0]);
    assert.match(r.err, UNKNOWN);
    assert.match(r.err, /answered with text\/html/);
    assert.doesNotMatch(r.err, /Sign in|<html/);
    assert.equal(asked.length, 1, 'not sent again');
  }
});

test('MCP write tools on a login page: isError, sent once; and they work again on the board\'s reply', async () => {
  const m = mcp();
  try {
    for (const [name, args] of MCP_WRITES) {
      answers(HTML);
      const r = await m.call(name, args);
      assert.equal(r.isError, true, `${name}: ${r.text}`);
      assert.match(r.text, UNKNOWN);
      assert.doesNotMatch(r.text, /Sign in|<html/);
      assert.equal(asked.length, 1, name);
    }
    answers(json(TODO));
    assert.equal((await m.call('claim_task', { id: CARD })).isError, true, 'the card as it was is no claim');
    assert.notEqual((await cli('claim', CARD, '--json')).code, 0);
    answers(json({ ...DOING, version: 2 }));
    const good = await m.call('claim_task', { id: CARD });
    assert.equal(good.isError, false, good.text);
    assert.match(good.text, /"claimed_by": ?"claude-code@test"/);
  } finally { m.stop(); }
});

test('dasks show and MCP get_task: only the card asked for is shown', async () => {
  const m = mcp(), card = { ...TODO, title: 'Mine', goal: 'beta', version: 0, body: '' };
  try {
    for (const a of [json({ ...card, id: 'beta.t-other', title: 'Not mine' }), json({}), json([card]), json(null), json({ task: card })]) {
      answers(a);
      const shown = await cli('show', CARD, '--json'), got = await m.call('get_task', { id: CARD });
      assert.deepEqual([shown.code === 0, shown.out, got.isError], [false, '', true], a.body);
      for (const said of [shown.err, got.text]) { assert.match(said, /does not answer GET \/api\/tasks\/beta\.t-test/); assert.doesNotMatch(said, /Not mine/); }
    }
    answers(json(card));
    const shown = await cli('show', CARD, '--json'), got = await m.call('get_task', { id: CARD });
    assert.deepEqual([shown.code, JSON.parse(shown.out).id, got.isError], [0, CARD, false], shown.err + got.text);
  } finally { m.stop(); }
});

test('MCP get_spec: only a stored spec, at the version asked for', async () => {
  const m = mcp(), spec = (version: unknown) => ({ text: 'the spec', metadata: { version, by: 'helper' }, section_authors: { acceptance_tests: null, oracle: null } });
  try {
    for (const v of [{ text: 'x' }, { text: 'x', metadata: {} }, { text: 'x', metadata: [1] }, { ...spec(1), text: null }, spec(0), spec('1'), spec(null), {}, [], null, TODO]) {
      answers(json(v));
      const r = await m.call('get_spec', { id: CARD });
      assert.equal(r.isError, true, JSON.stringify(v));
      assert.match(r.text, /does not answer GET \/api\/tasks\/beta\.t-test\/spec/);
    }
    answers(json(spec(3)));
    assert.equal((await m.call('get_spec', { id: CARD, version: 2 })).isError, true, 'another version than asked for');
    for (const args of [{ id: CARD }, { id: CARD, version: 3 }]) assert.equal((await m.call('get_spec', args)).isError, false);
    answers(json({ error: `${CARD} has no spec yet`, current_spec_version: 0 }, 404));
    assert.match((await m.call('get_spec', { id: CARD })).text, /has no spec yet/, 'the board\'s refusal keeps its words');
  } finally { m.stop(); }
});

test('every other 200 that confirms nothing is an error too', async () => {
  const b = client({ url, actor: ME, retryDelays: [] });
  const cases: [string, Answer][] = [
    ['a redirect to a login page', { status: 302, location: '/login' }], ['an empty body', { status: 200 }], ['no content type', { body: '{"id":"beta.t-test"}' }],
    ['plain text', { type: 'text/plain', body: 'ok' }], ['cut-off JSON', { type: 'application/json', body: '{"id":"beta.t' }], ['no object', json([])], ['nothing', json(null)],
    ['an object without the card', json({})], ['another card', json({ ...DOING, id: 'beta.t-other' })],
    ['the card alone', json({ id: CARD })], ['the card as it was', json(TODO)], ['the card held by another', json({ ...DOING, claimed_by: 'codex@test' })],
  ];
  for (const [what, a] of cases) {
    answers(a);
    await assert.rejects(b.claim(CARD), UNKNOWN, what);
    assert.equal(asked.filter((x) => x.startsWith('POST')).length, 1, what);
  }
  for (const [what, a, write] of [
    ['release: still held', DOING, () => b.release(CARD)], ['release: no holder said', { id: CARD }, () => b.release(CARD)],
    ['finish: still doing', DOING, () => b.finish(CARD, { result: 'x' })], ['finish: back in todo', TODO, () => b.finish(CARD, { result: 'x', status: 'review' })],
  ] as const) { answers(json(a)); await assert.rejects(write(), UNKNOWN, what); assert.equal(asked.length, 1, what); }
  answers(json({ ok: true }));
  await assert.rejects(b.create({ goal: 'beta', title: 'x' }), UNKNOWN);
  answers(json({ intake: 'idea', goal: 'beta', idea: { id: 'beta.i-x' } }, 202));
  assert.equal((await b.create({ goal: 'beta', title: 'x' })).idea.id, 'beta.i-x', 'a create kept as an idea');
});

test('a claim, a finish and a release count in every state the board leaves the card in', async () => {
  const b = client({ url, actor: ME, retryDelays: [] });
  answers(json(DOING));
  assert.equal((await b.claim(CARD)).id, CARD);
  answers(json({ ...DOING, claimed_by: 'codex@test' }));
  assert.equal((await b.claim(CARD, { who: ' codex@test ' })).claimed_by, 'codex@test', 'for someone else');
  answers(json(TODO));
  assert.equal((await b.release(CARD)).status, 'todo');
  for (const [status, to] of [['review', 'review'], ['done', 'done'], ['done', 'review'], ['blocked-on-user', 'blocked-on-user'], ['blocked-on-user', 'todo'], [undefined, 'review']]) {
    answers(json({ id: CARD, status: to, claimed_by: ME }));
    assert.equal((await b.finish(CARD, { result: 'x', status })).status, to);
  }
});

test('a refusal keeps the board\'s words; an error page is named, not repeated, and a write is not sent again on it', async () => {
  const b = client({ url, actor: ME, retryDelays: [] });
  answers(json({ error: 'task is held by codex@m', claimed_by: 'codex@m' }, 409));
  await assert.rejects(b.claim(CARD), (e: { status: number; message: string; data: { claimed_by: string } }) => e.status === 409 && e.message === '409 task is held by codex@m' && e.data.claimed_by === 'codex@m');
  for (const status of [502, 503]) {
    answers({ ...HTML, status });
    await assert.rejects(b.claim(CARD), (e: { status: number; message: string }) => e.status === status && UNKNOWN.test(e.message) && !e.message.includes('Sign in'));
    assert.equal(asked.length, 1, `${status}: who answered it is not known, so the claim may have landed`);
  }
  answers({ ...HTML, status: 403 });
  await assert.rejects(b.claim(CARD), (e: { message: string }) => /^403 answered with text\/html/.test(e.message) && !UNKNOWN.test(e.message), 'refused: nothing was written');
});

/** Answers each request with the next of these, the last one for every request after it. */
const answersInTurn = (...list: Answer[]) => { answers(list[0]); turns = list.slice(1); };
const posts = () => asked.filter((x) => x.startsWith('POST')).length;

test('a 503 is sent again for a write only when the board says that it did nothing', async () => {
  const b = client({ url, actor: ME, retryDelays: [] }), note = () => b.update(CARD, { note: 'fixture' });
  const unknown = 'commit state unknown: the journal is kept and the next write recovers it first';
  for (const [what, a] of [
    ['a commit git could not tell about', json({ error: unknown, retry_after: 2 }, 503)], ['a failed commit', json({ error: 'commit failed: x', retry_after: 2 }, 503)],
    ['a proxy\'s JSON', json({ message: 'upstream unavailable' }, 503)], ['a proxy\'s word for busy', json({ error: 'busy' }, 503)], ['JSON that is no object', json(null, 503)], ['an internal error', json({ error: 'internal error' }, 500)],
  ] as const) {
    answersInTurn(a, json(DOING));
    await assert.rejects(note(), (e: { status: number; message: string }) => e.status >= 500 && UNKNOWN.test(e.message), what);
    assert.equal(posts(), 1, what);
  }
  answers(json({ error: unknown, retry_after: 2 }, 503));
  await assert.rejects(note(), (e: { message: string; data: { retry_after: number } }) => e.message.includes(unknown) && e.data.retry_after === 2, 'the board\'s own words stay');

  const busy = json({ error: BOARD_BUSY, retry_after: 1 }, 503);
  answersInTurn(busy, json(DOING));
  assert.equal((await note()).id, CARD);
  assert.equal(posts(), 2, 'nothing was written: sent again');
  answersInTurn(busy, json({ error: unknown }, 503), json(DOING));
  await assert.rejects(note(), UNKNOWN);
  assert.equal(posts(), 2, 'the second answer is no longer sure');
  answers(busy);
  await assert.rejects(note(), (e: { status: number; message: string }) => e.status === 503 && !UNKNOWN.test(e.message), 'still busy: sure that nothing was written');
  assert.equal(posts(), 3);

  for (const a of [json({ error: unknown }, 503), json({ message: 'x' }, 503), { ...HTML, status: 503 }]) {
    answersInTurn(a, json(TODO));
    assert.equal((await b.task(CARD)).id, CARD, 'a read is safe to repeat');
    assert.equal(asked.length, 2);
  }
});

test('the busy answer the client trusts is the one the board gives when it cannot take its lock', () => {
  const { root, cleanup } = tempRepo(), lock = path.join(root, '.git', 'dasks.lock');
  try {
    let said: unknown, ran = false;
    withRepoLock(root, () => assert.ok(fs.existsSync(lock)));
    fs.mkdirSync(lock); // a fresh lock whose owner has not signed yet
    try { withRepoLock(root, () => { ran = true; }, 100); } catch (e) { said = e; }
    assert.ok(said instanceof HttpError);
    assert.deepEqual([said.status, said.message, ran], [503, BOARD_BUSY, false]);
  } finally { cleanup(); }
});

test('the two text reads still answer text, and take no page for it; other reads take only JSON', async () => {
  const b = client({ url, actor: ME, retryDelays: [] });
  answers({ type: 'text/plain; charset=utf-8', body: 'mine: none\n' });
  assert.equal(await b.start(), 'mine: none\n');
  assert.equal(await b.status({ app: 'beta' }), 'mine: none\n');
  await assert.rejects(b.status({ app: 'beta', json: true }), /text\/plain, not a reply/);
  assert.equal((await cli('status', 'beta')).out, 'mine: none\n');
  answers(HTML);
  for (const read of [() => b.start(), () => b.status(), () => b.task(CARD), () => b.tasks(), () => b.board()])
    await assert.rejects(read(), (e: { message: string }) => /answered with text\/html/.test(e.message) && !UNKNOWN.test(e.message) && !e.message.includes('Sign in'));
  answers(json([{ id: CARD, title: 'T', status: 'todo' }]));
  assert.deepEqual((await b.tasks()).map((t: { id: string }) => t.id), [CARD]);
});
