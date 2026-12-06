// One card run of the runner, as one state flow: claim -> recovery record -> worktree -> build -> review pass 1 -> fix ->
// review pass 2 -> scan, push, draft PR -> hand back (and a block when pass 2 is not clean). Every way out goes through settle(): the outcome (when the attempt counts) is recorded
// for this run before the claim is released, the release names the run so it cannot touch a later one, and the
// recovery record stays until the board has confirmed it. Nothing here assumes one machine: the board URL, the machine
// name and the token come from the caller (the stored connection).
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { MERGE_DIFFS, scannedClean } from './gitleaks-output.ts';
import {
  agentCommand, agentText, attemptVerdict, continuePrompt, countStart, fixPrompt, prBody, RATE_LIMITED, readCodeReview, readParkKey, recheckPrompt, resumeLine, resultLine, reviewPrompt, runnerRules, followUpsEdit,
  type HistoryRow, type Picked, type RunnerConfig, type RunnerState, type RunRecord, type Tool,
} from './runner.ts';
import { REVIEW_PASSES } from './review-runs.ts';
import { supervise, worktreeStamp, type Supervised } from './supervise.ts';
import { humanStepLine, humanStepsOf, mergeHumanSteps } from './human-steps.ts';
import { closeRepoView, openRepoView, repoSource, specLoop, TOOL_NAME as SPEC_TOOL_NAME, type AgentRun } from './spec-flow.ts';
import { keepLocal, originRef, pickStart, pushableBranch, saveWork } from './keep-work.ts';
import { SPEC_RETRIES, type SpecPicked } from './runner.ts';
import { fileRethink, limitNote } from './rethink.ts';
import { lockTouches, prFilesRoute, SHA_RE } from './touches-actual.ts';
import { claimWarnings } from './codemap/overlap.ts';
import { livePusher } from './live-push.ts';
import { redact } from './redact.ts';
import type { MapView } from './codemap/map.ts';
import { alarmOf } from './alarm-park.ts';

export class BoardError extends Error {
  status: number; body: any;
  constructor(status: number, msg: string, body?: any) { super(msg); this.status = status; this.body = body; }
}

export interface FlowEnv {
  kit: string;
  runsDir: string;
  worktreesDir: string;
  machine: string;
  actor: string;
  boardUrl: string;
  /** Extra environment for every agent and helper the run starts (board URL, machine). */
  agentEnv: NodeJS.ProcessEnv;
  /** A board call as `actor`, or as `as` (another name on this machine: the build tool when claiming, the reviewer when
   *  recording its review). */
  api: (method: string, route: string, body?: unknown, as?: string) => Promise<any>;
  update: (fn: (s: RunnerState) => void) => RunnerState;
  log: (line: string) => void;
  which: (cmd: string) => string | null;
  tickMs: number;
  graceMs: number;
  stopping: () => boolean;
  /** The agent running for a card right now (null when none), so a stop signal can end it. */
  track: (card: string, agent: Supervised | null) => void;
  /** How often a running card's worktree is checked for changes (ms). */
  activityMs?: number;
  /** runner.rethinks: rethink cards one line of cards may get at the review limit (0 = off; unset = 0). */
  rethinks?: number;
  /** The code map of a clone (null = none yet): a claimed card one import from a doing card gets a warning. */
  codemap?: (repo: string) => MapView | null;
  /** How often a build, review or fix phase posts the card's live window (ms; unset or 0 = never). */
  liveMs?: number;
  /** True once the board refused a write of this run (`runId`) as stale (409 stale-run): another run owns the card. */
  fenced?: (card: string, runId: string) => boolean;
  /** Card alarms (src/lib/alarm-park.ts): park a Claude build that ended with `RESULT: alarm <id>`; true = parked. */
  park?: (run: { card: string; session: string; record: RunRecord; title: string; resumes?: number }, result: string) => Promise<boolean>;
  onFailure?: (card: string, reason: string, elapsedMs: number) => Promise<void>;
  onSuccess?: (card: string) => Promise<void>;
}

/** A parked run woken by its card alarm (src/lib/alarm-park.ts): the same session, worktree and claim. */
export interface Wake { card: string; record: RunRecord; session: string; prompt: string; resumes: number }

