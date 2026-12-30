// Rethink at the review limit (docs/runner.md "Rethink at the review limit"). A card whose code review is not clean
// after its 2 passes is blocked with its draft PR; its passes stay used, so it can never be reviewed again. The runner
// then files a rethink card: a new card id (so a fresh review budget) whose body carries `rethink: <old card>`, the open
// findings, a `## Prior findings` section (every stored review finding of the old card and how it ended) and the old
// card's text, and asks to re-check the design and change the approach. A rethink card stopped at
// the limit gets its own rethink, up to `runner.rethinks` in one line of cards; past that the line waits for a human.
// When a rethink card is done, a later look closes the old card's open PR with a comment (the branch is kept), cancels
// the old card as superseded and points its dependents at the rethink card.
import type { FlowEnv } from './flow-env.ts';
import { depsOf } from './ready.ts';
import { runBounded, why } from './proc.ts';
import { cardPr } from './pr-status.ts';
import { isClosedStatus, MAX_ID_LEN, MAX_TITLE_LEN } from './schema.ts';
import { readCodeReview } from './review-findings.ts';
import { redact } from './redact.ts';
import { fieldsOf, listOf, messageOf, parseJson } from './unknown.ts';
import { type CardReply, cardReply, cardsReply, isJudged, isRefusal, readSpec, rowsIn, saysNone } from './board-replies.ts';

// A line of its own; markdown around the key (`**rethink:**`, `**rethink**:`, a `- ` bullet) or a code span around the id
// is the same link, so an edited body never hides a card's line from the walk.
const LINE = /^(?:[-*][ \t]+)?(?:\*\*)?rethink(?:\*\*)?:(?:\*\*)?[ \t]*`?([a-z][a-z0-9]*\.t-[a-z0-9-]+)`?[ \t]*$/m;
const SUFFIX = /-rethink-(\d+)$/;
const BODY_BYTES = 2800;      // the rethink card's body: task files are kept small (MAX_TASK_BYTES)
const PRIOR_EXTRA = 400;      // more body bytes when it has a ## Prior findings section (the old text gives up the rest)
const FINDINGS_BYTES = 900;
const PRIOR_BYTES = 900;      // the ## Prior findings section
const PRIOR_LINES = 12;       // finding lines in it
const PRIOR_CLAIM = 160;      // characters per claim
const oneLine = (s: string, n = 300) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length <= n ? t : t.slice(0, n - 1) + '…'; };

/** The old card a card's `rethink: <id>` line names (a line of its own), or null. */
export const rethinkOf = (body: string | null | undefined): string | null => LINE.exec(body ?? '')?.[1] ?? null;

/** How many rethinks are behind a card: N for a rethink card `…-rethink-N` that carries its line, else 0. */
export function rethinkGen(id: string, body: string | null | undefined): number {
  const m = SUFFIX.exec(id);
  return m && rethinkOf(body) ? Number(m[1]) : 0;
}

/** The id of rethink number `gen` in the line of `card`, cut so it fits, then `-rethink-<gen>`. A later rethink (gen > 1)
 *  replaces the previous one's suffix; a first one keeps the whole slug, so a card whose own id ends like a rethink id
 *  still gets a new one. The same card and number always give the same id, so a retried create finds the card it made. */
export function rethinkId(card: string, gen: number): string {
  const [goal, slug] = card.split('.t-');
  const tail = `-rethink-${gen}`;
  let root = (gen > 1 ? slug.replace(SUFFIX, '') : slug).slice(0, MAX_ID_LEN - goal.length - 3 - tail.length).replace(/-+$/, '');
  if (`${goal}.t-${root}${tail}` === card) root = root.slice(0, -1).replace(/-+$/, '');   // a cut look-alike: never its own id
  return `${goal}.t-${root || 'card'}${tail}`;
}

/** The Spec block note the runner writes on a card at the review limit (run-flow.ts blockAtLimit), and its test. */
export const limitNote = (actor: string, passes: number, findings: string) => `NEEDS-SPEC (${actor}): not clean after ${passes} review passes: ${findings}`;
const LIMIT_NOTE = /^NEEDS-SPEC \([^)]*\): not clean after \d+ review passes/;

