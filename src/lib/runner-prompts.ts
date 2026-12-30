// The prompts of a card run: build, review, re-check, fix and continue, and the rules they share.
import { TOOL_NAME, type Tool } from './agent-command.ts';
import { HUMAN_STEP_RULE } from './human-steps.ts';

/** In `claude -p` the turn is the process: ending the turn on a background wait kills the work half done. */
export const HEADLESS_WAIT_RULE = 'Headless run: this is an unattended `claude -p` / `codex exec` process, so ending your turn ends the process and kills everything you started. Never end a turn while background work (a run_in_background command, a background agent, a Monitor) is running or while you wait on one. Wait in the foreground instead: a bounded loop with a timeout that fits one tool call (under 10 min, e.g. `for i in $(seq 1 18); do test -s <file> && break; sleep 30; done`), repeated as needed. Always finish with the RESULT line, also when you give up.';

/** How a build goes about the work, whatever the card: look before changing, prove a bug before fixing it. */
export const BUILD_METHOD_RULE = 'How to build: for a feature, first read the code around the change (the callers, the tests, how similar things are done here) and only then write it. For a bug, reproduce it first (a failing test, or a command and its wrong output), rule out causes with evidence from running the code, then fix the root cause. When the approach is unclear, a quick throwaway prototype (never committed) is fine to settle it before the real change.';

/** Every helper a run starts gets this word for word: prompts are the only control the runner has over helpers. */
export function helperRule(card: string): string {
  return `Helpers stay read-only on the board: any helper process you start for card ${card} (codex exec, claude -p, a subagent) never runs the \`dask\` subcommands begin, claim, release, block, submit or merge, nor the board API calls behind them, and never records a spec review of a spec it wrote itself; a reviewer helper only records its own review. Copy this rule word for word into every helper's prompt.`;
}

/** The runner's part of a build prompt, after the `dask start` text. */
export function runnerRules(card: string, branch: string, base: string): string {
  return [
    '----- runner rules (these override the claim and submit steps above) -----',
    `The card runner on this Mac already claimed ${card} and checked out branch ${branch} (from ${base}) in this worktree, your working directory.`,
    `Do not run \`dask begin\`, \`dask claim\`, \`dask submit\`, \`dask release\` or \`dask block\`, do not push, do not open a PR and never merge: the runner gets a cross-model review, pushes the branch and opens a draft PR after you stop.`,
    `Do the card's work here and commit it on ${branch}; every commit message starts with "${card}: ". Commit often: if this run is stopped, the runner tries to save uncommitted changes as a WIP commit, but that can fail.`,
    'If the card cannot be done as written (a missing decision, a wrong spec), make no commits and say why in the RESULT line.',
    'If there is nothing to do on this card now for a reason outside it (the change is already on the default branch, or it waits on something outside this repo), make no commits and end with `RESULT: skipped <why>`: the runner then leaves the card alone until the card changes.',
    BUILD_METHOD_RULE,
    HUMAN_STEP_RULE,
    HEADLESS_WAIT_RULE,
    alarmRule(card),
    helperRule(card),
    'End your final message with exactly one line: `RESULT: built <one-line summary>`, `RESULT: stopped <why>`, `RESULT: skipped <why>` or `RESULT: alarm <id>`.',
  ].join('\n');
}

/** How a build waits longer than one tool call: a card alarm, then a parked session (src/lib/alarm-park.ts). */
export function alarmRule(card: string): string {
  return `To wait longer than one tool call (CI, a review, the user's answer), set a card alarm: \`dask alarm ${card} --in 10m "<what to do when it rings>"\` (1m to 24h, or --at <ISO time>) prints its id. Then end your turn with \`RESULT: alarm <id>\`: the runner keeps the claim, parks this session and resumes it here with that prompt when the alarm fires (or sooner, when the user answers on the card). Only Claude builds are resumed; a Codex build that ends this way counts as not built.`;
}