/** The card a board route writes to (/api/tasks/<id>, or anything under it), '' for none. */
export function routeCard(route: string): string {
  const m = /^\/api\/tasks\/([^/?#]+)(?:[/?#]|$)/.exec(route);
  try { return m ? decodeURIComponent(m[1]) : ''; } catch { return ''; }
}

/** The environment that tells an agent (and `dask`, the MCP client) which run it works for: its card writes send
 *  X-Dasks-Run with it (docs/api.md "Run fencing"). Empty when the claim named no run. */
export const runEnv = (card: string, runId: string): Record<string, string> => (runId ? { DASKS_RUN_ID: runId, DASKS_RUN_CARD: card } : {});

export const FENCED = 'fenced: another run claimed the card';
/** A run the board fenced off stops here: nothing more is pushed or handed back, and the attempt does not count. */
async function fencedStop(env: FlowEnv, card: string, r: RunRecord): Promise<boolean> {
  if (!r.run_id || !env.fenced?.(card, r.run_id)) return false;
  await settle(env, card, r, FENCED, false);
  return true;
}

/** Whether this run still owns the card: 'lost' when it is fenced off already, or the board names another run (or none:
 *  an attempt reset ended it); with `holder`, also when the card is no longer claimed by this runner (a release keeps the
 *  run_id). 'unknown' when the board cannot be reached. */
async function runOwner(env: FlowEnv, card: string, r: RunRecord, holder = false): Promise<'held' | 'lost' | 'unknown'> {
  if (!r.run_id) return 'held';
  if (env.fenced?.(card, r.run_id)) return 'lost';
  const now = await env.api('GET', `/api/tasks/${encodeURIComponent(card)}?log=0`).catch(() => null);
  if (!now) return 'unknown';
  if ((now.run_id ?? '') !== r.run_id) return 'lost';
  return holder && env.actor && (now.claimed_by ?? '') !== env.actor ? 'lost' : 'held';
}
/** Runs whose work must stay on this Mac whatever settle's own board read says: the pre-push check found the card lost,
 *  or could not ask. */
const keepLocalOnly = new WeakSet<RunRecord>();

/** Runs whose changed worktree could not be set aside: settle leaves it in place rather than delete the files. */
const keepWorktree = new WeakSet<RunRecord>();

const TOOL_NAME: Record<Tool, string> = { claude: 'Claude', codex: 'Codex' };
const oneLine = (s: string, n = 300) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length <= n ? t : t.slice(0, n - 1) + '…'; };
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 120_000 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${oneLine(r.stderr || r.stdout || String(r.error), 400)}`);
  return r.stdout.trim();
}
const gitOk = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 120_000 }).status === 0;

export function defaultBase(repo: string): string {
  const r = spawnSync('git', ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], { cwd: repo, encoding: 'utf8', timeout: 30_000 });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  for (const b of ['origin/main', 'origin/master', 'main', 'master']) if (gitOk(repo, 'rev-parse', '-q', '--verify', b)) return b;
  throw new Error('no default branch (origin/HEAD, main or master) in ' + repo);
}

export function removeWorktree(repo: string, dir: string): void {
  if (fs.existsSync(dir)) gitOk(repo, 'worktree', 'remove', '--force', dir);
  fs.rmSync(dir, { recursive: true, force: true });
  gitOk(repo, 'worktree', 'prune');
}

function commitsAfter(repo: string, from: string, branch: string): number {
  try { return Number(git(repo, 'rev-list', '--count', `${from}..refs/heads/${branch}`)); } catch { return 0; }
}

function history(env: FlowEnv, card: string, r: RunRecord, outcome: HistoryRow['outcome'], detail: string, pr?: string) {
  env.update((s) => {
    delete s.running[card];
    s.history.push({ card, tool: r.tool, started: r.since, ended: new Date().toISOString(), outcome, detail: oneLine(detail, 300), log: r.log, ...(pr ? { pr } : {}) });
    s.history = s.history.slice(-50);
  });
}

/** Give the card back for one failed or stopped attempt. Order matters: the build's work is saved first (keep-work.ts;
 *  once per run, and whatever happens to it the card still goes back), then the outcome of THIS run (it counts toward the
 *  retry cap only when `count`), then a release that names the run. Both carry where the work is. If the board cannot be
 *  reached, the record stays with `pending` and the next look or a restart tries again. Returns true when the board
 *  confirmed. */
export async function settle(env: FlowEnv, card: string, r: RunRecord, reason: string, count: boolean, outcome: HistoryRow['outcome'] = count ? 'released' : 'error'): Promise<boolean> {
  env.update((s) => { if (s.running[card]) Object.assign(s.running[card], { phase: 'releasing', pending: { reason, count } }); });
  if (r.saved === undefined && r.kind !== 'spec' && r.repo && r.base) {
    // A run that lost the card (a runner back from the dead, say) leaves the branch to the run that holds it now.
    const lost = keepLocalOnly.has(r) || await runOwner(env, card, r) === 'lost';
    // Its uncommitted files still stay on this Mac, set aside, so removing the worktree below cannot delete them; a
    // worktree that could not be set aside is left where it is.
    let kept = { note: '', safe: true };
    if (lost) kept = await keepLocal(r.repo, r.dir, r.machine);
    if (!kept.safe) keepWorktree.add(r);
    r.saved = lost ? kept.note : await saveWork({ repo: r.repo, dir: r.dir, branch: r.branch, base: r.base, card, machine: r.machine, reason, gitleaks: env.which('gitleaks') });
    const saved = r.saved;
    env.update((s) => { if (s.running[card]) s.running[card].saved = saved; });
    if (saved) env.log(`${card}: ${saved}`);
  }
  const where = r.saved ? ` ${r.saved}` : '';
  if (count) {
    try {
      await env.api('POST', `/api/tasks/${card}/outcome`, { state: 'failed', note: `${oneLine(`runner: ${reason}`, 600)}${where}`, evidence: [r.log], job: r.job, run_id: r.run_id, attempt: r.attempt });
    } catch (e: any) {
      if (!(e instanceof BoardError) || e.status >= 500) { env.log(`${card}: outcome not recorded yet (${e.message}); will retry`); return false; }
      env.log(`${card}: outcome refused: ${e.message}`);
    }
  }
  try {
    await env.api('POST', `/api/tasks/${card}/release`, { run_id: r.run_id, note: `claim: #${r.job} closed (runner: ${oneLine(reason, 200)}). The runner gave the card back: ${oneLine(reason, 400)}.${where} Log: ${r.log}` });
  } catch (e: any) {
    if (e instanceof BoardError && e.status === 409 && e.body?.rule === 'run') env.log(`${card}: already on another run; nothing to release`);
    else if (e instanceof BoardError && e.status < 500) env.log(`${card}: release refused: ${e.message}`);
    else { env.log(`${card}: release failed (${e.message}); will retry`); return false; }
  }
  // Commits stay on the local branch too; only a branch with nothing beyond its base is deleted.
  if (r.kind === 'spec') { if (r.dir) closeRepoView(r.repo, r.dir); }
  else if (r.repo && r.dir && !keepWorktree.has(r)) {
    removeWorktree(r.repo, r.dir);
    if (r.base && commitsAfter(r.repo, r.base, r.branch) === 0) gitOk(r.repo, 'branch', '-D', r.branch);
  }
  env.log(`${card}: released (${reason})${count ? '; attempt counted' : ''}`);
  if (count && r.kind !== 'spec') {
    const elapsedMs = Math.max(0, Date.now() - (Date.parse(r.since) || Date.now()));
    await env.onFailure?.(card, reason, elapsedMs).catch((e: any) => env.log(`${card}: breaker update skipped (${oneLine(e?.message ?? e, 160)})`));
  }
  history(env, card, r, outcome, `${oneLine(reason, 150)}${where}`);
  return true;
}

/** Not clean after the last pass: Spec block with the open findings, a rethink card (src/lib/rethink.ts) and a message
 *  to the user. Safe to repeat: a card already blocked is left as it is, a rethink card already made is found again, and
 *  the message has one request id per run. */
