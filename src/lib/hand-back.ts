// The hand-back of a run whose draft PR is open: the card goes to review with its context, and is blocked when the review stopped at
// its pass limit. Any step may be tried again, so each looks at the card first; what is written is in hand-back-finish.ts, and
// what somebody edited meanwhile in hand-back-fields.ts.
import { cardReply, isRefusal, isVersionConflict, readSpec, showsReleased } from './board-replies.ts';
import { type FlowEnv } from './flow-env.ts';
import { handBackFields, type HandBackFields, isWholeCard, lookAgain, type SeenFields } from './hand-back-fields.ts';
import { finishBody } from './hand-back-finish.ts';
import { MAX_TEXT_BYTES } from './messages.ts';
import { recordPrFiles } from './pr-files.ts';
import { samePr } from './pr-status.ts';
import { oneLine } from './proc.ts';
import { fileRethink, fitBytes, limitNote } from './rethink.ts';
import { REVIEW_PASSES } from './review-runs.ts';
import { isFinal, isTold, NO_CARD, readCard, releaseRun, UNREAD, WILL_RETRY } from './run-claim.ts';
import { dropWorktree, settle } from './run-end.ts';
import { endRecord } from './run-record.ts';
import { type PrFate } from './runner-prs.ts';
import { type DraftPr, type RunRecord } from './runner-state.ts';
import { MAX_BLOCK_NOTE_BYTES } from './schema.ts';
import { type Fields, fieldsOf, messageOf } from './unknown.ts';

/** Not clean after the last pass: Spec block with the open findings, a rethink card (src/lib/rethink.ts) and a message
 *  to the user. Safe to repeat: a card already blocked is left as it is, a rethink card already made is found again, and
 *  the message has one request id per run. It starts only from a whole read of the card in review with this run's PR
 *  (`isMoved`), at that version: else it throws, and the next try sees what became of the card. A block that stood (`seen`) and
 *  is gone was lifted: the card is not blocked again. */
async function blockAtLimit(env: FlowEnv, card: string, r: RunRecord, pr: string, open: string[], isMoved: (v: unknown) => boolean, seen: { was: boolean; save: () => void }, fate?: PrFate): Promise<void> {
  const findings = oneLine(open.join(' | '), 800);
  const read = await readCard(env, card), t = cardReply(read);
  if (!isMoved(read) || !isWholeCard(read)) throw new Error('the card could not be read, or is no longer in review with this PR');
  if (t?.spec_state !== 'blocked') {
    if (seen.was) { env.log(`${card}: the block at the review limit was lifted meanwhile; it stays so`); return; }
    const specVersion = (await readSpec(env.api, card))?.version ?? 0;
    const after = cardReply(await env.api('POST', `/api/tasks/${card}/spec/block`, {
      expected_version: t?.version ?? 0, expected_spec_version: specVersion,
      block_note: fitBytes(oneLine(limitNote(env.actor, REVIEW_PASSES, findings), 1000), MAX_BLOCK_NOTE_BYTES),
    }));
    if (after?.id !== card || after.spec_state !== 'blocked') throw new Error('the board did not confirm the block'); // tried again: a block that landed is seen above
  }
  if (!seen.was) seen.save();
  const re = await fileRethink(env, card, pr, open, env.rethinks ?? 0);
  if (re.fresh) await env.api('POST', `/api/tasks/${card}`, { note: `runner: rethink card ${re.id} redoes this card with a changed approach. When it is done, ${pr} is closed (branch kept) and this card is cancelled as superseded.` });
  env.log(`${card}: ${re.id ? `rethink card ${re.id}` : `no rethink card: ${re.why}`}`);
  const next = re.id ? `Rethink card ${re.id} takes it over with a changed approach.` : `No rethink card: ${re.why}; it waits for you.`;
  const request_id = `review-limit-${r.run_id}`.slice(0, 64);
  const told = fieldsOf(await env.api('POST', `/api/tasks/${card}/messages`, {
    text: fitBytes(oneLine(`Review of ${card} is not clean after ${REVIEW_PASSES} passes; ${pr} ${fate ? `was ${fate} meanwhile` : 'stays a draft'} and the card is blocked. ${next} Open: ${findings}`, 1000), MAX_TEXT_BYTES),
    to: 'user', kind: 'heads-up', request_id,
  }));
  if (told.request_id !== request_id) throw new Error('the board did not confirm the message to the user'); // the same id again stores nothing twice
}

