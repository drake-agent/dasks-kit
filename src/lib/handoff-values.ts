// Small values the card handoff modules share: versions, times, commit shas, short text and who an actor is.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { type Task, TASK_ID_RE } from './schema.ts';
import { displayActor, isHumanPrincipal, parseAgentActor, type TeamConfig } from './team.ts';
import { isoLocal } from './write-commit.ts';

const MAX_TEXT = 200;
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const short = (sha: string) => sha.slice(0, 10);
export const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);

/** The repo-relative data/<dir>/<goal>/<slug>.<ext> of a card, '' for a bad id. */
export const cardFile = (dir: string, id: string, ext: string) => { const m = TASK_ID_RE.exec(id); return m ? path.join('data', dir, m[1], `${m[2]}.${ext}`) : ''; };

/** A version as stored or sent: 0 and '0' are version 0; undefined, null, '' and anything else that is no version are
 *  unknown (null). Never `Number(v || 0)`, which turns unknown into 0. */
export function parseOptionalVersion(v: unknown): number | null {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? v : null;
  return typeof v === 'string' && /^\d{1,15}$/.test(v.trim()) ? Number(v) : null;
}
/** A card file without a version is version 0 (schema.ts). */
export const versionOf = (t: Pick<Task, 'version'>) => parseOptionalVersion(t.version) ?? 0;

/** Whole seconds of a timestamp, the finest the activity log has; null when there is none. */
export const secOf = (at: unknown): number | null => { const ms = Date.parse(String(at ?? '')); return Number.isFinite(ms) ? Math.floor(ms / 1000) : null; };

/** Ledgers and messages keep UTC, the activity log this machine's own offset: shown side by side, both are the latter. */
export const local = (at: string) => { const ms = Date.parse(at); return Number.isFinite(ms) ? isoLocal(new Date(ms)) : at; };

/** Two shas name the same commit: evidence may carry a short one (7-40 hex). */
export function sameSha(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()].sort((p, q) => p.length - q.length);
  return x.length >= 7 && y.startsWith(x);
}

/** Actor names the board itself writes under. */
const SYSTEM_ACTORS = new Set(['', 'board', 'board-alarm', 'server']);
/** 'user' is the person in every mode: a team board may hold cards from its solo days. */
export const isPerson = (actor: string, team: TeamConfig) => actor === 'user' || isHumanPrincipal(actor, team);
export const isAgent = (actor: string, team: TeamConfig) => !SYSTEM_ACTORS.has(actor) && !isPerson(actor, team);
export const viaOf = (actor: string) => parseAgentActor(actor)?.via ?? null;
export const who = (actor: string) => ({ actor, display_actor: displayActor(actor) });
