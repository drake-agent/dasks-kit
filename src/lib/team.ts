// Team mode configuration, multi-human principal checks, and <agent> via <human> actor formatting.
// Personal mode (default) keeps "user" as the sole human principal so every existing test and board stays unchanged.
import { ACTOR_RE } from './schema.ts';

export type WorkspaceMode = 'personal' | 'team';

export const MEMBER_RE = /^[a-z][a-z0-9._-]{0,23}$/;
export const AGENT_PART_RE = /^[a-z][a-z0-9._-]{0,18}$/;
export const FQDN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export interface TeamMember {
  /** Exact Tailscale login (e.g. "alex@acme.com"). Optional; if omitted, login local-part before "@" matches handle. */
  login?: string;
  /** Display name (e.g. "Alex"). */
  name?: string;
  /** Slack user ID (e.g. "U0123ABC") mapped to this member for interactive approvals and mentions. */
  slack_id?: string;
  /** Optional HTTPS avatar URL shown in UI and Slack chat:write.customize. */
  avatar?: string;
}

export interface SlackConfig {
  enabled: boolean;
  /** 'notify' = 1st-stage outbound alerts only (zero deps); 'socket' = Socket Mode bidirectional; 'http' = Events API webhook. */
  mode: 'off' | 'notify' | 'socket' | 'http';
  /** Slack channel ID or name for Owner project approval requests and team revert alerts. */
  owner_channel: string;
  /** Default team channel for revert/guardrail alerts when a project has no slack_channel. */
  default_channel: string;
  /** Public base URL used for deep links inside Slack messages (e.g. "https://board.tailnet.ts.net"). */
  board_url: string;
  /** Optional workspace team_id (e.g. "T0123ABC") pinned for inbound verification. */
  workspace_id: string;
}

export const DEFAULT_SLACK: SlackConfig = {
  enabled: false,
  mode: 'off',
  owner_channel: '',
  default_channel: '',
  board_url: '',
  workspace_id: '',
};

export interface DelegateProviderConfig {
  /** 'webhook' = signed outbound HTTP POST to a cloud/Tailnet runner; 'command' = admin-configured executable (never user input). */
  type: 'webhook' | 'command';
  /** Human-friendly label shown in the UI (e.g. "Claude Cloud", "Codex Sandbox"). */
  label?: string;
  /** Webhook endpoint URL (https:// or loopback/Tailnet http://; metadata IPs blocked). */
  url?: string;
  /** Optional cancel URL when type === 'webhook'. */
  cancel_url?: string;
  /** Admin-configured executable + fixed args when type === 'command'. */
  command?: string[];
  /** Lease & single-use token TTL in seconds (60..1800, matching LEASE_TTL_MAX_S.card; default 1800). */
  ttl_s?: number;
  /** Secret key lookup inside <secretsDir()>/delegates.json (defaults to provider key). */
  secret_key?: string;
}

export interface DelegatesConfig {
  enabled: boolean;
  /** Base URL cloud runners call back to (defaults to team.slack.board_url or local server URL). */
  callback_base_url: string;
  /** Max simultaneously active cloud delegate runs per teammate (default 2, 1..20). */
  max_concurrent_per_member: number;
  /** Max cloud delegate runs per teammate per UTC day (default 20, 0 = unlimited). */
  daily_limit_per_member: number;
  /** Admin-registered delegate providers keyed by provider ID (lowercase letters/digits/._-, ≤19). */
  providers: Record<string, DelegateProviderConfig>;
}

export const DEFAULT_DELEGATES: DelegatesConfig = {
  enabled: false,
  callback_base_url: '',
  max_concurrent_per_member: 2,
  daily_limit_per_member: 20,
  providers: {},
};