async function blockAtLimit(env: FlowEnv, card: string, r: RunRecord, pr: string, open: string[]): Promise<void> {
  const findings = oneLine(open.join(' | '), 800);
  const t = await env.api('GET', `/api/tasks/${card}?log=0`);
  if (t?.spec_state !== 'blocked') {
    let sp: any = null;
    try { sp = await env.api('GET', `/api/tasks/${card}/spec`); } catch (e: any) { if (!(e instanceof BoardError) || e.status !== 404) throw e; }
    await env.api('POST', `/api/tasks/${card}/spec/block`, {
      expected_version: Number(t?.version ?? 0), expected_spec_version: Number(sp?.metadata?.version ?? 0),
      block_note: oneLine(limitNote(env.actor, REVIEW_PASSES, findings), 1000),
    });
  }
  const re = await fileRethink(env, card, pr, open, env.rethinks ?? 0);
  if (re.fresh) await env.api('POST', `/api/tasks/${card}`, { note: `runner: rethink card ${re.id} redoes this card with a changed approach. When it is done, ${pr} is closed (branch kept) and this card is cancelled as superseded.` });
  env.log(`${card}: ${re.id ? `rethink card ${re.id}` : `no rethink card: ${re.why}`}`);
  const next = re.id ? `Rethink card ${re.id} takes it over with a changed approach.` : `No rethink card: ${re.why}; it waits for you.`;
  await env.api('POST', `/api/tasks/${card}/messages`, {
    text: oneLine(`Review of ${card} is not clean after ${REVIEW_PASSES} passes; ${pr} stays a draft and the card is blocked. ${next} Open: ${findings}`, 1000),
    to: 'user', kind: 'heads-up', request_id: `review-limit-${r.run_id}`.slice(0, 64),
  });
}

/** The hand-back after the draft PR is open: card to review with its context, claim closed, released. Each skipped step
 *  (`skipped`: HUMAN-STEP lines) gets a card note first. `blocked`: the review
 *  stopped at the pass limit, so the card is also blocked and the user told. A retry may note a step twice; the summary
 *  lists it once. */
export async function handBack(env: FlowEnv, card: string, r: RunRecord, pr: string, title: string, summary: string, reviewNote: string, open: string[], blocked = false, skipped: string[] = []): Promise<boolean> {
  env.update((s) => { if (s.running[card]) Object.assign(s.running[card], { phase: 'handing-back', handback: { pr, title, summary, review_note: reviewNote, open, blocked, skipped } }); });
  const tool = TOOL_NAME[r.tool];
  try {
    for (const note of skipped) await env.api('POST', `/api/tasks/${card}`, { note });
  } catch (e: any) {
    if (!(e instanceof BoardError) || e.status >= 500) { env.log(`${card}: PR ${pr} is open but a skipped step was not noted (${e.message}); will retry`); return false; }
    env.log(`${card}: the board refused a skipped-step note: ${e.message}`);
  }
  const left = skipped.length ? `Do the ${skipped.length} step(s) the runner skipped (the card's HUMAN-STEP notes and the PR body). ` : '';
  try {
    await env.api('POST', `/api/tasks/${card}/finish`, {
      status: 'review', pr, pr_summary: `Draft PR for ${card}: ${summary}`, result: `runner (${r.tool}): PR ${pr}`, note: reviewNote,
      summary: [`Runner build by ${tool}: ${summary}`, `Review: ${oneLine(reviewNote, 190)}`, `Draft PR: ${pr}`, ...(left ? [`Not done: ${skipped.length} skipped step(s) wait for you`] : [])].join('\n'),
      what: `A draft PR for this card is open: ${title}`,
      why: `The runner built the card with ${tool}; ${oneLine(reviewNote, 200)}`,
      do: blocked && (env.rethinks ?? 0) > 0 ? `Nothing while a rethink card takes it over (the runner's message on this card names it); with none, read the open findings in the PR body, fix the spec or the design, then unblock the card` : blocked ? 'Read the open findings in the PR body, fix the spec or the design, then unblock the card' : `${left}Read the PR and its checks; merge it or ask for changes`,
      rec: blocked ? `Do not merge: the review is not clean after ${REVIEW_PASSES} passes and gets no third pass` : open.length ? 'Check the findings listed in the PR body before merging' : 'Merge when the checks are green and the diff looks right',
      after: `After the merge, mark the card done (dask done ${card} --pr <url>)`,
    });
  } catch (e: any) {
    if (!(e instanceof BoardError) || e.status >= 500) { env.log(`${card}: PR ${pr} is open but the board move failed (${e.message}); will retry`); return false; }
    env.log(`${card}: PR ${pr} is open but the board refused the move: ${e.message}`);
    history(env, card, r, 'error', `board: ${e.message}`, pr);
    return true;
  }
  await recordPrFiles(env, card, pr);
  if (blocked) {
    try { await blockAtLimit(env, card, r, pr, open); } catch (e: any) {
      if (!(e instanceof BoardError) || e.status >= 500) { env.log(`${card}: blocking at the review limit failed (${e.message}); will retry`); return false; }
      env.log(`${card}: the board refused the block at the review limit: ${e.message}`);
    }
  }
  try {
    await env.api('POST', `/api/tasks/${card}/release`, { run_id: r.run_id, note: `claim: #${r.job} closed (runner: review, ${pr}). The runner opened a draft PR and handed the card back for your review. Log: ${r.log}` });
  } catch (e: any) {
    if (!(e instanceof BoardError) || e.status >= 500) { env.log(`${card}: hand-back release failed (${e.message}); will retry`); return false; }
  }
  if (r.repo && r.dir) removeWorktree(r.repo, r.dir);
  env.log(`${card}: draft PR ${pr}; card moved to review`);
  await env.onSuccess?.(card).catch(() => {});
  history(env, card, r, 'review', summary, pr);
  return true;
}

/** Store the PR head's real file list on the card (touches_actual + touches_sha, docs/cards.md "touches"), so the board's
 *  claim check holds the files the PR really changes when the card is worked again. Best effort: when GitHub cannot
 *  say, the head moves while it is read, or the board refuses, the card keeps its planned `touches:` and the run goes on. */
export async function recordPrFiles(env: Pick<FlowEnv, 'api' | 'log'>, card: string, pr: string): Promise<void> {
  const route = prFilesRoute(pr);
  if (!route) return;
  const head = () => {
    const v = spawnSync('gh', ['pr', 'view', pr, '--json', 'headRefOid,changedFiles'], { encoding: 'utf8', timeout: 60_000 });
    try { const j = JSON.parse(v.stdout); return v.status === 0 ? { sha: String(j.headRefOid).toLowerCase(), count: Number(j.changedFiles) } : null; } catch { return null; }
  };
  const before = head();
  // A rename changes two paths: its new name and the one it had.
  const list = spawnSync('gh', ['api', '--paginate', route, '--jq', '.[] | .filename + "\\t" + (.previous_filename // "")'], { encoding: 'utf8', timeout: 120_000 });
  const after = head();
  const rows = list.status === 0 ? list.stdout.split('\n').filter(Boolean) : [];
  const why = !before || list.status !== 0 ? 'GitHub did not answer' : !SHA_RE.test(before.sha) || before.sha !== after?.sha ? 'the head moved while it was read' : rows.length !== before.count ? `${rows.length} of ${before.count} files listed` : '';
  if (why) {
    // A list from an older head no longer says what the PR changes: drop it, so the planned line holds.
    env.log(`${card}: ${pr} file list not stored (${why}); its touches line holds`);
    try { await env.api('POST', `/api/tasks/${card}`, { touches_actual: '' }); } catch (e: any) { env.log(`${card}: the old file list was not cleared (${e.message})`); }
    return;
  }
  try {
    await env.api('POST', `/api/tasks/${card}`, { touches_actual: rows.flatMap((r) => r.split('\t')).filter(Boolean), touches_sha: before!.sha });
  } catch (e: any) { env.log(`${card}: ${pr} file list not stored (${e.message}); its touches line holds`); }
}

