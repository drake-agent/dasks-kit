// Real case: a proxy's login page answered 200 to `dask claim` and `dask release`, which ended in a Python traceback and did
// not say that the claim may stand. A local fake board answers here; no real board is reached.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const DASK = path.resolve(import.meta.dirname, '../bin/dask'), CARD = 'beta.t-test', ME = 'human-claude-s1@box';
const PAGE = '<html>Sign in</html>', UNKNOWN = /whether it took effect is unknown/;
interface Answer { status?: number; type?: string; body: string }
const json = (v: unknown, status = 200): Answer => ({ status, body: JSON.stringify(v) });
const PAGE_200: Answer = { type: 'text/html', body: PAGE };

/** What the board answers to the claim or release itself; every other call works. 'drop' ends the connection instead. */
let cardRead: Answer | null = null, specRead = json({ error: `${CARD} has no spec yet`, current_spec_version: 0 }, 404), answer: Answer | 'drop' = PAGE_200, writes: string[] = [], url = '', home = '';
const board = http.createServer((req, res) => {
  const p = req.url ?? '', target = /\/(claim|release)$/.test(p);
  req.resume();
  req.on('end', () => {
    if (target) writes.push(p);
    if (target && answer === 'drop') { req.socket.destroy(); return; }
    const a = target && answer !== 'drop' ? answer : p.endsWith('/spec') ? specRead
      : cardRead ?? json({ id: CARD, status: 'todo', version: 1, body: 'claim: #human-claude-1 open', claimed_by: '' });
    res.writeHead(a.status ?? 200, { 'Content-Type': a.type ?? 'application/json' });
    res.end(a.body);
  });
});
before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-answers-'));
  board.listen(0, '127.0.0.1'); await once(board, 'listening');
  url = `http://127.0.0.1:${(board.address() as net.AddressInfo).port}`;
});
after(() => { board.closeAllConnections(); board.close(); fs.rmSync(home, { recursive: true, force: true }); });

async function dask(a: Answer | 'drop', ...args: string[]) {
  answer = a; writes = [];
  const p = spawn('python3', [DASK, ...args], { env: { PATH: process.env.PATH, HOME: home, DASKS_HOME: path.join(home, '.dasks'), DASKS_URL: url, DASKS_MACHINE: 'box', DASK_TOOL: 'claude', DASK_SESSION: 's1' } });
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  const [code] = await once(p, 'close');
  return { code, out, err };
}
/** The files a claim or a release keeps on this Mac. */
const kept = () => fs.readdirSync(home, { recursive: true, encoding: 'utf8' }).filter((f) => f.includes(CARD)).map((f) => fs.readFileSync(path.join(home, f), 'utf8'));

for (const verb of ['claim', 'release']) {
  test(`dask ${verb}: an answer that is not the board's is one line that says the outcome is unknown, sent once`, async () => {
    const cases: [string, Answer][] = [
      ['a login page', PAGE_200], ['an empty body', { body: '' }], ['cut-off JSON', { body: `{"id":"${CARD}` }], ['bytes that are no text', { body: '\u0000\ufffd' }],
      ['null', json(null)], ['a list', json([])], ['no card', json({})], ['another card', json({ id: 'beta.t-other' })], ['a gateway page', { ...PAGE_200, status: 502 }],
      ['the card alone', json({ id: CARD })], ['the card as if nothing happened', json({ id: CARD, status: verb === 'claim' ? 'todo' : 'doing', claimed_by: verb === 'claim' ? '' : ME })],
    ];
    const before = kept();
    for (const [what, a] of cases) {
      const r = await dask(a, verb, CARD);
      assert.equal(r.code, 1, `${what}: ${r.err}`);
      assert.match(r.err, UNKNOWN, what);
      assert.equal(r.err.trim().split('\n').length, 1, `${what}: ${r.err}`);
      assert.doesNotMatch(r.out + r.err, /Traceback|<html|Sign in/, what);
      assert.doesNotMatch(r.out, /claimed|released/, what);
      assert.deepEqual(writes, [`/api/tasks/${CARD}/${verb}`], `${what}: sent once`);
    }
    assert.deepEqual(kept(), before, 'nothing is noted as done on this Mac');
  });

  test(`dask ${verb}: a lost connection is exit 69 and unknown; a refusal keeps the board's words; the board's reply works`, async () => {
    const lost = await dask('drop', verb, CARD);
    assert.equal(lost.code, 69, lost.err);
    assert.match(lost.err, UNKNOWN);
    assert.equal(writes.length, 1);

    const refused = await dask(json({ error: 'task is held by codex@box', reasons: ['a', 'b'] }, 409), verb, CARD);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /-> 409 task is held by codex@box: a; b/);
    assert.doesNotMatch(refused.err, UNKNOWN, 'the board said no: nothing was written');
    const page = await dask({ ...PAGE_200, status: 403 }, verb, CARD);
    assert.match(page.err, /-> 403 with a page/);
    assert.doesNotMatch(page.err, /Traceback|<html|Sign in/);

    const good = await dask(json({ id: CARD, status: verb === 'claim' ? 'doing' : 'todo', claimed_by: verb === 'claim' ? ME : '' }), verb, CARD);
    assert.equal(good.code, 0, good.err);
    assert.match(good.out, verb === 'claim' ? /claimed beta\.t-test as #human-claude-/ : /released beta\.t-test/);
  });
}

