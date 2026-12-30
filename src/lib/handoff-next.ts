// Who acts on a card next, and why, from its state alone.
import { cardOwner, isClosedStatus } from './schema.ts';
import { holderOf } from './collab.ts';
import { failedChecks, liveEvidence, liveReview } from './handoff-facts.ts';
import { type DecisionRef, type HandoffBlocker, type HandoffDeltaInput, type NextResponsible } from './handoff-types.ts';
import { isPerson, secOf, viaOf, who } from './handoff-values.ts';
import { isHumanPrincipal, type TeamConfig } from './team.ts';

/** next_owner values that name a job, not an actor (outcome.ts routes). */
const ROLE_WORDS = new Set(['reviewer', 'fix', 'retry']);

/** A person's reject or retry that still stands: their latest signed word, and the card has not entered review again since.
 *  Within one second only a proven version tells the order; what cannot be told keeps standing. */
function turnedDown({ decisions, activity: log }: HandoffDeltaInput, versions: (number | null)[]): DecisionRef | null {
  const d = decisions.entries.findLast((x) => x.verified && x.source === 'approval');
  if (!d || (d.choice !== 'reject' && d.choice !== 'retry')) return null;
  const entered = log.findLastIndex((a) => a.to === 'review');
  const from = secOf(log[entered]?.at), at = secOf(d.at), v = versions[entered] ?? null;
  if (from === null || at === null) return d;
  const before = at === from ? d.revision !== null && v !== null && d.revision < v : at < from;
  return before ? null : d;
}

/** Who acts on the card next, from its state alone. First match wins. */
export function nextOf(i: HandoffDeltaInput, versions: (number | null)[], team: TeamConfig, lastAgent: string, blockers: HandoffBlocker[]): NextResponsible {
  const { task: t, ask, reviewRuns, evidence } = i;
  const to = (actor: string, code: string, reason: string, role?: NextResponsible['role']): NextResponsible =>
    ({ ...who(actor), via_member: viaOf(actor), role: role ?? (isPerson(actor, team) ? 'human' : 'agent'), code, reason });
  const open = (role: 'reviewer' | 'unassigned' | 'none', code: string, reason: string): NextResponsible => ({ actor: null, display_actor: '', via_member: null, role, code, reason });
  const owner = cardOwner(t);
  const named = t.next_owner?.trim() && !ROLE_WORDS.has(t.next_owner.trim()) ? t.next_owner.trim() : '';
  // The person behind the card: a named one, the owner, whoever an agent works for, else the board's (first) owner.
  const isOnTeam = (a: string) => (team.mode === 'team' ? isHumanPrincipal(a, team) : a === 'user');
  const person = [named, owner, viaOf(owner) ?? '', viaOf(t.claimed_by ?? '') ?? '', viaOf(lastAgent) ?? ''].find((a) => a && isOnTeam(a)) ?? (team.mode === 'team' ? team.owners[0] ?? owner : 'user');

  if (isClosedStatus(t.status)) return open('none', 'closed', `the card is ${t.status}`);
  if (ask || t.status === 'blocked-on-user') return to(person, 'answer', 'an open question waits for a person', 'human');
  if (t.spec_state === 'blocked') return to(owner, 'spec_blocked', 'the spec is blocked: its owner writes it again', 'owner');
  if (t.status === 'review') {
    const r = liveReview(t, reviewRuns);
    const builder = t.claimed_by || r?.builders?.at(-1) || '';
    const back = (code: string, reason: string) => (builder ? to(builder, code, reason) : to(owner, code, reason, 'owner'));
    if (r?.verdict === 'open') return back('fix_findings', 'the last review left open findings');
    const no = turnedDown(i, versions);
    if (no) return back('revise', `${no.who || 'a person'} answered "${no.choice}": the work goes back`);
    if (failedChecks(liveEvidence(t, evidence)).length || i.items.some((x) => x.state === 'failed')) return back('fix_checks', 'a check failed');
    if (t.needs_user?.trim()) return to(person, 'needs_user', 'the card asks for a person', 'human');
    return named ? to(named, 'review', 'the card waits for a review') : open('reviewer', 'review', 'the card waits for a review');
  }
  const holder = holderOf(t);
  if (holder) return t.claimed_by ? to(holder, 'working', 'holds the card and is working on it') : to(holder, 'working', 'owns the running card', 'owner');
  if (blockers.some((b) => b.kind === 'dependency')) return open('none', 'blocked_dep', 'waiting on dependencies');
  if (named) return to(named, 'handed_to', 'the card was handed to them');
  if (t.lane === 'failed-terminal' || t.lane === 'spec-rework') return to(owner, t.lane === 'failed-terminal' ? 'reset' : 'spec_rework', t.lane === 'failed-terminal' ? 'the retry cap is reached: the owner resets it' : 'the spec needs rework by the owner', 'owner');
  if (t.lane && t.lane !== 'none') return open('unassigned', 'pickup', `ready to be picked up on lane ${t.lane}`);
  return to(owner, 'start', 'owns the card, which nobody has claimed', 'owner');
}