/** The card moved on since the hand-back began: it stays as it is, and only this run's claim on it (`held`) is released. */
async function leaveChanged(env: FlowEnv, card: string, r: RunRecord, { pr, summary }: DraftPr, now: Fields, held: boolean): Promise<boolean> {
  if (held && !await releaseRun(env, card, r, `claim: #${r.job} closed (runner: ${pr}). The card was changed since the hand-back began and stays as it is. Log: ${r.log}`, true)) return false;
  const inReview = now.status === 'review' && now.run_id === r.run_id;
  const stays = inReview ? await dropWorktree(env, card, r) : '';
  env.log(`${card}: draft PR ${pr}; the card was changed since (${now.status}${now.pr ? `, ${oneLine(String(now.pr), 200)}` : ''}) and stays as it is`);
  endRecord(env, card, r, inReview ? 'review' : 'error', `the card was changed since the hand-back began; ${summary}`, pr, stays);
  return true;
}

/** The hand-back after the draft PR is open: card to review with its context, claim closed, released. Each skipped step
 *  (`draft.skipped`: HUMAN-STEP lines) gets a card note first. `draft.blocked`:
 *  the review stopped at the pass limit, so the card is also blocked and the user told. Only the card itself, in review with this PR,
 *  counts as moved; else the record stays and the hand-back is tried again. Every try reads the card first and writes at the
 *  version read. It finishes only a card still in work and held by this run; a field somebody edited or cleared since the
 *  first try stays so, and no step is noted twice. A card moved on since (another status, or another PR in review) stays as it is;
 *  only this run's claim on it is released. `draft.fate`: what somebody did with the PR meanwhile, looked up anew for each try. */
