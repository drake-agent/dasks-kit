import { HttpError, readTask, updateTask, withRepoLock } from './write.ts';
import { type SpecReview, type Task } from './schema.ts';
import { retryAllowed } from './outcome-history.ts';
import { blockNoteError } from './check.ts';
import { currentSpecVersion, isoNow } from './spec-read.ts';
import { isHumanActor } from './team.ts';
import { familyOf, isBlocked, reviewOf, stateOf, currentSpec, inHistory, type SpecFields } from './spec-facts.ts';
export {
  familyOf, toolIdentity, hasAcceptance, isBlocked, stateOf, currentSpec, effectiveSpecState, type SpecFacts,
  type SpecIndex, headSha, MissingObjectError, committedSpecIndex, type ClaimHistory, claimsRelPath, readClaimHistory,
  newClaimHistory, inHistory, historyAfterClaim, assertClaimAllowed, assertProtectedWrite, autoOkOnlyChange,
  fieldsAfterSpecWrite, type SpecFields,
} from './spec-facts.ts';

/** Exactly these fields; versions JSON safe integers ≥ min. */
function shape(body: Record<string, unknown>, fields: Record<string, 'v0' | 'v1' | 'verdict' | 'note'>): void {
  const extra = Object.keys(body).filter((k) => !Object.hasOwn(fields, k));
  if (extra.length) throw new HttpError(400, `unknown field(s): ${extra.join(', ')} (takes ${Object.keys(fields).join(', ')})`);
  for (const [k, kind] of Object.entries(fields)) {
    const v = body[k];
    if (kind === 'v0' || kind === 'v1') {
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < (kind === 'v1' ? 1 : 0)) throw new HttpError(400, `${k} is required: an integer ≥ ${kind === 'v1' ? 1 : 0} (a JSON number)`);
    } else if (kind === 'verdict') {
      if (v !== 'pass' && v !== 'fail') throw new HttpError(400, 'verdict must be "pass" or "fail"');
    } else { const e = blockNoteError(v); if (e) throw new HttpError(400, e); }
  }
}
function assertVersions(t: Task, specVersion: number, body: Record<string, unknown>): void {
  const tv = Number(t.version || 0);
  if (body.expected_version !== tv || body.expected_spec_version !== specVersion)
    throw new HttpError(409, `version conflict: task is at version ${tv} and its spec at ${specVersion}; re-read and retry`, { current_version: tv, current_spec_version: specVersion });
}
/** The lane patch of a spec-rework card whose spec turns ready (it leaves the lane in that same write), else null.
 *  Cards in any other lane, and specs that stay draft, none or blocked, keep lane and next_owner. */
export function reworkDone(t: Task, specState: unknown): { lane: 'none'; next_owner: '' } | null {
  return t.lane === 'spec-rework' && specState === 'ready' ? { lane: 'none', next_owner: '' } : null;
}
/** One task write of server-only spec fields (body untouched; the activity entry says what changed), plus the
 *  spec-rework lane exit when the state turns ready. */
const write = (root: string, id: string, t: Task, f: SpecFields, actor: string, action: string, now?: Date) => {
  const lane = reworkDone(t, f.spec_state);
  return updateTask(root, id, lane ?? {}, actor, { specFields: f, action, now, warnings: [], ...(lane ? reworkReset(root, t) : {}) });
};
/** The reset of a capped card that leaves spec-rework on a ready spec: its retry caps held it, and the rewritten spec is
 *  the fix they waited for, so a new reset epoch starts (attempts and failed runs count from 0). A live claim (a spec run
 *  holding the card) is kept. {} for a card that is not capped. */
export function reworkReset(root: string, t: Task): { resetAttempts?: { reason: string; keepClaim: boolean } } {
  return retryAllowed(root, t) ? {} : { resetAttempts: { reason: 'the spec was rewritten ready after the retry cap: a new reset epoch', keepClaim: !!t.claimed_by } };
}

