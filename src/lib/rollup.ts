// Progress roll-up: milestone % = done / non-cancelled tasks; goal % = mean of milestones;
// north star = mean of goals. A milestone past `due` and < 100% is late.
import { type Board, type Goal, type Milestone, type Task } from './schema.ts';
import { versionStatus, type VersionStatus } from './version-mode.ts';

export interface MilestoneRoll { id: string; pct: number; done: number; total: number; late: boolean; needsDate: boolean }
export interface GoalRoll { id: string; pct: number; milestones: MilestoneRoll[]; version?: VersionStatus }
export interface Rollup { pct: number; goals: GoalRoll[] }

export function localDate(now: Date): string {
  const y = now.getFullYear(), m = String(now.getMonth() + 1).padStart(2, '0'), d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function rollMilestone(m: Milestone, tasks: Task[], today: string): MilestoneRoll {
  const mine = tasks.filter((t) => t.milestone === m.id && t.status !== 'cancelled');
  const done = mine.filter((t) => t.status === 'done').length;
  // No tasks: a milestone counts as complete only if it is itself marked done.
  const pct = mine.length ? Math.round((done / mine.length) * 1000) / 10 : m.status === 'done' ? 100 : 0;
  const late = !!m.due && m.due < today && pct < 100;
  const needsDate = !m.due && m.status !== 'done' && pct < 100;
  return { id: m.id, pct, done, total: mine.length, late, needsDate };
}

const mean = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : 0);

export function rollGoal(g: Goal, tasks: Task[], today: string): GoalRoll {
  const milestones = g.milestones.map((m) => rollMilestone(m, tasks, today));
  const version = versionStatus(g, tasks);
  return { id: g.id, pct: mean(milestones.map((m) => m.pct)), milestones, ...(version ? { version } : {}) };
}

export function rollup(b: Board, now = new Date()): Rollup {
  const today = localDate(now);
  // Each goal and milestone reads only its own cards: grouped once, not filtered from the whole board per milestone.
  const byGoal = new Map<string, Task[]>();
  for (const t of b.tasks) { let l = byGoal.get(t.goal); if (!l) byGoal.set(t.goal, l = []); l.push(t); }
  const byMilestone = new Map<string, Task[]>();
  for (const t of b.tasks) { let l = byMilestone.get(t.milestone); if (!l) byMilestone.set(t.milestone, l = []); l.push(t); }
  const goals = b.goals.map((g) => {
    const milestones = g.milestones.map((m) => rollMilestone(m, byMilestone.get(m.id) ?? [], today));
    const version = versionStatus(g, byGoal.get(g.id) ?? []);
    return { id: g.id, pct: mean(milestones.map((m) => m.pct)), milestones, ...(version ? { version } : {}) };
  });
  return { pct: mean(goals.map((g) => g.pct)), goals };
}
