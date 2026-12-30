// Which PR a review or an evidence bundle belongs to (src/lib/pr-links.ts, src/lib/pr-history.ts), through the board's own
// writers and readers: cards whose past was written by a board that kept no PR with its records (its commits are replayed
// here in that format, into git and into the SQLite store), the PR log kept since, and one PR under several addresses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { task, tempRepo } from './helpers.ts';
import { readFileSync, setBoardBackend } from '../src/lib/board-files.ts';
import { closeSqliteBoard } from '../src/lib/board-sqlite.ts';
import { useBoardStore } from '../src/lib/board-store-open.ts';
import { buildHandoffDelta, buildWorkSummary, readAnchor, readCardFacts } from '../src/lib/card-handoff.ts';
import { activityContent, activityRelPath, MAX_ACTIVITY, readActivity } from '../src/lib/collab.ts';
import { readEvidence, writeEvidence } from '../src/lib/evidence.ts';
import { cardPr, samePr } from '../src/lib/pr-status.ts';
import { appendReviewRun, readReviewRuns } from '../src/lib/review-runs.ts';
import { type Task } from '../src/lib/schema.ts';
import { DEFAULT_TEAM } from '../src/lib/team.ts';
import { commitFiles, createTask, isoLocal, readTask, serializeTask, updateTask } from '../src/lib/write.ts';

const ID = 'beta.t-old', AGENT = 'claude-code@laptop';
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const PR = (n: number) => `https://github.com/acme/app/pull/${n}`;
const CTX = { what: 'a', why: 'b', do: 'c', rec: 'd', after: 'e' };
const BODY = '\n## Context\nWhat: a\nWhy: b\nDo: c\nRecommend: d\nAfter: e\n';
const BOTH = ['review_open', 'evidence_failed'];
const CLI = path.resolve(import.meta.dirname, '../bin/board-store.ts');
const git = (root: string, ...a: string[]) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: 'pipe' }).trim();

/** One card on a real board. `old.*` commits what a board from before PR links were kept wrote; the rest is today's code.
 *  step: the milliseconds between two writes. */
function board(first: Partial<Task> = {}, step = 60_000) {
  const { root, cleanup } = tempRepo([task({ id: ID, status: 'doing', version: '1', ...first })]);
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
    link: (pr: string, more: Record<string, string> = {}) => updateTask(root, ID, { pr, pr_summary: pr && 'A PR', ...more }, AGENT, { now: now(), context: CTX }),
    review: (pass = 1, more: Record<string, unknown> = {}) => appendReviewRun(root, ID, { pass, head: A, base: 'main', merge_base: '', tier: 'normal', verdict: 'open', open: 1, noted: 0, ...more }, 'codex@laptop', now()),
    evidence: (sha = A) => writeEvidence(root, ID, { ci_sha: sha, checks: [{ name: 'unit', status: 'fail' }] }, AGENT, { now: now() }),
    read: () => {
      const t = readTask(root, ID), f = readCardFacts(root, ID);
      const base = { task: t, anchor: readAnchor(root, t), activity: readActivity(root, ID), evidence: f.evidence, reviewRuns: f.reviewRuns, pr_head: f.pr_head, unsure: f.unsure, decisions: { state: 'verified' as const, entries: [] } };
      const d = buildHandoffDelta({ ...base, messages: [], ask: null, items: [], lastOutcome: null, card: () => null, team: DEFAULT_TEAM });
      return { blockers: d.blockers.map((b) => b.kind), next: d.next_responsible.code, summary: buildWorkSummary(base), last: d.last_agent, own: d.last_agent_changes, since: d.changes_since_last_agent };
    },
  };
}
type Board = ReturnType<typeof board>;