/** POST /spec/review {spec_version, verdict}: the text review of the current version, any size. */
export function reviewSpec(root: string, id: string, body: Record<string, unknown>, actor: string, families: Record<string, string>, now = new Date(), gate: () => void = () => {}): Task {
  shape(body, { spec_version: 'v1', verdict: 'verdict' });
  return withRepoLock(root, () => {
    const t = readTask(root, id);
    const sp = currentSpec(root, id);
    if (!sp) throw new HttpError(404, `${id} has no spec yet`, { current_spec_version: 0 });
    gate(); // after 400 and 404 (the server's spec-index guard)
    if (body.spec_version !== sp.metadata.version) throw new HttpError(409, `spec of ${id} is at version ${sp.metadata.version}, not ${body.spec_version}`, { current_spec_version: sp.metadata.version });
    const fam = familyOf(actor, families);
    const authors = [sp.section_authors.acceptance_tests?.by, sp.section_authors.oracle?.by].filter((x): x is string => !!x);
    const why = !fam ? `the reviewer's model family is unknown (${actor})`
      : authors.includes(actor) ? `${actor} wrote this card's answer key`
      : authors.some((a) => familyOf(a, families) === null) ? 'an answer-key author\'s model family is unknown'
      : authors.some((a) => familyOf(a, families) === fam) ? `the reviewer is ${fam}, the same family as an answer-key author`
      : inHistory(root, id, actor) ? `${actor} has claimed this card`
      : '';
    if (why) throw new HttpError(403, `not an eligible reviewer: ${why}`, { rule: 'spec-review' });
    const review: SpecReview = { spec_version: sp.metadata.version, by: actor, family: fam!, verdict: body.verdict as 'pass' | 'fail', at: isoNow(now) };
    const spec_state = isBlocked(t) ? 'blocked' : stateOf({ text: sp.text, version: sp.metadata.version }, review);
    return write(root, id, t, { spec_review: review, spec_state }, actor, 'spec-review', now);
  });
}

/** POST /spec/block {expected_version, expected_spec_version, block_note}: any named actor; reblocking resets the baseline. */
export function blockSpec(root: string, id: string, body: Record<string, unknown>, actor: string, now = new Date(), gate: () => void = () => {}): Task {
  shape(body, { expected_version: 'v0', expected_spec_version: 'v0', block_note: 'note' });
  return withRepoLock(root, () => {
    const t = readTask(root, id);
    gate(); // after 400 and 404
    const sv = currentSpecVersion(root, id);
    assertVersions(t, sv, body);
    return write(root, id, t, { spec_state: 'blocked', blocked_by: actor, blocked_at: isoNow(now), block_note: body.block_note as string, blocked_spec_version: sv }, actor, 'spec-block', now);
  });
}

/** POST /spec/unblock {expected_version, expected_spec_version}: the user, or a never-claimant who wrote a newer version. */
export function unblockSpec(root: string, id: string, body: Record<string, unknown>, actor: string, now = new Date(), gate: () => void = () => {}): Task {
  shape(body, { expected_version: 'v0', expected_spec_version: 'v0' });
  return withRepoLock(root, () => {
    const t = readTask(root, id);
    gate(); // after 400 and 404
    const sv = currentSpecVersion(root, id);
    assertVersions(t, sv, body);
    if (!isBlocked(t)) throw new HttpError(409, `${id} is not blocked`, { rule: 'spec-unblock' });
    if (!isHumanActor(actor)) {
      const base = Number(t.blocked_spec_version ?? 0);
      if (inHistory(root, id, actor)) throw new HttpError(403, `${actor} has claimed ${id}: an implementer can't lift its Spec block`, { rule: 'spec-unblock' });
      if (sv <= base) throw new HttpError(409, `no newer spec version than the block's (v${base}): write the fix first`, { rule: 'spec-unblock', blocked_spec_version: base, current_spec_version: sv });
      if (currentSpec(root, id)!.metadata.by !== actor) throw new HttpError(403, `only the user or the author of the current spec version (v${sv}) can lift the block`, { rule: 'spec-unblock' });
    }
    const sp = currentSpec(root, id);
    const spec_state = stateOf(sp && { text: sp.text, version: sp.metadata.version }, reviewOf(t));
    return write(root, id, t, { spec_state, blocked_by: undefined, blocked_at: undefined, block_note: undefined, blocked_spec_version: undefined }, actor, 'spec-unblock', now);
  });
}
