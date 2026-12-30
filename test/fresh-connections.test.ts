// The test preload (file-limit-preload.ts): no request reuses a connection the board may have closed during a spawnSync.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

test('test requests never reuse a connection: fetch and http.request, headers and body kept', async () => {
  const seen: { port: number; connection?: string; actor?: string | string[]; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', (d) => { body += d; });
    req.on('end', () => { seen.push({ port: req.socket.remotePort!, connection: req.headers.connection, actor: req.headers['x-dasks-actor'], body }); res.end('{}'); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const init = { method: 'POST', headers: { 'X-Dasks-Actor': 'a@one' }, body: 'x' };
  try {
    for (let i = 0; i < 2; i++) await (await fetch(url, init)).text();
    await (await fetch(new Request(url, init))).text();
    for (let i = 0; i < 2; i++) await new Promise<void>((resolve, reject) => {
      http.request(url, { method: 'POST', headers: init.headers }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject).end('x');
    });
  } finally { await new Promise((r) => server.close(r)); }
  assert.deepEqual(seen.map(({ connection, actor, body }) => ({ connection, actor, body })), Array(5).fill({ connection: 'close', actor: 'a@one', body: 'x' }));
  assert.equal(new Set(seen.map((s) => s.port)).size, 5, 'five requests, five connections');
});