export async function handBack(env: FlowEnv, card: string, r: RunRecord, draft: DraftPr & { fate?: PrFate }): Promise<boolean> {
  const { pr, title, summary, review_note, open, blocked = false, skipped = [], fate } = draft;
  const again = !!r.handback, last: SeenFields | undefined = r.handback ?? (r.publish && { before: r.publish.card }); // else the first look is now
  let seenFields: SeenFields = { before: last?.before, edited: last?.edited }, blockSeen = !!r.handback?.block_seen, kept: Partial<HandBackFields> = {};
  const save = () => env.update((s) => { if (s.running[card]) Object.assign(s.running[card], { phase: 'handing-back', handback: { pr, title, summary, review_note, open, blocked, skipped, ...(seenFields.before ? { before: seenFields.before, edited: [...seenFields.edited ?? []] } : {}), ...(blockSeen ? { block_seen: true } : {}) } }); });
  save();
  /** Is this the card in review with this run, linking `link` ('' = no PR, which only a whole reply can say)? */
  const isMoved = (v: unknown, link = pr) => { const t = cardReply(v); return t?.id === card && t.status === 'review' && t.run_id === r.run_id && samePr(t.pr, link) && (link !== '' || isWholeCard(v)); };
  const read = await readCard(env, card), moved = isMoved(read), noted = cardReply(read)?.body ?? '';
  let version = 0; // of the card as read or as this try last wrote it: a change by anyone else in between is refused
  const seen = (v: unknown) => { const t = fieldsOf(v); if (t.id === card && Number.isInteger(t.version)) version = Number(t.version); };
  if (read === NO_CARD) { // nothing to write to: ended once a second read says so too
    if (await readCard(env, card) !== NO_CARD) { env.log(`${card}: PR ${pr} is open but the card is not moved yet: ${UNREAD}`); return false; }
    env.log(`${card}: PR ${pr} is open but the board has no such card`);
    endRecord(env, card, r, 'error', `the board has no such card; ${summary}`, pr);
    return true;
  }
  if (!moved) {
    const now = fieldsOf(read), held = r.run_id !== '' && !showsReleased(read, card, env.actor, r.run_id);
    const half = held && (!isWholeCard(read) || (now.status === 'review' && r.run_id !== '' && now.run_id === undefined));
    if (!isTold(read, card) || half) { env.log(`${card}: PR ${pr} is open but the card is not moved yet: ${UNREAD}`); return false; }
    if (now.status !== 'doing' || !held) return leaveChanged(env, card, r, draft, now, held);
    seen(read);
    // Stored before any write, so any later try can tell an edit. On a retry with nothing stored, what is filled may be one.
    ({ seen: seenFields, kept } = lookAgain(last, handBackFields(read), pr));
    save();
  }
  const link = kept.pr ?? pr, isOurs = samePr(link, pr);
  if (!moved) try {
    for (const note of skipped) if (!again || !noted.includes(note)) seen(await env.api('POST', `/api/tasks/${card}`, { note, expected_version: version }));
  } catch (e) {
    if (!isRefusal(e) || isVersionConflict(e) || !await isFinal(env, card, r, e)) { env.log(`${card}: PR ${pr} is open but a skipped step was not noted (${messageOf(e)}); will retry`); return false; }
    env.log(`${card}: the board refused a skipped-step note: ${messageOf(e)}`);
  }
  if (!moved) try {
    const body = finishBody({ card, tool: r.tool, pr, title, summary, reviewNote: review_note, open, blocked, skipped: skipped.length, fate, hasRethinks: (env.rethinks ?? 0) > 0 }, kept);
    const reply = await env.api('POST', `/api/tasks/${card}/finish`, { ...body, expected_version: version });
    if (!isMoved(reply, link) && !isMoved(await readCard(env, card), link)) { env.log(`${card}: PR ${pr} is open but the board move failed (${WILL_RETRY})`); return false; }
  } catch (e) {
    if (!isRefusal(e) || isVersionConflict(e)) { env.log(`${card}: PR ${pr} is open but the board move failed (${messageOf(e)}); will retry`); return false; }
    if (!isMoved(await readCard(env, card), link)) {
      if (!await isFinal(env, card, r, e)) { env.log(`${card}: PR ${pr} is open but the board move failed (${messageOf(e)}); will retry`); return false; }
      env.log(`${card}: PR ${pr} is open but the board refused the move: ${messageOf(e)}`);
      const now = await readCard(env, card);
      // Still this run's: the card goes back as a failed attempt, so that a refusal for good is not built again for ever.
      if (now !== NO_CARD && !showsReleased(now, card, env.actor, r.run_id)) return settle(env, card, r, `the draft PR ${pr} is open, but the board refused its hand-back: ${messageOf(e)}`, true, { ownsBranch: false });
      endRecord(env, card, r, 'error', `board: ${messageOf(e)}`, pr);
      return true;
    }
  }
  if (isOurs) await recordPrFiles(env, card, pr);
  if (blocked && isOurs) {
    try { await blockAtLimit(env, card, r, pr, open, isMoved, { was: blockSeen, save: () => { blockSeen = true; save(); } }, fate); } catch (e) {
      if (!isRefusal(e) || isVersionConflict(e) || !await isFinal(env, card, r, e)) { env.log(`${card}: blocking at the review limit failed (${messageOf(e)}); will retry`); return false; }
      env.log(`${card}: the board refused the block at the review limit: ${messageOf(e)}`);
    }
  }
  if (!await releaseRun(env, card, r, `claim: #${r.job} closed (runner: review, ${pr}). The runner opened a draft PR and handed the card back for your review. Log: ${r.log}`, again)) return false;
  const stays = await dropWorktree(env, card, r);
  env.log(`${card}: draft PR ${pr}; card moved to review`);
  await env.onSuccess?.(card).catch(() => {});
  endRecord(env, card, r, 'review', summary, pr, stays);
  return true;
}
