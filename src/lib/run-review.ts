// The cross-model review of a build: at most REVIEW_PASSES passes over all attempts of a card, one fix between them, each pass
// recorded on the board. It changes the branch only through the fix agent, and publishes nothing (run-publish.ts).
import { createHash, randomUUID } from 'node:crypto';
import { agentCommand, otherTool, TOOL_NAME } from './agent-command.ts';
import { rowsIn } from './board-replies.ts';
import { type FlowEnv } from './flow-env.ts';
import { oneLine } from './proc.ts';
import { readCodeReview } from './review-findings.ts';
import { REVIEW_ANSWER_MAX_BYTES, REVIEW_PASSES } from './review-runs.ts';
import { agentPhase } from './run-agent.ts';
import { fencedStop, settle, stoppedStop } from './run-end.ts';
import { commitsAfter, git } from './run-git.ts';
import { saveRecord } from './run-record.ts';
import { fixPrompt, recheckPrompt, reviewPrompt } from './runner-prompts.ts';
import { type RunnerConfig } from './runner-settings.ts';
import { type RunRecord } from './runner-state.ts';
import { fieldsOf, messageOf } from './unknown.ts';

/** What the review leaves for the PR and the hand-back. `head`: the commit it read, the only one to publish;
 *  absent when none was read here. `blocked`: the passes are used and the head is not clean. */
export interface ReviewResult { head?: string; note: string; open: string[]; followUps: string[]; blocked: boolean; fixTexts: string[] }
/** One pass as the reviewer answered it. */
interface PassResult { head: string; pass: number; model: string; text: string; open: number; noted: number; clean: boolean }

/** The review passes stored for a card, oldest first; null when the board cannot say, so no pass may start. Every kit version
 *  answers a card without passes with an empty list, so a 404 never means that there are none. */
export async function storedPasses(env: Pick<FlowEnv, 'api' | 'log'>, card: string): Promise<Record<string, unknown>[] | null> {
  try {
    const reply = await env.api('GET', `/api/tasks/${card}/review-runs`), passes = rowsIn(reply, 'passes'), of = fieldsOf(reply).card;
    if (of !== undefined && of !== card) throw new Error('the passes are of another card');
    // The board stores pass n only after 1..n-1 and each once, so any other list is not the whole one.
    if (!passes.every((p, i) => p.pass === i + 1)) throw new Error('the stored passes are not 1, 2, … in order');
    return passes;
  }
  catch (e) {
    env.log(`${card}: review passes not read (${oneLine(messageOf(e), 200)})`);
    return null;
  }
}

/** The cross-model review as a board review-run row for the head it read, sent as <reviewer>@<machine> so the board
 *  records the reviewer's family itself (docs/captain.md: the captain merges only a head with a clean row whose reviewer
 *  is not a builder and of another family). Best effort: a failure is logged and the run goes on. */
async function recordReview(env: FlowEnv, card: string, r: RunRecord, { head, pass, model, text, open, noted, clean }: PassResult): Promise<void> {
  const reviewer = otherTool(r.tool);
  try {
    const whole = Buffer.from(text, 'utf8'); // its end, where the verdict is, in the bytes the board takes; a letter cut in half goes
    const answer = whole.length > REVIEW_ANSWER_MAX_BYTES ? whole.subarray(-REVIEW_ANSWER_MAX_BYTES).toString('utf8').replace(/^\uFFFD+/, '') : text;
    await env.api('POST', `/api/tasks/${card}/review-runs`, {
      pass, head, base: r.base, merge_base: git(r.dir, 'merge-base', r.base, head), tier: 'normal', mode: 'simple',
      reviewer: reviewer === 'claude' ? `claude ${model}`.trim() : 'codex', impl: r.tool, verdict: clean ? 'clean' : 'open', open: clean ? 0 : Math.max(open, 1), noted,
      at: new Date().toISOString(), log_sha256: createHash('sha256').update(Buffer.from(answer, 'utf8')).digest('hex'), answer,
    }, `${reviewer}@${env.machine}`);
  } catch (e) { env.log(`${card}: review not recorded on the board (${oneLine(messageOf(e), 200)})`); }
}

/** An agent that was stopped: by its limits, which counts as an attempt, or with the runner, which does not. */
async function cutShort(env: FlowEnv, card: string, r: RunRecord, why: string): Promise<void> {
  if (!await stoppedStop(env, card, r)) await settle(env, card, r, why, true);
}

