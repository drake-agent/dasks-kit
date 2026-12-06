// Card alarms: the agent holding a card asks the board to wake it later with a prompt ("check CI in 10 minutes, merge if
// green") and ends its turn. Kept in run/alarms.json (src/lib/alarm-store.ts). An alarm is `pending` until its time;
// then the board's due tick posts it to the holder as a card message (`alarm <id>: <prompt>`, request id
// `alarm-<id>`), renews the claim (claim_seen) and marks it `fired`. A runner that parked its build run on the alarm acks
// it (gone) and resumes the run (src/lib/alarm-park.ts); a fired alarm nobody acks expires after FIRED_TTL_MS. While an
// alarm is pending (and for the grace after its time) its holder's claim is not stale (alarm-store.ts claimHeldByAlarm).
// A user decision on the card rings its holder's pending alarms at once (ringAlarms), without writing the card.
// Every store change is one synchronous read-modify-write and one atomic replace, so the server's requests and its tick
// never interleave; a store that cannot be read is never overwritten. Card messages and the secret check come from the
// server (AlarmIo): no module in src/lib imports messages.ts. Bounds: MAX_PENDING per card, 1 minute to 24 hours
// ahead, a prompt of at most MAX_PROMPT_BYTES of plain text with no secret in it.
import { randomBytes } from 'node:crypto';
import { atomicWrite, commitFiles, HttpError, isoLocal, taskRelPath, updateTask, withRepoLock } from './write.ts';
import { activityContent, activityRelPath } from './collab.ts';
import { readTaskFile } from './load.ts';
import { isClosedStatus, type Task } from './schema.ts';
import { writesAsHolder } from './lease.ts';
import { isHumanActor } from './team.ts';
import { ALARM_ID_RE, alarmsFile, readAlarms, type Alarm } from './alarm-store.ts';

export { ALARM_ID_RE, readAlarms, type Alarm };
export const ALARM_ACTOR = 'board-alarm';
export const MAX_PENDING = 3;
export const MAX_PROMPT_BYTES = 2000;
/** A card message holds at most this many bytes (src/lib/messages.ts). */
const MESSAGE_BYTES = 2048;
export const MIN_AHEAD_MS = 60_000;
export const MAX_AHEAD_MS = 24 * 3600_000;
/** A fired alarm nobody acked within this long is removed. */
export const FIRED_TTL_MS = 30 * 60_000;

/** What the server passes in: post one card message (idempotent on its request id) and the message secret check. */
export interface AlarmIo { post: (card: string, to: string, requestId: string, text: string, now: Date) => void; secret: (s: string) => boolean }

function saveAlarms(root: string, alarms: Alarm[]): void {
  atomicWrite(alarmsFile(root), JSON.stringify({ alarms }, null, 1) + '\n');
}
const soonestFirst = (a: Alarm, b: Alarm) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id);
/** The card as it is on disk now (not the server's cached board); null when it is gone. */
function cardNow(root: string, card: string): Task | null {
  try { return readTaskFile(root, taskRelPath(card)); } catch (e: any) { if (e?.code === 'ENOENT' || e?.status === 404) return null; throw e; }
}

/** When the alarm rings (ms), from `{in}` (`<1-1440>m`, `<1-24>h`) or `{at}` (an ISO time with an offset or Z, 1 minute
 *  to 24 hours from now on the board's clock). Exactly one of them; anything else is a 422. */
