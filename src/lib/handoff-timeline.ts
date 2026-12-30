// Everything that happened to a card in one order: activity rows, reviews, evidence, decisions and messages, which live in
// separate files with whole-second times.
import { MAX_ACTIVITY } from './collab.ts';
import { failedChecks, reviewRef } from './handoff-facts.ts';
import { HIDDEN_ROW, NO_VERSION, versionBounds } from './handoff-log.ts';
import { type HandoffChange, type HandoffDeltaInput, type ReviewFacts } from './handoff-types.ts';
import { isAgent, local, oneLine, parseOptionalVersion, secOf, versionOf, who } from './handoff-values.ts';
import { type TeamConfig } from './team.ts';

/** after: the log row it comes right behind (for a row, its own index). version only settles ties behind one row. */
export interface Event { sec: number; after: number; phase: number; version: number; seq: number; row?: number; source?: 'activity' | 'review' | 'evidence'; change: HandoffChange }

/** Everything that happened to the card, oldest first. Within one second the activity log keeps its own order, and each
 *  other event goes right behind one row: a review behind the row it was recorded after, else, like evidence, behind the
 *  last write that surely made no later version than it names; a decision behind the last write that may have made the
 *  version it names. Where beats leave that open an agent's record so goes early and a person's decision late, and news is
 *  never lost. A message goes last. An old review row names no version: it goes before the summary that covers it and
 *  after one that does not, and before a person's write in its second, which might be news. */
