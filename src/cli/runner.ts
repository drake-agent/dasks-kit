// dasks-runner: works ready cards on this machine without you. Each look takes the board's ready cards (open, unclaimed,
// deps done, spec ready), keeps those in lane claude or codex whose project has a local repo (config.json
// projects[].repo), and works each one (src/lib/run-flow.ts): claim, worktree on branch dasks/<card>, a headless build,
// a review by the other model (at most 2 passes, one fix between them), a gitleaks scan, a push and a DRAFT PR, then the card goes back
// to you in review. It never merges, never pushes the default branch and never force-pushes.
//   dasks-runner            loop: look every runner.poll_minutes
//   dasks-runner --once     one look, work at most runner.max_parallel cards, then exit
//   dasks-runner --status   on/off, current cards, today's count, backoff, last 5 results
// Settings and project checkouts come from the board's config.json on the board's Mac; on a Mac that joined a fleet
// (install.sh --join) from ~/.dasks/runner.json, which has the same `runner` and `projects` keys (DASKS_RUNNER_CONFIG
// names another file). Every look, and every minute between, it posts a heartbeat to the board (docs/fleet.md).
import fs from 'node:fs';
import path from 'node:path';
import { boardRoot, configFile } from '../lib/config.ts';
import { authHeader, boardUrl, dasksHome, machineName } from '../lib/connection.mjs';
import { isTool, type Tool } from '../lib/agent-command.ts';
import { countAllOpenPrs, prHolds, type PrCount } from '../lib/open-pr-count.ts';
import { cardTouches, isMainFix, pickCards, pickSpecCards, type Candidate, type SpecCandidate } from '../lib/runner-schedule.ts';
import { projectRepos, runnerConfig, type RunnerConfig } from '../lib/runner-settings.ts';
import { emptyState, parseRunnerState, type RunnerState, type RunRecord, startedToday } from '../lib/runner-state.ts';
import { parkStatus, readParkKey } from '../lib/skip-park.ts';
import { closeSuperseded, ghIo } from '../lib/rethink.ts';
import { BoardError, type FlowEnv } from '../lib/flow-env.ts';
import { isThere } from '../lib/git-checkouts.ts';
import { breakAbandoned } from '../lib/write-commit.ts';
import { oneLine } from '../lib/proc.ts';
import { FENCED, routeCard } from '../lib/run-claim.ts';
import { settle } from '../lib/run-end.ts';
import { endRecord } from '../lib/run-record.ts';
import { finishRun, staysParked } from '../lib/run-recovery.ts';
import { resumeCard, runCard } from '../lib/run-flow.ts';
import { runSpecCard, type SpecRunEnv } from '../lib/run-spec.ts';
import { alarmParker, alarmPollMs, dropParked, parkedCards, parkedRunFor, readParked } from '../lib/alarm-park.ts';
import { familyOf } from '../lib/spec-state.ts';
import { cardHash, specCacheDir, specViewsDir } from '../lib/spec-flow.ts';
import { groupAlive, type Supervised } from '../lib/supervise.ts';
import { secretGate } from '../lib/secret-gate.ts';
import { versionHolds } from '../lib/version-mode.ts';
import { applyUpdate, boardDbCopy, mayUpdate, planUpdate } from '../lib/self-update.ts';
import { codemapCache } from '../lib/codemap/map.ts';
import { cardFingerprint, isBreakerTripped, loadBreaker, recordBreakerFailure, recordBreakerSuccess } from '../lib/circuit-breaker.ts';
import { isHeavyCard } from '../lib/build-queue.ts';
import { ensureNoIndex } from '../lib/worktree-hygiene.ts';
import { execFileSync, spawn } from 'node:child_process';
import { codeOf, fieldsOf, messageOf, parseJson } from '../lib/unknown.ts';
import { answerOf, cardReply, readSpec, type ReadyReply, readyReply, refusalOf } from '../lib/board-replies.ts';
import { DEFAULT_RUNNER_POLICY, policyReply, type ResolvedRunnerPolicy, type RunnerPolicy } from '../lib/runner-config.ts';

const KIT = path.resolve(import.meta.dirname, '../..');
const HOME = dasksHome();
const STATE_DIR = path.join(HOME, 'runner');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const BREAKER_FILE = path.join(STATE_DIR, 'breaker.json');
const LOCK_FILE = path.join(STATE_DIR, 'lock');
/** Builds parked on a card alarm (src/lib/alarm-park.ts): claim kept, slot free, resumed when the alarm fires. */
const PARKED_FILE = path.join(STATE_DIR, 'parked.json');
const BOARD_TIMEOUT_MS = Number(process.env.DASKS_RUNNER_BOARD_TIMEOUT_MS) || 60_000;
const ROOT = boardRoot();

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
/** Each project clone's import map at its default branch (docs/runner.md "Code map"), kept in ~/.dasks/runner/codemap/. */
const codemap = codemapCache(path.join(STATE_DIR, 'codemap'), log);

