// Shared by the test/handoff-naming-order*.test.ts files, which ask which commit a card's PR is at: the commits, the writes,
// and what this process and a new one tell.
import assert from 'node:assert/strict';
import path from 'node:path';
import cp, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { AGENT, type Board, ID, PR } from './handoff-board.ts';
import { boardBackend, readFileSync } from '../src/lib/board-files.ts';
import { readCardFacts } from '../src/lib/card-handoff.ts';
import { commitFiles, updateTask } from '../src/lib/write.ts';

export const C = 'c'.repeat(40), D = 'd'.repeat(40), LOG = 'data/pr-links/beta/t-old.json';
/** A change by hand that leaves the card's version as it is. */
export const same = { same: true };
const COMMIT = path.resolve(import.meta.dirname, '../src/lib/handoff-commit.ts'), WRITE = path.resolve(import.meta.dirname, '../src/lib/write.ts');
export const files = (sha: string) => ({ touches_actual: sha && `${sha[0]}.ts`, touches_sha: sha });
export const note = (b: Board) => updateTask(b.root, ID, {}, AGENT, { now: b.now(), appendNote: 'Still on it.' });
export const here = (b: Board) => b.read().summary.coverage.commit.current?.sha;
/** As a new process tells it. */
export function cold(b: Board): string | undefined {
  const code = `const { commitNow } = await import(process.argv[1]), { readTask } = await import(process.argv[2]);
    process.stdout.write(commitNow(process.argv[3], readTask(process.argv[3], ${JSON.stringify(ID)}))?.sha ?? '')`;
  return execFileSync(process.execPath, ['--input-type=module', '-e', code, COMMIT, WRITE, b.root], { encoding: 'utf8' }) || undefined;
}
const FACTS = path.resolve(import.meta.dirname, '../src/lib/card-handoff.ts');
/** The PR the card's checks were made for, told alike by this process and a new one, whichever PR is linked; they block only on theirs. */
export function checksAreOf(b: Board, n: number, what: string): void {
  for (const pr of [2, 1, 2]) {
    b.link(PR(pr)); if (pr === 1) note(b);
    assert.deepEqual([readCardFacts(b.root, ID).evidence?.made_for, b.read().blockers], [PR(n), pr === n ? ['evidence_failed'] : []], `${what}, on ${pr}`);
    if (boardBackend() !== 'git') continue;
    const code = 'const { readCardFacts } = await import(process.argv[1]); process.stdout.write(String(readCardFacts(process.argv[2], process.argv[3]).evidence.made_for))';
    assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', code, FACTS, b.root, ID], { encoding: 'utf8' }), PR(n), `${what}, on ${pr}, cold`);
  }
}
/** Told alike by this process and a new one, and still after later writes and with the PR left and linked again. */
export function stays(b: Board, pr: string, want: string, what: string): void {
  const told = (when: string) => {
    assert.equal(here(b), want, `${what}: ${when}`);
    if (boardBackend() === 'git') assert.equal(cold(b), want, `${what}: ${when}, cold`);
  };
  told('at once');
  note(b); b.link(pr, { summary: 'As it is.' }); b.review(1, { head: want, verdict: 'clean', open: 0 }); told('after a note, a summary and a review');
  b.link(PR(8)); assert.equal(here(b), undefined, `${what}: another PR`); b.link(pr); told('linked again');
}

export const list = (b: Board, sha: string) => updateTask(b.root, ID, files(sha), AGENT, { now: b.now() });
export const legacyLog = (b: Board) => { // as a board from before the log counted what it named left it
  const { named: _named, checked: _checked, ...old } = JSON.parse(readFileSync(path.join(b.root, LOG), 'utf8'));
  commitFiles(b.root, [{ rel: LOG, content: JSON.stringify(old, null, 1) + '\n' }], 'by an older board');
};

/** Runs a board write while the card's history cannot be read; the write itself is committed. */
export function unreadable(run: () => void): void {
  const real = cp.execFileSync;
  let asked = 0;
  cp.execFileSync = ((cmd: string, args: string[], ...rest: []) => { if (cmd === 'git' && args.includes('log')) { asked++; throw new Error('no history now'); } return real(cmd, args, ...rest); }) as typeof cp.execFileSync;
  syncBuiltinESMExports();
  try { run(); } finally { cp.execFileSync = real; syncBuiltinESMExports(); }
  assert.ok(asked, 'the history was asked');
}
