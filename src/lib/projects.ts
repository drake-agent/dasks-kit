// Team project lifecycle SSOT over data/goals/<id>.yaml:
//   - Anyone (member or their agent) can propose a project (`lifecycle: "proposed"`), and immediately prototype locally
//     with their own BYO-Agent cards and evidence.
//   - Only an Owner of Dasks can approve (`proposed` -> `official`).
//   - Shared team resources (team Slack channel sync, cloud delegate, shared repo policies) require `official`.
//   - Owner or proposer can archive (`archived`), automatically releasing any open claims on that project's cards.
// Every read/write goes through boardFiles + commitFiles under withRepoLock so both git and sqlite stores stay consistent.
import YAML from 'yaml';
import { GOAL_ID_RE, type Goal, isClosedStatus, NORTHSTAR_ID, type ProjectLifecycle } from './schema.ts';
import { loadBoard, loadGoals } from './load.ts';
import { cleanTitle, commitFiles, HttpError, isoLocal, safeAbs, updateTask, withRepoLock } from './write.ts';
import { isOwner, parseAgentActor, type TeamConfig } from './team.ts';
import * as boardFiles from './board-files.ts';

const REPO_URL_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/;
const SLACK_CH_RE = /^(?:[CG][A-Z0-9]{8,}|#[a-z0-9][a-z0-9_-]{0,79})$/;

export function projectLifecycleOf(g: Pick<Goal, 'lifecycle'>, team: TeamConfig): ProjectLifecycle {
  if (team.mode !== 'team') return 'official';
  if (g.lifecycle === 'proposed' || g.lifecycle === 'official' || g.lifecycle === 'archived') return g.lifecycle;
  return 'official';
}

export function projectVersionOf(g: Pick<Goal, 'version'>): number {
  return Number.isInteger(g.version) && (g.version as number) >= 1 ? (g.version as number) : 1;
}

/** Deterministic approval scope text signed into approvals.jsonl for promoting a proposed project. */
export function projectPromoteScope(g: Pick<Goal, 'id' | 'title' | 'why' | 'repo' | 'proposed_by'>): string {
  return [
    `project: ${g.id}`,
    `title: ${g.title}`,
    `proposed_by: ${g.proposed_by || ''}`,
    `repo: ${g.repo || ''}`,
    `why: ${String(g.why || '').replace(/\s+/g, ' ').trim()}`,
  ].join('\n');
}

/** Resolve the human proposer handle from an actor (human handle directly, or `via` from `claude--mina` / `claude--mina@ab12`). */
export function proposerMemberOf(actor: string, ownerMemberOverride?: string): string {
  if (ownerMemberOverride && ownerMemberOverride.trim()) return ownerMemberOverride.trim().toLowerCase();
  const p = parseAgentActor(actor);
  return p ? p.via : actor;
}

/** A proposal as sent (POST /api/projects): proposeProject checks every field and ignores any other. */
export interface ProposeProjectInput {
  id?: unknown;
  title?: unknown;
  title_ko?: unknown;
  title_en?: unknown;
  why?: unknown;
  repo?: unknown;
  slack_channel?: unknown;
  /** The first milestone {id?, title?, done_criteria?, due?}; anything but an object counts as none sent. */
  milestone?: unknown;
}
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export interface ProjectSummary {
  id: string;
  title: string;
  title_ko?: string;
  title_en?: string;
  why: string;
  owner: string;
  repo: string;
  lifecycle: ProjectLifecycle;
  proposed_by: string;
  proposed_at: string;
  approved_by: string;
  approved_at: string;
  approval_id: string;
  archive_reason: string;
  slack_channel: string;
  version: number;
}

export function summarizeProject(g: Goal, team: TeamConfig): ProjectSummary {
  return {
    id: g.id,
    title: g.title,
    ...(g.title_ko ? { title_ko: g.title_ko } : {}),
    ...(g.title_en ? { title_en: g.title_en } : {}),
    why: g.why || '',
    owner: g.owner || '',
    repo: g.repo || '',
    lifecycle: projectLifecycleOf(g, team),
    proposed_by: g.proposed_by || g.owner || '',
    proposed_at: g.proposed_at || '',
    approved_by: g.approved_by || '',
    approved_at: g.approved_at || '',
    approval_id: g.approval_id || '',
    archive_reason: g.archive_reason || '',
    slack_channel: g.slack_channel || '',
    version: projectVersionOf(g),
  };
}

export function listProjects(root: string, team: TeamConfig): ProjectSummary[] {
  return loadGoals(root).goals
    .filter((g) => GOAL_ID_RE.test(g.id) && g.parent === NORTHSTAR_ID)
    .map((g) => summarizeProject(g, team));
}

export function readProject(root: string, id: string, team: TeamConfig): ProjectSummary | null {
  const g = loadGoals(root).goals.find((x) => x.id === id && x.parent === NORTHSTAR_ID);
  return g ? summarizeProject(g, team) : null;
}

/** Refuse shared team resources (Slack channel sync, cloud delegate) unless the project is `official`. */
export function assertOfficialForSharedResource(root: string, projectId: string, resource: string, team: TeamConfig): ProjectSummary {
  const proj = readProject(root, projectId, team);
  if (!proj) throw new HttpError(404, `no project "${projectId}"`);
  if (team.mode !== 'team') return proj;
  if (proj.lifecycle !== 'official') {
    throw new HttpError(
      403,
      `project "${projectId}" is ${proj.lifecycle}; Owner of Dasks approval is required before enabling ${resource}`,
      { rule: 'project_not_official', project: projectId, lifecycle: proj.lifecycle, resource },
    );
  }
  return proj;
}

/** Propose a new project (writes data/goals/<id>.yaml as `lifecycle: "proposed"` in team mode, or `"official"` in personal mode). */
export function proposeProject(root: string, input: ProposeProjectInput, actor: string, team: TeamConfig, now = new Date(), ownerMemberOverride?: string): ProjectSummary {
  const id = String(input.id || '').trim();
  if (!GOAL_ID_RE.test(id) || id === NORTHSTAR_ID) {
    throw new HttpError(400, `bad project id "${id}" (lowercase letters and digits, starting with a letter, ≤24)`);
  }
  const title = cleanTitle(String(input.title || ''), 'title');
  if (!title) throw new HttpError(400, 'title is required');
  const why = String(input.why || '').trim();
  const repo = String(input.repo || '').trim();
  if (repo && !REPO_URL_RE.test(repo)) throw new HttpError(400, 'repo must be https://github.com/<owner>/<name>');
  const slackChannel = String(input.slack_channel || '').trim();
  if (slackChannel && !SLACK_CH_RE.test(slackChannel)) throw new HttpError(400, 'slack_channel must be a Slack channel ID (C…) or #name');

  const proposer = proposerMemberOf(actor, ownerMemberOverride);
  const rel = `data/goals/${id}.yaml`;
  const at = isoLocal(now);

  return withRepoLock(root, () => {
    if (boardFiles.existsSync(safeAbs(root, rel))) throw new HttpError(409, `project "${id}" already exists`);
    if (team.mode === 'team' && team.max_proposed_per_member > 0) {
      const openProposed = listProjects(root, team).filter((p) => p.lifecycle === 'proposed' && p.proposed_by === proposer);
      if (openProposed.length >= team.max_proposed_per_member) {
        throw new HttpError(
          409,
          `${proposer} already has ${openProposed.length} proposed projects waiting for Owner approval (max ${team.max_proposed_per_member})`,
          { rule: 'proposed_limit', limit: team.max_proposed_per_member, current: openProposed.map((p) => p.id) },
        );
      }
    }

    const first = isRecord(input.milestone) ? input.milestone : {};
    const mId = String(first.id || `${id}.m1`).trim();
    const mTitle = cleanTitle(String(first.title || 'Kickoff & Prototype'), 'milestone title');
    const mCrit = Array.isArray(first.done_criteria) && first.done_criteria.length
      ? first.done_criteria.map((s: unknown) => String(s).trim()).filter(Boolean)
      : ['Working prototype verified with passing checks'];

    const doc: Record<string, unknown> = {
      id,
      parent: NORTHSTAR_ID,
      title,
      ...(input.title_ko ? { title_ko: cleanTitle(String(input.title_ko), 'title_ko') } : {}),
      ...(input.title_en ? { title_en: cleanTitle(String(input.title_en), 'title_en') } : {}),
      why,
      owner: proposer,
      ...(repo ? { repo } : {}),
      ...(team.mode === 'team' ? { lifecycle: 'proposed', proposed_by: proposer, proposed_at: at, version: 1 } : {}),
      ...(slackChannel ? { slack_channel: slackChannel } : {}),
      milestones: [{ id: mId, title: mTitle, done_criteria: mCrit, due: String(first.due || ''), status: 'active' }],
    };

    commitFiles(root, [{ rel, content: YAML.stringify(doc, { lineWidth: 0 }) }], `${actor}: project ${id} proposed`, { [rel]: null });
    return readProject(root, id, team)!;
  });
}

/** Promote a `proposed` project to `official` (Owner of Dasks only). Idempotent when already official with the same approvalId. */
export function approveProject(
  root: string,
  id: string,
  ownerHandle: string,
  team: TeamConfig,
  opts: {
    approvalId?: string;
    expectedVersion?: number;
    slackChannel?: string;
    now?: Date;
    /** Optional recovery predicate: returns true if an already-official project lacks a matching signed ledger row and may be re-signed. */
    canResignOfficial?: (current: ProjectSummary) => boolean;
    /** Prepares approval (returns approvalId + post-commit flush hook) AFTER preconditions pass, BEFORE commitFiles.
     *  The flush hook runs ONLY after commitFiles succeeds so a failed commit never leaves an orphan ledger entry. */
    withPreparedApproval?: (current: ProjectSummary, commitDoc: (stampedId?: string) => void) => void;
  } = {},
): ProjectSummary {
  if (!isOwner(ownerHandle, team)) {
    throw new HttpError(403, 'only an Owner of Dasks may approve a proposed project');
  }
  if (!GOAL_ID_RE.test(id)) throw new HttpError(400, `bad project id "${id}"`);
  const rel = `data/goals/${id}.yaml`;
  return withRepoLock(root, () => {
    const abs = safeAbs(root, rel);
    if (!boardFiles.existsSync(abs)) throw new HttpError(404, `no project "${id}"`);
    const raw = boardFiles.readFileSync(abs, 'utf8');
    const doc = YAML.parse(raw) as Record<string, any>;
    if (!doc || typeof doc !== 'object') throw new HttpError(409, `${rel} is unreadable`);
    const curLife = projectLifecycleOf(doc as Goal, team);
    const curVer = projectVersionOf(doc as Goal);
    const curSummary = summarizeProject(doc as Goal, team);
    if (curLife === 'official' && opts.approvalId && doc.approval_id === opts.approvalId) {
      return readProject(root, id, team)!;
    }
    if (curLife === 'archived') throw new HttpError(409, `project "${id}" is archived; reopen it before approving`);
    if (curLife === 'official' && !(doc.approval_id ? opts.canResignOfficial?.(curSummary) : true)) {
      throw new HttpError(409, `project "${id}" is already official`);
    }
    if (opts.expectedVersion !== undefined && opts.expectedVersion !== curVer) {
      throw new HttpError(409, `project "${id}" version conflict: at ${curVer}, expected ${opts.expectedVersion}`, { current_version: curVer });
    }
    if (opts.slackChannel !== undefined) {
      const ch = String(opts.slackChannel).trim();
      if (ch && !SLACK_CH_RE.test(ch)) throw new HttpError(400, 'slack_channel must be a Slack channel ID (C…) or #name');
      if (ch) doc.slack_channel = ch; else delete doc.slack_channel;
    }
    const doCommit = (stampedId?: string) => {
      doc.lifecycle = 'official';
      doc.approved_by = ownerHandle;
      doc.approved_at = isoLocal(opts.now);
      if (stampedId) doc.approval_id = stampedId;
      doc.version = curVer + 1;
      commitFiles(root, [{ rel, content: YAML.stringify(doc, { lineWidth: 0 }) }], `${ownerHandle}: project ${id} approved`, { [rel]: raw });
    };
    if (opts.withPreparedApproval) {
      opts.withPreparedApproval(summarizeProject(doc as Goal, team), doCommit);
    } else {
      doCommit(opts.approvalId);
    }
    return readProject(root, id, team)!;
  });
}

/** Archive (reject/retire) a project. Allowed for Owner of Dasks or the project's proposer. Auto-releases open card claims. */
export function archiveProject(
  root: string,
  id: string,
  callerHandle: string,
  team: TeamConfig,
  opts: {
    reason?: string;
    expectedVersion?: number;
    now?: Date;
    /** Wraps commitFiles inside withRepoLock so ledger flush happens ONLY after commitFiles succeeds. */
    withPreparedArchive?: (current: ProjectSummary, commitDoc: () => void) => void;
  } = {},
): { project: ProjectSummary; released_cards: string[] } {
  if (!GOAL_ID_RE.test(id)) throw new HttpError(400, `bad project id "${id}"`);
  const rel = `data/goals/${id}.yaml`;
  const released: string[] = [];
  const proj = withRepoLock(root, () => {
    const abs = safeAbs(root, rel);
    if (!boardFiles.existsSync(abs)) throw new HttpError(404, `no project "${id}"`);
    const raw = boardFiles.readFileSync(abs, 'utf8');
    const doc = YAML.parse(raw) as Record<string, any>;
    if (!doc || typeof doc !== 'object') throw new HttpError(409, `${rel} is unreadable`);
    const proposer = String(doc.proposed_by || doc.owner || '');
    if (!isOwner(callerHandle, team) && callerHandle !== proposer) {
      throw new HttpError(403, 'only an Owner of Dasks or the project proposer may archive this project');
    }
    const curVer = projectVersionOf(doc as Goal);
    if (opts.expectedVersion !== undefined && opts.expectedVersion !== curVer) {
      throw new HttpError(409, `project "${id}" version conflict: at ${curVer}, expected ${opts.expectedVersion}`, { current_version: curVer });
    }
    const reason = String(opts.reason || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const doCommit = () => {
      doc.lifecycle = 'archived';
      if (reason) doc.archive_reason = reason;
      doc.version = curVer + 1;
      commitFiles(root, [{ rel, content: YAML.stringify(doc, { lineWidth: 0 }) }], `${callerHandle}: project ${id} archived`, { [rel]: raw });
    };
    if (opts.withPreparedArchive) {
      opts.withPreparedArchive(summarizeProject(doc as Goal, team), doCommit);
    } else {
      doCommit();
    }
    return readProject(root, id, team)!;
  });

  // Auto-release open card claims on archived projects so agents stop holding dead work.
  const b = loadBoard(root, true);
  for (const t of b.tasks) {
    if (t.goal !== id || isClosedStatus(t.status) || !t.claimed_by) continue;
    try {
      updateTask(root, t.id, {}, callerHandle, {
        claim: { op: 'release', who: callerHandle, force: true },
        appendNote: `project ${id} archived${opts.reason ? `: ${opts.reason}` : ''}`,
        now: opts.now,
      });
      released.push(t.id);
    } catch { /* best effort if card raced */ }
  }
  return { project: proj, released_cards: released };
}
