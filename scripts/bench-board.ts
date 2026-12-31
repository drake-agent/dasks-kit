// A synthetic board for the read bench (scripts/board-read-bench.ts) and the same-reply test (test/same-replies.test.ts):
// n cards over a few projects, every status, dependency chains, cards waiting on a person, review cards with a PR and a
// committed spec, recently done cards with an activity log. Deterministic: the same n and `now` give the same files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { serializeTask } from '../src/lib/write.ts';
import { sha256 } from '../src/lib/spec-read.ts';
import { type Task } from '../src/lib/schema.ts';
import { schemaContent, SCHEMA_REL, SCHEMA_VERSION } from '../src/lib/migrate.ts';

export const BENCH_GOALS = ['alpha', 'beta', 'gamma', 'delta', 'omega'];
const STATUSES = ['done', 'done', 'done', 'done', 'todo', 'todo', 'todo', 'doing', 'review', 'review', 'blocked-on-user', 'cancelled'] as const;

/** Small deterministic PRNG (mulberry32). */
function rng(seed: number) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

/** The cards, with `now` as the clock: some updated within the last days, most long ago. */
export function benchTasks(n: number, now: Date): Task[] {
  const r = rng(n), t0 = now.getTime(), out: Task[] = [];
  for (let i = 0; i < n; i++) {
    const goal = BENCH_GOALS[i % BENCH_GOALS.length];
    const slug = `t-c${String(i).padStart(5, '0')}`, id = `${goal}.${slug}`;
    const status = STATUSES[Math.floor(r() * STATUSES.length)];
    const ageH = r() < 0.15 ? r() * 72 : 24 * (5 + r() * 60);
    const updated = iso(t0 - ageH * 3600_000), created = iso(t0 - (ageH + 24 * (1 + r() * 10)) * 3600_000);
    const t: any = {
      id, title: `Card ${i} for ${goal}`, goal, milestone: `${goal}.m1`, owner: `${goal}-lead`, lane: r() < 0.5 ? 'claude' : 'none',
      kind: r() < 0.15 ? 'bug' : 'impl', status, priority: `p${1 + Math.floor(r() * 3)}`, pr: '', pr_summary: '', result: '', needs_user: '',
      approvals: 'none', created, updated, started_by: 'bot', body: `\n## Context\nCard ${i}: synthetic work item.\n\n## Done when\n- the thing works\n`,
      file: `data/tasks/${goal}/${slug}.md`, bytes: 0, version: String(1 + Math.floor(r() * 9)),
    };
    // a chain inside the project: about a third of the cards wait on an earlier card, a few on one that does not exist
    const dep = i - BENCH_GOALS.length * (1 + Math.floor(r() * 4));
    if (dep >= 0 && r() < 0.33) t.depends_on = `${goal}.t-c${String(dep).padStart(5, '0')}`;
    if (r() < 0.01) t.depends_on = `${goal}.t-gone${i}`;
    if (status === 'doing' || status === 'review') { t.claimed_by = `agent-${i % 7}@box`; t.claimed_at = updated; t.started_at = updated; t.now = `working on part ${i % 5}`; }
    if (status === 'review') { t.pr = `https://example.invalid/pr/${i}`; t.pr_summary = `Implements card ${i}`; t.body += '\n## Context block\n- what: the change\n- why: it was asked\n- do: approve\n- rec: approve\n- after: merge\n'; }
    if (status === 'blocked-on-user') t.needs_user = `Pick option A or B for card ${i}?`;
    if (status === 'done') t.result = `Landed card ${i}`;
    if (i % 97 === 0) t.body += `\nversion_gate: ${goal}.m1\n`;
    out.push(t as Task);
  }
  return out;
}

/** Write the board into a new git repo (one commit). Returns its root; the caller removes it. */
export function writeBenchBoard(n: number, now: Date, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-bench-'))): string {
  const w = (rel: string, s: string) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), s); };
  w('data/northstar.yaml', YAML.stringify({ id: 'north', title: 'North Star', why: 'w', horizon: 'h' }));
  for (const g of BENCH_GOALS) w(`data/goals/${g}.yaml`, YAML.stringify({ id: g, parent: 'north', title: g, why: `Why ${g}`, owner: `${g}-lead`,
    ...(g === 'alpha' ? { version_target: `${g}.m1` } : {}),
    milestones: [{ id: `${g}.m1`, title: 'M1', done_criteria: ['a'], due: '', status: 'active' }, { id: `${g}.m2`, title: 'M2', done_criteria: [], due: '2020-01-01', status: 'planned' }] }));
  w('data/links.yaml', YAML.stringify([{ from: 'beta.m1', to: 'alpha.m1', type: 'feeds', note: 'n' }]));
  w(SCHEMA_REL, schemaContent(SCHEMA_VERSION));
  const tasks = benchTasks(n, now);
  for (const t of tasks) {
    w(t.file, serializeTask(t));
    const [goal, slug] = [t.goal, t.id.slice(t.goal.length + 1)];
    // recently closed cards carry the activity row of their move to done
    if (t.status === 'done' && now.getTime() - Date.parse(t.updated) < 7 * 86_400_000)
      w(`data/activity/${goal}/${slug}.jsonl`, JSON.stringify({ at: t.updated, actor: 'bench', from: 'review', to: 'done' }) + '\n');
    // review cards have a committed spec, version 1
    if (t.status === 'review') {
      const text = `# ${t.title}\n\n## Acceptance tests\n- works\n`;
      w(`data/specs/${goal}/${slug}.md`, text);
      w(`data/specs/${goal}/${slug}/versions/1.md`, text);
      w(`data/specs/${goal}/${slug}/versions/1.json`, JSON.stringify({ version: 1, by: 'bench', at: t.updated, note: '', sha256: sha256(text), section_authors: { acceptance_tests: { by: 'bench', sha256: sha256('## Acceptance tests\n- works\n') }, oracle: null }, warnings: [] }) + '\n');
    }
  }
  const g = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' });
  g('init', '-q', '-b', 'main'); g('config', 'user.name', 'bench'); g('config', 'user.email', 'bench@example.invalid');
  // A detached repack can race the explicit gc below or recreate .git/objects during fixture cleanup.
  g('config', 'maintenance.auto', 'false');
  g('add', '-A'); g('commit', '-qm', 'bench board'); g('gc', '-q'); // packed: a local clone (the store import) then copies one pack
  return dir;
}
