// One card on a real board, for the tests of which PR its reviews and evidence belong to: written by the board of today, by one
// from before PR links were kept, or by hand; kept in git or in the SQLite store.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { task, tempRepo } from './helpers.ts';
import { boardBackend, setBoardBackend } from '../src/lib/board-files.ts';
import { closeSqliteBoard } from '../src/lib/board-sqlite.ts';
import { useBoardStore } from '../src/lib/board-store-open.ts';
import { buildHandoffDelta, buildWorkSummary, readAnchor, readCardFacts } from '../src/lib/card-handoff.ts';
import { activityContent, activityRelPath, readActivity } from '../src/lib/collab.ts';
import { writeEvidence } from '../src/lib/evidence.ts';
import { appendReviewRun, readReviewRuns } from '../src/lib/review-runs.ts';
import { type Task } from '../src/lib/schema.ts';
import { DEFAULT_TEAM } from '../src/lib/team.ts';
import { commitFiles, isoLocal, readTask, serializeTask, updateTask } from '../src/lib/write.ts';

export const ID = 'beta.t-old', AGENT = 'claude-code@laptop';
export const A = 'a'.repeat(40), B = 'b'.repeat(40);
export const PR = (n: number) => `https://github.com/acme/app/pull/${n}`;
export const CTX = { what: 'a', why: 'b', do: 'c', rec: 'd', after: 'e' };
const BODY = '\n## Context\nWhat: a\nWhy: b\nDo: c\nRecommend: d\nAfter: e\n';
export const BOTH = ['review_open', 'evidence_failed'];
const CLI = path.resolve(import.meta.dirname, '../bin/board-store.ts');
/** For each command a test starts: one that hangs ends here and is named, long before the time limit of the whole file, which names nothing. */
export const BOUND = { timeout: 120_000, killSignal: 'SIGKILL' } as const;
export const git = (root: string, ...a: string[]) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: 'pipe', ...BOUND }).trim();

/** One card on a real board. `old.*` commits what a board from before PR links were kept wrote; the rest is today's code.
 *  step: the milliseconds between two writes. */