/** The review passes stored for a card, oldest first; null when the board cannot say, so no pass may start. */
export async function storedPasses(env: Pick<FlowEnv, 'api' | 'log'>, card: string): Promise<any[] | null> {
  try { return (await env.api('GET', `/api/tasks/${card}/review-runs`))?.passes ?? []; }
  catch (e: any) {
    if (e instanceof BoardError && e.status === 404) return [];
    env.log(`${card}: review passes not read (${oneLine(e.message, 200)})`);
    return null;
  }
}

/** The cross-model review as a board review-run row for the head it read, sent as <reviewer>@<machine> so the board
 *  records the reviewer's family itself (docs/captain.md: the captain merges only a head with a clean row whose reviewer
 *  is not a builder and of another family). Best effort: a failure is logged and the run goes on. */
export async function recordReview(env: FlowEnv, card: string, r: RunRecord, pass: number, builder: Tool, reviewer: Tool, model: string, text: string, open: number, noted: number, clean: boolean): Promise<void> {
  try {
    const answer = text.length > 200_000 ? text.slice(-200_000) : text;
    await env.api('POST', `/api/tasks/${card}/review-runs`, {
      pass, head: git(r.dir, 'rev-parse', 'HEAD'), base: r.base, merge_base: git(r.dir, 'merge-base', r.base, 'HEAD'), tier: 'normal', mode: 'simple',
      reviewer: reviewer === 'claude' ? `claude ${model}`.trim() : 'codex', impl: builder, verdict: clean ? 'clean' : 'open', open: clean ? 0 : Math.max(open, 1), noted,
      at: new Date().toISOString(), log_sha256: createHash('sha256').update(Buffer.from(answer, 'utf8')).digest('hex'), answer,
    }, `${reviewer}@${env.machine}`);
  } catch (e: any) { env.log(`${card}: review not recorded on the board (${oneLine(e.message, 200)})`); }
}

/** One agent phase under the card's limits; the agent is tracked so a stop signal ends it. Past timeout_min the run is
 *  kept while its log or its worktree still changes (docs/runner.md "Limits"). */
async function phase(env: FlowEnv, card: string, r: RunRecord, cfg: RunnerConfig, tool: Tool, cmd: { cmd: string; args: string[] }, logFile: string) {
  const agent = supervise({
    cmd: cmd.cmd, args: cmd.args, cwd: r.dir, logFile, cardStart: Date.parse(r.since), limits: cfg, tickMs: env.tickMs, graceMs: env.graceMs,
    env: { ...process.env, ...env.agentEnv, ...runEnv(card, r.run_id), DASK_TOOL: tool, DASK_SESSION: 'runner' },
    onStart: (pid) => env.update((s) => { if (s.running[card]) s.running[card].pid = pid; }),
    activity: () => worktreeStamp(r.dir), activityMs: env.activityMs,
    onKept: (idle) => env.log(`${card}: past ${cfg.timeout_min} min and still writing (last change ${Math.floor(idle)} min ago): kept until ${cfg.idle_min} min without a change or ${cfg.max_min} min in all`),
  });
  env.track(card, agent);
  // The card's live window (src/lib/live-push.ts): not for spec runs, which change no worktree.
  const live = r.kind !== 'spec' && env.liveMs ? livePusher({ api: env.api, card, runId: r.run_id || r.job, phase: r.phase, dir: r.dir, base: r.start_sha || 'HEAD', logFile, intervalMs: env.liveMs }) : null;
  const res = await agent.done;
  await live?.stop();
  env.track(card, null);
  return { ...res, text: agentText(res.raw) };
}

interface ReviewResult { note: string; open: string[]; followUps: string[]; blocked: boolean; fixTexts: string[] }

/** A PR left by an earlier attempt: its follow-ups are brought up to date, and a card stopped at the review limit puts
 *  it back to draft. False when that draft step failed: the card must not be handed back as a draft. A failed edit of the
 *  follow-ups is only logged. */
function updateOpenPr(env: FlowEnv, card: string, dir: string, pr: string, rv: ReviewResult): boolean {
  const gh = (...args: string[]) => spawnSync('gh', args, { cwd: dir, encoding: 'utf8', timeout: 60_000 });
  if (rv.blocked) {
    const undo = gh('pr', 'ready', pr, '--undo');
    if (undo.status !== 0) { env.log(`${card}: ${pr} not put back to draft: ${oneLine(undo.stderr || undo.stdout || String(undo.error), 200)}`); return false; }
  }
  if (!rv.followUps.length) return true;
  const body = gh('pr', 'view', pr, '--json', 'body', '-q', '.body');
  const next = body.status === 0 ? followUpsEdit(body.stdout, rv.followUps) : null;
  if (body.status === 0 && next === null) return true; // the PR already lists these follow-ups: no edit call
  const edit = next !== null ? gh('pr', 'edit', pr, '--body', next) : body;
  if (edit.status !== 0) env.log(`${card}: follow-ups not added to ${pr}: ${oneLine(edit.stderr || edit.stdout || String(edit.error), 200)}`);
  return true;
}

/** The cross-model review: pass 1 on the whole change, one fix, pass 2 on the findings and the fixes. Passes already on
 *  the board count (an earlier attempt of the card). Not clean after the last pass: `blocked`, and no further review.
 *  Null when the run was settled here. */