/** The cards an open rethink card replaces: every card a `rethink:` line names, read from cards neither done nor
 *  cancelled (a card naming itself does not count). null when the tasks could not be read. */
export function openRethinkTargets(tasks: readonly { id: string; status: string; body?: string | null }[] | null | undefined): Set<string> | null {
  if (!Array.isArray(tasks)) return null;
  const out = new Set<string>();
  for (const r of tasks) {
    if (isClosedStatus(r.status)) continue;
    const b = rethinkOf(r.body);
    if (b && b !== r.id) out.add(b);
  }
  return out;
}

/** Does an open rethink card replace this card, so it asks the user nothing? Only a card in review, Spec-blocked at the
 *  review limit as committed (`spec`: its committed spec_state and block_note), that an open card's `rethink:` line
 *  names. It still asks when the card names a user gate (needs_user, approvals), when the rethink card is done or
 *  cancelled (`targets` then lacks it), and when anything could not be read (null targets, no spec facts). */
export function replacedByRethink(t: { id: string; status: string; needs_user?: string | null; approvals?: string | null },
  spec: { spec_state?: unknown; fields?: Record<string, unknown> } | null | undefined, targets: Set<string> | null): boolean {
  if (t.status !== 'review' || !targets?.has(t.id) || !spec) return false;
  if (String(t.needs_user ?? '').trim() || (t.approvals && t.approvals !== 'none')) return false;
  return spec.spec_state === 'blocked' && LIMIT_NOTE.test(String(spec.fields?.block_note ?? ''));
}

/** replacedByRethink over a loaded board, with each card's spec fields as read from its file (for readers without the
 *  board's committed spec index, such as the digest). */
export function replacedOnBoard(tasks: readonly { id: string; status: string; body?: string | null; spec_state?: string; block_note?: string }[]) {
  const targets = openRethinkTargets(tasks);
  return (t: { id: string; status: string; needs_user?: string | null; approvals?: string | null; spec_state?: string; block_note?: string }) =>
    replacedByRethink(t, { spec_state: t.spec_state, fields: { block_note: t.block_note } }, targets);
}

/** The marker on the comment that closes an old PR, so a retry does not comment twice. */
export const closeMarker = (r: string) => `<!-- dasks-runner: superseded-by ${r} -->`;

/** At most `n` UTF-8 bytes of `s`, cut on a character boundary. */
function fitBytes(s: string, n: number): string {
  if (Buffer.byteLength(s) <= n) return s;
  let out = '', size = 0;
  for (const ch of s) { const k = Buffer.byteLength(ch); if (size + k > n - 3) break; out += ch; size += k; }
  return out + '…';
}

/** One line of reviewer text, safe to put in a card: secrets redacted, no control characters or line breaks (so it can
 *  never make a line of its own, a heading or a `rethink:` line), at most `n` characters. */
