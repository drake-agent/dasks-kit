// Dependency-aware "ready" queue. A task lists the tasks it waits on in `depends_on` (comma-separated task ids).
// Ready = status todo, unclaimed, and every dependency is done. A cancelled dependency blocks (BlockedItem.cancelled):
// its work may have landed elsewhere or been abandoned, and the dependant cannot tell, so someone relinks depends_on to
// the successor or drops it. A closed card (isClosedStatus: done or cancelled) still means "not open" everywhere else.
// Missing ids stop blocking after stuck.missing_hours (24 h by default), using this card's updated/created age.
// Ranked by how many open tasks it unblocks (transitively), then priority, then age. A task without depends_on is ready
// whenever it is todo.
// The user's push (lib/push.ts) goes above all of that: pushed cards first, oldest push first. Then bug fixes (kind bug)
// before every other card, so a found bug is fixed before new work starts on top of it.
import { type Board, isClosedStatus, localeOrder, type Task } from './schema.ts';
import { DEFAULT_STUCK } from './config.ts';
import { livePush, pushMarker, type Push } from './push.ts';

const EMPTY_DEPS: readonly string[] = Object.freeze([]);
function depsOfRaw(t: Pick<Task, 'depends_on'>): readonly string[] {
  const raw = t.depends_on;
  if (!raw) return EMPTY_DEPS;
  const s = String(raw).trim();
  if (!s) return EMPTY_DEPS;
  return s.split(/[\s,]+/).filter(Boolean);
}
export function depsOf(t: Pick<Task, 'depends_on'>): string[] {
  const d = depsOfRaw(t);
  return d.length ? [...d] : [];
}

export interface ReadyItem { id: string; title: string; goal: string; priority: string; lane: string; kind: string; owner: string; unblocks: number; unblocks_direct: number; depends_on: string[]; missing_ignored?: string[]; pushed?: Push; push_note?: string; spec_state?: string; spec_by?: string | null; milestone?: string; version_target?: string }
/** Spec state and the current spec's writer of one task (lib/spec-state.ts). */
export type SpecInfo = (t: Task) => { spec_state: string; spec_by: string | null };
export interface BlockedItem { id: string; title: string; waiting_on: string[]; missing: string[]; cancelled: string[] }


export function taskAgeHours(t: Pick<Task, 'updated' | 'created'>, now: Date): number {
  const updated = Date.parse(t.updated);
  const at = Number.isFinite(updated) ? updated : Date.parse(t.created);
  return Number.isFinite(at) ? Math.max(0, (now.getTime() - at) / 3600_000) : 0;
}

export function doingAgeHours(t: Pick<Task, 'started_at' | 'claimed_at' | 'claim_seen' | 'updated' | 'created'>, now: Date): number {
  const at = Math.max(...[t.started_at, t.claimed_at, t.claim_seen].map((s) => Date.parse(s ?? '')).filter(Number.isFinite));
  return Number.isFinite(at) ? Math.max(0, (now.getTime() - at) / 3600_000) : taskAgeHours(t, now);
}

