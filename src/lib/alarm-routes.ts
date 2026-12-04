// HTTP routes for card alarms (src/lib/alarms.ts) and the holder's alive beat (src/lib/stage.ts). The server calls
// these before its other task routes; each returns the reply to send, or null when the path is not one of them.
//   GET    /api/tasks/<card>/alarms                 pending and fired, soonest first
//   GET    /api/alarms?state=fired&machine=<M>      the fired alarms of runner@M (what that runner resumes)
//   POST   /api/tasks/<card>/alarms                 {prompt, in | at}: the holder sets one
//   POST   /api/tasks/<card>/alarms/<id>/ack        the holder (a runner) or the user removes a fired one
//   DELETE /api/tasks/<card>/alarms/<id>            the holder or the user cancels a pending one
//   POST   /api/tasks/<card>/alive                  {}: the holder's beat (claim_seen; no activity row, stage_at stays)
import { ackAlarm, ALARM_ID_RE, type AlarmIo, cancelAlarm, cardAlarms, createAlarm, firedFor } from './alarms.ts';
import { writesAsHolder } from './lease.ts';
import { isTaskId, type Task } from './schema.ts';
import { HttpError, updateTask } from './write.ts';

export interface AlarmRouteCtx { root: string; task: (id: string) => Task | undefined; reload: () => void; io: AlarmIo }
export interface Reply { status: number; body: unknown }

const decode = (s: string) => { try { return decodeURIComponent(s); } catch { throw new HttpError(400, 'bad URL encoding'); } };
function card(raw: string, ctx: AlarmRouteCtx): string {
  const id = decode(raw);
  if (!isTaskId(id)) throw new HttpError(400, 'bad task id');
  if (!ctx.task(id)) throw new HttpError(404, 'not found');
  return id;
}

export function alarmRead(p: string, q: URLSearchParams, ctx: AlarmRouteCtx): Reply | null {
  const m = /^\/api\/tasks\/([^/]+)\/alarms$/.exec(p);
  if (m) { const id = card(m[1], ctx); return { status: 200, body: { card: id, alarms: cardAlarms(ctx.root, id) } }; }
  if (p !== '/api/alarms') return null;
  if (q.get('state') !== 'fired') return { status: 400, body: { error: 'state must be fired' } };
  const machine = q.get('machine') ?? '';
  if (!/^[a-z0-9-]{1,16}$/.test(machine)) return { status: 400, body: { error: 'machine must be a runner machine name' } };
  return { status: 200, body: { machine, alarms: firedFor(ctx.root, machine) } };
}

/** `run`: the request's X-Dasks-Run (the server fences a stale one before this; the alive beat checks it again under the
 *  repo lock, as every card write does). */
export function alarmWrite(method: string, p: string, body: Record<string, unknown>, actor: string, ctx: AlarmRouteCtx, run = ''): Reply | null {
  if (method === 'DELETE') {
    const d = /^\/api\/tasks\/([^/]+)\/alarms\/([^/]+)$/.exec(p);
    if (!d) return null;
    const id = card(d[1], ctx), aid = decode(d[2]);
    if (!ALARM_ID_RE.test(aid)) return { status: 404, body: { error: `no alarm ${aid} on ${id}` } };
    return { status: 200, body: { ok: true, alarm: cancelAlarm(ctx.root, id, aid, actor) } };
  }
  if (method !== 'POST') return null;
  const a = /^\/api\/tasks\/([^/]+)\/alarms(?:\/([^/]+)\/ack)?$/.exec(p);
  if (a) {
    const id = card(a[1], ctx);
    if (!a[2]) return { status: 201, body: createAlarm(ctx.root, id, body, actor, ctx.io) };
    const aid = decode(a[2]);
    if (!ALARM_ID_RE.test(aid)) return { status: 404, body: { error: `no alarm ${aid} on ${id}` } };
    return { status: 200, body: { ok: true, alarm: ackAlarm(ctx.root, id, aid, actor) } };
  }
  const al = /^\/api\/tasks\/([^/]+)\/alive$/.exec(p);
  if (al) {
    const id = card(al[1], ctx);
    if (Object.keys(body).length) return { status: 400, body: { error: 'alive takes no fields' } };
    const cur = ctx.task(id)!;
    if (!writesAsHolder(cur.claimed_by, actor)) return { status: 409, body: { error: `only the holder beats ${id} (held by ${cur.claimed_by || 'nobody'})`, claimed_by: cur.claimed_by || '' } };
    const t = updateTask(ctx.root, id, {}, actor, { beat: true, ...(run ? { run } : {}) });
    ctx.reload();
    return { status: 200, body: { card: id, claim_seen: t.claim_seen ?? '' } };
  }
  return null;
}