export function board(first: Partial<Task> = {}, step = 60_000) {
  const { root, cleanup } = tempRepo([task({ id: ID, status: 'doing', version: '1', ...first })]);
  // A person's own git hooks (core.hooksPath) are no part of the board, and would run on each of a test's many commits.
  fs.appendFileSync(path.join(root, '.git/config'), '[core]\n\thooksPath = /dev/null\n');
  let clock = Date.parse('2026-12-01T01:00:00Z');
  const now = () => new Date(clock += step);
  const oldWrite = (action: string, patch: Partial<Task>, said?: string) => {
    const at = isoLocal(now()), cur = readTask(root, ID);
    const next = { ...cur, ...patch, version: String(Number(cur.version) + 1), updated: at };
    const note = said ?? (action === 'edit' ? Object.keys(patch).join(', ') : '');
    commitFiles(root, [{ rel: cur.file, content: serializeTask(next) }, { rel: activityRelPath(ID), content: activityContent(root, ID, { at, actor: AGENT, action, note }) }], `${AGENT}: ${ID} ${action}`);
  };
  return {
    root, cleanup, now,
    /** The log row a create leaves: with it every version of the card has its row. */
    created: () => commitFiles(root, [{ rel: activityRelPath(ID), content: activityContent(root, ID, { at: isoLocal(now()), actor: AGENT, action: 'create', to: 'doing' }) }], `${AGENT}: create ${ID} (doing)`),
    old: {
      finish: (pr = '') => oldWrite('finish', { status: 'review', body: BODY, pr, pr_summary: pr && 'A PR' }),
      edit: (patch: Partial<Task>, note?: string) => oldWrite('edit', patch, note),
      review: (pass = 1, more: Record<string, unknown> = {}) => {
        const row = { pass, head: A, verdict: 'open', open: 1, noted: 0, reviewer: 'gpt', actor: 'codex@laptop', ts: now().toISOString(), ...more };
        const before = readReviewRuns(root, ID).map((r) => JSON.stringify(r) + '\n').join('');
        commitFiles(root, [{ rel: 'data/review-runs/beta/t-old.jsonl', content: before + JSON.stringify(row) + '\n' }], `codex@laptop: review-run ${ID} pass ${pass}`);
      },
      evidence: (sha = A) => {
        const bundle = { card: ID, card_version: Number(readTask(root, ID).version), ci_sha: sha, checks: [{ name: 'unit', status: 'fail' }], artifacts: [], summary: '', recorded_by: AGENT, recorded_at: isoLocal(now()) };
        commitFiles(root, [{ rel: 'data/evidence/beta/t-old.json', content: JSON.stringify(bundle) }], `${AGENT}: ${ID} evidence recorded`);
      },
    },
    finish: (pr: string) => updateTask(root, ID, { status: 'review', result: 'see logs/run.log', pr, pr_summary: 'A PR' }, AGENT, { now: now(), context: CTX, action: 'finish' }),
    /** A change of the card file made without the board: a plain commit of it (in the SQLite store, a plain write), no log row.
     *  same: the version is left as it is. */
    outside: (patch: Partial<Task>, { same = false } = {}) => {
      const cur = readTask(root, ID), text = serializeTask({ ...cur, ...patch, version: String(Number(cur.version) + (same ? 0 : 1)) });
      if (boardBackend() === 'sqlite') { commitFiles(root, [{ rel: cur.file, content: text }], 'by hand'); return; }
      fs.writeFileSync(path.join(root, cur.file), text); git(root, 'commit', '-qm', 'by hand', '--', cur.file);
    },
    link: (pr: string, more: Record<string, string> = {}) => updateTask(root, ID, { pr, pr_summary: pr && 'A PR', ...more }, AGENT, { now: now(), context: CTX }),
    review: (pass = 1, more: Record<string, unknown> = {}) => appendReviewRun(root, ID, { pass, head: A, base: 'main', merge_base: '', tier: 'normal', verdict: 'open', open: 1, noted: 0, ...more }, 'codex@laptop', now()),
    evidence: (sha = A) => writeEvidence(root, ID, { ci_sha: sha, checks: [{ name: 'unit', status: 'fail' }] }, AGENT, { now: now() }),
    read: () => {
      const t = readTask(root, ID), f = readCardFacts(root, ID);
      const base = { ...f, task: t, anchor: readAnchor(root, t), activity: readActivity(root, ID), decisions: { state: 'verified' as const, entries: [] } };
      const d = buildHandoffDelta({ ...base, messages: [], ask: null, items: [], lastOutcome: null, card: () => null, team: DEFAULT_TEAM });
      return { blockers: d.blockers.map((b) => b.kind), next: d.next_responsible.code, summary: buildWorkSummary(base), last: d.last_agent, own: d.last_agent_changes, since: d.changes_since_last_agent };
    },
  };
}
export type Board = ReturnType<typeof board>;

/** The places a card's past can be: git, the store before its export, the store around one. */
export type Scenario = (b: Board, exportNow: () => void) => void;
export const STORES: [string, (run: Scenario, step?: number) => void][] = [
  ['git', (run, step) => { const b = board({}, step); try { run(b, () => {}); } finally { b.cleanup(); } }],
  ['sqlite, not exported', (run, step) => inStore((b) => run(b, () => {}), step)],
  ['sqlite, partly exported', (run, step) => inStore(run, step)],
];
/** The board's history as one commit: what came before it is gone. */
export const squash = (root: string) => git(root, 'reset', '-q', git(root, 'commit-tree', git(root, 'rev-parse', 'HEAD^{tree}'), '-m', 'squashed'));
/** before: what git holds when the store imports it. */
export function inStore(run: Scenario, step?: number, before: (b: Board) => void = () => {}): void {
  const b = board({}, step), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-pr-')), cfg = path.join(dir, 'config.json');
  const store = { mode: 'sqlite' as const, sqlite_path: path.join(dir, 'board.db') };
  fs.writeFileSync(cfg, JSON.stringify({ store }));
  const cli = (cmd: string) => {
    const r = spawnSync(process.execPath, [CLI, cmd, '--root', b.root], { encoding: 'utf8', env: { ...process.env, DASKS_CONFIG: cfg }, ...BOUND });
    assert.equal(r.status, 0, `board-store ${cmd}: ${r.error?.message ?? ''}\n${r.stdout}${r.stderr}`);
  };
  try {
    before(b); cli('import'); useBoardStore(b.root, { store });
    run(b, () => cli('export'));
  } finally { closeSqliteBoard(); setBoardBackend('git'); b.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
}