async function reviewStage(env: FlowEnv, card: string, r: RunRecord, cfg: RunnerConfig, tool: Tool, session: string, logFile: string, save: (p: Partial<RunRecord>) => void): Promise<ReviewResult | null> {
  const reviewer: Tool = tool === 'claude' ? 'codex' : 'claude';
  const out: ReviewResult = { note: `no cross-model review (${reviewer} is not installed)`, open: [], followUps: [], blocked: false, fixTexts: [] };
  if (!env.which(reviewer)) return out;
  const stored = await storedPasses(env, card);
  if (!stored) { await settle(env, card, r, 'the board did not say which review passes are used, so no review ran', false); return null; }
  const reads = stored.map((p) => readCodeReview(String(p.answer ?? '')));
  const last = stored[stored.length - 1];
  let previous = reads.at(-1)?.blockers.map((f) => f.line) ?? [];
  let since = last ? String(last.head ?? '') : '';
  out.followUps = [...new Set(reads.flatMap((x) => x.followUps.map((f) => f.line)))];
  if (stored.length >= REVIEW_PASSES) {
    if (last.verdict === 'clean' && last.head === git(r.dir, 'rev-parse', 'HEAD')) return { ...out, note: `${TOOL_NAME[reviewer]} review: already clean at this head` };
    return { ...out, note: `no review of this head: its ${REVIEW_PASSES} passes are used`, open: previous.length ? previous : ['this head has no clean review'], blocked: true };
  }
  const notes: string[] = [];
  for (let pass = stored.length + 1; pass <= REVIEW_PASSES; pass++) {
    if (env.stopping()) return out;
    save({ phase: 'reviewing' });
    const prompt = pass === 1 ? reviewPrompt(card, r.base, tool) : recheckPrompt(card, r.base, tool, previous, since);
    const rlog = logFile.replace(/\.log$/, `.review-${pass}.log`);
    const run = await phase(env, card, r, cfg, reviewer, agentCommand(reviewer, 'review', { model: cfg.model, prompt, dir: r.dir, session: randomUUID() }), rlog);
    if (await fencedStop(env, card, r)) return null;
    if (run.stopped) { await settle(env, card, r, env.stopping() ? 'the runner was stopped' : `timeout during the review: ${run.stopped}`, !env.stopping()); return null; }
    const read = readCodeReview(run.text);
    if (run.code !== 0 && !read.findings.length && !read.verdict) {
      out.note = [...notes, `the ${TOOL_NAME[reviewer]} review did not finish (pass ${pass}, exit ${run.code}; log ${rlog})`].join('; ');
      env.log(`${card}: ${out.note}`);
      if (pass < REVIEW_PASSES) return { ...out, open: previous };
      // The last pass gave no answer: it still counts, and the head has no clean review.
      await recordReview(env, card, r, pass, tool, reviewer, cfg.model, run.text, previous.length, 0, false);
      return { ...out, open: previous.length ? previous : [`review pass ${pass} gave no answer`], blocked: true };
    }
    const bad = read.blockers.map((f) => f.line);
    out.followUps = [...new Set([...out.followUps, ...read.followUps.map((f) => f.line)])];
    notes.push(`${TOOL_NAME[reviewer]} review pass ${pass}: ${bad.length} blocking, ${read.followUps.length} follow-up(s)`);
    out.note = notes.join('; ');
    env.log(`${card}: ${out.note}`);
    await recordReview(env, card, r, pass, tool, reviewer, cfg.model, run.text, bad.length, read.followUps.length, read.clean);
    if (await fencedStop(env, card, r)) return null; // the review write was fenced: no fix agent for a card we lost
    if (read.clean) return { ...out, open: [] };
    const left = bad.length ? bad : ['the reviewer did not say clean and listed nothing that blocks'];
    if (pass === REVIEW_PASSES) return { ...out, open: left, blocked: true };
    if (!bad.length) return { ...out, open: left };   // nothing to fix, so a second pass would read the same head
    previous = bad;
    since = git(r.dir, 'rev-parse', 'HEAD');
    save({ phase: 'fixing' });
    const before = commitsAfter(r.repo, r.start_sha, r.branch);
    const fx = await phase(env, card, r, cfg, tool, agentCommand(tool, 'fix', { model: cfg.model, prompt: fixPrompt(card, r.branch, bad), dir: r.dir, session, resume: true }), logFile.replace(/\.log$/, '.fix.log'));
    if (await fencedStop(env, card, r)) return null;
    if (fx.stopped) { await settle(env, card, r, env.stopping() ? 'the runner was stopped' : `timeout during the fix pass: ${fx.stopped}`, !env.stopping()); return null; }
    out.fixTexts.push(fx.text);
    notes.push(`fix by ${TOOL_NAME[tool]} (exit ${fx.code}, ${commitsAfter(r.repo, r.start_sha, r.branch) - before} new commit(s))`);
    out.open = bad;
  }
  return out;
}

/** A build that ended `RESULT: skipped <why>` with no commits: the card goes back uncounted and is parked in the runner
 *  state until the card changes (docs/runner.md "Skipped runs park the card"). Not parked when someone else changed the
 *  card during the run; keyed on the next look when the board could not be read now. */
async function parkSkipped(env: FlowEnv, card: string, r: RunRecord, reason: string): Promise<void> {
  const settled = await settle(env, card, r, reason, false, 'skipped');
  const why = reason.replace(/^skipped:\s*/, '');
  const key = settled ? await readParkKey(env.api, card, r.since) : null;
  if (key === 'changed') { env.log(`${card}: not parked: the card changed during the run`); return; }
  env.update((s) => { (s.parked ??= {})[card] = { key: key ?? '', why, at: r.since }; });
  env.log(`${card}: parked until the card changes (${oneLine(why, 200)})`);
}