export function parseWhen(body: Record<string, unknown>, now: number): number {
  const has = (v: unknown) => v !== undefined && v !== null && v !== '';
  if (has(body.in) === has(body.at)) throw new HttpError(422, 'send exactly one of in ("10m", "2h") or at (an ISO time with an offset)');
  if (has(body.in)) {
    const m = typeof body.in === 'string' ? /^(\d{1,4})(m|h)$/.exec(body.in.trim()) : null;
    const n = m ? Number(m[1]) : NaN;
    if (!m || n < 1 || (m[2] === 'm' ? n > 1440 : n > 24)) throw new HttpError(422, 'in must be 1m..1440m or 1h..24h');
    return now + n * (m[2] === 'm' ? 60_000 : 3600_000);
  }
  const s = typeof body.at === 'string' ? body.at.trim() : '';
  const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(s) ? Date.parse(s) : NaN;
  if (!Number.isFinite(at)) throw new HttpError(422, 'at must be an ISO time with an offset, e.g. 2026-01-02T15:40:00+09:00');
  if (at - now < MIN_AHEAD_MS || at - now > MAX_AHEAD_MS) throw new HttpError(422, 'at must be 1 minute to 24 hours from now');
  return at;
}

/** The prompt as sent: 1..MAX_PROMPT_BYTES UTF-8 bytes of plain text (newlines and tabs only), no secret. A refusal
 *  never echoes it. */
export function parsePrompt(v: unknown, secret: (s: string) => boolean): string {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(422, 'prompt is required');
  if (Buffer.byteLength(v, 'utf8') > MAX_PROMPT_BYTES) throw new HttpError(422, `prompt is over ${MAX_PROMPT_BYTES} bytes`);
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(v)) throw new HttpError(422, 'prompt must be plain text (no control characters)');
  if (secret(v)) throw new HttpError(422, 'prompt looks like it carries a secret; name the label or path instead');
  return v;
}

/** One activity row on the card, not a card write (no version bump). Written once: a row with the same actor and note is
 *  not written again (a tick cut short and run again). */
function activityNote(root: string, card: string, note: string, now: Date): void {
  withRepoLock(root, () => {
    const entry = { at: isoLocal(now), actor: ALARM_ACTOR, action: 'alarm', note };
    commitFiles(root, [{ rel: activityRelPath(card), content: activityContent(root, card, entry) }], `${ALARM_ACTOR}: ${card} ${note}`.slice(0, 200));
  });
}

/** POST /api/tasks/<card>/alarms {prompt, in | at}. Order: a closed or unclaimed card 409, not the holder 403, bad input
 *  422, a 4th pending alarm 409. `by` is the claim holder now, never from the body. */
export function createAlarm(root: string, card: string, body: Record<string, unknown>, actor: string, io: AlarmIo, now = new Date()): Alarm {
  const t = cardNow(root, card);
  if (!t) throw new HttpError(404, `no task "${card}"`);
  if (isClosedStatus(t.status)) throw new HttpError(409, `card is ${t.status}; it takes no alarm`);
  if (!t.claimed_by) throw new HttpError(409, 'card is not claimed; only the holder of a claimed card sets an alarm');
  if (!writesAsHolder(t.claimed_by, actor)) throw new HttpError(403, `only the card's holder (${t.claimed_by}) sets an alarm`);
  const extra = Object.keys(body).filter((k) => !['prompt', 'in', 'at'].includes(k));
  if (extra.length) throw new HttpError(422, `an alarm takes only prompt and in or at (got ${extra.join(', ')})`);
  const at = parseWhen(body, now.getTime());
  const prompt = parsePrompt(body.prompt, io.secret);
  const all = readAlarms(root);
  if (all.filter((a) => a.card === card && a.state === 'pending').length >= MAX_PENDING) throw new HttpError(409, `card already has ${MAX_PENDING} pending alarms`);
  let id: string;
  do id = `a-${randomBytes(4).toString('hex')}`; while (all.some((a) => a.id === id));
  const alarm: Alarm = { id, card, at: new Date(at).toISOString(), prompt, by: t.claimed_by, created_at: now.toISOString(), state: 'pending' };
  saveAlarms(root, [...all, alarm]);
  try { activityNote(root, card, `alarm ${id} set by ${actor} for ${alarm.at}`, now); } catch (e: any) { console.error(`alarms: note for ${id} not written (${String(e?.message ?? e).split('\n')[0]})`); }
  return alarm;
}

