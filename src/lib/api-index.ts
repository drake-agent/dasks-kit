// GET /api/ (and /api): the agent-facing routes in one list, so an agent can find a route without the docs.
// docs/api.md is the full reference; this list names the routes and what each is for.
export const API_ROUTES: readonly (readonly [string, string, string])[] = [
  ['GET', '/api/board', 'the whole board: north star, goals, tasks, links, roll-up, milestones, stuck report'],
  ['GET', '/api/tasks', 'tasks; ?status=open|all, goal, milestone, lane, kind, owner, project, fields=slim, limit, cursor'],
  ['GET', '/api/tasks/<id>', 'one task with its activity, handoff (work_summary, handoff_delta), lessons; ?log=N'],
  ['GET', '/api/tasks/<id>/spec', 'the card spec; ?version=N'],
  ['GET', '/api/tasks/<id>/messages', 'card messages; /messages/wait long-polls'],
  ['GET', '/api/tasks/<id>/items', 'check items; ?history=1'],
  ['GET', '/api/milestones', 'milestone progress and done criteria with warnings; ?goal=a,b'],
  ['GET', '/api/ready', 'next work: unclaimed todo cards with a ready spec; ?goal=, all=1'],
  ['GET', '/api/start', 'one-call agent start: rules, messages, mine, ready, review'],
  ['GET', '/api/status', 'where each project stands; /api/status/<goal> for one'],
  ['GET', '/api/stuck', 'stuck cards and why'],
  ['GET', '/api/summary', 'the latest daily summary'],
  ['GET', '/api/digest', 'what changed since ?since=ISO (text)'],
  ['GET', '/api/views/<goal>', 'a project page view; /api/ideas/<goal>, /api/lessons/<goal> likewise'],
  ['GET', '/api/runner-config', 'effective runner config (defaults + per-host override); ?host=<machine>'],
  ['GET', '/api/leases', 'active SQLite runtime leases; ?kind=card|captain|spec|runner|generic'],
  ['GET', '/api/health', 'is the board ready'],
  ['POST', '/api/leases/acquire', 'acquire a runtime lease with fencing lease_id (/renew, /release likewise)'],
  ['POST', '/api/tasks', 'create a task (goal, title, milestone, body, project, …)'],
  ['POST', '/api/tasks/<id>', 'update a task (status, note, summary, project, …)'],
  ['POST', '/api/tasks/<id>/claim', 'claim a task; /release and /finish likewise'],
  ['PUT', '/api/tasks/<id>/spec', 'write the card spec'],
  ['POST', '/api/nodes', 'add a project (goal) with its first milestone'],
  ['POST', '/api/nodes/<goal>/milestones', 'add a milestone to a goal'],
  ['POST', '/api/nodes/<id>', 'edit a goal, a milestone or the north star'],
];

export function apiIndex(): { docs: string; routes: { method: string; path: string; what: string }[] } {
  return { docs: 'docs/api.md', routes: API_ROUTES.map(([method, path, what]) => ({ method, path, what })) };
}
