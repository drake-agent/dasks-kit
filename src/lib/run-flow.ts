// One card run of the runner, stage by stage: claim (run-claim.ts) -> recovery record (run-record.ts) -> worktree -> build -> review
// pass 1 -> fix -> review pass 2 (run-review.ts) -> scan, push, draft PR (run-publish.ts) -> hand back, and a block when pass 2 is
// not clean (hand-back.ts). Every other way out goes through settle() (run-end.ts): the outcome (when the attempt counts) is
// recorded for this run before the claim is released, the release names the run so it cannot touch a later one, and the
// recovery record stays until the board has confirmed it. Nothing here assumes one machine: the board URL, the machine
// name and the token come from the caller (the stored connection).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { agentCommand, TOOL_NAME } from './agent-command.ts';
import { attemptVerdict, RATE_LIMITED, resultLine } from './agent-output.ts';
import { alarmOf } from './alarm-park.ts';
import { claimWarnings } from './codemap/overlap.ts';
import { type FlowEnv } from './flow-env.ts';
import { handBack } from './hand-back.ts';
import { type HumanStep, humanStepLine, humanStepsOf, mergeHumanSteps } from './human-steps.ts';
import { addWorktree, originRef, pickStart } from './keep-work.ts';
import { oneLine } from './proc.ts';
import { redact } from './redact.ts';
import { agentPhase } from './run-agent.ts';
import { claim, runEnv } from './run-claim.ts';
import { dropWorktree, fencedStop, parkSkipped, settle, stoppedStop } from './run-end.ts';
import { commitsAfter, defaultBase, git, gitOk } from './run-git.ts';
import { publish } from './run-publish.ts';
import { backOff, endRecord, logStamp, saveRecord, startRecord } from './run-record.ts';
import { reviewStage } from './run-review.ts';
import { continuePrompt, resumeLine, runnerRules } from './runner-prompts.ts';
import { type Building } from './runner-schedule.ts';
import { type RunnerConfig } from './runner-settings.ts';
import { type RunRecord } from './runner-state.ts';
import { lockTouches } from './touches-actual.ts';
import { messageOf } from './unknown.ts';

/** A parked run woken by its card alarm (src/lib/alarm-park.ts): the same session, worktree and claim. */
export interface Wake { card: string; record: RunRecord; session: string; prompt: string; resumes: number }

/** Code map (docs/runner.md): a log line and a card note, never a hold; the note is not awaited and may fail. */
function warnNear(env: FlowEnv, card: string, touches: string[], beside: unknown, repo: string): void {
  let near: string[] = [];
  try { near = claimWarnings(card, touches, beside, env.codemap?.(repo) ?? null); } catch (e) { env.log(`${card}: code map not read (${oneLine(messageOf(e), 120)})`); }
  for (const w of near) env.log(w);
  if (near.length) void env.api('POST', `/api/tasks/${card}`, { note: `code map: ${near.map((w) => w.replace(/^warning: \S+ is /, '')).join('; ')}. Both keep running; check each other's changes at review.` }).catch(() => {});
}

/** The run's worktree on its branch, from an earlier attempt's saved work when there is some: then the line that tells the agent so,
 *  else ''. Throws when it cannot be set up. */
async function setUpWorktree(env: FlowEnv, card: string, r: RunRecord): Promise<string> {
  const { repo, dir, branch } = r;
  gitOk(repo, 'fetch', '-q', 'origin');
  const base = defaultBase(repo);
  // An earlier attempt may have left its worktree here because it could not be set aside: still so, no build starts.
  const left = await dropWorktree(env, card, r);
  if (fs.existsSync(dir)) throw new Error(left);
  // An earlier attempt's saved branch, here or on origin, is the start; docs/runner.md "Stopped builds keep their work".
  const start = await pickStart(repo, branch, base, card);
  if (start.aside) env.log(`${card}: an earlier local tip of ${branch} is not part of this run's start; kept at ${start.aside}`);
  await addWorktree(repo, dir, start.from === 'local' ? [dir, branch] : ['-B', branch, dir, start.from === 'origin' ? originRef(branch) : base]);
  if (start.from !== 'base') env.log(`${card}: continuing from ${start.from === 'origin' ? 'origin\'s' : 'the local'} ${branch} @ ${start.sha.slice(0, 7)}`);
  saveRecord(env, card, r, { base, start_sha: git(dir, 'rev-parse', 'HEAD'), phase: 'worktree' });
  return start.from === 'base' ? '' : resumeLine(branch, start.from, start.sha, base);
}

