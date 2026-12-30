// The handoff delta of a card: what changed since the last agent, what still blocks it, which questions are open and who is
// next. A pure function of what the route passes in; nothing here gates a write.
import { failedChecks, liveEvidence, liveReview, reviewRef } from './handoff-facts.ts';
import { NO_VERSION, rowVersions, summaryRow } from './handoff-log.ts';
import { nextOf } from './handoff-next.ts';
import { type Event, timeline, versionAt } from './handoff-timeline.ts';
import { type HandoffBlocker, type HandoffChange, type HandoffDelta, type HandoffDeltaInput, type HandoffQuestion } from './handoff-types.ts';
import { isAgent, local, oneLine, viaOf, versionOf, who } from './handoff-values.ts';
import { isClosedStatus, type Task } from './schema.ts';
import { displayActor, getTeamConfig } from './team.ts';

export const MAX_CHANGES = 20;
const MAX_OWN_CHANGES = 8;

export function buildHandoffDelta(i: HandoffDeltaInput): HandoffDelta {
  const team = i.team ?? getTeamConfig();
  const { task: t, activity: log, anchor } = i;
  const current = versionOf(t);
  const row = summaryRow(t, anchor, log);
  const versions = rowVersions(log, current, anchor, row);
  const events = timeline(i, versions, row, team);
  // A turn is something an agent did to this card: not a translation, not another card closing.
  const turn = (e: Event) => !!e.source && isAgent(e.change.actor, team) && !NO_VERSION.has(e.change.action) && e.change.action !== 'rename' && e.change.action !== 'i18n';
  let last = events.findLastIndex(turn);
  // Taking the card hands nothing off: the last agent is whoever worked on it before, also when the same one comes back.
  if (last >= 0 && events[last].change.action === 'claim') {
    const prev = events.findLastIndex((e, k) => k < last && turn(e) && e.change.action !== 'claim');
    if (prev >= 0) last = prev;
  }
  const L = last >= 0 ? events[last] : null;
  // A message it sent right after its last write belongs to its turn: it is not news since then.
  let end = last;
  while (L && events[end + 1]?.change.kind === 'message' && events[end + 1].change.actor === L.change.actor) end++;
  const since = events.slice(end + 1).map((e) => e.change);
  const own: HandoffChange[] = [];
  for (let k = end; k >= 0 && events[k].change.actor === L!.change.actor; k--) { own.unshift(events[k].change); if (events[k].change.action === 'claim') break; }
  const shown = since.slice(-MAX_CHANGES);
  const blockers = blockersOf(i);
  return {
    last_agent: L ? { ...who(L.change.actor), via_member: viaOf(L.change.actor), at: L.change.at, action: L.change.action, source: L.source! } : null,
    from_version: L ? versionAt(events, last) : null, to_version: current,
    changes_since_last_agent: shown, changes_omitted: since.length - shown.length,
    last_agent_changes: own.slice(-MAX_OWN_CHANGES),
    blockers, questions: questionsOf(i), next_responsible: nextOf(i, versions, team, L?.change.actor ?? '', blockers),
  };
}

/** Card ids in depends_on, as hand-written files spell it too ("none", a trailing "# note"). */
export const dependencies = (t: Pick<Task, 'depends_on'>) => [...new Set(String(t.depends_on ?? '').replace(/#[\s\S]*$/, '').split(/[\s,]+/).filter((d) => d && d.toLowerCase() !== 'none'))];

function blockersOf({ task: t, evidence, reviewRuns, items, lastOutcome, card }: HandoffDeltaInput): HandoffBlocker[] {
  if (isClosedStatus(t.status)) return [];
  const out: HandoffBlocker[] = [];
  for (const id of dependencies(t)) {
    const d = card(id);
    if (d && 'restricted' in d) { out.push({ kind: 'dependency', id, state: 'restricted', detail: `depends on ${id}, which this token may not read` }); continue; }
    if (d?.closed && !d.cancelled) continue;
    const state = !d ? 'missing' : d.cancelled ? 'cancelled' : 'open';
    out.push({ kind: 'dependency', id, state, ...(d?.status ? { status: d.status } : {}), ...(d?.title ? { title: d.title } : {}), detail: state === 'open' ? `waits on ${id}` : `waits on ${id}, which is ${state}` });
  }
  if (t.spec_state === 'blocked') out.push({ kind: 'spec_blocked', detail: `spec blocked${t.blocked_by ? ` by ${displayActor(t.blocked_by)}` : ''}${t.block_note ? `: ${oneLine(t.block_note)}` : ''}`, ...(t.block_note ? { note: oneLine(t.block_note) } : {}) });
  if (t.lane === 'failed-terminal') out.push({ kind: 'retry_cap', detail: 'retry cap reached: its attempts must be reset' });
  const r = reviewRef(liveReview(t, reviewRuns));
  if (r?.verdict === 'open') out.push({ kind: 'review_open', pass: r.pass, open: r.open, detail: `review pass ${r.pass} left ${r.open} open finding${r.open === 1 ? '' : 's'}` });
  for (const it of items) if (it.state === 'failed') { const note = `${oneLine(it.text)}${it.result ? ` (${oneLine(it.result)})` : ''}`; out.push({ kind: 'check_failed', item: it.n, note, detail: `check ${it.n} failed: ${note}` }); }
  for (const c of failedChecks(liveEvidence(t, evidence))) {
    const name = oneLine(c.name), note = oneLine(c.detail);
    out.push({ kind: 'evidence_failed', name, ...(note ? { note } : {}), detail: `CI check "${name}" failed${note ? `: ${note}` : ''}` });
  }
  // A failed run stands in the way until its attempts are reset or another run starts.
  const o = lastOutcome, sameRun = !o?.run_id || !t.run_id || o.run_id === t.run_id;
  if (o && sameRun && (o.as_state ?? o.state) === 'failed' && (o.reset_epoch ?? 0) === Number(t.reset_epoch || 0)) out.push({ kind: 'outcome_failed', note: oneLine(o.note), detail: `last run failed: ${oneLine(o.note)}` });
  return out;
}

function questionsOf({ task: t, ask, messages }: HandoffDeltaInput): HandoffQuestion[] {
  if (isClosedStatus(t.status)) return [];
  const out: HandoffQuestion[] = [];
  const from = (a: string) => ({ from: a, display_from: displayActor(a) });
  if (ask) out.push({ kind: 'ask', text: oneLine(ask.wants), ...from(ask.asked_by ?? ''), at: ask.asked_at ?? '' });
  else if (t.needs_user?.trim()) out.push({ kind: 'needs_user', text: oneLine(t.needs_user), ...from(''), at: '' }); // an ask writes needs_user too
  const answered = new Set(messages.filter((m) => m.kind === 'answer').map((m) => m.reply_to));
  for (const m of messages) if ((m.kind === 'question' || m.kind === 'blocked-on') && !answered.has(m.seq)) out.push({ kind: 'message', message_kind: m.kind, text: oneLine(m.text), ...from(m.from), at: local(m.ts), to: m.to, seq: m.seq });
  return out;
}