export interface TeamConfig {
  mode: WorkspaceMode;
  /** Owner of Dasks member handles (1+ required in team mode; multiple co-owners allowed). */
  owners: string[];
  /** Member handle -> profile metadata. Every owner is implicitly a member. */
  members: Record<string, TeamMember>;
  /** Portless HTTPS FQDN served behind `tailscale serve` (e.g. "board.tailnet.ts.net"). */
  tailscale_host: string;
  /** Dedicated Unix domain socket path for `tailscale serve` proxy traffic ("" = <root>/run/tailscale-proxy.sock when tailscale_host is set). */
  tailscale_socket: string;
  /** Max open `proposed` projects per member to prevent sprawl (default 3, 0 = unlimited). */
  max_proposed_per_member: number;
  /** Slack integration settings. */
  slack: SlackConfig;
  /** Optional Phase 2 Cloud Delegate adapters (official projects only; BYO-Agent remains default). */
  delegates: DelegatesConfig;
}

export const DEFAULT_TEAM: TeamConfig = {
  mode: 'personal',
  owners: [],
  members: {},
  tailscale_host: '',
  tailscale_socket: '',
  max_proposed_per_member: 3,
  slack: DEFAULT_SLACK,
  delegates: DEFAULT_DELEGATES,
};

let activeTeam: TeamConfig = DEFAULT_TEAM;

export function setTeamConfig(cfg: TeamConfig): void {
  activeTeam = cfg;
}

export function getTeamConfig(): TeamConfig {
  return activeTeam;
}

export function isTeamMode(cfg: TeamConfig = activeTeam): boolean {
  return cfg.mode === 'team';
}

export function isOwner(handle: string, cfg: TeamConfig = activeTeam): boolean {
  if (!handle) return false;
  if (cfg.mode !== 'team') return handle === 'user';
  return cfg.owners.includes(handle);
}

export function isMember(handle: string, cfg: TeamConfig = activeTeam): boolean {
  if (!handle) return false;
  if (cfg.mode !== 'team') return handle === 'user';
  return cfg.owners.includes(handle) || Object.hasOwn(cfg.members, handle);
}

/** True when `actor` is a human principal of this board ("user" in personal mode; any registered member in team mode). */
export function isHumanPrincipal(actor: string, cfg: TeamConfig = activeTeam): boolean {
  if (!actor) return false;
  if (cfg.mode !== 'team') return actor === 'user';
  return isMember(actor, cfg);
}

/** Module-level helper used across library modules that previously checked `actor === 'user'`. */
export function isHumanActor(actor: string): boolean {
  return isHumanPrincipal(actor, activeTeam);
}

/** Resolve a Tailscale-User-Login (e.g. "mina@acme.com") to a registered member handle, or null.
 *  Matches only an exact configured `team.members.<handle>.login` (never local-part prefix guessing). */
export function resolveMemberByLogin(login: string, cfg: TeamConfig = activeTeam): string | null {
  const clean = String(login || '').trim().toLowerCase();
  if (!clean || clean.includes('+') || /[^a-z0-9._@-]/.test(clean)) return null;
  if (cfg.mode !== 'team') return null;
  for (const [handle, meta] of Object.entries(cfg.members)) {
    if (meta.login && meta.login.trim().toLowerCase() === clean) return handle;
  }
  return null;
}

/** Resolve a Slack user ID (e.g. "U0123ABC") to a registered member handle, or null. */
export function resolveMemberBySlackId(slackId: string, cfg: TeamConfig = activeTeam): string | null {
  const clean = String(slackId || '').trim();
  if (!clean || cfg.mode !== 'team') return null;
  for (const [handle, meta] of Object.entries(cfg.members)) {
    if (meta.slack_id && meta.slack_id.trim() === clean) return handle;
  }
  return null;
}

/** Build the storage/token-safe internal actor ID for a teammate's agent: `<agent>--<member>` (no spaces, matches ACTOR_RE). */
export function formatAgentActor(agent: string, member: string): string {
  const a = String(agent || '').trim().toLowerCase();
  const m = String(member || '').trim().toLowerCase();
  if (!AGENT_PART_RE.test(a) || a.includes('--')) throw new Error(`bad agent name "${agent}" (lowercase letters, digits, . _ -, ≤19)`);
  if (!MEMBER_RE.test(m) || m.includes('--')) throw new Error(`bad member handle "${member}"`);
  const id = `${a}--${m}`;
  if (!ACTOR_RE.test(id)) throw new Error(`agent actor "${id}" exceeds ACTOR_RE (≤40 chars)`);
  return id;
}