export async function runCard(env: FlowEnv, p: Building, cfg: RunnerConfig, title: string): Promise<void> {
  const { card, tool, repo } = p;
  const t0 = new Date();
  const job = `runner-${randomUUID()}`;
  fs.mkdirSync(env.runsDir, { recursive: true });
  const logFile = path.join(env.runsDir, `${card}-${logStamp(t0)}.log`);
  const branch = `dasks/${card}`;
  fs.mkdirSync(env.worktreesDir, { recursive: true });
  const dir = path.join(fs.realpathSync(env.worktreesDir), card); // recorded: it must lead there when a link on the way is gone too

  // Claimed for runner@<machine> by <tool>@<machine>: the board's claim history then names the model that builds, which
  // is what a recorded review is checked against (docs/captain.md).
  const claimed = await claim(env, card, job, { exclusive_touches: true, note: `claim: #${job} open (runner, ${env.machine}, ${tool})` }, `${tool}@${env.machine}`);
  if (!claimed) return;
  const r: RunRecord = {
    tool, run_id: claimed.run_id, attempt: claimed.attempt, job, machine: env.machine,
    since: t0.toISOString(), deadline: new Date(t0.getTime() + cfg.max_min * 60000).toISOString(), log: logFile,
    touches: p.touches, repo, dir, branch, base: '', start_sha: '', pid: 0, phase: 'claimed',
    ...(p.heavy ? { heavy: true } : {}),
  };
  startRecord(env, card, r);
  env.log(`${card}: claimed as ${env.actor} (run ${r.run_id}, attempt ${r.attempt}); ${tool} builds in ${dir}; log ${logFile}`);
  warnNear(env, card, lockTouches(claimed, p.touches), claimed.beside, repo);

  let resume = '';
  try {
    resume = await setUpWorktree(env, card, r);
  } catch (e) {
    fs.appendFileSync(logFile, `worktree: ${messageOf(e)}\n`);
    await settle(env, card, r, `could not set up the worktree: ${messageOf(e)}`, false); return;
  }

  const ds = spawnSync('python3', [path.join(env.kit, 'bin/dask'), 'start', card, '--no-copy', '--tool', tool], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env.agentEnv, ...runEnv(card, r.run_id), DASK_SESSION: 'runner' } });
  if (ds.status !== 0) {
    const why = `dask start failed: ${oneLine(ds.stderr || String(ds.error), 300)}`;
    fs.appendFileSync(logFile, why + '\n');
    await settle(env, card, r, why, false); return;
  }
  const prompt = `${ds.stdout.trim()}\n\n${runnerRules(card, branch, r.base)}${resume ? `\n\n${resume}` : ''}`;
  await workCard(env, card, r, cfg, title, { prompt, session: randomUUID(), resume: false, resumes: 0 });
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
  await workCard(env, w.card, r, cfg, title, { prompt: w.prompt, session: w.session, resume: true, resumes: w.resumes });
}

/** The agent session of a build: a new one, or the parked one that goes on (`resume`, for the `resumes`-th time). */
interface BuildSession { prompt: string; session: string; resume: boolean; resumes: number }