export async function runCard(env: FlowEnv, p: Picked, cfg: RunnerConfig, title: string): Promise<void> {
  const { card, tool, repo } = p;
  const t0 = new Date();
  const job = `runner-${randomUUID()}`;
  fs.mkdirSync(env.runsDir, { recursive: true });
  const logFile = path.join(env.runsDir, `${card}-${stamp(t0)}.log`);
  const branch = `dasks/${card}`;
  const dir = path.join(env.worktreesDir, card);

  let claimed: any;
  try {
    // Claimed for runner@<machine> by <tool>@<machine>: the board's claim history then names the model that builds, which
    // is what a recorded review is checked against (docs/captain.md).
    claimed = await env.api('POST', `/api/tasks/${card}/claim`, { who: env.actor, exclusive_touches: true, note: `claim: #${job} open (runner, ${env.machine}, ${tool})` }, `${tool}@${env.machine}`);
  } catch (e: any) { env.log(`${card}: not claimed: ${e.message}`); return; }
  const r: RunRecord = {
    tool, run_id: String(claimed?.run_id ?? ''), attempt: Number(claimed?.attempt ?? 0), job, machine: env.machine,
    since: t0.toISOString(), deadline: new Date(t0.getTime() + cfg.max_min * 60000).toISOString(), log: logFile,
    touches: p.touches, repo, dir, branch, base: '', start_sha: '', pid: 0, phase: 'claimed',
    ...(p.heavy ? { heavy: true } : {}),
  };
  // Saved before anything else can fail: a runner that dies from here on leaves a record to give the card back.
  env.update((s) => { s.running[card] = r; countStart(s, t0, 1); });
  env.log(`${card}: claimed as ${env.actor} (run ${r.run_id}, attempt ${r.attempt}); ${tool} builds in ${dir}; log ${logFile}`);
  // Code map (docs/runner.md): a log line and a card note, never a hold; the note is not awaited and may fail.
  let near: string[] = [];
  try { near = claimWarnings(card, lockTouches(claimed ?? {}, p.touches), claimed?.beside, env.codemap?.(repo) ?? null); } catch (e: any) { env.log(`${card}: code map not read (${oneLine(e?.message ?? e, 120)})`); }
  for (const w of near) env.log(w);
  if (near.length) void env.api('POST', `/api/tasks/${card}`, { note: `code map: ${near.map((w) => w.replace(/^warning: \S+ is /, '')).join('; ')}. Both keep running; check each other's changes at review.` }).catch(() => {});
  const save = (patch: Partial<RunRecord>) => { Object.assign(r, patch); env.update((s) => { if (s.running[card]) Object.assign(s.running[card], patch); }); };

  let resume = '';
  try {
    gitOk(repo, 'fetch', '-q', 'origin');
    const base = defaultBase(repo);
    fs.mkdirSync(env.worktreesDir, { recursive: true });
    removeWorktree(repo, dir);
    // An earlier attempt's saved branch, here or on origin, is the start; docs/runner.md "Stopped builds keep their work".
    const start = await pickStart(repo, branch, base, card);
    if (start.aside) env.log(`${card}: an earlier local tip of ${branch} is not part of this run's start; kept at ${start.aside}`);
    if (start.from === 'local') git(repo, 'worktree', 'add', dir, branch);
    else git(repo, 'worktree', 'add', '-B', branch, dir, start.from === 'origin' ? originRef(branch) : base);
    if (start.from !== 'base') {
      resume = resumeLine(branch, start.from, start.sha, base);
      env.log(`${card}: continuing from ${start.from === 'origin' ? 'origin\'s' : 'the local'} ${branch} @ ${start.sha.slice(0, 7)}`);
    }
    save({ base, start_sha: git(dir, 'rev-parse', 'HEAD'), phase: 'worktree' });
  } catch (e: any) {
    fs.appendFileSync(logFile, `worktree: ${e.message}\n`);
    await settle(env, card, r, `could not set up the worktree: ${e.message}`, false); return;
  }

  const ds = spawnSync('python3', [path.join(env.kit, 'bin/dask'), 'start', card, '--no-copy', '--tool', tool], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env.agentEnv, ...runEnv(card, r.run_id), DASK_SESSION: 'runner' } });
  if (ds.status !== 0) {
    const why = `dask start failed: ${oneLine(ds.stderr || String(ds.error), 300)}`;
    fs.appendFileSync(logFile, why + '\n');
    await settle(env, card, r, why, false); return;
  }
  const prompt = `${ds.stdout.trim()}\n\n${runnerRules(card, branch, r.base)}${resume ? `\n\n${resume}` : ''}`;
  await buildCard(env, p, r, cfg, title, { prompt, session: randomUUID(), resume: false, resumes: 0 }, t0);
}

/** A parked run woken by its card alarm: back in the running records with a fresh time window, then the same session
 *  resumes with the alarm's prompt and the run goes on as any build. */
export async function resumeCard(env: FlowEnv, w: Wake, cfg: RunnerConfig, title: string): Promise<void> {
  const t0 = new Date();
  const r: RunRecord = { ...w.record, since: t0.toISOString(), deadline: new Date(t0.getTime() + cfg.max_min * 60000).toISOString(), pid: 0, phase: 'building' };
  delete r.pending; delete r.handback; delete r.saved;
  // Back in the recovery records first: a runner that dies from here on gives the card back at its next start.
  env.update((s) => { s.running[w.card] = r; });
  try { fs.appendFileSync(r.log, `\n# ${w.card}: resumed on its card alarm (session ${w.session})\n`); } catch { /* the log line is optional */ }
  env.log(`${w.card}: resumed in session ${w.session} (resume ${w.resumes})`);
  await buildCard(env, { card: w.card, tool: r.tool, repo: r.repo, touches: r.touches }, r, cfg, title, { prompt: w.prompt, session: w.session, resume: true, resumes: w.resumes }, t0);
}