/** GET /api/tasks/<card>/alarms: pending and fired, soonest first. */
export const cardAlarms = (root: string, card: string): Alarm[] => readAlarms(root).filter((a) => a.card === card).sort(soonestFirst);

/** DELETE /api/tasks/<card>/alarms/<id>: the holder or the user; a pending alarm only. */
export function cancelAlarm(root: string, card: string, id: string, actor: string): Alarm {
  const all = readAlarms(root);
  const a = all.find((x) => x.id === id && x.card === card);
  if (!a) throw new HttpError(404, `no alarm ${id} on ${card}`);
  const t = cardNow(root, card);
  if (!isHumanActor(actor) && !writesAsHolder(t?.claimed_by, actor)) throw new HttpError(403, "only the card's holder or the user cancels an alarm");
  if (a.state !== 'pending') throw new HttpError(409, `alarm ${id} already fired`);
  saveAlarms(root, all.filter((x) => x !== a));
  return a;
}

/** The runner machine an alarm belongs to ('' when its holder is not a runner). */
export const alarmMachine = (a: Pick<Alarm, 'by'>) => /^runner@([a-z0-9-]{1,16})$/.exec(a.by)?.[1] ?? '';

/** GET /api/alarms?state=fired&machine=<M>: the fired alarms of runner@M, oldest first. */
export const firedFor = (root: string, machine: string): Alarm[] =>
  readAlarms(root).filter((a) => a.state === 'fired' && !!machine && alarmMachine(a) === machine).sort(soonestFirst);

/** POST /api/tasks/<card>/alarms/<id>/ack: the alarm's holder (for a runner: any agent on its machine) or the user
 *  removes a fired alarm. A pending one is a 409, and so is one whose card is no longer held by the alarm's holder (it
 *  stays until it expires). */
export function ackAlarm(root: string, card: string, id: string, actor: string): Alarm {
  const all = readAlarms(root);
  const a = all.find((x) => x.id === id && x.card === card);
  if (!a) throw new HttpError(404, `no alarm ${id} on ${card}`);
  if (!isHumanActor(actor) && !writesAsHolder(a.by, actor)) throw new HttpError(403, `only ${a.by} or the user acks this alarm`);
  if (a.state !== 'fired') throw new HttpError(409, `alarm ${id} has not fired yet`);
  const t = cardNow(root, card);
  if (!t || t.claimed_by !== a.by) throw new HttpError(409, `card ${card} is no longer held by ${a.by}`);
  saveAlarms(root, all.filter((x) => x !== a));
  return a;
}

/** The card message text: `alarm <id>: ` and the prompt, cut on a character boundary to fit a message. */
export function alarmText(a: Alarm): string {
  let text = `alarm ${a.id}: ${a.prompt}`;
  while (Buffer.byteLength(text, 'utf8') > MESSAGE_BYTES) text = text.slice(0, -1);
  return text;
}
const sendAlarm = (io: AlarmIo, a: Alarm, now: Date) => io.post(a.card, a.by, `alarm-${a.id}`, alarmText(a), now);
const markFired = (root: string, id: string, now: Date) =>
  saveAlarms(root, readAlarms(root).map((x) => (x.id === id ? { ...x, state: 'fired' as const, fired_at: now.toISOString() } : x)));

export interface TickResult { fired: string[]; dropped: string[]; expired: string[]; errors: string[] }

/** One pass of the due tick, soonest first. A pending alarm whose time came: card gone → removed; card closed, not
 *  claimed or claimed by someone else → removed with a note; else it fires: the card message, then one card write as
 *  board-alarm with a note that renews the claim (claim_seen), then the alarm is `fired`. A fired alarm nobody acked
 *  within FIRED_TTL_MS is removed (with a note for a runner's). Each step repeats safely (the message is idempotent on
 *  its request id), so a tick cut short goes on where it stopped; a step that fails leaves the alarm for the next tick. */