/** The agent's build. Null when the run ended here: stopped, parked on a card alarm, or nothing to review. */
async function buildStage(env: FlowEnv, card: string, r: RunRecord, cfg: RunnerConfig, title: string, run: BuildSession): Promise<{ built: string; humanSteps: HumanStep[] } | null> {
  const { tool, repo, dir, branch, log: logFile } = r, { session } = run;
  saveRecord(env, card, r, { phase: 'building' });
  void env.api('POST', `/api/tasks/${card}`, { stage: 'building' }).catch(() => {});   // the card stage (best effort)
  const b = agentCommand(tool, 'build', { model: cfg.model, prompt: run.prompt, dir, session, resume: run.resume });
  fs.appendFileSync(logFile, `# ${card} build by ${tool} (${b.cmd} ${b.args.slice(0, -1).join(' ')} <prompt>) in ${dir}\n`);
  let build = await agentPhase(env, card, r, cfg, tool, b, logFile);
  // A Claude build that exited 0 without a RESULT line ended its turn mid-work (often on a background wait): one
  // "continue" in the same session, same log and same card limits. Codex runs have no session to resume.
  if (tool === 'claude' && cfg.nudge && build.code === 0 && !build.stopped && !resultLine(build.text) && !RATE_LIMITED.test(build.raw) && !env.stopping()) {
    env.log(`${card}: claude exited without a RESULT line; one nudge to continue in session ${session}`);
    fs.appendFileSync(logFile, `\n# ${card}: nudge (continue in session ${session})\n`);
    build = await agentPhase(env, card, r, cfg, tool, agentCommand(tool, 'build', { model: cfg.model, prompt: continuePrompt(card, branch), dir, session, resume: true }), logFile);
  }
  const result = resultLine(build.text);
  const humanSteps = humanStepsOf(build.text);
  const newCommits = commitsAfter(repo, r.start_sha, branch);
  env.log(`${card}: ${tool} ended (exit ${build.code}${build.stopped ? `, stopped: ${build.stopped}` : ''}); ${newCommits} new commit(s); ${redact(result) || 'no RESULT line'}`);

  if (await fencedStop(env, card, r)) return null;
  if (build.stopped && await stoppedStop(env, card, r)) return null;
  // A Claude build waiting on its card alarm: parked (claim kept, slot freed, worktree kept) until the alarm fires.
  if (tool === 'claude' && alarmOf(result) && build.code === 0 && !build.stopped && !env.stopping() && env.park
    && await env.park({ card, session, record: { ...r, pid: 0 }, title, resumes: run.resumes }, result)) {
    endRecord(env, card, r, 'parked', result);
    env.track(card, null);
    return null;
  }
  const verdict = attemptVerdict({ code: build.code, stopped: build.stopped, result, newCommits, raw: build.raw });
  if (!verdict.ok) {
    if (verdict.kind === 'rate-limited') {
      const until = backOff(env, r, tool, cfg);
      await settle(env, card, r, `${tool} hit a usage or rate limit; the runner waits ${cfg.backoff_min} min (until ${until})`, false, { outcome: 'rate-limited' });
      return null;
    }
    // A reported step is listed for the human even when the run built nothing.
    try { for (const s of humanSteps) await env.api('POST', `/api/tasks/${card}`, { note: humanStepLine(s) }); }
    catch (e) { env.log(`${card}: a human step was not noted: ${oneLine(messageOf(e), 200)}`); }
    if (verdict.kind === 'skipped') { await parkSkipped(env, card, r, verdict.reason); return null; }
    await settle(env, card, r, verdict.reason, true);
    return null;
  }
  return { built: result.replace(/^RESULT:\s*/, ''), humanSteps };
}

/** Everything after the worktree stands: build, review, publish, hand-back. Each stage settles the run itself when it ends there. */
async function workCard(env: FlowEnv, card: string, r: RunRecord, cfg: RunnerConfig, title: string, session: BuildSession): Promise<void> {
  const build = await buildStage(env, card, r, cfg, title, session);
  if (!build) return;
  const { built } = build;

  void env.api('POST', `/api/tasks/${card}`, { stage: 'reviewing' }).catch(() => {});   // the card stage (best effort)
  const review = await reviewStage(env, card, r, cfg, session.session);
  if (!review || await fencedStop(env, card, r)) return;
  const humanSteps = mergeHumanSteps([...build.humanSteps, ...review.fixTexts.flatMap(humanStepsOf)]);
  if (await stoppedStop(env, card, r)) return;

  const pr = await publish(env, card, r, { title, built, review, humanSteps });
  if (!pr) return;
  const summary = oneLine(built || `${commitsAfter(r.repo, r.base, r.branch)} commit(s) by ${TOOL_NAME[r.tool]}`, 300);
  await handBack(env, card, r, { pr, title, summary, review_note: review.note, open: review.open, blocked: review.blocked, skipped: humanSteps.map(humanStepLine) });
}