/** How a code reviewer writes findings, for both passes. Examples stay inside sentences: the reader only takes whole lines. */
const FINDING_RULES = [
  'Write each finding on its own line, in this order: an id that runs on across passes (R1, R2, ...), a priority ([P0] to [P3]; it only orders the list and never blocks), a block tag if one applies, `<file>:<line>`, what is wrong, then `Expected: <the right result>`.',
  'Block tags: [repro] when you can show it, with the very next line reading `repro: <exact command, input or failing test> -> <the wrong result it shows>`. [security], [data-loss], [approval] (a human approval gate is skipped) and [money] block with or without a repro.',
  'Any other finding gets no tag: it is a follow-up, listed in the PR and not blocking. No style nits.',
].join('\n');
const VERDICT_RULE = 'End with exactly one line: `VERDICT: clean` (nothing blocks; follow-ups may remain) or `VERDICT: changes` (a finding blocks).';

/** Pass 1: the whole change. */
export function reviewPrompt(card: string, base: string, builder: Tool): string {
  return [
    `Review the commits of Dasks card ${card} on the current branch (\`git log ${base}..HEAD\`, \`git diff ${base}...HEAD\`). ${TOOL_NAME[builder]} wrote them; you are the cross-model reviewer. Pass 1 of 2: review the whole change.`,
    'Read-only: do not edit files, commit, push or touch the board. Look for bugs, regressions, missing tests and anything the card asked for that is not done.',
    FINDING_RULES,
    helperRule(card),
    VERDICT_RULE,
  ].join('\n');
}

/** Pass 2: only the pass-1 findings and what the fixes broke. They are quoted with `> ` so an echoed prompt reads as no finding. */
export function recheckPrompt(card: string, base: string, builder: Tool, previous: string[], since: string): string {
  return [
    `Re-check the commits of Dasks card ${card} on the current branch (\`git diff ${since ? `${since}..HEAD` : `${base}...HEAD`}\` shows the fixes). ${TOOL_NAME[builder]} wrote them; you are the cross-model reviewer. Pass 2 of 2, the last one: check only the findings below and regressions the fixes caused. Raise nothing else.`,
    'Read-only: do not edit files, commit, push or touch the board.',
    ...(previous.length ? ['Pass 1 findings:', ...previous.flatMap((f) => f.split('\n').map((l) => `> ${l.trim()}`))] : []),
    'Answer each one on its own line: `<id> resolved`, or repeat its finding line, with its tag and a new `repro:` line, as it shows on this head.',
    FINDING_RULES,
    helperRule(card),
    VERDICT_RULE,
  ].join('\n');
}

export function fixPrompt(card: string, branch: string, findings: string[]): string {
  return [
    `The cross-model review of ${card} found these blocking problems. Fix them on ${branch} with the smallest change and commit (messages start with "${card}: "). Do not push, open a PR or touch the board.`,
    ...findings.map((f) => '  ' + f),
    'If a finding is wrong, leave the code and say why in your final message.',
    HUMAN_STEP_RULE,
    HEADLESS_WAIT_RULE,
    helperRule(card),
    'End with exactly one line: `RESULT: fixed <summary>` or `RESULT: stopped <why>`.',
  ].join('\n');
}

/** The one nudge to a build that stopped without a RESULT line, sent into the same Claude session. */
export function continuePrompt(card: string, branch: string): string {
  return [
    `Your run for ${card} ended without a RESULT line, so the runner cannot tell whether the work is done. Continue where you stopped: finish the card's work on ${branch} and commit it (messages start with "${card}: "). Do not push, open a PR or touch the board.`,
    `${HUMAN_STEP_RULE} Repeat any such line from earlier in this run: only your final message counts.`,
    HEADLESS_WAIT_RULE,
    'End your final message with exactly one line: `RESULT: built <one-line summary>` or `RESULT: stopped <why>`.',
  ].join('\n');
}

/** The prompt line of a build that starts from an earlier run's saved branch. */
export function resumeLine(branch: string, from: 'origin' | 'local', sha: string, base: string): string {
  const where = from === 'origin' ? `origin's ${branch} @ ${sha.slice(0, 7)}` : `the local ${branch} @ ${sha.slice(0, 7)}`;
  return [
    `You are continuing: an earlier run of this card stopped before it finished and this worktree starts from its work (${where}).`,
    `Read \`git log ${base}..HEAD\` and \`git diff ${base}...HEAD\` first and carry on from there; do not start over. Commits with "wip:" in the title are unfinished saves, so check them before you rely on them. If ${base} has moved, merge it; never rebase or force.`,
    'If nothing is left to do, make one empty commit that says so (`git commit --allow-empty`): the runner counts a run as built only by its new commits.',
  ].join('\n');
}