export function alarmTick(root: string, io: AlarmIo, now = new Date()): TickResult {
  const out: TickResult = { fired: [], dropped: [], expired: [], errors: [] };
  const t0 = now.getTime();
  for (const a of readAlarms(root).sort(soonestFirst)) {
    const due = a.state === 'pending' ? Date.parse(a.at) <= t0 : Date.parse(a.fired_at || a.at) + FIRED_TTL_MS <= t0;
    if (!due) continue;
    try {
      const remove = () => saveAlarms(root, readAlarms(root).filter((x) => x.id !== a.id));
      const t = cardNow(root, a.card);
      if (!t) { remove(); out.dropped.push(a.id); continue; }
      if (a.state === 'fired') {
        if (alarmMachine(a)) activityNote(root, a.card, `alarm ${a.id} fired; no run resumed it`, now);
        remove(); out.expired.push(a.id); continue;
      }
      const why = isClosedStatus(t.status) ? `card ${t.status}` : !t.claimed_by ? 'no holder' : t.claimed_by !== a.by ? 'holder changed' : '';
      if (why) { activityNote(root, a.card, `alarm ${a.id} dropped: ${why}`, now); remove(); out.dropped.push(a.id); continue; }
      sendAlarm(io, a, now);
      // The version read above: a holder change since is a 409, and the next tick drops the alarm.
      updateTask(root, a.card, {}, ALARM_ACTOR, { expectedVersion: Number(t.version || 0), appendNote: `alarm ${a.id} fired`, beat: true, now });
      markFired(root, a.id, now);
      out.fired.push(a.id);
    } catch (e: any) { out.errors.push(`${a.id}: ${String(e?.message ?? e).split('\n')[0]}`); }
  }
  return out;
}

/** The user answered on this card: its holder's pending alarms ring now, each as its card message, and are `fired`.
 *  Only this card's alarms, and only the current holder's. No card write (a write would bump the version the answer was
 *  recorded for); the note goes to the activity log only. Returns the ids rung. Never throws: a failure leaves the alarm
 *  pending at its own time. */
export function ringAlarms(root: string, card: string, reason: string, io: AlarmIo, now = new Date()): string[] {
  const out: string[] = [];
  try {
    const t = cardNow(root, card);
    if (!t?.claimed_by || isClosedStatus(t.status)) return out;
    for (const a of readAlarms(root).filter((x) => x.card === card && x.state === 'pending' && x.by === t.claimed_by).sort(soonestFirst)) {
      try {
        sendAlarm(io, a, now);
        markFired(root, a.id, now);
        out.push(a.id);
        try { activityNote(root, card, `alarm ${a.id} rang early: ${reason}`, now); } catch { /* the message is the record */ }
      } catch (e: any) { console.error(`alarms: ${a.id} did not ring (${String(e?.message ?? e).split('\n')[0]})`); }
    }
  } catch (e: any) { console.error(`alarms: ${card}: ${String(e?.message ?? e).split('\n')[0]}`); }
  return out;
}

/** The server's timer: a pass every intervalMs (0 = off), then `reload` after a pass that changed a card. */
export function startAlarmTick(root: string, io: AlarmIo, reload: () => void, intervalMs: number): () => void {
  if (!intervalMs) return () => {};
  const timer = setInterval(() => {
    let r: TickResult;
    try { r = alarmTick(root, io); } catch (e: any) { console.error(`alarms: ${e?.message ?? e}`); return; }
    if (r.fired.length || r.dropped.length || r.expired.length) reload();
    if (r.fired.length) console.log(`alarms: fired ${r.fired.join(', ')}`);
    for (const e of r.errors) console.error(`alarms: ${e}`);
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** DASKS_ALARM_TICK_MS: the due tick's interval; default 30 s; 0 = off; a bad value = the default. */
export const alarmTickMs = (v: string | undefined): number => { if (v === undefined || v === '') return 30_000; const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 30_000; };