export function timeline(i: HandoffDeltaInput, versions: (number | null)[], summaryAt: number | null, team: TeamConfig): Event[] {
  const { activity: log, task } = i, anchor = i.anchor?.cleared ? null : i.anchor;
  const out: Event[] = [];
  /** The row a review was recorded after, while the capped log still counts from the start: exact even across beats. */
  const rowOf = (r: ReviewFacts): number | null => {
    const n = parseOptionalVersion(r.card_version) === null || log.length >= MAX_ACTIVITY ? null : parseOptionalVersion(r.activity_count);
    return n !== null && n >= 1 && n <= log.length ? n - 1 : null;
  };
  const pins = new Map<number, number>();
  for (const r of i.reviewRuns) { const k = rowOf(r); if (k !== null && !pins.has(k)) pins.set(k, parseOptionalVersion(r.card_version)!); }
  const { low, high } = versionBounds(log, versions, versionOf(task), pins);
  const secs: number[] = [];
  let sec = -Infinity;
  log.forEach((a, k) => {
    secs[k] = sec = Math.max(sec, secOf(a.at) ?? -Infinity); // a row with a missing or earlier time still comes after the one above it
    if (a.action === HIDDEN_ROW.action) return;
    out.push({ sec, after: k, phase: 0, version: 0, seq: k, row: k, source: 'activity', change: {
      kind: a.action === 'answer' ? 'decision' : a.to && a.from ? 'status' : 'activity', at: a.at ?? '', ...who(a.actor ?? ''), action: a.action ?? '',
      ...(a.from ? { from: a.from } : {}), ...(a.to ? { to: a.to } : {}), ...(a.note ? { note: a.note } : {}), ...(versions[k] !== null ? { version: versions[k]! } : {}),
    } });
  });
  /** The last row of an earlier second than `at`, or of the same one if it `fits`. */
  const behind = (at: number, fits: (k: number) => boolean) => secs.findLastIndex((s, k) => s < at || (s === at && fits(k)));
  const reviewPlace = (r: ReviewFacts, at: number, v: number | null): { sec: number; after: number } => {
    const k = rowOf(r);
    if (k !== null) return { sec: Math.max(at, secs[k]), after: k };
    if (v !== null) return { sec: at, after: behind(at, (n) => high[n] <= v) };
    // Without a version, only the rows that surely made an earlier one than a PR change known to have come after it.
    const early = (n: number) => r.made_before === undefined || high[n] < r.made_before;
    if (anchor?.covered.review && r.pass <= anchor.covered.review.pass) return { sec: at, after: behind(at, (n) => early(n) && (summaryAt === null ? high[n] < anchor.card_version : n < summaryAt)) };
    const from = anchor && summaryAt !== null ? summaryAt + 1 : 0;
    const person = log.findIndex((a, n) => n >= from && secs[n] === at && !isAgent(a.actor ?? '', team));
    return { sec: at, after: behind(at, (n) => early(n) && (person < 0 || n < person)) };
  };
  for (const [k, r] of i.reviewRuns.entries()) {
    const ref = reviewRef(r)!, v = parseOptionalVersion(r.card_version);
    out.push({ ...reviewPlace(r, secOf(ref.at) ?? -Infinity, v), phase: 1, version: v ?? -1, seq: k, source: 'review', change: {
      kind: 'review', at: ref.at, ...who(ref.actor), action: 'review', pass: ref.pass, verdict: ref.verdict, open: ref.open, ...(ref.head ? { head: ref.head } : {}), ...(v !== null ? { version: v } : {}),
    } });
  }
  const usedAnswer = new Set<number>();
  for (const [k, d] of i.decisions.entries.entries()) {
    // An ask's answer is signed first, then writes its own activity row; enrich that row once instead of dropping id/choice/verified.
    if (d.source === 'ask') {
      const dSec = secOf(d.at);
      const ans = out.find((e) => e.source === 'activity' && e.change.action === 'answer' && !usedAnswer.has(e.row!)
        && (dSec === null || e.sec >= dSec - 1) && (!d.who || e.change.actor === d.who)
        && (!e.change.note || !e.change.note.includes('answer: ') || e.change.note.includes(`answer: ${d.choice} `) || e.change.note.endsWith(`answer: ${d.choice}`)));
      if (ans) {
        usedAnswer.add(ans.row!);
        ans.change.id = d.id; ans.change.choice = d.choice; ans.change.verified = d.verified;
        continue;
      }
    }
    const at = secOf(d.at) ?? -Infinity, v = d.revision;
    out.push({ sec: at, after: behind(at, (n) => v === null || low[n] <= v), phase: 2, version: v ?? Infinity, seq: k, change: {
      kind: 'decision', id: d.id, at: local(d.at), ...who(d.who), action: 'decision', choice: d.choice, verified: d.verified, ...(v !== null ? { version: v } : {}),
    } });
  }
  if (i.evidence) {
    const e = i.evidence, v = parseOptionalVersion(e.card_version), at = secOf(e.recorded_at) ?? -Infinity;
    out.push({ sec: at, after: behind(at, (n) => v === null || high[n] <= v), phase: 1, version: v ?? Infinity, seq: 0, source: 'evidence', change: {
      kind: 'evidence', at: e.recorded_at ?? '', ...who(e.recorded_by ?? ''), action: 'evidence', ...(e.ci_sha ? { head: e.ci_sha } : {}), ...(v !== null ? { version: v } : {}),
      checks_failed: failedChecks(e).length,
    } });
  }
  for (const m of i.messages) out.push({ sec: secOf(m.ts) ?? -Infinity, after: Infinity, phase: 3, version: 0, seq: m.seq, change: { kind: 'message', at: local(m.ts), ...who(m.from), action: m.kind, note: oneLine(m.text), seq: m.seq } });
  const cmp = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0);
  return out.sort((a, b) => cmp(a.sec, b.sec) || cmp(a.after, b.after) || a.phase - b.phase || cmp(a.version, b.version) || a.seq - b.seq);
}

/** The card version right after an event. One that names none (an old review row) bumped none: it is the version of the
 *  write before it, when that is proven and no write shares its second, else unknown. */
export function versionAt(events: Event[], k: number): number | null {
  if (events[k].change.version !== undefined) return events[k].change.version;
  const isWrite = (e: Event) => e.row !== undefined && !NO_VERSION.has(e.change.action);
  if (events.some((e) => isWrite(e) && e.sec === events[k].sec)) return null;
  return events.findLast((e, i) => i < k && isWrite(e))?.change.version ?? null;
}
