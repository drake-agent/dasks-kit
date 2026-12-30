// Real case: a proxy answered a finish or a release with 200 and {} (or half a card). The runner then logged "moved to review"
// and dropped its record while the board still had the card in work. Each run here goes through a real board.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { world } from './runner-rig.ts';

/** `world` behind a proxy that answers some calls itself: `take` returns the body to send, or null to pass the call on;
 *  `lost` passes it on and then sends that body in place of the board's reply. */
async function proxied(w: Awaited<ReturnType<typeof world>>, take: (method: string, url: string) => { body: string; lost?: boolean; status?: number } | null) {
  const proxy = http.createServer((req, res) => {
    const own = take(req.method!, req.url!), say = () => { res.writeHead(own!.status ?? 200, { 'Content-Type': own!.body.startsWith('<') ? 'text/html' : 'application/json' }); res.end(own!.body); };
    if (own && !own.lost) { req.resume(); req.on('end', say); return; }
    req.pipe(http.request(w.url + req.url, { method: req.method, headers: { ...req.headers, host: new URL(w.url).host } }, (r) => {
      if (own) { r.resume(); r.on('end', say); } else { res.writeHead(r.statusCode!, r.headers); r.pipe(res); }
    }));
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const client = path.join(w.home, '.dasks/client.json');
  fs.writeFileSync(client, JSON.stringify({ ...JSON.parse(fs.readFileSync(client, 'utf8')), url: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}` }), { mode: 0o600 });
  return () => { proxy.closeAllConnections(); proxy.close(); };
}
const count = (rows: { action: string }[], action: string) => rows.filter((a) => a.action === action).length;

describe('runner-hand-back', { concurrency: 3 }, () => {
const PAGE = '<html>Slow down</html>', SLOW = '{"error":"Too Many Requests"}';
const HALF = '{"id":"beta.t-build","status":"review","claimed_by":"runner@testbox"}'; // the card as if in review, without its run
for (const [verb, body, status = 200] of [['finish', '{}'], ['release', '{}'], ['finish', HALF], ['release', HALF], ['finish', PAGE, 429], ['release', PAGE, 429], ['finish', SLOW, 429], ['release', SLOW, 429]] as const) for (const lost of [false, true]) {
  test(`e2e: ${status} ${body} in place of the ${verb} reply, ${lost ? 'the board did it' : 'the board never got it'}: ${lost ? 'seen on the card, nothing twice' : 'the record stays and the next start hands back once'}`, async () => {
    const w = await world();
    let on = true;
    const close = await proxied(w, (method, url) => (on && method === 'POST' && url.endsWith(`/${verb}`) ? { body, lost, status } : null));
    try {
      const first = await w.runner('--once');
      if (!lost) {
        assert.ok(w.state().running[w.card]?.handback, `the record stays: ${first.out}`);
        assert.deepEqual(w.state().history, [], 'no result is claimed');
        assert.doesNotMatch(first.out, /card moved to review/);
        assert.notEqual((await w.get()).claimed_by, '', 'still held, so nobody starts it again');
        on = false;
        await w.runner('--once');
      } else if (verb === 'finish' && status !== 200) {
        assert.ok(w.state().running[w.card]?.handback, `not confirmed, so the record stays: ${first.out}`);
        await w.runner('--once'); // reads the card first: the move landed, so only the release is sent
      }
      const card = await w.get();
      assert.deepEqual([card.status, card.claimed_by], ['review', ''], first.out);
      assert.deepEqual([count(card.activity, 'claim'), count(card.activity, 'finish'), count(card.activity, 'release')], [1, 1, 1], 'each once');
      assert.deepEqual([w.state().running, w.state().history.map((h: { outcome: string }) => h.outcome)], [{}, ['review']]);
      assert.equal(w.read('claude.args').split('\n').filter((l) => l.startsWith('-p ')).length, 1, 'built once');
      assert.equal(w.read('gh.args').split('\n').filter((l) => l.startsWith('pr create')).length, 1, 'one PR');
    } finally { close(); await w.stop(); }
  });
}

test('e2e: 429 for the finish of a run with skipped steps: the retry does not note a step again', async () => {
  const w = await world({ FAKE_AGENT: 'humanstep' });
  let on = true;
  const close = await proxied(w, (method, url) => (on && method === 'POST' && url.endsWith('/finish') ? { body: SLOW, status: 429 } : null));
  try {
    const first = await w.runner('--once');
    assert.ok(w.state().running[w.card]?.handback, first.out);
    on = false;
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.claimed_by], ['review', ''], next.out);
    for (const step of ['Sign the release build', 'Buy the domain']) assert.equal(card.body.split(`HUMAN-STEP: ${step}`).length - 1, 1, card.body);
  } finally { close(); await w.stop(); }
});

test('e2e: a proxy\'s HTML 404 for the passes of a card that used both: no reviewer runs and the card goes back; the board\'s own list then blocks it', async () => {
  const w = await world();
  let on = true;
  const close = await proxied(w, (method, url) => (on && method === 'GET' && url.endsWith('/review-runs') ? { body: PAGE, status: 404 } : null));
  try {
    const answer = 'R1 [P1] [money] a.ts:1 charges twice\nVERDICT: changes\n', log_sha256 = createHash('sha256').update(answer).digest('hex');
    for (const pass of [1, 2]) {
      const row = { pass, head: 'a'.repeat(40), base: 'main', merge_base: '', tier: 'normal', mode: 'simple', reviewer: 'codex', impl: 'claude', verdict: 'open', open: 1, noted: 0, at: '2026-01-01T00:00:00Z', log_sha256, answer };
      const r = await fetch(`${w.url}/api/tasks/${w.card}/review-runs`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${w.token}`, 'X-Dasks-Actor': 'codex@testbox' }, body: JSON.stringify(row) });
      assert.equal(r.status, 201, await r.text());
    }
    const first = await w.runner('--once');
    assert.match(first.out, /review passes not read \(.*404 with an HTML page/);
    assert.deepEqual([w.read('codex.args'), (await w.get()).claimed_by], ['', ''], first.out);
    assert.doesNotMatch(w.read('gh.args'), /^pr create/m);
    on = false;
    fs.writeFileSync(path.join(w.fake, 'mode'), 'resume'); // the next build goes on from the saved commit
    const next = await w.runner('--once');
    assert.equal(w.read('codex.args'), '', 'both passes are used');
    assert.equal((await w.get()).spec_state, 'blocked', next.out);
  } finally { close(); await w.stop(); }
});

test('e2e: {} in place of a failed run\'s outcome and release: one attempt is counted and the card goes back once', async () => {
  const w = await world({ FAKE_AGENT: 'nocommit' });
  let on = true;
  const close = await proxied(w, (method, url) => (on && method === 'POST' && /\/(outcome|release)$/.test(url) ? { body: '{}' } : null));
  try {
    const first = await w.runner('--once');
    assert.ok(w.state().running[w.card]?.pending, first.out);
    assert.match(first.out, /outcome not recorded yet/);
    on = false;
    fs.writeFileSync(path.join(w.fake, 'mode'), 'skip'); // the next look may start the card again: that run then changes nothing
    const next = await w.runner('--once');
    const card = await w.get();
    assert.equal(card.outcomes.length, 1, next.out);
    assert.equal(card.claimed_by, '');
    assert.deepEqual(w.state().running, {});
  } finally { close(); await w.stop(); }
});
});