/** Parse `<agent>--<member>` (or `<agent>--<member>@<sessionLabel>`) into `{ agent, via, label? }`, or null. */
export function parseAgentActor(actor: string): { agent: string; via: string; label?: string } | null {
  const s = String(actor || '').trim();
  const sep = s.indexOf('--');
  if (sep <= 0) return null;
  const agent = s.slice(0, sep);
  const rest = s.slice(sep + 2);
  if (!AGENT_PART_RE.test(agent) || !rest) return null;
  const at = rest.indexOf('@');
  if (at > 0) {
    const via = rest.slice(0, at);
    const label = rest.slice(at + 1);
    if (MEMBER_RE.test(via) && /^[a-z0-9._-]{1,16}$/i.test(label)) return { agent, via, label };
    return null;
  }
  if (MEMBER_RE.test(rest)) return { agent, via: rest };
  return null;
}

/** Display label for UI and Slack: `claude--alex` -> `claude via alex`; humans/other actors stay as-is. */
export function displayActor(actor: string): string {
  const p = parseAgentActor(actor);
  return p ? `${p.agent} via ${p.via}` : actor;
}

/** Validate `config.json` team block. */
export function teamConfigErrors(t: TeamConfig): string[] {
  const e: string[] = [];
  if (t.mode !== 'personal' && t.mode !== 'team') e.push('team.mode must be "personal" or "team"');
  if (!Array.isArray(t.owners) || !t.owners.every((o) => typeof o === 'string' && MEMBER_RE.test(o) && o !== 'user')) {
    e.push('team.owners must be a list of member handles (lowercase, not "user")');
  }
  if (!t.members || typeof t.members !== 'object' || Array.isArray(t.members)) {
    e.push('team.members must be a map of member handle to profile');
  } else {
    const seenLogins = new Map<string, string>();
    for (const [h, m] of Object.entries(t.members)) {
      if (!MEMBER_RE.test(h) || h === 'user') e.push(`team.members: invalid handle "${h}"`);
      if (!m || typeof m !== 'object' || Array.isArray(m)) { e.push(`team.members.${h} must be an object`); continue; }
      for (const k of ['login', 'name', 'slack_id', 'avatar'] as const) {
        if (m[k] !== undefined && typeof m[k] !== 'string') e.push(`team.members.${h}.${k} must be a string`);
      }
      if (m.login) {
        const norm = m.login.trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+$/.test(norm)) e.push(`team.members.${h}.login must be a full Tailscale login (e.g. alex@acme.com)`);
        else if (seenLogins.has(norm)) e.push(`team.members: duplicate login "${norm}" on "${seenLogins.get(norm)}" and "${h}"`);
        else seenLogins.set(norm, h);
      }
      if (m.avatar && !/^https:\/\//.test(m.avatar)) e.push(`team.members.${h}.avatar must be an https:// URL`);
    }
    if (t.mode === 'team' && t.tailscale_host) {
      const allHandles = new Set<string>([...(Array.isArray(t.owners) ? t.owners : []), ...Object.keys(t.members)]);
      for (const h of allHandles) {
        const login = t.members[h]?.login?.trim() || '';
        if (!login) e.push(`team.members.${h}.login is required when team.tailscale_host is configured`);
      }
    }
  }
  if (t.mode === 'team' && (!Array.isArray(t.owners) || t.owners.length === 0)) {
    e.push('team.owners must list at least one Owner of Dasks when team.mode is "team"');
  }
  if (typeof t.tailscale_host !== 'string' || (t.tailscale_host && !FQDN_RE.test(t.tailscale_host))) {
    e.push('team.tailscale_host must be empty or a valid FQDN without port (e.g. board.tailnet.ts.net)');
  }
  if (typeof t.tailscale_socket !== 'string' || /[\r\n\0]/.test(t.tailscale_socket)) {
    e.push('team.tailscale_socket must be a file path string');
  }
  if (!Number.isInteger(t.max_proposed_per_member) || t.max_proposed_per_member < 0 || t.max_proposed_per_member > 100) {
    e.push('team.max_proposed_per_member must be an integer 0-100');
  }
  const s = t.slack;
  if (!s || typeof s !== 'object' || Array.isArray(s)) {
    e.push('team.slack must be an object');
  } else {
    if (typeof s.enabled !== 'boolean') e.push('team.slack.enabled must be boolean');
    if (!['off', 'notify', 'socket', 'http'].includes(s.mode)) e.push('team.slack.mode must be "off", "notify", "socket" or "http"');
    for (const k of ['owner_channel', 'default_channel', 'board_url', 'workspace_id'] as const) {
      if (typeof s[k] !== 'string') e.push(`team.slack.${k} must be a string`);
    }
    if (s.board_url && !/^https?:\/\//.test(s.board_url)) e.push('team.slack.board_url must start with http:// or https://');
  }
  const d = t.delegates;
  if (d !== undefined) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      e.push('team.delegates must be an object');
    } else {
      if (typeof d.enabled !== 'boolean') e.push('team.delegates.enabled must be boolean');
      if (typeof d.callback_base_url !== 'string' || (d.callback_base_url && !/^https?:\/\//.test(d.callback_base_url))) {
        e.push('team.delegates.callback_base_url must be empty or start with http:// or https://');
      }
      if (!Number.isInteger(d.max_concurrent_per_member) || d.max_concurrent_per_member < 1 || d.max_concurrent_per_member > 20) {
        e.push('team.delegates.max_concurrent_per_member must be an integer 1-20');
      }
      if (!Number.isInteger(d.daily_limit_per_member) || d.daily_limit_per_member < 0 || d.daily_limit_per_member > 1000) {
        e.push('team.delegates.daily_limit_per_member must be an integer 0-1000');
      }
      if (!d.providers || typeof d.providers !== 'object' || Array.isArray(d.providers)) {
        e.push('team.delegates.providers must be a map of provider id to config');
      } else {
        for (const [k, p] of Object.entries(d.providers)) {
          if (!AGENT_PART_RE.test(k) || k.includes('--')) e.push(`team.delegates.providers: invalid provider id "${k}"`);
          if (!p || typeof p !== 'object' || Array.isArray(p)) { e.push(`team.delegates.providers.${k} must be an object`); continue; }
          if (p.type !== 'webhook' && p.type !== 'command') e.push(`team.delegates.providers.${k}.type must be "webhook" or "command"`);
          if (p.type === 'webhook') {
            if (!p.url || !isSafeDelegateUrl(p.url)) e.push(`team.delegates.providers.${k}.url must be a valid non-metadata http(s) URL`);
            if (p.cancel_url && !isSafeDelegateUrl(p.cancel_url)) e.push(`team.delegates.providers.${k}.cancel_url must be a valid non-metadata http(s) URL`);
          }
          if (p.type === 'command') {
            if (!Array.isArray(p.command) || p.command.length === 0 || !p.command.every((a) => typeof a === 'string' && a.trim() && !/[\r\n\0]/.test(a))) {
              e.push(`team.delegates.providers.${k}.command must be a non-empty argv array`);
            }
          }
          if (p.ttl_s !== undefined && (!Number.isInteger(p.ttl_s) || p.ttl_s < 60 || p.ttl_s > 1800)) {
            e.push(`team.delegates.providers.${k}.ttl_s must be 60-1800 seconds`);
          }
        }
      }
    }
  }
  return e;
}

/** Reject metadata/link-local/wildcard URLs and embedded credentials on outbound delegate webhooks. */
export function isSafeDelegateUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.username || u.password) return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || h === '0.0.0.0' || h === '::') return false;
    if (/^169\.254\./.test(h) || /^fe80:/i.test(h) || h === 'metadata.google.internal') return false;
    // Plain HTTP only allowed for loopback or Tailnet (.ts.net / 100.64.0.0/10)
    if (u.protocol === 'http:') {
      const loopback = h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
      const tailnet = h.endsWith('.ts.net') || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(h);
      if (!loopback && !tailnet) return false;
    }
    return true;
  } catch {
    return false;
  }
}