/** The cross-model review: pass 1 on the whole change, one fix, pass 2 on the findings and the fixes. Passes already on
 *  the board count (an earlier attempt of the card). Not clean after the last pass: `blocked`, and no further review.
 *  Null when the run was settled here. */
export async function reviewStage(env: FlowEnv, card: string, r: RunRecord, cfg: RunnerConfig, session: string): Promise<ReviewResult | null> {
  const { tool, log: logFile } = r, reviewer = otherTool(tool);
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
    if (last.verdict === 'clean' && last.head === git(r.dir, 'rev-parse', 'HEAD')) return { ...out, head: String(last.head), note: `${TOOL_NAME[reviewer]} review: already clean at this head` };
    return { ...out, note: `no review of this head: its ${REVIEW_PASSES} passes are used`, open: previous.length ? previous : ['this head has no clean review'], blocked: true };
  }
  const notes: string[] = [];
  for (let pass = stored.length + 1; pass <= REVIEW_PASSES; pass++) {
    if (env.stopping()) return out;
    saveRecord(env, card, r, { phase: 'reviewing' });
    const head = out.head = git(r.dir, 'rev-parse', 'HEAD'); // before the reviewer starts: a commit that comes later has no review
    const prompt = pass === 1 ? reviewPrompt(card, r.base, tool) : recheckPrompt(card, r.base, tool, previous, since);
    const rlog = logFile.replace(/\.log$/, `.review-${pass}.log`);
    const run = await agentPhase(env, card, r, cfg, reviewer, agentCommand(reviewer, 'review', { model: cfg.model, prompt, dir: r.dir, session: randomUUID() }), rlog);
    if (await fencedStop(env, card, r)) return null;
    if (run.stopped) { await cutShort(env, card, r, `timeout during the review: ${run.stopped}`); return null; }
    const read = readCodeReview(run.text);
    if (run.code !== 0 && !read.findings.length && !read.verdict) {
      out.note = [...notes, `the ${TOOL_NAME[reviewer]} review did not finish (pass ${pass}, exit ${run.code}; log ${rlog})`].join('; ');
      env.log(`${card}: ${out.note}`);
      if (pass < REVIEW_PASSES) return { ...out, open: previous };
      // The last pass gave no answer: it still counts, and the head has no clean review.
      await recordReview(env, card, r, { head, pass, model: cfg.model, text: run.text, open: previous.length, noted: 0, clean: false });
      return { ...out, open: previous.length ? previous : [`review pass ${pass} gave no answer`], blocked: true };
    }
    const bad = read.blockers.map((f) => f.line);
    out.followUps = [...new Set([...out.followUps, ...read.followUps.map((f) => f.line)])];
    notes.push(`${TOOL_NAME[reviewer]} review pass ${pass}: ${bad.length} blocking, ${read.followUps.length} follow-up(s)`);
    out.note = notes.join('; ');
    env.log(`${card}: ${out.note}`);
    await recordReview(env, card, r, { head, pass, model: cfg.model, text: run.text, open: bad.length, noted: read.followUps.length, clean: read.clean });
    if (await fencedStop(env, card, r)) return null; // the review write was fenced: no fix agent for a card we lost
    if (read.clean) return { ...out, open: [] };
    const left = bad.length ? bad : ['the reviewer did not say clean and listed nothing that blocks'];
    if (pass === REVIEW_PASSES) return { ...out, open: left, blocked: true };
    if (!bad.length) return { ...out, open: left };   // nothing to fix, so a second pass would read the same head
    previous = bad;
    since = head;
    saveRecord(env, card, r, { phase: 'fixing' });
    const before = commitsAfter(r.repo, r.start_sha, r.branch);
    const fx = await agentPhase(env, card, r, cfg, tool, agentCommand(tool, 'fix', { model: cfg.model, prompt: fixPrompt(card, r.branch, bad), dir: r.dir, session, resume: true }), logFile.replace(/\.log$/, '.fix.log'));
    if (await fencedStop(env, card, r)) return null;
    if (fx.stopped) { await cutShort(env, card, r, `timeout during the fix pass: ${fx.stopped}`); return null; }
    out.fixTexts.push(fx.text);
    notes.push(`fix by ${TOOL_NAME[tool]} (exit ${fx.code}, ${commitsAfter(r.repo, r.start_sha, r.branch) - before} new commit(s))`);
    out.open = bad;
  }
  return out;
}