function runnerConfigFile(): string {
  if (process.env.DASKS_RUNNER_CONFIG) return process.env.DASKS_RUNNER_CONFIG;
  const local = path.join(HOME, 'runner.json');
  return fs.existsSync(local) ? local : configFile(ROOT);
}
function configDoc(): Record<string, unknown> {
  const f = runnerConfigFile();
  try { return fieldsOf(parseJson(fs.readFileSync(f, 'utf8'))); } catch (e) { if (codeOf(e) === 'ENOENT') return {}; throw new Error(`config ${f}: ${messageOf(e)}`); }
}
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(KIT, 'package.json'), 'utf8')).version as string; } catch { return ''; } })();
/** The kit's commit, so `dasks fleet` can tell who is behind ('' outside a git clone). */
const COMMIT = (() => { try { return execFileSync('git', ['-C', KIT, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } })();
/** Why the last update check held, for the heartbeat and --status ('' = nothing held it). */
let updateNote = '';

/** One heartbeat: who this runner is, what it can run and what it is working now. A failure is logged once per kind. */
let beatSaid = '';
async function heartbeat(): Promise<void> {
  let cfg: RunnerConfig;
  try { cfg = runnerConfig(configDoc()); } catch { return; }
  const env = flowEnv(cfg);
  try {
    await env.api('POST', '/api/fleet/heartbeat', { machine: env.machine, harnesses: (['claude', 'codex'] as Tool[]).filter((t) => which(t)), slots: cfg.max_parallel,
      cards: Object.keys(loadState().running).sort(), version: COMMIT ? `${VERSION}+${COMMIT}` : VERSION, enabled: cfg.enabled, ...(updateNote ? { update: updateNote } : {}) });
    beatSaid = '';
  } catch (e) {
    const why = e instanceof BoardError ? `${e.status}` : 'unreachable';
    if (beatSaid !== why) log(`heartbeat not taken (${oneLine(messageOf(e), 200)})`);
    beatSaid = why;
  }
}

// ---------- state + lock ----------
/** The runner's records as stored, and what in them cannot be read ('' = nothing). Missing = a fresh start. Reads only. */
function readState(): { state: RunnerState; damage: string } {
  let text: string;
  try { text = fs.readFileSync(STATE_FILE, 'utf8'); } catch (e) { if (codeOf(e) === 'ENOENT') return { state: emptyState(), damage: '' }; throw e; }
  let stored: unknown;
  try { stored = parseJson(text); } catch (e) { return { state: emptyState(), damage: messageOf(e) }; }
  const { state, problems } = parseRunnerState(stored);
  return { state, damage: problems.join('; ') };
}
/** The records, for the runner itself. A damaged file is first copied to state.json.corrupt-<time>, as it was found: it may
 *  name agents still running and cards still claimed. The records that can be read stay in use, so their cards are still
 *  given back. While such a copy is there the runner starts no card (stateHold) until a human has looked at it and
 *  removed it. */
function loadState(): RunnerState {
  const { state, damage } = readState();
  if (!damage) return state;
  const aside = `${STATE_FILE}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(STATE_FILE, aside, fs.constants.COPYFILE_EXCL);
  writeState(state);
  log(`runner state ${STATE_FILE} is damaged (${oneLine(damage, 200)}): kept as ${aside}; no new cards until it is resolved`);
  return state;
}
function writeState(s: RunnerState): void {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1) + '\n');
  fs.renameSync(tmp, STATE_FILE);
}
/** Corrupt state files kept aside, and what to do about them ('' = none: the runner may start cards). */
function stateHold(): string {
  let kept: string[] = [];
  try { kept = fs.readdirSync(STATE_DIR).filter((f) => /^state\.json\.corrupt-/.test(f)).map((f) => path.join(STATE_DIR, f)); } catch { /* no dir yet */ }
  return kept.length ? `runner state was unreadable and is kept at ${kept.join(', ')}: no new cards until a human resolves it. `
    + 'Read it, stop any agent it names that still runs, give back on the board any card it claimed (dask release <card>), then delete the file.' : '';
}
function update(fn: (s: RunnerState) => void): RunnerState {
  const s = loadState();
  fn(s);
  writeState(s);
  return s;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return codeOf(e) === 'EPERM'; } };
function lockHolder(): number | null {
  try { const pid = Number(fs.readFileSync(LOCK_FILE, 'utf8').trim()); return pid > 0 && alive(pid) ? pid : null; } catch { return null; }
}
function takeLock(): void {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  // The lock appears with its number already in it: a runner that is stopped halfway has taken nothing.
  const made = `${LOCK_FILE}.${process.pid}`;
  for (let i = 0; i < 3; i++) {
    try { fs.writeFileSync(made, String(process.pid)); try { fs.linkSync(made, LOCK_FILE); } finally { fs.rmSync(made, { force: true }); } return; }
    catch (e) {
      if (codeOf(e) !== 'EEXIST') throw e;
      const pid = lockHolder();
      if (pid) { console.error(`dasks-runner: another runner is running on this machine (pid ${pid}); stop it first`); process.exit(1); }
      if (!breakAbandoned(LOCK_FILE, LOCK_FILE)) break;
    }
  }
  console.error(`dasks-runner: another runner is starting on this machine, or its lock cannot be read: ${LOCK_FILE}. Try again in a few seconds; if this stays and no runner runs, delete that file`); process.exit(1);
}
const dropLock = () => { try { if (Number(fs.readFileSync(LOCK_FILE, 'utf8')) === process.pid) fs.rmSync(LOCK_FILE); } catch { /* gone */ } };

function which(cmd: string): string | null {
  for (const d of (process.env.PATH || '').split(':')) { const p = path.join(d || '.', cmd); try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch { /* next */ } }
  return null;
}

// ---------- board ----------
function flowEnvBase(cfg: RunnerConfig): FlowEnv { const { park: _p, ...env } = flowEnv(cfg); return env; }
/** What starts at a look: this machine's own settings, else the board's policy for it, else the defaults. */
function startRules(cfg: RunnerConfig, policy: RunnerPolicy = DEFAULT_RUNNER_POLICY): Pick<RunnerPolicy, 'hold_import_overlap' | 'split_heavy_queue' | 'max_heavy_parallel' | 'breaker'> {
  return {
    hold_import_overlap: cfg.hold_import_overlap ?? policy.hold_import_overlap,
    split_heavy_queue: cfg.split_heavy_queue ?? policy.split_heavy_queue,
    max_heavy_parallel: cfg.max_heavy_parallel ?? policy.max_heavy_parallel,
    breaker: { enabled: cfg.breaker?.enabled ?? policy.breaker.enabled, threshold: cfg.breaker?.threshold ?? policy.breaker.threshold },
  };
}
function flowEnv(cfg: RunnerConfig, policy?: RunnerPolicy): FlowEnv {
  const machine = cfg.machine || machineName();
  const actor = `runner@${machine}`;
  const url = boardUrl();
  const { breaker } = startRules(cfg, policy);
  const env: FlowEnv = {
    kit: KIT, runsDir: path.join(HOME, 'runs'), worktreesDir: path.join(HOME, 'worktrees'), machine, actor, boardUrl: url,
    agentEnv: { DASKS_URL: url, DASKS_MACHINE: machine },
    api: async (method, route, body, as) => {
      // A write to a card this runner works names the card's run (X-Dasks-Run, docs/api.md "Run fencing").
      const card = method !== 'GET' ? routeCard(route) : '';
      const run = card ? String(loadState().running[card]?.run_id ?? '') || parkedRunFor(route, parkedRun(card)) : '';
      // A board that stops answering must not hold up the look or the heartbeat forever.
      const r = await fetch(url + route, { method, signal: AbortSignal.timeout(BOARD_TIMEOUT_MS), headers: { 'X-Dasks-Actor': as ?? actor, ...authHeader(), ...(run ? { 'X-Dasks-Run': run } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await r.text();
      try { return answerOf(`${method} ${route}`, r.status, text); }
      catch (e) {
        if (run && e instanceof BoardError && e.status === 409 && refusalOf(e.body).rule === 'stale-run') fenceRun(card, run);
        throw e;
      }
    },
    update, log, which,
    tickMs: Number(process.env.DASKS_RUNNER_TICK_MS || 1000),
    graceMs: Number(process.env.DASKS_RUNNER_GRACE_MS || 3000),
    activityMs: Number(process.env.DASKS_RUNNER_ACTIVITY_MS || 30_000),
    stopping: () => stopping,
    track: (card, agent) => { if (agent) active.set(card, agent); else active.delete(card); },
    rethinks: cfg.rethinks,
    codemap: (repo) => codemap.view(repo),
    liveMs: Number(process.env.DASKS_RUNNER_LIVE_MS ?? 15_000),
    fenced: (_card, runId) => fencedRuns.has(runId),
    // A build parks on its card alarm only while this runner looks for fired alarms (the loop mode; not --once, not
    // DASKS_RUNNER_ALARM_MS=0).
    ...(alarmPollMs(process.env.DASKS_RUNNER_ALARM_MS) && !onceMode ? { park: (run: Parameters<NonNullable<FlowEnv['park']>>[0], result: string) => parkerFor(cfg).park(run, result) } : {}),
  };
  env.onFailure = async (card, reason, elapsedMs) => {
    if (!breaker.enabled) return;
    const res = await recordBreakerFailure({
      file: BREAKER_FILE,
      card,
      reason,
      elapsedMs,
      threshold: breaker.threshold,
      getFingerprint: async () => {
        const t = cardReply(await env.api('GET', `/api/tasks/${card}?log=0`).catch(() => null));
        const info = await cardInfo(env, card);
        if (!info) throw new Error('the card or its spec could not be read');
        return cardFingerprint({
          status: t?.status,
          lane: t?.lane,
          title: t?.title,
          specText: info.hasSpec ? info.text : undefined,
          body: info.hasSpec ? undefined : (t?.body ?? info.text),
          touches: cardTouches(info.text),
          spec_state: t?.spec_state,
        });
      },
      postTripNote: async (note) => {
        await env.api('POST', `/api/tasks/${card}`, { note });
      },
    });
    if (res.newlyTripped) log(`${card}: circuit-breaker tripped after ${res.entry?.failures} failures (${oneLine(reason, 160)})`);
  };
  env.onSuccess = async (card) => {
    await recordBreakerSuccess(BREAKER_FILE, card);
  };
  return env;
}

/** Runs the board fenced off (a write of theirs answered 409 stale-run): their agent is stopped and the run ends
 *  without pushing or handing back (run-end.ts fencedStop). Keyed by run id, so a later claim of the card starts clean. */
const fencedRuns = new Set<string>();
function fenceRun(card: string, run: string): void {
  if (fencedRuns.has(run)) return;
  fencedRuns.add(run);
  log(`${card}: run ${run} is fenced off (another run claimed the card); stopping it`);
  active.get(card)?.stop(FENCED);
}

/** The run of a card parked here on its alarm ('' when none): its ack, alive beat and release name that run too. */
function parkedRun(card: string): string {
  try { return String(readParked(PARKED_FILE).find((p) => p.card === card)?.record.run_id ?? ''); } catch { return ''; }
}

/** The card alarm steps of this runner (src/lib/alarm-park.ts): park a build that waits on its alarm, resume it when
 *  the alarm fires (a free slot permitting), give the card back when the alarm is gone. This park (parked.json) is apart
 *  from the skipped-run park in the runner state: neither reads nor clears the other. */
function parkerFor(cfg: RunnerConfig) {
  const env = flowEnvBase(cfg);
  return alarmParker({
    api: (method, route, body) => env.api(method, route, body), actor: env.actor, machine: env.machine, file: PARKED_FILE, log,
    live: () => new Set([...working.keys(), ...Object.keys(loadState().running)]),
    free: () => (stopping || !cfg.enabled || stateHold() ? 0 : Math.max(0, cfg.max_parallel - Object.keys(loadState().running).length)),
    start: (p, prompt) => {
      const job = resumeCard(flowEnv(cfg), { card: p.card, record: p.record, session: p.session, prompt, resumes: p.resumes }, cfg, p.title)
        .catch((e) => log(`${p.card}: resumed run failed: ${e?.stack || e}`)).finally(() => working.delete(p.card));
      working.set(p.card, job);
    },
    // Among the running records first, with what is decided: from there it is tried again until the board confirms it (retryPending),
    // as any other release, so the parked entry may go whatever comes of this try.
    release: async (p, note) => {
      const r: RunRecord = { ...p.record, pid: 0 };
      update((s) => { s.running[p.card] = r; });
      const job = settle(env, p.card, r, note, false).then(() => {}, (e) => log(`${p.card}: not given back yet (${oneLine(messageOf(e), 200)}); will retry`)).finally(() => working.delete(p.card));
      working.set(p.card, job);
      await job;
    },
    exists: (p) => fs.existsSync(p.record.dir),
  });
}

/** A card's text (its spec, else, when the board says that it has none, the board body) and its answer key's authors (Acceptance
 *  tests, Oracle). Null when the board cannot say: without them its paths and the answer key's rule would be a guess. */
async function cardInfo(env: FlowEnv, id: string): Promise<{ text: string; authors: string[]; hasSpec: boolean } | null> {
  try {
    const sp = await readSpec(env.api, id);
    if (sp) return { text: sp.text, authors: sp.keyAuthors, hasSpec: true };
    const { id: of, body } = fieldsOf(await env.api('GET', `/api/tasks/${id}?log=0`));
    return of === id && typeof body === 'string' ? { text: body, authors: [], hasSpec: false } : null;
  } catch { return null; }
}

// ---------- the loop ----------
const active = new Map<string, Supervised>();
const working = new Map<string, Promise<void>>();
const lastSkip = new Map<string, string>();
/** Say why a card is not started, once until the reason changes. */
function saySkip(card: string, why: string): void {
  if (lastSkip.get(card) === why) return;
  lastSkip.set(card, why);
  log(`${card}: skipped: ${why}`);
}
let fixSpecSaid = false;
let stopping = false;
/** `--once`: no alarm poll runs, so no build is parked on its alarm. */
let onceMode = false;
let disabledSaid = false;
let holdSaid = '';

/** Go on with every recorded run that nobody works (src/lib/run-recovery.ts): one that waited for the board, gh or origin, or whose
 *  run failed on the way. One that fails again does not hold up the others. */
async function retryPending(env: FlowEnv, said = ''): Promise<void> {
  for (const card of Object.keys(loadState().running)) {
    const r = loadState().running[card];
    if (!r || working.has(card) || stopping) continue;
    const job = finishRun(env, card, r).then((over) => { if (over && said) log(`${card}: ${said}`); }, (e) => log(`${card}: not finished yet (${oneLine(messageOf(e), 200)}); will retry`)).finally(() => working.delete(card));
    working.set(card, job);
    await job;
  }
}

/** Done rethink cards close their old card (src/lib/rethink.ts). A line is logged once until it changes; a failed read
 *  only skips this look. */
const closeSaid = new Set<string>();
const rethinksFinished = new Set<string>();
async function supersede(env: FlowEnv): Promise<void> {
  let lines: string[];
  try { lines = await closeSuperseded(env, ghIo(which('gh')), rethinksFinished); } catch (e) { lines = [`rethink close pass skipped (${oneLine(messageOf(e), 200)})`]; }
  for (const l of lines) if (!closeSaid.has(l)) log(l);
  closeSaid.clear(); for (const l of lines) closeSaid.add(l);
}

/** PR-first: count the open PRs of each repo that has a card to start; a repo over runner.pr_limit is held. A count that
 *  fails (no gh, not logged in, no GitHub remote) holds nothing; it is logged once until the reason changes. */
const prSaid = new Map<string, string>();
async function prFirst(cfg: RunnerConfig, cands: Candidate[], repos: Map<string, string>): Promise<Map<string, string>> {
  if (cfg.pr_limit <= 0) return new Map();
  const want = [...new Set(cands.filter((c) => isTool(c.lane)).map((c) => repos.get(c.goal)).filter((r): r is string => !!r))];
  // Async and a few at a time: kill timers and heartbeats keep running while gh is slow.
  const counts: Map<string, PrCount> = await countAllOpenPrs(want, which('gh'), { timeoutMs: Number(process.env.DASKS_PR_COUNT_TIMEOUT_MS) || undefined });
  for (const [repo, c] of counts) {
    const said = c.ok ? (c.open > cfg.pr_limit ? `over ${c.open}` : 'under') : `fail ${c.why}`;
    if (prSaid.get(repo) === said) continue;
    if (!c.ok) log(`${repo}: open PRs not counted (${c.why}); PR-first limit not applied`);
    else if (c.open > cfg.pr_limit) log(`${repo}: ${c.open} open PRs, over runner.pr_limit ${cfg.pr_limit}: no new cards for this repo until some merge or close`);
    else if (prSaid.get(repo)?.startsWith('over')) log(`${repo}: ${c.open} open PRs, within runner.pr_limit ${cfg.pr_limit} again: new cards start`);
    prSaid.set(repo, said);
  }
  return prHolds(counts, cfg.pr_limit);
}

async function fetchRemotePolicy(env: FlowEnv): Promise<ResolvedRunnerPolicy | null> {
  try {
    return policyReply(await env.api('GET', `/api/runner-config?host=${encodeURIComponent(env.machine)}`));
  } catch { return null; }
}

/** One look at the board: what every step of it works with. */
interface Look {
  env: FlowEnv;
  cfg: RunnerConfig;
  rules: ReturnType<typeof startRules>;
  doc: Record<string, unknown>;
  /** The whole queue (open, unclaimed, deps done): ready specs are built, the rest may get a spec (runner.spec). */
  queue: ReadyReply[];
  /** Project → its clone here. */
  repos: Map<string, string>;
  tools: Set<Tool>;
}
const needsSpec = (r: ReadyReply) => r.spec_state === 'none' || r.spec_state === 'draft';
/** Is the card for a tool the runner knows, in a project with a clone here? */
const isWorkable = ({ repos }: Pick<Look, 'repos'>, r: ReadyReply) => isTool(r.lane) && repos.has(r.goal);

/** May this runner start anything? Not while a damaged state file waits for a human, nor when it is off. */
function mayStart(cfg: RunnerConfig): boolean {
  const hold = stateHold();
  if (hold && holdSaid !== hold) log(hold);
  holdSaid = hold;
  if (hold) return false;
  if (!cfg.enabled && !disabledSaid) log('runner is off (config.json runner.enabled is false); nothing to do');
  disabledSaid = !cfg.enabled;
  return cfg.enabled;
}

/** The ready cards as the schedule compares them. One whose card or spec cannot be read is left out. */
async function buildCandidates(l: Look, parked: Map<string, string>): Promise<Candidate[]> {
  const breaker = l.rules.breaker.enabled ? loadBreaker(BREAKER_FILE) : null, now = Date.now();
  const out: Candidate[] = [];
  for (const r of l.queue.filter((x) => x.spec_state === 'ready')) {
    const eligible = isWorkable(l, r);
    const info = eligible ? await cardInfo(l.env, r.id) : { text: '', authors: [], hasSpec: false };
    if (!info) { saySkip(r.id, 'the card or its spec could not be read'); continue; }
    const touches = eligible ? cardTouches(info.text) : [];
    const entry = eligible ? breaker?.entries[r.id] : undefined;
    const isBroken = !!entry?.tripped && isBreakerTripped(entry, cardFingerprint({
      status: r.status || 'todo', lane: r.lane, title: r.title, specText: info.hasSpec ? info.text : undefined, body: info.hasSpec ? undefined : info.text, touches, spec_state: r.spec_state,
    }), now);
    out.push({ id: r.id, goal: r.goal, lane: r.lane, priority: r.priority, spec_state: r.spec_state, spec_by: r.spec_by, answer_key_by: info.authors, kind: r.kind, pushed: r.pushed, milestone: r.milestone, version_target: r.version_target, touches,
      ...(isMainFix(r) ? { main_fix: true } : {}), ...(parked.has(r.id) ? { parked: parked.get(r.id) } : {}),
      ...(isBroken ? { breaker: `circuit-breaker: parked after ${entry.failures} failed runs (${entry.last_reason}); edit card or spec to re-arm` } : {}),
      ...(eligible && isHeavyCard({ touches, text: info.text }) ? { heavy: true } : {}) });
  }
  return out;
}

/** Why a card given back while a process may still write in its worktree here waits (src/lib/run-end.ts). Forgotten once the process or
 *  the folder is gone: the build then clears the worktree as any other. */
function checkWriters(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [card, { dir, pid }] of Object.entries(loadState().writers ?? {})) {
    let isGone = !groupAlive(pid);
    try { isGone ||= !isThere(dir); } catch { /* nobody can say: not gone then */ }
    if (!isGone) out.set(card, `process ${pid} may still write in its worktree at ${dir}: stop that process, or move the folder away`);
    else update((s) => { delete s.writers?.[card]; });
  }
  return out;
}

/** Start the builds that fit now; answers how many started. */
async function startBuilds(l: Look, cands: Candidate[], held: Map<string, string>, state: RunnerState, now: Date): Promise<number> {
  const { env, cfg, rules, repos } = l;
  const running = Object.entries(state.running).map(([card, r]) => ({ card, tool: r.tool, repo: r.repo, touches: r.touches, ...(r.heavy ? { heavy: true } : {}) }));
  // A red main's fix card still waiting for its spec takes the next free slot: no other build starts this look.
  const fixSpecWaits = cfg.spec && l.queue.some((r) => isMainFix(r) && needsSpec(r) && isWorkable(l, r));
  if (fixSpecWaits && !fixSpecSaid) log('a red main\'s fix card waits for its spec: only fix cards start until it has one');
  fixSpecSaid = fixSpecWaits;
  // A card parked here on its alarm is never started again as a new run (it would take over its worktree).
  const alarmParked = parkedCards(PARKED_FILE), writers = checkWriters();
  for (const c of cands) if (writers.has(c.id)) saySkip(c.id, writers.get(c.id)!);
  const { picked, skipped } = pickCards({
    ready: (fixSpecWaits ? cands.filter((c) => c.main_fix) : cands).filter((c) => !alarmParked.has(c.id) && !writers.has(c.id)),
    running, cfg, startedToday: startedToday(state, now), tools: l.tools, backoff: state.backoff, repos, now, held, machine: env.machine,
    codemap: (repo) => codemap.view(repo), holdImportOverlap: rules.hold_import_overlap, splitHeavyQueue: rules.split_heavy_queue, maxHeavyParallel: rules.max_heavy_parallel,
  });
  for (const s of skipped) saySkip(s.card, s.why);
  let started = 0;
  for (const p of picked) {
    if (!fs.existsSync(path.join(p.repo, '.git'))) { saySkip(p.card, `repo ${p.repo} is not a git checkout`); continue; }
    const secrets = await secretGate(env, p.card, p.tool);   // a card whose secrets are not ready is not started (docs/secrets.md)
    if (secrets) { saySkip(p.card, secrets); continue; }
    started++;
    work(p.card, 'run', runCard(env, p, cfg, titleOf(l, p.card)));
  }
  return started;
}
const titleOf = (l: Look, card: string) => l.queue.find((r) => r.id === card)?.title ?? '';
/** Keep a card's run until it is over; one that throws is only logged. */
function work(card: string, what: string, run: Promise<void>): void {
  lastSkip.delete(card);
  working.set(card, run.catch((e) => log(`${card}: ${what} failed: ${e?.stack || e}`)).finally(() => working.delete(card)));
}

/** The spec pass (docs/specs.md): start the spec runs that fit now for these cards. */
async function startSpecs(l: Look, cards: ReadyReply[], held: Map<string, string>, failures: RunnerState['spec_failures'], now: Date): Promise<void> {
  const { env, cfg, tools, repos } = l, families = familiesOf(l.doc);
  const cands: SpecCandidate[] = [];
  for (const r of cards) {
    let reviewed = false, authorFamily: string | null = null, hash = '';
    try {
      const t = cardReply(await env.api('GET', `/api/tasks/${r.id}?log=0`));
      const sp = r.spec_state === 'draft' ? await readSpec(env.api, r.id) : null;
      if (r.spec_state === 'draft' && !sp) continue; // gone since the queue was read
      if (sp) {
        reviewed = !!t?.spec_review && t.spec_review.spec_version === sp.version;
        const by = sp.testsBy || sp.by;
        authorFamily = by ? familyOf(by, families) : null;
      }
      hash = cardHash(t?.title ?? '', t?.body ?? '', sp?.version ?? 0);
    } catch { continue; }
    const failed = failures?.[r.id];
    cands.push({ id: r.id, goal: r.goal, lane: r.lane, priority: r.priority, spec_state: r.spec_state, reviewed, authorFamily, hash, failures: failed && failed.hash === hash ? failed.count : 0, milestone: r.milestone, version_target: r.version_target, ...(isMainFix(r) ? { main_fix: true } : {}) });
  }
  const state = loadState();
  const toolFamily = { claude: familyOf(`claude@${env.machine}`, families), codex: familyOf(`codex@${env.machine}`, families) };
  const { picked, skipped } = pickSpecCards({ cands, running: Object.keys(state.running).map((card) => ({ card })), cfg, startedToday: startedToday(state, now), tools, backoff: state.backoff, repos, now, held, toolFamily });
  for (const s of skipped) saySkip(s.card, s.why);
  const specEnv: SpecRunEnv = { ...env, viewsDir: specViewsDir(HOME), cacheDir: specCacheDir(HOME), families };
  for (const p of picked) work(p.card, 'spec run', runSpecCard(specEnv, p, cfg, titleOf(l, p.card)));
}

async function look(): Promise<void> {
  await heartbeat();
  const doc = configDoc(), cfg = runnerConfig(doc);
  const policy = await fetchRemotePolicy(flowEnv(cfg)) ?? undefined, env = flowEnv(cfg, policy);
  await retryPending(env);
  if (!mayStart(cfg)) return;
  if (cfg.rethinks > 0) await supersede(env);
  // Without links in them, as they are recorded with a run and compared: a link can be gone when its worktree is cleaned up.
  const repos = new Map([...projectRepos(doc)].map(([id, r]) => [id, path.isAbsolute(r) && fs.existsSync(r) ? fs.realpathSync(r) : r]));
  void codemap.refresh([...new Set(repos.values())].filter((r) => fs.existsSync(path.join(r, '.git'))));   // background, never awaited
  const queue = readyReply(await env.api('GET', '/api/ready?all=1'));
  const l: Look = { env, cfg, rules: startRules(cfg, policy), doc, queue, repos, tools: new Set((['claude', 'codex'] as Tool[]).filter((t) => which(t))) };
  const cands = await buildCandidates(l, await checkParks(env, new Set(queue.map((r) => r.id))));
  const specQueue = cfg.spec ? queue.filter((r) => needsSpec(r) && isWorkable(l, r)) : [];
  const held = await prFirst(cfg, [...cands, ...specQueue.map((r) => ({ id: r.id, goal: r.goal, lane: r.lane, priority: r.priority, touches: [] }))], repos);
  update((s) => { s.held = Object.fromEntries([...held, ...versionHolds(queue)]); });
  // Read after the PR counts: a card may have finished while gh answered.
  const state = loadState(), now = new Date();
  for (const [tool, until] of Object.entries(state.backoff)) if (until && Date.parse(until) <= now.getTime()) delete state.backoff[tool as Tool];
  const started = await startBuilds(l, cands, held, state, now);
  // A red main's fix card gets its spec written even in a look that started builds, so a busy queue never holds it.
  const specNow = started > 0 ? specQueue.filter((r) => isMainFix(r)) : specQueue;
  if (specNow.length) await startSpecs(l, specNow, held, state.spec_failures, now);
}

/** Parked cards (a run that ended `RESULT: skipped`, src/lib/run-end.ts parkSkipped) that are still unchanged, with
 *  why. A card that changed is unparked and logged; a park the board could not key yet is keyed now; a park whose card
 *  is out of the open queue is kept, and dropped after a week. */
async function checkParks(env: FlowEnv, open: Set<string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const parks = loadState().parked ?? {};
  for (const [card, p] of Object.entries(parks)) {
    // A park never keyed (the board was down) of a card that never came back (done elsewhere) goes after a week.
    // Out of the open queue (another runner holds it, or it closed): kept, so a claim and release by another runner
    // that skips it too do not unpark it; dropped after a week.
    if (!open.has(card)) { if (!(Date.now() - Date.parse(p.at) < 7 * 86400_000)) update((s) => { delete s.parked?.[card]; }); else out.set(card, p.why); continue; }
    const key = await readParkKey(env.api, card, p.at);
    const st = key === 'changed' ? 'changed' : parkStatus(p, key);
    if (st === 'changed') { update((s) => { delete s.parked?.[card]; }); lastSkip.delete(card); log(`${card}: unparked: the card changed`); continue; }
    if (st === 'pending' && key) update((s) => { if (s.parked?.[card]) s.parked[card].key = key!; });
    out.set(card, p.why);
  }
  return out;
}

/** config.json `families` (actor or prefix* → model family), {} when absent or malformed (the board checks it). */
function familiesOf(doc: Record<string, unknown>): Record<string, string> {
  const f = doc.families;
  return f && typeof f === 'object' && !Array.isArray(f) ? Object.fromEntries(Object.entries(f).filter(([, v]) => typeof v === 'string')) as Record<string, string> : {};
}

// ---------- self-update ----------
const joined = () => runnerConfigFile() === path.join(HOME, 'runner.json');
const updateOn = (cfg: RunnerConfig) => cfg.update ?? joined();
const busy = () => working.size + active.size + Object.keys(loadState().running).length;
let updateSaid = '';
/** An update left the kit without its dependencies: no further update tries until a human restored them (a restart). */
let updateStuck = '';
/** Between cards: is the kit behind its remote, and may it move? true = updated, the caller restarts. Never while a card
 *  runs. A hold is logged once per reason, kept in the state file (dask runner status) and sent with the heartbeat. */
async function selfUpdate(cfg: RunnerConfig): Promise<boolean> {
  if (!mayUpdate({ update: cfg.update, joined: joined(), busy: busy(), stopping })) return false;
  if (updateStuck) return false;
  let schema: number | null = null;
  try { const r = await fetch(boardUrl() + '/api/health', { signal: AbortSignal.timeout(BOARD_TIMEOUT_MS) }); const v = fieldsOf(fieldsOf(await r.json()).schema).version; schema = typeof v === 'number' && Number.isInteger(v) ? v : null; } catch { schema = null; }
  const plan = await planUpdate(KIT, schema);
  const note = (n: string) => {
    updateNote = n.slice(0, 280);
    if (updateSaid !== n && n) log(`self-update: ${n}`);
    updateSaid = n;
    update((s) => { if (n) s.update = { at: new Date().toISOString(), note: n }; else delete s.update; });
  };
  if (plan.action === 'none') { note(''); return false; }
  if (plan.action === 'hold') { note(plan.reason); return false; }
  if (!mayUpdate({ update: cfg.update, joined: joined(), busy: busy(), stopping })) return false; // a card started while git fetched
  log(`self-update: ${plan.reason}; updating`);
  const npm = [path.join(path.dirname(process.execPath), 'npm'), which('npm')].find((p) => p && fs.existsSync(p)) ?? 'npm';
  // A board in the SQLite store on this Mac: a checked copy of its db before the kit moves (docs/storage.md).
  const beforeMove = () => {
    const c = boardDbCopy(ROOT);
    if (c.copy) log(`self-update: board db copied to ${c.copy} (integrity_check ok)`);
    return c.error ? `the board db copy before the update failed (${c.error})` : null;
  };
  const r = await applyUpdate(KIT, plan, npm, undefined, { beforeMove });
  if (!r.ok) { if (r.stuck) updateStuck = r.reason; note(`update failed: ${r.reason}`); return false; }
  note('');
  log(`self-update: ${r.reason}; restarting`);
  return true;
}
/** Start the new code: under the LaunchAgent (KeepAlive starts it again) by exiting; run by hand, by starting a copy of
 *  this process first. */
function restart(): never {
  dropLock();
  if (process.env.XPC_SERVICE_NAME !== 'dev.dasks.runner') {
    spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { detached: true, stdio: 'inherit' }).unref();
  }
  process.exit(0);
}

/** A previous runner that died left records: each run in one place, then go on with those nobody works. */
async function recover(): Promise<void> {
  const env = flowEnv(runnerConfig(configDoc()));
  try {
    for (const p of readParked(PARKED_FILE)) {
      const r = loadState().running[p.card];
      if (r?.run_id !== p.record.run_id) continue;
      if (staysParked(p, r)) endRecord(env, p.card, r, 'parked', `waits for alarm ${p.alarm}`); else dropParked(PARKED_FILE, p.card);
    }
  } catch (e) { log(`parked builds not checked (${oneLine(messageOf(e), 200)})`); }
  await retryPending(env, 'recovered after a runner restart');
}

function status(): void {
  let cfg: RunnerConfig | null = null, err = '';
  try { cfg = runnerConfig(configDoc()); } catch (e) { err = messageOf(e); }
  const { state: s, damage } = readState(), pid = lockHolder(), now = new Date(); // reads only: a running runner owns the file
  console.log(`runner: ${cfg ? (cfg.enabled ? 'on' : 'off') : `config error: ${err}`}; process: ${pid ? `running (pid ${pid})` : 'not running'}; acts as runner@${cfg?.machine || machineName()}; board ${boardUrl()}; settings ${runnerConfigFile()}`);
  const run = Object.entries(s.running);
  console.log(`current: ${run.length ? run.map(([c, r]) => `${c} (${r.tool}, ${r.phase}${r.pending ? ', release pending' : ''}, since ${r.since}, log ${r.log})`).join('; ') : 'none'}`);
  console.log(`today: ${startedToday(s, now)} card(s) started${cfg ? ` of ${cfg.daily_cap}` : ''}`);
  const bo = Object.entries(s.backoff).filter(([, u]) => u && Date.parse(u) > now.getTime());
  console.log(`backoff: ${bo.length ? bo.map(([t, u]) => `${t} until ${u}`).join('; ') : 'none'}`);
  const held = Object.values(s.held ?? {});
  console.log(`held: ${held.length ? held.join('; ') : 'none'}`);
  let parked: string;
  try { parked = readParked(PARKED_FILE).map((p) => `${p.card} (alarm ${p.alarm}, ${p.state}, ${p.resumes} resume(s))`).join('; ') || 'none'; } catch (e) { parked = `unreadable: ${oneLine(messageOf(e), 120)}`; }
  console.log(`parked on a card alarm: ${parked}`);
  const hold = stateHold();
  if (damage) console.log(`DAMAGED: ${STATE_FILE}: ${oneLine(damage, 300)}. The runner keeps a copy at its next step and starts no card until a human has looked at it.`);
  if (hold) console.log(`STOPPED: ${hold}`);
  console.log(`kit: ${VERSION}${COMMIT ? ` (${COMMIT})` : ''}; self-update ${cfg ? (updateOn(cfg) ? 'on' : 'off') : '?'}${s.update?.note ? `; held: ${s.update.note} (${s.update.at})` : ''}`);
  console.log('last results:');
  const last = s.history.slice(-5).reverse();
  for (const h of last) console.log(`  ${h.ended}  ${h.card}  ${h.tool}  ${h.outcome}  ${h.detail}${h.pr ? `  ${h.pr}` : ''}`);
  if (!last.length) console.log('  (none)');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) { console.log(fs.readFileSync(import.meta.filename, 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); return; }
  if (argv.includes('--status')) { status(); return; }
  const unknown = argv.filter((a) => a !== '--once');
  if (unknown.length) { console.error(`dasks-runner: unknown option ${unknown[0]} (--once, --status, --help)`); process.exit(2); }
  runnerConfig(configDoc());   // a bad config stops here, before the lock
  takeLock();
  ensureNoIndex([STATE_DIR, path.join(HOME, 'worktrees'), path.join(HOME, 'runs')]);
  process.on('exit', dropLock);
  let wake: (() => void) | null = null;
  const onSignal = (sig: string) => {
    if (stopping) return; stopping = true;
    log(`${sig}: stopping; ${active.size} agent(s) to stop, their cards are given back`);
    for (const a of active.values()) a.stop('runner stopped');
    wake?.();
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
  await recover();
  // Heartbeats in both modes, until every card is done: a --once build longer than fleet.dead_min is still alive.
  const beats = setInterval(() => { void heartbeat(); }, Number(process.env.DASKS_HEARTBEAT_MS) || 60_000);
  beats.unref();
  if (argv.includes('--once')) {
    onceMode = true;
    await look();
    await Promise.all([...working.values()]);
    clearInterval(beats);
    return;
  }
  log(`runner started; board ${boardUrl()}; settings ${runnerConfigFile()}`);
  // Card alarms: look for fired alarms of parked builds between looks (DASKS_RUNNER_ALARM_MS, 0 = off).
  const alarmMs = alarmPollMs(process.env.DASKS_RUNNER_ALARM_MS);
  let alarmBusy = false;   // one alarm pass at a time, however long the board takes
  const alarms = alarmMs ? setInterval(() => {
    if (stopping || alarmBusy) return;
    let cfg: RunnerConfig;
    try { cfg = runnerConfig(configDoc()); } catch (e) { log(`alarm step skipped (${oneLine(messageOf(e), 200)})`); return; }
    alarmBusy = true;
    parkerFor(cfg).tick().catch((e) => log(`alarm step failed (${oneLine(e?.message ?? e, 200)})`)).finally(() => { alarmBusy = false; });
  }, alarmMs) : null;
  alarms?.unref();
  while (!stopping) {
    try { await look(); } catch (e) { log(`look failed: ${messageOf(e)}`); }
    const cfg = (() => { try { return runnerConfig(configDoc()); } catch { return null; } })();
    if (cfg && await selfUpdate(cfg).catch((e) => { log(`self-update failed: ${e?.message || e}`); return false; })) { clearInterval(beats); restart(); }
    // A referenced timer: an idle runner must stay alive until its next look (a SIGTERM wakes it early).
    await new Promise<void>((r) => { wake = r; setTimeout(r, (cfg?.poll_minutes ?? 10) * 60000); });
    wake = null;
  }
  clearInterval(beats);
  await Promise.all([...working.values()]);
}

main().then(() => process.exit(0), (e) => { console.error(`dasks-runner: ${e?.message || e}`); process.exit(1); });
