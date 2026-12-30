// Claim-time touches check: a claim that asks for it (`exclusive_touches: true`, which the runner sends) is refused when
// a card already being worked in the same repo touches an overlapping path. It runs on the board, under the repo lock,
// so two runners on different machines cannot both start overlapping cards.
import path from 'node:path';
import { expandHome } from './config.ts';
import { HttpError } from './write.ts';
import { currentSpecVersion, specText } from './spec-read.ts';
import { parseTouches, touchesOverlap, touchesValue } from './touches.ts';
import { lockTouches } from './touches-actual.ts';
import type { Project } from './config.ts';
import type { Goal, Task } from './schema.ts';
import { displayActor } from './team.ts';

/** The repo a project's cards change: its configured checkout, else the goal's GitHub URL, else the project itself. */
export function repoKey(goal: string, projects: Project[], goals: readonly Pick<Goal, 'id' | 'repo'>[] = []): string {
  const repo = projects.find((p) => p.id === goal)?.repo?.trim();
  if (repo) return 'repo:' + path.resolve(expandHome(repo));
  const goalRepo = goals.find((g) => g.id === goal)?.repo?.trim().toLowerCase();
  if (goalRepo) return 'url:' + goalRepo;
  return 'project:' + goal;
}

export interface TouchesCollision {
  repo: string;
  a: { id: string; goal: string; claimed_by: string; display_actor: string; touches: string[] };
  b: { id: string; goal: string; claimed_by: string; display_actor: string; touches: string[] };
}

/** Non-throwing collision check for one card against currently claimed doing cards in the same repo. */
export function findTouchesOverlaps(
  root: string,
  card: Task,
  tasks: Task[],
  projects: Project[],
  goals: readonly Pick<Goal, 'id' | 'repo'>[] = [],
): { id: string; claimed_by: string; display_actor: string; touches: string[] }[] {
  const mine = lockTouches(card, touchesOf(root, card));
  if (!mine.length) return [];
  const key = repoKey(card.goal, projects, goals);
  const hits: { id: string; claimed_by: string; display_actor: string; touches: string[] }[] = [];
  for (const o of tasks) {
    if (o.id === card.id || o.status !== 'doing' || !o.claimed_by || repoKey(o.goal, projects, goals) !== key) continue;
    const theirs = lockTouches(o, touchesOf(root, o));
    if (touchesOverlap(mine, theirs)) {
      hits.push({ id: o.id, claimed_by: o.claimed_by, display_actor: displayActor(o.claimed_by), touches: theirs });
    }
  }
  return hits;
}

/** Team collision radar: every pair of active claimed `doing` cards held by different actors touching overlapping paths in the same repo. */
export function boardCollisions(
  root: string,
  tasks: Task[],
  projects: Project[],
  goals: readonly Pick<Goal, 'id' | 'repo'>[] = [],
): TouchesCollision[] {
  const active = tasks
    .filter((t) => t.status === 'doing' && !!t.claimed_by)
    .map((t) => ({ t, repo: repoKey(t.goal, projects, goals), touches: lockTouches(t, touchesOf(root, t)) }))
    .filter((x) => x.touches.length > 0);
  const out: TouchesCollision[] = [];
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const x = active[i], y = active[j];
      if (x.repo !== y.repo || x.t.claimed_by === y.t.claimed_by) continue;
      if (!touchesOverlap(x.touches, y.touches)) continue;
      out.push({
        repo: x.repo,
        a: { id: x.t.id, goal: x.t.goal, claimed_by: x.t.claimed_by!, display_actor: displayActor(x.t.claimed_by!), touches: x.touches },
        b: { id: y.t.id, goal: y.t.goal, claimed_by: y.t.claimed_by!, display_actor: displayActor(y.t.claimed_by!), touches: y.touches },
      });
    }
  }
  return out;
}

/** The `touches:` paths of a card: its current spec, else its board body. */
export function touchesOf(root: string, t: Pick<Task, 'id' | 'body'>): string[] {
  let text = t.body || '';
  // Only the text: a damaged record beside it must not free the paths the text names.
  try { const v = currentSpecVersion(root, t.id); if (v) text = specText(root, t.id, v); } catch { /* no readable spec: the body */ }
  return parseTouches(touchesValue(text));
}

/** Throws 409 when `card` overlaps a claimed doing card in the same repo. Each side counts its PR files when the runner
 *  stored them (touches_actual), else its planned `touches:`. Call it under the repo lock. Returns the other claimed
 *  doing cards in that repo with their touches, so the runner can warn when one is an import away. */
export function assertTouchesFree(root: string, card: Task, tasks: Task[], projects: Project[]): { id: string; touches: string[] }[] {
  const mine = lockTouches(card, touchesOf(root, card));
  if (!mine.length) return [];
  const key = repoKey(card.goal, projects), beside: { id: string; touches: string[] }[] = [];
  for (const o of tasks) {
    if (o.id === card.id || o.status !== 'doing' || !o.claimed_by || repoKey(o.goal, projects) !== key) continue;
    const theirs = lockTouches(o, touchesOf(root, o));
    if (touchesOverlap(mine, theirs))
      throw new HttpError(409, `touches overlap ${o.id}, which ${o.claimed_by} is working in the same repo`, { rule: 'touches', with: o.id, claimed_by: o.claimed_by });
    if (theirs.length) beside.push({ id: o.id, touches: theirs });
  }
  return beside;
}