const clean = (s: string, n: number) => oneLine(redact(String(s ?? '')).replace(/[\u0000-\u001f\u007f`]+/g, ' '), n);
/** A claim: quoted spans (`…`, "…") are left out first, since a reviewer quotes config values and output there and the
 *  redactor only knows secret shapes. */
const unquote = (s: string) => String(s ?? '').replace(/(`+)[^\n]*?\1|`+[^\n]*$|"[^"\n]*"?/g, '[…]');
const claimText = (s: string) => clean(unquote(s), PRIOR_CLAIM);

interface Prior { id: string; loc: string; claim: string; verdict: 'open' | 'fixed' | 'follow-up' }

/** The `## Prior findings` section of a rethink of `card`: every finding of its stored review rows (GET /review-runs
 *  `passes`, oldest first) once, with its file:line, its claim and how it ended (fixed: a later pass said `Rn resolved`;
 *  open: it still blocked at its last mention; follow-up: it never blocked), then each pass's verdict and the card's spec
 *  review. At most PRIOR_BYTES: open findings are kept first, lines stay in board order. '' when no row has a finding. */
export function priorFindings(card: string, passes: readonly { pass?: unknown; verdict?: unknown; head?: unknown; answer?: unknown }[],
  task: { spec_review?: { spec_version?: unknown; verdict?: unknown; family?: unknown } | null } | null | undefined): string {
  const found = new Map<string, Prior>();
  const rows = passes.filter((r) => typeof r?.pass === 'number').slice().sort((a, b) => (a.pass as number) - (b.pass as number));
  for (const r of rows) {
    const text = String(r.answer ?? '');
    for (const f of readCodeReview(text).findings) {
      const line = f.line.split('\n')[0];
      const id = /^(?:[-*]\s*)?(?:\*\*)?(R\d+)\b/.exec(line)?.[1] ?? `#${found.size + 1}`;
      const rest = line.replace(/^(?:[-*]\s*)?(?:\*\*)?(?:R\d+\s+)?\[?P[0-3]\]?(?:\*\*)?(?:\s*\[[A-Za-z -]+\])*\s*[:\-–]?\s*/, '');
      const loc = /^`?([^\s`]+:\d+)`?\s*/.exec(rest);
      const claim = (loc ? rest.slice(loc[0].length) : rest).split(/\s+Expected:/)[0].replace(/[.\s]+$/, '');
      const prev = found.get(id);
      found.set(id, { id, loc: prev?.loc || (loc?.[1] ?? ''), claim: prev?.claim || claim, verdict: f.blocks ? 'open' : 'follow-up' });
    }
    for (const m of text.matchAll(/^\s*(?:[-*]\s*)?(?:\*\*)?(R\d+)(?:\*\*)?\s+resolved\b/gim)) { const hit = found.get(m[1]); if (hit) hit.verdict = 'fixed'; }
  }
  if (!found.size) return '';
  const lines = [...found.values()].map((f) => ({ open: f.verdict === 'open', text: `- ${clean(f.id, 12)} ${f.loc ? `\`${clean(f.loc, 100)}\` ` : ''}${claimText(f.claim)} — ${f.verdict}` }));
  const verdicts = rows.map((r) => `${r.pass} ${clean(String(r.verdict ?? '?'), 10)}${/^[0-9a-f]{7,40}$/.test(String(r.head ?? '')) ? ` (${String(r.head).slice(0, 7)})` : ''}`).join(', ');
  const sr = task?.spec_review;
  const tail = [`review passes: ${verdicts}`, ...(sr && sr.verdict ? [`spec review: v${Number(sr.spec_version) || '?'} ${clean(String(sr.verdict), 10)}${sr.family ? ` (${clean(String(sr.family), 20)})` : ''}`] : [])];
  const head = ['## Prior findings', `Review findings of ${card} and how each ended. Already answered: do not raise them again; do not repeat a fix that left one open.`];
  let room = PRIOR_BYTES - Buffer.byteLength([...head, ...tail].join('\n')) - 80;
  const keep = new Set<string>();
  let n = 0;
  for (const l of [...lines.filter((x) => x.open), ...lines.filter((x) => !x.open)]) {
    const b = Buffer.byteLength(l.text) + 1;
    if (n < PRIOR_LINES && b <= room) { keep.add(l.text); room -= b; n++; }
  }
  const left = lines.length - keep.size;
  return [...head, ...lines.map((l) => l.text).filter((t) => keep.has(t)), ...(left ? [`- … ${left} more on the board (GET /api/tasks/${card}/review-runs)`] : []), ...tail].join('\n');
}

/** The new card's fields for POST /api/tasks. `old`: the board's task; `text`: its spec text, else its body. The body
 *  stays under BODY_BYTES (task files are kept small): the findings and the old text are cut to fit, and it says where
 *  the whole old card is. */
export function rethinkCard(old: Pick<CardReply, 'id' | 'goal'> & Partial<CardReply>, text: string, pr: string, open: string[], gen: number, max: number, prior = ''): Record<string, unknown> {
  const id = rethinkId(old.id, gen);
  const findings = fitBytes((open.length ? open.map((l) => `- ${oneLine(redact(unquote(l.replace(/^\s*[-*]\s*/, ''))), 400)}`) : ['- (none listed)']).join('\n'), FINDINGS_BYTES);
  const head = [
    `rethink: ${old.id}`, '',
    '## Why this card',
    `${old.id} stopped at the code review limit: 2 review passes, and blocking findings are still open. Its draft PR ${pr || '(none)'} stays open and its branch dasks/${old.id} is kept. This card does the same job with a changed approach and gets its own 2 review passes. It is rethink ${gen} of at most ${max} in this line of cards.`, '',
    '## Open findings', findings, '',
    ...(prior ? [fitBytes(prior, PRIOR_BYTES), ''] : []),
    '## What to do',
    `1. Read the findings above, the old PR${pr ? ` (gh pr view ${pr}, gh pr diff ${pr})` : ''} and the old card (dask card ${old.id}).`,
    '2. Work out why two review passes did not end it: a wrong spec, a wrong design, or a case nobody decided (a security or data-loss case the spec does not cover fails closed). Change the design so these findings cannot come back; do not repeat the same fix.',
    `3. Build it from the default branch. Take code from dasks/${old.id} only where it fits the new design.`,
    `When this card is done, the runner cancels ${old.id} as superseded, closes ${pr || 'its open PR'} with a comment (the branch is kept) and moves the cards waiting on it to this one.`, '',
    `## The old card: ${oneLine(old.title ?? '', 200)} (its start; all of it: dask card ${old.id})`,
  ].join('\n');
  const body = `${head}\n${fitBytes(text.trim() || '(empty)', Math.max(0, BODY_BYTES + (prior ? PRIOR_EXTRA : 0) - Buffer.byteLength(head) - 1))}`;
  const title = oneLine(`Rethink: ${old.title ?? old.id}`, MAX_TITLE_LEN);
  const copy = Object.fromEntries((['lane', 'priority', 'kind', 'milestone', 'depends_on', 'secrets'] as const).filter((k) => old[k]).map((k) => [k, old[k]]));
  return { id, goal: old.goal, title, ...copy, body, force: true };
}

