// The read speedups change no reply: a fixed board (scripts/bench-board.ts) answers a fixed list of reads, writes and
// reads again with the same JSON (and text) as the release before, in git mode and in sqlite mode. The expected hashes
// in test/fixtures/same-replies.json were made by that release (`node scripts/same-replies.ts --code <its checkout>`);
// scripts/same-replies.ts --dump writes the replies themselves, to diff two runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { collectReplies, sha } from '../scripts/same-replies.ts';

const WANT: Record<string, string> = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, 'fixtures/same-replies.json'), 'utf8'));

for (const store of ['git', 'sqlite'] as const) {
  test(`same replies as the release before, ${store} store`, async () => {
    const got = Object.fromEntries((await collectReplies({ store })).map((r) => [r.name, sha(r.text)]));
    assert.deepEqual(Object.keys(got), Object.keys(WANT), 'the same requests, the same statuses');
    const differ = Object.keys(WANT).filter((k) => got[k] !== WANT[k]);
    assert.deepEqual(differ, [], `replies that changed: ${differ.join('; ')}`);
  });
}