export function readyQueue(board: Pick<Board, 'tasks'>, opts: { goal?: string[] | null; limit?: number; now?: Date; missing_hours?: number; spec?: SpecInfo; requireSpecReady?: boolean; versionTargets?: ReadonlyMap<string, string> } = {}): { ready: ReadyItem[]; blocked: BlockedItem[]; cycles: string[] } {
  const now = opts.now ?? new Date();
  const missingHours = opts.missing_hours ?? DEFAULT_STUCK.missing_hours;
  const byId = new Map(board.tasks.map((t) => [t.id, t]));
  const open = board.tasks.filter((t) => !isClosedStatus(t.status));
  // each card's depends_on split once per queue (read for the edges, the cycle walk and the card itself)
  const depsMemo = new Map<Task, readonly string[]>();
  const getDeps = (t: Task) => { let d = depsMemo.get(t); if (!d) depsMemo.set(t, d = depsOfRaw(t)); return d; };
  // reverse edges: dep -> open tasks waiting on it
  const rev = new Map<string, string[]>();
  for (const t of open) for (const d of getDeps(t)) { const arr = rev.get(d); if (arr) arr.push(t.id); else rev.set(d, [t.id]); }
  const reachSize = (id: string): number => {
    const first = rev.get(id);
    if (!first || !first.length) return 0;
    const seen = new Set<string>(); const st = [...first];
    while (st.length) { const x = st.pop()!; if (seen.has(x) || x === id) continue; seen.add(x); const next = rev.get(x); if (next) st.push(...next); }
    return seen.size;
  };
  // cycle detection (DFS over open tasks)
  const cycles: string[] = []; const color = new Map<string, number>();
  const dfs = (id: string, pathIds: string[]) => {
    color.set(id, 1);
    const t = byId.get(id);
    for (const d of t ? getDeps(t) : EMPTY_DEPS) {
      const dt = byId.get(d); if (!dt || isClosedStatus(dt.status)) continue;
      if (color.get(d) === 1) cycles.push([...pathIds.slice(pathIds.indexOf(d)), d].join(' -> '));
      else if (!color.get(d)) { pathIds.push(d); dfs(d, pathIds); pathIds.pop(); } // one path array, not a copy per step
    }
    color.set(id, 2);
  };
  for (const t of open) if (!color.get(t.id)) dfs(t.id, [t.id]);
  const goalSet = opts.goal ? new Set(opts.goal) : null;
  const ready: ReadyItem[] = []; const blocked: BlockedItem[] = [];
  for (const t of open) {
    if (goalSet && !goalSet.has(t.goal)) continue;
    const deps = getDeps(t);
    let missingIgnored: string[] = [];
    if (deps.length) {
      const absent: string[] = [];
      const waiting: string[] = [];
      const cancelled: string[] = [];
      for (const d of deps) {
        const dt = byId.get(d);
        if (!dt) absent.push(d);
        else if (!isClosedStatus(dt.status)) waiting.push(d);
        else if (dt.status === 'cancelled') cancelled.push(d);
      }
      missingIgnored = absent.length && taskAgeHours(t, now) >= missingHours ? absent : [];
      const missing = missingIgnored.length ? [] : absent;
      if (missing.length || waiting.length || cancelled.length) { if (t.status === 'todo') blocked.push({ id: t.id, title: t.title, waiting_on: waiting, missing, cancelled }); continue; }
    }
    // spec-rework: the card's owner fixes the card first (src/lib/park.ts); a spec that turns ready or a reset puts it back.
    if (t.status !== 'todo' || t.claimed_by || t.lane === 'spec-rework') continue;
    const push = livePush(t);
    const spec = opts.spec?.(t);
    ready.push({ id: t.id, title: t.title, goal: t.goal, priority: t.priority, lane: t.lane, kind: t.kind, owner: t.owner, unblocks: reachSize(t.id), unblocks_direct: (rev.get(t.id) ?? EMPTY_DEPS).length, depends_on: deps.length ? [...deps] : [],
      ...(missingIgnored.length ? { missing_ignored: missingIgnored } : {}),
      ...(push ? { pushed: push, push_note: pushMarker(push) } : {}), ...(spec ?? {}),
      milestone: t.milestone, ...(opts.versionTargets?.has(t.goal) ? { version_target: opts.versionTargets.get(t.goal) } : {}) });
  }
  const created = (id: string) => byId.get(id)?.created ?? '';
  const pushAt = (r: ReadyItem) => (r.pushed ? Date.parse(r.pushed.at) : Infinity);
  const bug = (r: ReadyItem) => Number(r.kind === 'bug');
  ready.sort((a, b) => Number(!!b.pushed) - Number(!!a.pushed) || (a.pushed && b.pushed ? pushAt(a) - pushAt(b) : 0) || bug(b) - bug(a) || b.unblocks - a.unblocks || localeOrder(a.priority, b.priority) || localeOrder(created(a.id), created(b.id)));
  // Strict mode: only specs in state ready, filtered before the limit. Opt-in here (/api/start); GET /api/ready turns it on
  // unless ?all=1 or ?require_spec_ready=0.
  const shown = opts.requireSpecReady ? ready.filter((r) => r.spec_state === 'ready') : ready;
  return { ready: opts.limit ? shown.slice(0, opts.limit) : shown, blocked, cycles };
}