export interface Filed { id: string; why: string; fresh: boolean }

/** File the rethink of a card blocked at the review limit. `{id}` when the card exists (made now or by an earlier try),
 *  else `{why}` not. Throws when the board did not decide (isRefusal, isJudged) or its answer cannot be read, so the caller tries
 *  again. */
export async function fileRethink(env: Pick<FlowEnv, 'api'>, card: string, pr: string, open: string[], max: number): Promise<Filed> {
  if (max <= 0) return { id: '', why: 'rethinks are off (runner.rethinks is 0)', fresh: false };
  const old = cardReply(await env.api('GET', `/api/tasks/${card}?log=0`));
  if (old?.id !== card) throw new Error(`the board answered no card for ${card}`);
  const gen = rethinkGen(card, old.body) + 1;
  if (gen > max) return { id: '', why: `this line of cards already had ${max} rethink(s)`, fresh: false };
  const text = (await readSpec(env.api, card))?.text ?? '';
  const body = old.body.replace(/(^|\n)## Notes[ \t]*(\n[\s\S]*?)?(?=\n## |$)/, '$1');   // its notes are the old run's log
  // The stored review rows: an unreadable list files the card without the section (the old card still names them).
  let prior = '';
  try { prior = priorFindings(card, rowsIn(await env.api('GET', `/api/tasks/${card}/review-runs`), 'passes'), old); } catch { prior = ''; }
  const fields = rethinkCard(old, text || body, pr, open, gen, max, prior);
  const id = String(fields.id);
  try {
    const made = fieldsOf(await env.api('POST', '/api/tasks', fields));
    if (made.intake) return { id: '', why: `the goal is over its todo limit, so the rethink became idea ${fieldsOf(made.idea).id ?? ''}`.trim(), fresh: false };
    if (made.id !== id) throw new Error('the board did not confirm the rethink card'); // tried again: one that landed is found below
    return { id, why: '', fresh: true };
  } catch (e) {
    if (!isRefusal(e) || !isJudged(e)) throw e;
    if (e.status === 409) {
      const there = await env.api('GET', `/api/tasks/${id}?log=0`).then(cardReply, (x: unknown) => { if (saysNone(x, 'card', id)) return null; throw new Error(`${messageOf(x)}: whether ${id} is the rethink card is unknown`); });
      if (there && there.id !== id) throw new Error(`the board answered no card for ${id}`);
      if (rethinkOf(there?.body) === card) return { id, why: '', fresh: false };
    }
    return { id: '', why: `the board refused the rethink card: ${oneLine(messageOf(e), 200)}`, fresh: false };
  }
}

// ---------- closing the old card once its rethink is done ----------

export interface PrView { state: string; comments: string[] }
/** GitHub calls of the close step; null from view = could not be read. close never deletes the branch. */
export interface PrIo { view(pr: string): Promise<PrView | null>; comment(pr: string, body: string): Promise<boolean>; close(pr: string): Promise<boolean> }


/** The `gh` CLI as PrIo, bounded so a slow gh never holds up a heartbeat. */
export function ghIo(gh: string | null): PrIo {
  const run = (args: string[]) => gh ? runBounded(gh, args, { timeoutMs: 60_000 }) : Promise.resolve({ code: -1, out: '', err: 'gh is not installed', timedOut: false });
  return {
    async view(pr) {
      const r = await run(['pr', 'view', pr, '--json', 'state,comments']);
      if (r.code !== 0) return null;
      try { const j = fieldsOf(parseJson(r.out)); return { state: String(j.state ?? ''), comments: listOf(j.comments).map((c) => String(fieldsOf(c).body ?? '')) }; } catch { return null; }
    },
    async comment(pr, body) { return (await run(['pr', 'comment', pr, '--body', body])).code === 0; },
    async close(pr) { const r = await run(['pr', 'close', pr]); return r.code === 0 || /already closed/i.test(why(r)); },
  };
}

/** One look's close pass. For each done rethink card it walks up its line of cards (`rethink:` lines) and finishes every
 *  card above it still waiting at the review limit: cancel it as superseded (version-checked, so a card someone took
 *  meanwhile is left alone), then comment on and close its open PR, then move its dependents. `finished`: rethink cards
 *  whose line needs nothing more, skipped from then on. Returns a line per card that did something or was held. */
export async function closeSuperseded(env: Pick<FlowEnv, 'api'>, io: PrIo, finished = new Set<string>()): Promise<string[]> {
  const done = cardsReply(await env.api('GET', '/api/tasks?status=done&fields=id,body,pr'));
  const carriers = done.filter((r) => SUFFIX.test(r.id) && rethinkOf(r.body) && !finished.has(r.id));
  if (!carriers.length) return [];
  const all = cardsReply(await env.api('GET', '/api/tasks?status=all&fields=id,status,pr,depends_on,version,spec_state,claimed_by,result,body'));
  const byId = new Map(all.map((t) => [t.id, t]));
  const lines: string[] = [];
  for (const r of carriers) {
    const seen = new Set([r.id]);
    let complete = true;
    for (let cur = rethinkOf(r.body); cur && !seen.has(cur); cur = rethinkOf(byId.get(cur)?.body)) {
      seen.add(cur);
      const b = byId.get(cur);
      if (!b || b.status === 'done') break;
      const step = await supersede(env, io, b, r, all, (s) => lines.push(`${b.id}: ${s}`));
      if (step === 'retry') complete = false;
      if (step !== 'ok') break;
    }
    if (complete) finished.add(r.id);
  }
  return lines;
}

/** Finish one old card `b` for the done rethink card `r`. ok: done, walk on; held: for good (cancelled for another
 *  reason, PR merged), leave it and the cards above it; retry: not now (a step failed, or the card is held or was
 *  unblocked), the next look looks again. */
async function supersede(env: Pick<FlowEnv, 'api'>, io: PrIo, b: CardReply, r: CardReply, all: CardReply[], say: (s: string) => void): Promise<'ok' | 'held' | 'retry'> {
  // cardPr: a PR sub page (`/files`) is the same PR; gh is given the plain URL.
  const raw = b.pr.trim(), pr = cardPr(raw) ?? raw;
  try {
    if (b.status === 'cancelled') {
      if (!b.result.startsWith(`superseded by ${r.id}`)) return 'held';   // cancelled for another reason
    } else {
      if (b.spec_state !== 'blocked' || b.claimed_by || b.status === 'doing') { say(`left alone for done rethink ${r.id}: no longer blocked at the review limit, or someone holds it`); return 'retry'; }
      if (pr && !cardPr(pr)) { say(`left alone for done rethink ${r.id}: its pr field is not a GitHub PR (${oneLine(pr, 100)})`); return 'retry'; }
      if (pr) {
        const v = await io.view(pr);
        if (!v) { say(`not finished yet: ${pr} could not be read`); return 'retry'; }
        if (v.state === 'MERGED') { say(`left alone for done rethink ${r.id}: ${pr} was merged`); return 'held'; }
      }
      const after = cardReply(await env.api('POST', `/api/tasks/${b.id}`, {
        status: 'cancelled', result: `superseded by ${r.id}`, expected_version: b.version,
        note: `runner: rethink card ${r.id} is done, so this card is cancelled as superseded.${pr ? ` Its PR ${pr} is closed with a comment; the branch is kept.` : ''} Cards waiting on it now wait on ${r.id}.`,
      }));
      if (after?.id !== b.id || after.status !== 'cancelled') { say('not finished yet: the board did not confirm the cancel'); return 'retry'; }
      say(`cancelled as superseded by ${r.id}`);
    }
    if (pr && cardPr(pr)) {
      const v = await io.view(pr);
      if (!v) { say(`${pr} not closed yet: it could not be read`); return 'retry'; }
      if (v.state === 'OPEN') {
        if (!v.comments.some((c) => c.includes(closeMarker(r.id)))
          && !await io.comment(pr, `Superseded by ${r.id}${r.pr ? ` (${r.pr})` : ''}, a rethink card that is done. The Dasks runner closes this PR; the branch is kept.\n\n${closeMarker(r.id)}`)) { say(`${pr} not closed yet: the comment failed`); return 'retry'; }
        if (!await io.close(pr) || (await io.view(pr))?.state !== 'CLOSED') { say(`${pr} not closed yet: the close failed`); return 'retry'; }
        say(`${pr} closed, branch kept`);
      }
    }
    return await relink(env, b.id, r.id, all, say) ? 'ok' : 'retry';
  } catch (e) { say(`not finished yet: ${oneLine(messageOf(e), 200)}`); return 'retry'; }
}

/** Open cards that wait on `b` wait on `r` instead (a cancelled dependency blocks on purpose: src/lib/ready.ts). False
 *  when one of them could not be moved. */
async function relink(env: Pick<FlowEnv, 'api'>, b: string, r: string, all: CardReply[], say: (s: string) => void): Promise<boolean> {
  let ok = true;
  for (const t of all) {
    if (isClosedStatus(t.status) || !depsOf(t).includes(b)) continue;
    const deps = [...new Set(depsOf(t).map((d) => (d === b ? r : d)))].join(', ');
    try {
      const res = cardReply(await env.api('POST', `/api/tasks/${t.id}`, { depends_on: deps, expected_version: t.version, note: `runner: ${b} was superseded by its rethink card ${r}; this card now waits on ${r}.` }));
      Object.assign(t, { depends_on: deps, version: res?.version || t.version });   // a card above may need it again
      say(`${t.id} now waits on ${r}`);
    } catch (e) { ok = false; say(`${t.id} still waits on it (${oneLine(messageOf(e), 150)}); next look tries again`); }
  }
  return ok;
}