/** The places a card's past can be: git, the store before its export, the store around one. */
type Scenario = (b: Board, exportNow: () => void) => void;
const STORES: [string, (run: Scenario, step?: number) => void][] = [
  ['git', (run, step) => { const b = board({}, step); try { run(b, () => {}); } finally { b.cleanup(); } }],
  ['sqlite, not exported', (run, step) => inStore((b) => run(b, () => {}), step)],
  ['sqlite, partly exported', (run, step) => inStore(run, step)],
];
/** The board's history as one commit: what came before it is gone. */
const squash = (root: string) => git(root, 'reset', '-q', git(root, 'commit-tree', git(root, 'rev-parse', 'HEAD^{tree}'), '-m', 'squashed'));
/** before: what git holds when the store imports it. */
function inStore(run: Scenario, step?: number, before: (b: Board) => void = () => {}): void {
  const b = board({}, step), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-pr-')), cfg = path.join(dir, 'config.json');
  const store = { mode: 'sqlite' as const, sqlite_path: path.join(dir, 'board.db') };
  fs.writeFileSync(cfg, JSON.stringify({ store }));
  const cli = (cmd: string) => {
    const r = spawnSync(process.execPath, [CLI, cmd, '--root', b.root], { encoding: 'utf8', env: { ...process.env, DASKS_CONFIG: cfg } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  };
  try {
    before(b); cli('import'); useBoardStore(b.root, { store });
    run(b, () => cli('export'));
  } finally { closeSqliteBoard(); setBoardBackend('git'); b.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
}

for (const [name, on] of STORES) {
  test(`${name}: a card finished without a PR, then reviewed and tested, keeps both when its first PR is linked`, () => on((b, exportNow) => {
    b.old.finish(); b.old.review(); b.old.evidence(); exportNow();
    b.link(PR(1), { summary: 'Opened the PR.' });
    const x = b.read();
    assert.deepEqual([x.blockers, x.next, x.summary.coverage.review.status], [BOTH, 'fix_findings', 'current']);
  }));

  test(`${name}: a card whose two finishes replaced its PR leaves the old PR's review and evidence behind`, () => on((b, exportNow) => {
    b.old.finish(PR(1)); b.old.review(); b.old.evidence(); exportNow(); b.old.finish(PR(2));
    const x = b.read();
    assert.deepEqual([x.blockers, x.next], [[], 'review']);
    b.link(PR(2), { summary: 'On the second PR.' });
    const s = b.read().summary;
    assert.deepEqual([s.coverage.review.status, s.coverage.commit.status, s.stale_reasons.map((r) => r.code)], ['stale', 'absent', ['review_pr']]);
    b.link(PR(1)); assert.deepEqual(b.read().blockers, BOTH, 'back on the PR they were made on');
  }));

  test(`${name}: writes of one second are told apart by the order they were stored in`, () => {
    on((b, exportNow) => {
      b.old.finish(PR(1)); b.old.review(); exportNow(); b.old.finish(PR(2)); b.old.review(2);
      assert.deepEqual(b.read().blockers, ['review_open'], 'the second review is of the second PR');
      b.link(PR(3)); assert.deepEqual(b.read().blockers, []);
      b.link(PR(1)); assert.equal(b.read().summary.coverage.review.current!.pass, 1);
    }, 0);
    on((b, exportNow) => {
      b.old.finish(PR(1)); b.old.review(); b.old.evidence(); exportNow(); b.old.finish(PR(2));
      assert.deepEqual(b.read().blockers, []);
    }, 0);
  });

  test(`${name}: a review stored before the PR was replaced is told before it, also within one second`, () => {
    for (const step of [0, 60_000]) on((b, exportNow) => {
      b.old.finish(PR(1)); b.old.review(); b.old.evidence(); exportNow(); b.old.finish(PR(2));
      const x = b.read(), review = x.summary.coverage.review;
      assert.deepEqual([x.last!.actor, x.last!.action, x.own.map((c) => c.action), x.since], [AGENT, 'finish', ['evidence', 'finish'], []], `step ${step}`);
      assert.deepEqual([x.summary.state, review.status, review.covered, review.current!.pass], ['missing', 'stale', null, 1], 'no summary, and the review is of another PR');
    }, step);
    // nothing replaced: a review of the same second stays the last turn, and names no version it does not have
    on((b, exportNow) => {
      b.old.finish(PR(1)); b.old.review(); exportNow();
      const x = b.read();
      assert.deepEqual([x.last!.actor, x.last!.action, x.own.map((c) => c.version)], ['codex@laptop', 'review', [undefined]]);
      assert.equal(x.summary.coverage.review.status, 'unlinked');
      b.link(PR(2)); assert.deepEqual([b.read().last!.actor, b.read().own.map((c) => c.action)], [AGENT, ['edit']], 'replaced since, by a write the log of links holds');
    }, 0);
  });

  test(`${name}: within one second the card version tells whether the checks or the PR's head came last`, () => {
    const files = { touches_actual: 'new.ts', touches_sha: B };
    const told = (b: Board) => { const s = b.read().summary; return [s.coverage.commit.current, s.coverage.commit.status, s.coverage.review.status, b.read().blockers]; };
    for (const reviewed of [true, false]) {
      const clean = (b: Board) => { if (reviewed) b.review(1, { head: B, verdict: 'clean', open: 0 }); };
      on((b) => { // red checks of A, then the PR moves to B
        b.created(); b.finish(PR(1)); b.evidence(); updateTask(b.root, ID, files, AGENT, { now: b.now() }); clean(b); b.link(PR(1), { summary: 'At B.' });
        assert.deepEqual(told(b), [{ sha: B, source: 'touches_sha' }, 'current', reviewed ? 'current' : 'absent', ['evidence_failed']], `checks first, reviewed: ${reviewed}`);
      }, 0);
      on((b) => { // the PR is at B, then checks of A come in
        b.created(); b.finish(PR(1)); updateTask(b.root, ID, files, AGENT, { now: b.now() }); clean(b); b.evidence(); b.link(PR(1), { summary: 'Checked A.' });
        assert.deepEqual(told(b), [{ sha: A, source: 'evidence' }, 'current', reviewed ? 'stale' : 'absent', ['evidence_failed']], `checks last, reviewed: ${reviewed}`);
      }, 0);
    }
  });

  test(`${name}: a write that moves the PR's head says so whatever its note or action`, () => {
    const files = { touches_actual: 'new.ts', touches_sha: B };
    for (const action of ['edit', 'finish'] as const) for (const last of ['head', 'checks'] as const) on((b) => {
      b.created(); b.link(PR(1), { touches_actual: 'a.ts', touches_sha: A });
      const move = () => updateTask(b.root, ID, action === 'finish' ? { ...files, status: 'review', result: 'see logs/run.log' } : files, AGENT, { now: b.now(), context: CTX, action, appendNote: 'B is ready.' });
      if (last === 'head') { b.evidence(); move(); } else { move(); b.evidence(); }
      const moved = readActivity(b.root, ID).at(-1)!;
      assert.deepEqual([moved.note, moved.touches_sha], ['B is ready.', B]);
      b.review(1, { head: B, verdict: 'clean', open: 0 }); b.link(PR(1), { summary: 'Done.' });
      const { commit, review } = b.read().summary.coverage;
      assert.deepEqual([commit.current!.sha, review.status], last === 'head' ? [B, 'current'] : [A, 'stale'], `${action}, ${last} last`);
      assert.ok(b.read().blockers.includes('evidence_failed'));
    }, 0);
  });

  test(`${name}: a commit the PR left stays left across newer checks and every rewrite of the summary`, () => {
    const C = 'c'.repeat(40), clean = { verdict: 'clean', open: 0 };
    const head = (b: Board) => b.read().summary.coverage.commit.current!.sha;
    for (const summed of [true, false]) for (const named of [true, false]) for (const last of [A, C]) on((b) => {
      b.finish(PR(1)); b.evidence(A);
      if (summed) b.link(PR(1), { summary: 'A checked.' });
      if (named) updateTask(b.root, ID, { touches_actual: 'b.ts', touches_sha: B }, AGENT, { now: b.now() });
      b.evidence(B); b.review(1, { head: B, ...clean }); b.review(2, { head: last, ...clean });
      const want = last === A ? B : C, name = `summary ${summed}, named ${named}, then ${last[0]}`;
      assert.equal(head(b), want, name);
      for (const summary of ['Once.', 'Twice.', 'Again.']) {
        b.link(PR(1), { summary });
        const { commit, review } = b.read().summary.coverage;
        assert.deepEqual([commit.covered!.sha, commit.current!.sha, review.status], [want, want, last === A ? 'stale' : 'current'], `${name}, ${summary}`);
      }
    });
  });

  test(`${name}: a review moves the PR on only when it came after both the file list and the checks of the same commit`, () => {
    const C = 'c'.repeat(40), clean = { verdict: 'clean', open: 0 };
    const told = (b: Board) => { const { commit, review } = b.read().summary.coverage; return [commit.current!.sha.slice(0, 7), commit.status, review.status]; };
    const at = { b: B.slice(0, 7), c: C.slice(0, 7) };
    for (const step of [0, 60_000]) for (const listed of [true, false]) on((b) => {
      const sha = step ? B.slice(0, 8) : B; // checks may carry a short sha
      b.created(); b.finish(PR(1)); b.evidence(sha);
      if (listed) updateTask(b.root, ID, { touches_actual: 'b.ts', touches_sha: B }, AGENT, { now: b.now() });
      const next = (n: string) => updateTask(b.root, ID, {}, AGENT, { now: b.now(), appendNote: n }); // a version between two records orders them within one second
      next('built'); b.review(1, { head: B, ...clean }); b.review(2, { head: C, ...clean });
      b.link(PR(1), { summary: 'At C.' });
      assert.deepEqual(told(b), [at.c, 'current', 'current'], `step ${step}, listed ${listed}: the review came last`);
      b.evidence(sha);
      assert.deepEqual(told(b), [at.b, 'stale', 'stale'], `step ${step}, listed ${listed}: B was checked again`);
      b.link(PR(1), { summary: 'Back at B.' });
      assert.deepEqual(told(b), [at.b, 'current', 'stale'], `step ${step}, listed ${listed}: rewritten`);
    }, step);
  });

  test(`${name}: the PR's own log orders its commits across alive beats and a log that forgot`, () => {
    const C = 'c'.repeat(40), clean = { verdict: 'clean', open: 0 };
    const beat = (b: Board) => updateTask(b.root, ID, {}, AGENT, { now: b.now(), beat: true }); // a version without a row
    const list = (b: Board) => updateTask(b.root, ID, { touches_actual: 'b.ts', touches_sha: B }, AGENT, { now: b.now(), appendNote: 'B is ready.' });
    const forget = (b: Board) => commitFiles(b.root, [{ rel: activityRelPath(ID), content: Array(MAX_ACTIVITY).fill(JSON.stringify({ at: isoLocal(b.now()), actor: AGENT, action: 'now', note: 'x' }) + '\n').join('') }], `${AGENT}: ${ID} now`);
    const cases: [string, boolean, string, string, string][] = [
      ['A checked, B listed, A read late', true, A, B, 'stale'], ['A checked, B listed, C read', true, C, C, 'current'], ['B listed, A checked, B read', false, B, A, 'stale'],
    ];
    for (const lost of [false, true]) for (const [what, listedLast, last, want, status] of cases) on((b) => {
      b.finish(PR(1)); updateTask(b.root, ID, {}, 'user', { now: b.now(), claim: { op: 'claim', who: AGENT, force: true }, reopen: true });
      if (listedLast) { beat(b); b.evidence(A); beat(b); list(b); } else { beat(b); list(b); beat(b); b.evidence(A); }
      beat(b); b.review(1, { head: B, ...clean }); if (last !== B) b.review(2, { head: last, ...clean });
      if (lost) forget(b);
      for (const summary of ['Once.', 'Twice.']) {
        b.link(PR(1), { summary });
        const { commit, review } = b.read().summary.coverage;
        assert.deepEqual([commit.current!.sha[0], commit.covered!.sha[0], review.status], [want[0], want[0], status], `${what}, forgot ${lost}, ${summary}`);
      }
    }, 0);
  });

  test(`${name}: going back to a PR goes back to its latest commit, not to an old review or check`, () => {
    for (const via of ['', PR(2)]) for (const had of ['review', 'checks', 'both']) on((b) => {
      b.finish(PR(1)); updateTask(b.root, ID, { touches_actual: 'a.ts', touches_sha: A }, AGENT, { now: b.now() });
      if (had !== 'checks') b.review(1, { verdict: 'clean', open: 0 });
      if (had !== 'review') b.evidence(A);
      updateTask(b.root, ID, { touches_actual: 'b.ts', touches_sha: B, summary: 'At B.' }, AGENT, { now: b.now() });
      const at = b.read().summary.coverage.commit;
      assert.deepEqual([at.covered!.sha, at.status], [B, 'current'], 'a summary covers the commit its own write names');
      b.link(via); b.link(PR(1), { summary: 'Back.' });
      const { commit, review } = b.read().summary.coverage, name = `${via || 'unlinked'}, ${had}`;
      assert.deepEqual([commit.current, commit.status, review.status], [{ sha: B, source: 'touches_sha' }, 'current', had === 'checks' ? 'absent' : 'stale'], name);
      assert.deepEqual(b.read().blockers, had === 'review' ? [] : ['evidence_failed'], name);
    });
  });

  test(`${name}: each PR keeps its own latest commit through switches, whatever records are left`, () => {
    const C = 'c'.repeat(40), clean = { verdict: 'clean', open: 0 };
    const list = (b: Board, sha: string, more: Record<string, string> = {}) => updateTask(b.root, ID, { touches_actual: `${sha[0]}.ts`, touches_sha: sha, ...more }, AGENT, { now: b.now() });
    const at = (b: Board) => b.read().summary.coverage.commit.current?.sha[0];
    const sums = (b: Board, want: string | undefined, review: string, what: string) => {
      for (const summary of ['Once.', 'Twice.']) {
        b.link(readTask(b.root, ID).pr!, { summary });
        const { commit, review: r } = b.read().summary.coverage;
        assert.deepEqual([commit.current?.sha[0], commit.covered?.sha[0], r.status], [want, want, review], `${what}, ${summary}`);
      }
    };
    for (const reviewed of [false, true]) on((b) => {
      b.finish(PR(1)); list(b, A); if (reviewed) b.review(1, clean); list(b, B);
      b.link(PR(2)); assert.equal(at(b), undefined, 'a PR nothing is known of');
      const old = reviewed ? 'stale' : 'absent';
      b.link(PR(1)); assert.deepEqual([at(b), readTask(b.root, ID).touches_sha], ['b', undefined], 'its latest commit, not its file list'); sums(b, 'b', old, 'back without a commit');
      b.link(PR(2), { touches_actual: 'b.ts', touches_sha: B }); sums(b, 'b', old, 'the same commit on another PR');
      b.link(PR(1), { touches_actual: 'c.ts', touches_sha: C }); sums(b, 'c', old, 'back with a new commit');
      b.link(PR(2)); sums(b, 'b', old, 'the second PR again'); b.link(''); b.link(PR(1)); sums(b, 'c', old, 'unlinked in between');
    });
    // a card from before the log: what it stood on when it left the PR is taken in by the switch itself
    on((b) => {
      b.old.finish(PR(1)); b.old.edit({ touches_actual: 'a.ts', touches_sha: A }); b.old.evidence();
      b.link(PR(2)); assert.equal(at(b), undefined); b.evidence(B); b.link(PR(1)); sums(b, 'a', 'absent', 'an old card back');
    });
    // the commit both PRs name, given with the switch and the summary in one write
    on((b) => {
      b.finish(PR(1)); list(b, A); b.review(1, clean); b.link(PR(2), { touches_actual: 'b.ts', touches_sha: B });
      b.link(PR(1), { touches_actual: 'b.ts', touches_sha: B, summary: 'Now at B.' });
      const { commit, review } = b.read().summary.coverage;
      assert.deepEqual([commit.current!.sha, commit.covered!.sha, review.status], [B, B, 'stale']);
    });
    // the file list says B again after checks of another commit, with nothing else to write; saying it once more writes nothing
    on((b) => {
      b.finish(PR(1)); list(b, B); b.evidence(A); assert.equal(at(b), 'a');
      const said = list(b, B); assert.equal(at(b), 'b'); assert.equal(readActivity(b.root, ID).at(-1)!.touches_sha, B);
      assert.equal(list(b, B).version, said.version);
    });
    // checks that came after the last review, replaced by another PR's: their order is still known
    on((b) => {
      b.finish(PR(1)); list(b, B); b.review(1, { head: B, ...clean }); b.review(2, { head: C, ...clean }); assert.equal(at(b), 'c');
      b.evidence(B); assert.equal(at(b), 'b');
      b.link(PR(2)); b.evidence(A); b.link(PR(1)); sums(b, 'b', 'stale', 'checks replaced since');
    });
  });

  test(`${name}: the file list alone, sent again after a review of a newer commit, takes the PR back to its head once`, () => on((b) => {
    const C = 'c'.repeat(40), clean = { verdict: 'clean', open: 0 };
    const list = (sha: string) => updateTask(b.root, ID, { touches_actual: `${sha[0]}.ts`, touches_sha: sha }, AGENT, { now: b.now() });
    const log = () => readFileSync(path.join(b.root, 'data/pr-links/beta/t-old.json'), 'utf8');
    const told = () => { const { commit, review } = b.read().summary.coverage; return [commit.current!.sha[0], review.status]; };
    b.finish(PR(1)); list(A); list(B); b.review(1, { head: B, ...clean }); b.review(2, { head: C, ...clean });
    const before = b.link(PR(1), { summary: 'At C.' });
    assert.deepEqual(told(), ['c', 'current']);
    const again = list(B);
    assert.deepEqual([Number(again.version), again.updated, told()], [Number(before.version) + 1, before.updated, ['b', 'stale']]);
    const kept = [log(), readActivity(b.root, ID).length];
    assert.deepEqual([list(B).version, log(), readActivity(b.root, ID).length], [again.version, ...kept], 'the same once more writes nothing');
    for (const summary of ['Once.', 'Twice.']) { b.link(PR(1), { summary }); assert.deepEqual(told(), ['b', 'stale'], summary); }
  }));

  test(`${name}: a card from before the log comes back to a PR at the commit it showed when it left`, () => {
    const C = 'c'.repeat(40), listed = { touches_actual: 'b.ts', touches_sha: B };
    const seen = (n: number, head: string) => (b: Board) => b.old.review(n, { head, verdict: 'clean', open: 0, card_version: Number(readTask(b.root, ID).version), activity_count: readActivity(b.root, ID).length });
    const checked = (b: Board) => b.old.evidence(), list = (b: Board) => b.old.edit(listed);
    // [what the old board stored, what a read shows, milliseconds between writes]
    const cases: [string, ((b: Board) => void)[], string, string, number][] = [
      ['A checked, B listed, A read', [checked, list, seen(1, A)], 'b', 'stale', 60_000],
      ['B listed, A checked, B read', [list, checked, seen(1, B)], 'a', 'stale', 60_000],
      ['A checked, B listed, B and then C read', [checked, list, seen(1, B), seen(2, C)], 'c', 'current', 60_000],
      ['only B listed, B and then C read', [list, seen(1, B), seen(2, C)], 'c', 'current', 60_000],
      ['A checked and B listed in one second, A read', [checked, list, seen(1, A)], 'b', 'stale', 0],
    ];
    for (const [what, past, want, review, step] of cases) for (const replaced of [false, true]) {
      on((b) => {
        b.old.finish(PR(1)); for (const write of past) write(b);
        const told = () => { const { commit, review: r } = b.read().summary.coverage; return [commit.current?.sha[0] ?? '', r.status]; };
        b.old.edit({ summary: 'Before the upgrade.' }); assert.equal(told()[0], want, `${what}: before`);
        b.link(PR(2)); if (replaced) b.evidence(A);
        b.link(PR(1), { summary: 'Back.' });
        assert.deepEqual(told(), [want, review], `${what}, checks replaced ${replaced}`);
        b.link(PR(1), { summary: 'Still back.' }); assert.deepEqual(told(), [want, review], `${what}: again`);
        b.evidence(B); assert.equal(told()[0], 'b', `${what}: new checks still count`);
      }, step);
    }
  });

  test(`${name}: an old file list whose write said something else is placed by the stored versions`, () => {
    const D = 'd'.repeat(40), files = (sha: string) => ({ touches_actual: `${sha[0]}.ts`, touches_sha: sha });
    const list = (b: Board) => b.old.edit(files(B), 'Ready.');
    const mixed = (b: Board) => b.old.edit({ ...files(B), priority: 'p1' }, 'Ready, and more urgent.');
    const read = (n: number, head: string) => (b: Board) => b.old.review(n, { head, verdict: 'clean', open: 0, card_version: Number(readTask(b.root, ID).version), activity_count: readActivity(b.root, ID).length });
    const checked = (b: Board) => b.old.evidence(), listedD = (b: Board) => b.old.edit(files(D));
    const cases: [string, ((b: Board) => void)[], string][] = [
      ['A checked, B listed, A read', [checked, list, read(1, A)], 'b'], ['B listed, A checked, B read', [list, checked, read(1, B)], 'a'],
      ['D listed, A checked, B listed among more, A read', [listedD, checked, mixed, read(1, A)], 'b'], ['D listed, B listed, A checked, B read', [listedD, list, checked, read(1, B)], 'a'],
      ['D listed, B and A read, B listed', [listedD, read(1, B), read(2, A), list], 'b'],
    ];
    for (const step of [0, 60_000]) for (const [what, past, want] of cases) on((b, exportNow) => {
      b.old.finish(PR(1)); past.forEach((write, k) => { write(b); if (k === 1) exportNow(); });
      const told = () => { const { commit, review } = b.read().summary.coverage; return [commit.current?.sha[0], review.status]; };
      assert.equal(told()[0], want, `${what}, step ${step}: before`);
      b.link(PR(2)); b.evidence(A); b.link(PR(1), { summary: 'Back.' });
      assert.deepEqual(told(), [want, 'stale'], `${what}, step ${step}: back`);
    }, step);
  });

  test(`${name}: PRs an old board had already left come back at their own latest commit`, () => {
    const C = 'c'.repeat(40), D = 'd'.repeat(40);
    const files = (sha: string) => ({ touches_actual: `${sha[0]}.ts`, touches_sha: sha }), none = { touches_actual: '', touches_sha: '' };
    const read = (b: Board, n: number, head: string) => b.old.review(n, { head, verdict: 'clean', open: 0, card_version: Number(readTask(b.root, ID).version), activity_count: readActivity(b.root, ID).length });
    const told = (b: Board) => { const { commit, review } = b.read().summary.coverage; return [commit.current?.sha[0], review.status]; };
    for (const last of ['file list', 'checks']) for (const via of ['', PR(2)]) for (const upgrade of ['before the other checks', 'after them', 'after going back']) on((b, exportNow) => {
      const what = `${last} last, left for ${via || 'none'}, upgraded ${upgrade}`, want = last === 'checks' ? 'a' : 'b';
      b.old.finish(PR(1));
      if (last === 'checks') { b.old.edit(files(B), 'Ready.'); b.old.evidence(); } else { b.old.evidence(); b.old.edit(files(B), 'Ready.'); }
      read(b, 1, last === 'checks' ? B : A); exportNow();
      b.old.edit({ pr: via, ...none });
      if (upgrade === 'before the other checks') b.evidence(C); else b.old.evidence(C);
      if (upgrade === 'after going back') b.old.edit({ pr: PR(1), ...none });
      else { assert.notEqual(told(b)[1], 'current', `${what}: away`); b.link(PR(1)); }
      b.link(PR(1), { summary: 'Back.' });
      // checks made without a PR go with the next one linked: they are its latest
      assert.deepEqual(told(b), [via ? want : 'c', 'stale'], what);
      b.link(PR(2)); b.link(PR(1), { summary: 'And again.' });
      assert.deepEqual(told(b), [via ? want : 'c', 'stale'], `${what}: again`);
      assert.deepEqual(readCardFacts(b.root, ID).evidence!.ci_sha, C, 'the checks replaced since stay replaced');
    }, 0);
    // a commit the PR had left before the upgrade is known too, on it and after coming back
    for (const head of [D, C]) on((b) => {
      b.old.finish(PR(1)); b.old.edit(files(D)); b.old.evidence(); b.old.edit(files(B), 'Ready.'); read(b, 1, B);
      b.review(2, { head, verdict: 'clean', open: 0 });
      const want = head === C ? ['c', 'current'] : ['b', 'stale'];
      assert.deepEqual(told(b)[0], want[0]); b.link(PR(2)); b.link(PR(1), { summary: 'Back.' });
      assert.deepEqual(told(b), want, `then ${head[0]} read`);
    });
  });

  test(`${name}: finishing twice on one PR, by any of its addresses, replaces nothing`, () => on((b, exportNow) => {
    b.old.finish(PR(1)); b.old.review(); b.old.evidence(); b.old.finish(PR(1)); exportNow();
    b.old.finish('https://github.com/Acme/App/pull/1/files');
    assert.deepEqual(b.read().blockers, BOTH);
  }));

  test(`${name}: work from before the first PR went with that PR when it was replaced before the upgrade`, () => on((b, exportNow) => {
    b.old.review(); b.old.evidence(); b.old.finish(PR(1)); exportNow(); b.old.finish(PR(2));
    assert.deepEqual(b.read().blockers, []);
    b.link(''); assert.deepEqual(b.read().blockers, []);
    b.link(PR(1)); assert.deepEqual(b.read().blockers, BOTH);
  }));
}

test('a card that came with a PR, and an old link that was removed, are read from the commits', () => {
  const b = board({ pr: PR(1), pr_summary: 'A PR' });
  try {
    b.old.finish(PR(1)); b.old.review(); b.old.evidence(); assert.deepEqual(b.read().blockers, BOTH);
    b.old.edit({ pr: '', pr_summary: '' }); b.link(PR(2)); assert.deepEqual(b.read().blockers, []);
  } finally { b.cleanup(); }
});

test('a review stamped "no PR yet" by the kit that counted swaps comes back with its PR', () => {
  const b = board();
  try {
    b.old.review(1, { card_pr: '', pr_replaced: 0, card_version: 1, activity_count: 0 });
    b.old.finish(PR(1)); b.old.edit({ pr: '', pr_summary: '', pr_replaced: '1' });
    assert.deepEqual(b.read().blockers, []);
    b.link(PR(1)); assert.deepEqual(b.read().blockers, ['review_open']);
    b.link(PR(2)); assert.deepEqual(b.read().blockers, []);
  } finally { b.cleanup(); }
});

test('an old file list with a note, or of the second of its checks, and no whole history proves no order: an old review is never taken for current', () => {
  const D = 'd'.repeat(40);
  for (const said of ['Ready.', undefined]) for (const earlier of [false, true]) for (const lose of ['squashed', 'unreadable'] as const) {
    const b = board({}, said ? 60_000 : 0);
    try {
      b.old.finish(PR(1)); if (earlier) b.old.edit({ touches_actual: 'd.ts', touches_sha: D });
      b.old.evidence(); b.old.edit({ touches_actual: 'b.ts', touches_sha: B }, said);
      b.old.review(1, { head: A, verdict: 'clean', open: 0, card_pr: PR(1), card_version: Number(readTask(b.root, ID).version), activity_count: readActivity(b.root, ID).length });
      const ev = path.join(b.root, 'data/evidence/beta/t-old.json');
      fs.writeFileSync(ev, JSON.stringify({ ...JSON.parse(fs.readFileSync(ev, 'utf8')), card_pr: PR(1) })); git(b.root, 'commit', '-qam', 'stamped');
      if (lose === 'squashed') squash(b.root); else fs.renameSync(path.join(b.root, '.git'), path.join(b.root, 'not-git'));
      const told = () => { const { commit, review } = b.read().summary.coverage; return [commit.current?.sha[0], review.status]; };
      assert.notEqual(told()[1], 'current', `${lose}, note ${said}, listed before ${earlier}`);
      assert.notEqual(told()[0], 'a', `${lose}, note ${said}, listed before ${earlier}`);
      if (lose === 'unreadable') continue;
      b.link(PR(2)); b.evidence(A); b.link(PR(1), { summary: 'Back.' });
      assert.deepEqual(told(), [undefined, 'unlinked'], `${lose}, note ${said}, listed before ${earlier}: back`);
    } finally { b.cleanup(); }
  }
});

test('without proof the blockers stay: a past that is cut off or unreadable', () => {
  // the history was squashed: what the card linked before its first commit is unknown
  const cut = board();
  try {
    cut.old.review(); cut.old.evidence(); cut.old.finish(PR(1)); cut.old.finish(PR(2));
    squash(cut.root);
    assert.deepEqual(cut.read().blockers, BOTH);
  } finally { cut.cleanup(); }
  const gone = board();
  try {
    gone.old.finish(PR(1)); gone.old.review(); gone.old.evidence(); gone.old.finish(PR(2));
    fs.renameSync(path.join(gone.root, '.git'), path.join(gone.root, 'not-git'));
    assert.deepEqual(gone.read().blockers, BOTH);
  } finally { gone.cleanup(); }
});

test('an old card is looked up in git once, however often it is read, and a card of today never', () => {
  const today = board(), C = 'c'.repeat(40);
  const lookups = (b: Board, write: () => void) => {
    const trace = path.join(b.root, 'trace.log'); process.env.GIT_TRACE = trace;
    try { write(); if (b !== today) for (let i = 0; i < 3; i++) b.read(); return (fs.readFileSync(trace, { encoding: 'utf8', flag: 'a+' }).match(/built-in: git log/g) ?? []).length; } finally { delete process.env.GIT_TRACE; }
  };
  try {
    assert.equal(lookups(today, () => {
      const id = createTask(today.root, { goal: 'beta', title: 'Today' }, 'user', today.now()).id, opts = () => ({ now: today.now(), context: CTX });
      const facts = () => readCardFacts(today.root, id);
      writeEvidence(today.root, id, { ci_sha: C }, AGENT, { now: today.now() }); facts(); // before any PR
      for (const pr of [PR(1), PR(2), PR(1)]) { updateTask(today.root, id, { pr, pr_summary: 'A PR' }, AGENT, opts()); facts(); }
      updateTask(today.root, id, { touches_actual: 'b.ts', touches_sha: B }, AGENT, { ...opts(), appendNote: 'Ready.' });
      updateTask(today.root, id, { summary: 'Done.' }, AGENT, opts()); assert.equal(facts().pr_head!.sha, B);
    }), 0);
  } finally { today.cleanup(); }
  const noted = board();
  try {
    noted.old.finish(PR(1)); noted.old.evidence(); noted.old.edit({ touches_actual: 'b.ts', touches_sha: B }, 'Ready.'); noted.old.review();
    assert.equal(lookups(noted, () => {}), 1);
  } finally { noted.cleanup(); }
  const b = board(), trace = path.join(b.root, 'trace.log');
  try {
    b.old.finish(PR(1)); b.old.review(); b.old.evidence(); b.old.finish(PR(2));
    process.env.GIT_TRACE = trace;
    for (let i = 0; i < 5; i++) assert.deepEqual(b.read().blockers, []);
    assert.equal((fs.readFileSync(trace, 'utf8').match(/built-in: git log/g) ?? []).length, 1);
  } finally { delete process.env.GIT_TRACE; b.cleanup(); }
});

test('work from before the first link stays with that PR through unlinking and relinking, also when the log forgot', () => {
  for (const forget of [false, true]) {
    const b = board();
    // a full log of later rows, as MAX_ACTIVITY now lines leave it
    const steps = Array.from({ length: MAX_ACTIVITY }, (_, i) => JSON.stringify({ at: '2026-12-01T12:00:00Z', actor: AGENT, action: 'now', note: `step ${i}` }) + '\n').join('');
    const spin = () => { if (forget) commitFiles(b.root, [{ rel: activityRelPath(ID), content: steps }], `${AGENT}: ${ID} now`); };
    try {
      b.review(); b.evidence(); b.finish(PR(1)); spin(); assert.deepEqual(b.read().blockers, BOTH, 'first link');
      b.link(''); assert.deepEqual(b.read().blockers, [], 'unlinked');
      b.link(PR(1)); spin(); assert.deepEqual(b.read().blockers, BOTH, 'the same PR again');
      b.link(PR(2)); assert.deepEqual(b.read().blockers, [], 'another PR');
      b.link(''); b.link(PR(2)); assert.deepEqual(b.read().blockers, []);
      b.link(`${PR(1)}/files`); assert.deepEqual(b.read().blockers, BOTH, 'back on the first');
    } finally { b.cleanup(); }
  }
});

test('back on a PR, its own open review counts, not the clean one of the PR in between', () => {
  const b = board();
  try {
    b.review(); b.finish(PR(1)); b.link(PR(2)); b.review(2, { head: B, verdict: 'clean', open: 0 });
    b.link(PR(2), { summary: 'Reviewed on the second PR.' });
    assert.deepEqual([b.read().blockers, b.read().summary.coverage.review.status], [[], 'current']);
    b.link(PR(1));
    const x = b.read();
    assert.deepEqual([x.blockers, x.next, x.summary.coverage.review.status, x.summary.coverage.review.current!.pass], [['review_open'], 'fix_findings', 'stale', 1]);
    assert.ok(x.summary.stale_reasons.some((r) => r.code === 'review_pr'));
  } finally { b.cleanup(); }
});

test('a review of a dropped PR proves nothing about the commits of the next one', () => {
  for (const reviewedFirst of [true, false]) {
    const b = board();
    try {
      b.finish(PR(1)); if (reviewedFirst) b.review(1, { verdict: 'clean', open: 0 });
      b.link(PR(2)); updateTask(b.root, ID, { touches_actual: 'src/a.ts', touches_sha: A }, AGENT);
      b.review(reviewedFirst ? 2 : 1, { head: B, verdict: 'clean', open: 0 }); // a late review of another head
      b.link(PR(2), { summary: 'On the second PR.' });
      const { commit, review } = b.read().summary.coverage;
      assert.deepEqual([commit.current, review.status, b.read().summary.stale_reasons.map((r) => r.code)], [{ sha: A, source: 'touches_sha' }, 'stale', ['review_head']], `reviewed first: ${reviewedFirst}`);
    } finally { b.cleanup(); }
  }
});

test('a review of an unknown PR keeps its findings but proves nothing about the commits of a known one', () => {
  const b = board();
  try {
    b.old.finish(PR(1)); b.old.review(1, { verdict: 'clean', open: 0 }); squash(b.root);
    b.link(PR(2)); updateTask(b.root, ID, { touches_actual: 'src/a.ts', touches_sha: A }, AGENT);
    b.review(2, { head: B, verdict: 'clean', open: 0 }); b.link(PR(2), { summary: 'On the second PR.' });
    assert.deepEqual(readCardFacts(b.root, ID).reviewRuns.map((r) => r.made_for), [null, PR(2)]);
    const s = b.read().summary;
    assert.deepEqual([s.coverage.commit.current, s.coverage.review.status, s.stale_reasons.map((r) => r.code)], [{ sha: A, source: 'touches_sha' }, 'stale', ['review_head']]);
  } finally { b.cleanup(); }
  // the same two reviews on one known PR: the second did read a newer head
  const one = board();
  try {
    one.finish(PR(1)); updateTask(one.root, ID, { touches_actual: 'src/a.ts', touches_sha: A }, AGENT);
    one.review(1, { verdict: 'clean', open: 0 }); one.review(2, { head: B, verdict: 'clean', open: 0 });
    assert.deepEqual(one.read().summary.coverage.commit.current, { sha: B, source: 'review_run' });
  } finally { one.cleanup(); }
});

test('checks and reviews of an unknown PR block the card, but never name or confirm the commit of its PR', () => {
  // the first PR's red work, then the second PR; the squash loses which PR that work was for
  const lost = () => { const b = board({}, 0); b.old.finish(PR(1)); b.old.review(); b.old.evidence(); b.old.finish(PR(2)); squash(b.root); return b; };
  const told = (b: Board) => { const { commit, review } = b.read().summary.coverage; return [commit.current?.sha, commit.status, review.status]; };
  for (const reviewed of [true, false]) {
    const b = lost();
    try {
      b.link(PR(2), { touches_actual: 'new.ts', touches_sha: B });
      if (reviewed) b.review(2, { head: B, verdict: 'clean', open: 0 });
      b.link(PR(2), { summary: 'On the second PR.' });
      assert.deepEqual(told(b), [B, 'current', reviewed ? 'current' : 'stale'], `second PR reviewed: ${reviewed}`);
      assert.deepEqual(b.read().blockers, reviewed ? ['evidence_failed'] : BOTH);
    } finally { b.cleanup(); }
  }
  // nothing known names a commit: none is told, and the review is neither current nor gone
  const bare = lost();
  try {
    bare.link(PR(2), { summary: 'On the second PR.' });
    assert.deepEqual([told(bare), bare.read().blockers], [[undefined, 'absent', 'unlinked'], BOTH]);
    bare.link(PR(2), { touches_actual: 'a.ts', touches_sha: A, summary: 'On the commit that review read.' });
    assert.deepEqual(told(bare), [A, 'current', 'current']);
  } finally { bare.cleanup(); }
  // checks known to be of the card's PR still move it to their commit
  const known = board({}, 0);
  try {
    known.finish(PR(2)); known.link(PR(2), { touches_actual: 'new.ts', touches_sha: B }); known.review(1, { head: B }); known.evidence();
    assert.deepEqual(known.read().summary.coverage.commit.current, { sha: A, source: 'evidence' });
  } finally { known.cleanup(); }
});

test('a card with no PR in a history that lost its start is not a card that never had one', () => {
  const past = (b: Board) => { b.old.finish(PR(1)); b.old.review(); b.old.evidence(); b.old.edit({ pr: '', pr_summary: '' }); squash(b.root); };
  const check = (b: Board) => {
    b.link(PR(2), { touches_actual: 'new.ts', touches_sha: B });
    const origins = () => { const f = readCardFacts(b.root, ID); return [f.evidence!.made_for, ...f.reviewRuns.map((r) => r.made_for)]; };
    assert.deepEqual([origins(), b.read().blockers], [[null, null], BOTH]);
    b.review(2, { head: B, verdict: 'clean', open: 0 }); b.link(PR(2), { summary: 'On the second PR.' });
    const { commit, review } = b.read().summary.coverage;
    assert.deepEqual([origins(), b.read().blockers], [[null, null, PR(2)], ['evidence_failed']]);
    assert.deepEqual([commit.current, commit.status, review.status], [{ sha: B, source: 'touches_sha' }, 'current', 'current']);
    // nothing proved that work to be of the second PR either, so replacing it sets nothing aside
    b.link(PR(3)); assert.deepEqual([origins(), b.read().blockers], [[null, null, PR(2)], BOTH]);
  };
  const b = board({}, 0);
  try { past(b); check(b); } finally { b.cleanup(); }
  inStore(check, 0, past);
  // the whole past is there: work from before the first link is of that PR
  const whole = (c: Board) => { c.old.finish(); c.old.review(); c.old.evidence(); };
  const first = (c: Board) => { c.link(PR(1)); const f = readCardFacts(c.root, ID); assert.deepEqual([f.evidence!.made_for, f.reviewRuns[0].made_for], [PR(1), PR(1)]); };
  const fresh = board({}, 0);
  try { whole(fresh); first(fresh); } finally { fresh.cleanup(); }
  inStore(first, 0, whole);
});

test('a late review of a commit the PR had left never moves it back; one of a newer commit moves it on', () => {
  const C = 'c'.repeat(40), clean = { verdict: 'clean', open: 0 };
  const head = (b: Board, sha: string) => updateTask(b.root, ID, { touches_actual: `${sha[0]}.ts`, touches_sha: sha }, AGENT, { now: b.now() });
  const cases: [string, (b: Board) => void, string, string][] = [
    ['A checked, then B named', (b) => { b.evidence(); head(b, B); }, B, A],
    ['A named, then B named', (b) => { head(b, A); head(b, B); }, B, A],
    ['B named, then A checked', (b) => { head(b, B); b.evidence(); }, A, B],
  ];
  for (const step of [0, 60_000]) for (const [name, before, now, left] of cases) for (const last of [left, C]) {
    const b = board({}, step);
    try {
      b.created(); b.finish(PR(1)); before(b);
      b.review(1, { head: now, ...clean }); b.review(2, { head: last, ...clean });
      // checks and a review of one second at one version have no known order: the checks count as later
      const untold = step === 0 && name === 'B named, then A checked';
      assert.equal(b.read().summary.coverage.commit.current!.sha, last === C && !untold ? C : now, `${name}, reviewed ${last[0]} last, step ${step}`);
    } finally { b.cleanup(); }
  }
});

test('the commits a PR left are its own: another PR may move to one, and going back remembers', () => {
  const clean = { verdict: 'clean', open: 0 };
  const head = (b: Board) => b.read().summary.coverage.commit.current!.sha;
  const next = board();
  try {
    next.finish(PR(1)); next.evidence(A); next.evidence(B);
    next.link(PR(2), { summary: 'Replaced.' }); next.evidence(B); next.review(1, { head: B, ...clean }); next.review(2, { head: A, ...clean });
    assert.equal(head(next), A, 'the second PR was never at A before');
  } finally { next.cleanup(); }
  const back = board();
  try {
    back.evidence(A); back.finish(PR(1)); back.evidence(B); back.link(PR(2)); back.link(PR(1)); // A was checked before the first link
    back.review(1, { head: B, ...clean }); back.review(2, { head: A, ...clean });
    assert.equal(head(back), B);
  } finally { back.cleanup(); }
  // checks from before the board kept this are taken in by the write that replaces them
  const old = board();
  try {
    old.old.finish(PR(1)); old.old.evidence(); old.evidence(B); old.review(1, { head: B, ...clean }); old.review(2, { head: A, ...clean });
    assert.equal(head(old), B);
  } finally { old.cleanup(); }
  // a commit named again is the latest again, and the log keeps only so many
  const many = board();
  try {
    many.finish(PR(1));
    for (let i = 0; i < 55; i++) many.evidence(String(i).padStart(40, '0'));
    many.evidence(A); many.evidence(B); many.evidence(A);
    const log = JSON.parse(fs.readFileSync(path.join(many.root, 'data/pr-links/beta/t-old.json'), 'utf8'));
    assert.deepEqual([log.heads.length, log.heads.slice(-2).map((h: { sha: string }) => h.sha)], [50, [B, A]]);
    assert.doesNotMatch(JSON.stringify(many.read()), /left_head|pr_head/);
  } finally { many.cleanup(); }
});

test('a write that changes the PR keeps no half of the file list of the old one', () => {
  const cases: [string, Record<string, string>, [string | undefined, string | undefined]][] = [
    [PR(2), {}, [undefined, undefined]],
    [PR(2), { touches_actual: 'src/b.ts' }, ['src/b.ts', undefined]],
    [PR(2), { touches_sha: B }, [undefined, B]],
    [PR(2), { touches_actual: 'src/b.ts', touches_sha: B }, ['src/b.ts', B]],
    [`${PR(1)}/files`, { touches_actual: 'src/b.ts' }, ['src/b.ts', A]],
    [`${PR(1)}/files`, { touches_sha: B }, ['src/a.ts', B]],
  ];
  for (const [pr, sent, [files, head]] of cases) {
    const b = board();
    try {
      b.finish(PR(1)); updateTask(b.root, ID, { touches_actual: 'src/a.ts', touches_sha: A }, AGENT); b.link(pr, sent);
      const t = readTask(b.root, ID);
      assert.deepEqual([t.touches_actual, t.touches_sha, b.read().summary.coverage.commit.current?.sha], [files, head, head], `${pr} ${JSON.stringify(sent)}`);
    } finally { b.cleanup(); }
  }
});

test('one GitHub PR under any letter case or sub page is one PR; another number, repo or owner is not', () => {
  const same = ['https://github.com/acme/app/pull/1', 'https://github.com/Acme/App/pull/1', 'https://github.com/ACME/app/pull/1/files', ' https://github.com/acme/APP/pull/1?w=1#x ', 'https://GITHUB.COM/Acme/App/pull/1/files', 'HttpS://GitHub.com/acme/app/pull/1'];
  for (const a of same) for (const b of same) assert.ok(samePr(a, b), `${a} ${b}`);
  for (const other of [PR(2), PR(11), 'https://github.com/acme/app2/pull/1', 'https://github.com/other/app/pull/1', 'https://GITHUB.COM.example.com/acme/app/pull/1', 'https://gitlab.com/acme/app/pull/1', 'http://github.com/acme/app/pull/1', '', 'RESULT.md']) assert.ok(!samePr(same[1], other), other);
  assert.ok(!samePr('RESULT.md', 'result.md'), 'only GitHub ignores case');
  for (const v of same) assert.equal(cardPr(v), PR(1), v);
  assert.equal(cardPr('https://GITLAB.COM/acme/app/pull/1'), null);

  const b = board();
  try {
    b.finish(PR(1)); b.review(); b.evidence();
    updateTask(b.root, ID, { touches_actual: 'src/a.ts', touches_sha: A }, AGENT);
    for (const link of ['https://github.com/Acme/App/pull/1/files', 'https://GITHUB.COM/Acme/App/pull/1/files', 'HttpS://GitHub.com/acme/app/pull/1']) {
      b.link(link);
      const t = readTask(b.root, ID);
      assert.deepEqual([b.read().blockers, t.touches_actual, t.touches_sha], [BOTH, 'src/a.ts', A], `${link}: the same PR keeps its file list too`);
    }
    b.link('https://github.com/Acme/App/pull/2'); assert.deepEqual(b.read().blockers, []);
  } finally { b.cleanup(); }
});

test('what the board keeps about dropped PRs is in no evidence reply, handoff or activity row', () => {
  const b = board();
  try {
    b.review(); b.evidence(); b.finish(PR(1)); b.link(PR(2), { summary: 'Moved.' });
    assert.deepEqual(b.read().blockers, []);
    assert.doesNotMatch(JSON.stringify([readEvidence(b.root, ID), b.evidence(), b.read(), readActivity(b.root, ID)]), /pull\/1|card_pr|made_for/);
  } finally { b.cleanup(); }
});