test('dask: only the board\'s own 404 means that there is no card or no spec; a page with that status ends the command', async () => {
  const none = specRead, pages: Answer[] = [{ ...PAGE_200, status: 404 }, { status: 404, body: 'Not Found' }, { status: 404, body: '' }, json({ message: 'no route' }, 404), json({ error: { code: 404 } }, 404), json({ error: 'no route matches the requested URL' }, 404), json({ error: 'Not Found' }, 404), json({ error: 'not found' }, 404)];
  try {
    assert.match((await dask(PAGE_200, 'card', CARD)).out, /board body \(no spec yet\)/);
    for (const page of pages) {
      specRead = page;
      const spec = await dask(PAGE_200, 'card', CARD);
      assert.deepEqual([spec.code, spec.out], [1, ''], `${page.body}: the card body is not shown as if it had no spec`);
      assert.match(spec.err, /-> 404/);
      specRead = none; cardRead = page;
      const card = await dask(PAGE_200, 'status', CARD);
      assert.equal(card.code, 1);
      assert.match(card.err, /-> 404/);
      assert.doesNotMatch(spec.err + card.err, /no card|Traceback|<html|Sign in/);
      cardRead = null;
    }
    // A 200 that is no card or no spec is not "none" either.
    for (const odd of [json(null), { body: '' }, json({}), json([]), json({ text: 'x' }), json({ text: null, metadata: { version: 1 } })]) {
      specRead = odd;
      const spec = await dask(PAGE_200, 'card', CARD);
      assert.deepEqual([spec.code, spec.out], [1, ''], `spec ${odd.body}`);
      specRead = none; cardRead = odd;
      const card = await dask(PAGE_200, 'status', CARD);
      assert.equal(card.code, 1, `card ${odd.body}`);
      for (const r of [spec, card]) { assert.match(r.err, /-> 200, but the answer is not a reply of the Dasks board/); assert.doesNotMatch(r.err, /no card|Traceback/); }
      cardRead = null;
    }
    specRead = json({ text: 'the spec text', metadata: { version: 1, by: 'codex@box' } });
    assert.match((await dask(PAGE_200, 'card', CARD)).out, /board spec v1[\s\S]*the spec text/);
    specRead = none;
    cardRead = json({ error: 'not found', close: [], hint: 'list ids with GET /api/tasks?fields=id' }, 404);
    const gone = await dask(PAGE_200, 'status', CARD);
    assert.equal(gone.code, 1);
    assert.match(gone.err, /no card beta\.t-test on the board/);
  } finally { cardRead = null; specRead = none; }
});

test('dask: a board that is not running is exit 69, and nothing was sent', async () => {
  const free = net.createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address() as net.AddressInfo;
  free.close(); await once(free, 'close');
  const kept = url;
  url = `http://127.0.0.1:${port}`;
  try {
    const r = await dask(PAGE_200, 'claim', CARD);
    assert.equal(r.code, 69, r.err);
    assert.match(r.err, /board unreachable/);
    assert.doesNotMatch(r.err, UNKNOWN);
  } finally { url = kept; }
});