/** The build and everything after it (review, scan, push, draft PR, hand-back), or a park on a card alarm. */
async function buildCard(env: FlowEnv, p: Picked, r: RunRecord, cfg: RunnerConfig, title: string, run: { prompt: string; session: string; resume: boolean; resumes: number }, t0: Date): Promise<void> {
  const { card, tool, repo } = p;
  const { session } = run;
  const { dir, branch, log: logFile } = r;
  const save = (patch: Partial<RunRecord>) => { Object.assign(r, patch); env.update((s) => { if (s.running[card]) Object.assign(s.running[card], patch); }); };
  if (run.resume) env.update((s) => { s.running[card] = r; });

  // build
  save({ phase: 'building' });
  void env.api('POST', `/api/tasks/${card}`, { stage: 'building' }).catch(() => {});   // the card stage (best effort)
  const b = agentCommand(tool, 'build', { model: cfg.model, prompt: run.prompt, dir, session, resume: run.resume });
  fs.appendFileSync(logFile, `# ${card} build by ${tool} (${b.cmd} ${b.args.slice(0, -1).join(' ')} <prompt>) in ${dir}\n`);
  let build = await phase(env, card, r, cfg, tool, b, logFile);
  // A Claude build that exited 0 without a RESULT line ended its turn mid-work (often on a background wait): one
  // "continue" in the same session, same log and same card limits. Codex runs have no session to resume.
  if (tool === 'claude' && cfg.nudge && build.code === 0 && !build.stopped && !resultLine(build.text) && !RATE_LIMITED.test(build.raw) && !env.stopping()) {
    env.log(`${card}: claude exited without a RESULT line; one nudge to continue in session ${session}`);
    fs.appendFileSync(logFile, `\n# ${card}: nudge (continue in session ${session})\n`);
    build = await phase(env, card, r, cfg, tool, agentCommand(tool, 'build', { model: cfg.model, prompt: continuePrompt(card, branch), dir, session, resume: true }), logFile);
  }
  const result = resultLine(build.text);
  let humanSteps = humanStepsOf(build.text);
  const newCommits = commitsAfter(repo, r.start_sha, branch);
  env.log(`${card}: ${tool} ended (exit ${build.code}${build.stopped ? `, stopped: ${build.stopped}` : ''}); ${newCommits} new commit(s); ${redact(result) || 'no RESULT line'}`);

  if (await fencedStop(env, card, r)) return;
  if (env.stopping() && build.stopped) { await settle(env, card, r, 'the runner was stopped', false); return; }
  // A Claude build waiting on its card alarm: parked (claim kept, slot freed, worktree kept) until the alarm fires.
  if (tool === 'claude' && alarmOf(result) && build.code === 0 && !build.stopped && !env.stopping() && env.park
    && await env.park({ card, session, record: { ...r, pid: 0 }, title, resumes: run.resumes }, result)) {
    env.update((s) => { delete s.running[card]; s.history.push({ card, tool, started: r.since, ended: new Date().toISOString(), outcome: 'parked', detail: oneLine(result, 300), log: r.log }); s.history = s.history.slice(-50); });
    env.track(card, null);
    return;
  }
  const verdict = attemptVerdict({ code: build.code, stopped: build.stopped, result, newCommits, raw: build.raw });
  if (!verdict.ok) {
    if (verdict.kind === 'rate-limited') {
      const until = new Date(Date.now() + cfg.backoff_min * 60000).toISOString();
      env.update((s) => { s.backoff[tool] = until; countStart(s, t0, -1); });
      await settle(env, card, r, `${tool} hit a usage or rate limit; the runner waits ${cfg.backoff_min} min (until ${until})`, false, 'rate-limited');
      return;
    }
    // A reported step is listed for the human even when the run built nothing.
    try { for (const s of humanSteps) await env.api('POST', `/api/tasks/${card}`, { note: humanStepLine(s) }); }
    catch (e: any) { env.log(`${card}: a human step was not noted: ${oneLine(e.message, 200)}`); }
    if (verdict.kind === 'skipped') { await parkSkipped(env, card, r, verdict.reason); return; }
    await settle(env, card, r, verdict.reason, true); return;
  }

  void env.api('POST', `/api/tasks/${card}`, { stage: 'reviewing' }).catch(() => {});   // the card stage (best effort)
  const rv = await reviewStage(env, card, r, cfg, tool, session, logFile, save);
  if (!rv) return;
  if (await fencedStop(env, card, r)) return;
  humanSteps = mergeHumanSteps([...humanSteps, ...rv.fixTexts.flatMap(humanStepsOf)]);
  if (env.stopping()) { await settle(env, card, r, 'the runner was stopped', false); return; }

  // secret scan, push, draft PR
  save({ phase: 'pushing' });
  const baseName = r.base.replace(/^origin\//, '');
  if (!pushableBranch(branch, r.base)) { await settle(env, card, r, 'refusing to push a default branch', false); return; }
  const gl = env.which('gitleaks');
  if (!gl) { await settle(env, card, r, 'gitleaks is not installed (brew install gitleaks); nothing was pushed', false); return; }
  const scan = spawnSync(gl, ['git', '--no-banner', '--redact', '--log-opts', `${r.base}..${branch} ${MERGE_DIFFS}`, dir], { encoding: 'utf8', timeout: 180_000 });
  // An exit 0 counts only with a scan that read the commits (scannedClean): gitleaks also exits 0 when its git log fails.
  if (scan.status !== 0 || !scannedClean(`${scan.stdout ?? ''}\n${scan.stderr ?? ''}`)) { await settle(env, card, r, 'gitleaks flagged the new commits (or failed); nothing was pushed', true); return; }
  // The scan made no board request: another run may have claimed the card meanwhile. Ask before the branch or PR moves.
  const owner = await runOwner(env, card, r, true);
  if (owner !== 'held') {
    keepLocalOnly.add(r);
    await settle(env, card, r, owner === 'lost' ? FENCED : 'could not confirm with the board that this run still holds the card; nothing was pushed', false); return;
  }
  if (env.stopping()) { await settle(env, card, r, 'the runner was stopped', false); return; }
  let pr = '';
  try {
    git(dir, 'push', '-u', 'origin', `refs/heads/${branch}:refs/heads/${branch}`);
    // Only an open PR is this work's: a closed or merged one of an earlier attempt never takes the hand-back to review.
    const have = spawnSync('gh', ['pr', 'view', branch, '--json', 'url,state', '-q', 'select(.state == "OPEN") | .url'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    pr = have.status === 0 ? have.stdout.trim() : '';
    if (pr) {
      if (!updateOpenPr(env, card, dir, pr, rv)) { await settle(env, card, r, `${pr} could not be put back to draft`, true); return; }
    } else {
      const body = prBody({ summary: result.replace(/^RESULT:\s*/, '') || `Built by ${TOOL_NAME[tool]} for ${card}.`, card, note: rv.note, open: rv.open, blocked: rv.blocked, followUps: rv.followUps, skipped: humanSteps.map((s) => `${s.step}${s.why ? `: ${s.why}` : ''}`), actor: env.actor });
      const c = spawnSync('gh', ['pr', 'create', '--draft', '--base', baseName, '--head', branch, '--title', `${card}: ${title}`.slice(0, 200), '--body', body], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
      if (c.status !== 0) throw new Error(`gh pr create: ${oneLine(c.stderr || c.stdout || String(c.error), 300)}`);
      pr = c.stdout.trim().split('\n').pop() ?? '';
    }
    if (!/^https:\/\/\S+$/.test(pr)) throw new Error(`gh gave no PR URL (${oneLine(pr, 100)})`);
  } catch (e: any) {
    fs.appendFileSync(logFile, `\n# ${e.message}\n`);
    await settle(env, card, r, `push or PR failed: ${e.message}`, false); return;
  }
  const summary = oneLine(result.replace(/^RESULT:\s*/, '') || `${commitsAfter(repo, r.base, branch)} commit(s) by ${TOOL_NAME[tool]}`, 300);
  await handBack(env, card, r, pr, title, summary, rv.note, rv.open, rv.blocked, humanSteps.map(humanStepLine));
}


// ---------- spec runs ----------

export interface SpecRunEnv extends FlowEnv {
  viewsDir: string;
  cacheDir: string;
  families: Record<string, string>;
}

/** One spec run of the runner (docs/specs.md): claim the card as the runner (not as a tool, so neither tool enters the
 *  claim history and the drafter may write its answer key), open a read-only view of the project's default branch, run
 *  the draft/review loop, then give the card back with what happened as its note. Nothing is pushed, no branch is made
 *  and the project's checkout is never written: the spec goes to the board and the note to the card. */
export async function runSpecCard(env: SpecRunEnv, p: SpecPicked, cfg: RunnerConfig, title: string): Promise<void> {
  const { card, drafter, reviewer } = p;
  const t0 = new Date();
  const job = `spec-${randomUUID()}`;
  fs.mkdirSync(env.runsDir, { recursive: true });
  const logFile = path.join(env.runsDir, `${card}-spec-${stamp(t0)}.log`);
  let claimed: any;
  try {
    claimed = await env.api('POST', `/api/tasks/${card}/claim`, { who: env.actor, note: `claim: #${job} open (runner spec, ${env.machine}, ${drafter} drafts${reviewer ? `, ${reviewer} reviews` : ''})` });
  } catch (e: any) { env.log(`${card}: not claimed for spec: ${e.message}`); return; }
  const r: RunRecord = {
    kind: 'spec', tool: drafter, run_id: String(claimed?.run_id ?? ''), attempt: Number(claimed?.attempt ?? 0), job, machine: env.machine,
    since: t0.toISOString(), deadline: new Date(t0.getTime() + cfg.max_min * 60000).toISOString(), log: logFile,
    touches: [], repo: '', dir: '', branch: '', base: '', start_sha: '', pid: 0, phase: 'speccing',
  };
  env.update((s) => { s.running[card] = r; countStart(s, t0, 1); });
  const save = (patch: Partial<RunRecord>) => { Object.assign(r, patch); env.update((s) => { if (s.running[card]) Object.assign(s.running[card], patch); }); };
  env.log(`${card}: claimed for spec as ${env.actor} (run ${r.run_id}); ${drafter} drafts${reviewer ? `, ${reviewer} reviews` : ', no reviewer here'}; log ${logFile}`);

  const src = repoSource(p.repo);
  let view;
  try {
    if (!src) throw new Error(`project ${p.goal} has no repo`);
    view = openRepoView(src, env.viewsDir, env.cacheDir, card, env.which('gh'));
    save({ repo: view.repo, dir: view.dir, base: view.base, start_sha: view.sha });
    fs.appendFileSync(logFile, `# ${card} spec run: read-only view of ${view.label} at ${view.base} (${view.sha}) in ${view.dir}${view.note ? `; ${view.note}` : ''}\n`);
  } catch (e: any) {
    fs.appendFileSync(logFile, `view: ${e.message}\n`);
    await settle(env, card, r, `spec run: could not read the project's code: ${e.message}`, false); return;
  }
  let body = '';
  try { body = (await env.api('GET', `/api/tasks/${card}?log=0`))?.body ?? ''; } catch { /* the card text stays empty */ }
  const hit: { tool: Tool | null } = { tool: null };
  const run = async (tool: Tool, prompt: string, label: string): Promise<AgentRun> => {
    const res = await phase(env, card, r, cfg, tool, agentCommand(tool, 'spec', { model: cfg.model, prompt, dir: view!.dir, session: randomUUID() }), logFile.replace(/\.log$/, `.${label}.log`));
    if (res.code !== 0 && RATE_LIMITED.test(res.raw)) hit.tool = tool;
    return res;
  };
  let out;
  try {
    out = await specLoop({
      card, title, goal: p.goal, lane: p.lane, cardText: body, view, drafter, author: `${drafter}@${env.machine}`,
      reviewer: reviewer ? { tool: reviewer, actor: `${reviewer}@${env.machine}` } : null,
      noReviewer: env.which(drafter === 'claude' ? 'codex' : 'claude') ? 'Claude and Codex are one model family in this board\'s config (families)' : `only ${SPEC_TOOL_NAME[drafter]} is installed on ${env.machine}; a Mac with the other harness (or a person) must review it`,
      families: env.families, run, api: env.api, log: env.log,
    });
  } catch (e: any) {
    await settle(env, card, r, `spec run failed: ${oneLine(e.message, 300)}`, false); return;
  }
  if (env.stopping()) { await settle(env, card, r, 'the runner was stopped', false); return; }
  if (hit.tool) {
    const until = new Date(Date.now() + cfg.backoff_min * 60000).toISOString();
    const tool: Tool = hit.tool;
    env.update((s) => { s.backoff[tool] = until; countStart(s, t0, -1); });
    env.log(`${card}: ${tool} hit a usage or rate limit during the spec run; it waits ${cfg.backoff_min} min (until ${until})`);
  }
  // Failure memory (by the card text's hash): a run that stored nothing and recorded no review counts; any progress clears.
  if (!out.progressed && !hit.tool) {
    const at = new Date().toISOString();
    env.update((s) => { const f = s.spec_failures ??= {}; const prev = f[card]; f[card] = { hash: p.hash ?? '', count: prev && prev.hash === (p.hash ?? '') ? prev.count + 1 : 1, at }; });
    out.note += ` Spec run failed on card text ${(p.hash ?? '').slice(0, 8)}; after ${SPEC_RETRIES} such runs it waits until the card changes.`;
  } else if (out.progressed) env.update((s) => { if (s.spec_failures) delete s.spec_failures[card]; });
  fs.appendFileSync(logFile, `# ${out.note}\n`);
  save({ phase: 'releasing', pending: { reason: out.note, count: false } });
  try {
    await env.api('POST', `/api/tasks/${card}/release`, { run_id: r.run_id, note: `claim: #${job} closed (runner spec). ${out.note} Log: ${logFile}` });
  } catch (e: any) {
    if (!(e instanceof BoardError) || e.status >= 500) { env.log(`${card}: spec release failed (${e.message}); will retry`); return; }
    env.log(`${card}: spec release refused: ${e.message}`);
  }
  closeRepoView(r.repo, r.dir);
  env.log(`${card}: ${out.note}`);
  history(env, card, r, out.state === 'ready' ? 'spec-ready' : 'spec-draft', out.note);
}
