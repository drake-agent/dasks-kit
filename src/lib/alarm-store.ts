// The card alarm store, read side: run/alarms.json (board state, not card data) and the claim hold an alarm gives. Kept
// apart from src/lib/alarms.ts so the card writer (write.ts) can ask "is this claim held by an alarm?" without importing
// the alarm operations, which write cards themselves.
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './write-commit.ts';
import { loadConfig } from './config.ts';
import { type Task } from './schema.ts';
import { codeOf, isFields } from './unknown.ts';

export const ALARM_ID_RE = /^a-[0-9a-f]{8}$/;
export const DEFAULT_GRACE_MINUTES = 15;

/** One alarm. pending until its time; fired once the board posted it (a runner acks it, else it expires). */
export interface Alarm { id: string; card: string; at: string; prompt: string; by: string; created_at: string; state: 'pending' | 'fired'; fired_at?: string }

export const alarmsFile = (root: string) => path.join(root, 'run', 'alarms.json');

const validAlarm = (a: unknown): a is Alarm => isFields(a) && typeof a.id === 'string' && ALARM_ID_RE.test(a.id) && typeof a.card === 'string' && typeof a.prompt === 'string'
  && typeof a.by === 'string' && typeof a.at === 'string' && Number.isFinite(Date.parse(a.at)) && (a.state === 'pending' || a.state === 'fired');

/** Every alarm on the board. No file = none. A file that does not parse is a 503: nothing reads or writes past it. */
export function readAlarms(root: string): Alarm[] {
  let raw: string;
  try { raw = fs.readFileSync(alarmsFile(root), 'utf8'); } // not-board: run/ state
  catch (e) { if (codeOf(e) === 'ENOENT') return []; throw new HttpError(503, 'card alarms are unreadable right now (see run/alarms.json)'); }
  try {
    const j = JSON.parse(raw);
    if (!Array.isArray(j?.alarms) || !j.alarms.every(validAlarm)) throw new Error('bad shape');
    return j.alarms;
  } catch { throw new HttpError(503, 'card alarms are unreadable right now (run/alarms.json does not parse)'); }
}

/** Does one of the holder's alarms hold this claim now? A pending alarm until its time plus the grace; a fired one (not
 *  yet acked) until its firing time plus the grace, so the run it wakes has time to come back. */
export function alarmHolds(alarms: readonly Alarm[], t: Pick<Task, 'id' | 'claimed_by'>, now: number, graceMin = DEFAULT_GRACE_MINUTES): boolean {
  if (!t.claimed_by) return false;
  const grace = graceMin * 60_000;
  return alarms.some((a) => a.card === t.id && a.by === t.claimed_by
    && (a.state === 'pending' ? Date.parse(a.at) + grace > now : Date.parse(a.fired_at || a.at) + grace > now));
}

/** The claim lease's question: is this claim held by an alarm right now? A store that cannot be read holds every claim
 *  (it might have an alarm): nothing is taken over on a guess. */
export function claimHeldByAlarm(root: string, t: Pick<Task, 'id' | 'claimed_by'>, now: number): boolean {
  if (!t.claimed_by) return false;
  let alarms: Alarm[];
  try { alarms = readAlarms(root); } catch { return true; }
  if (!alarms.length) return false;
  let grace = DEFAULT_GRACE_MINUTES;
  try { grace = loadConfig(root).alarms.grace_minutes; } catch { /* the default */ }
  return alarmHolds(alarms, t, now, grace);
}
