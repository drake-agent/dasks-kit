// The runner's side of card alarms (src/lib/alarms.ts). This is run parking, not src/lib/park.ts (which routes a
// machine's "needs the user" write). A Claude build that set an alarm on its card and ended with `RESULT: alarm <id>` is
// parked: the claim stays, the runner's slot is freed, the worktree is kept, and <runner dir>/parked.json keeps what
// resuming needs. When the board fires that alarm, the runner acks it and resumes the same agent session in the same
// worktree with the alarm's prompt; the run then goes on as any build (review, push, draft PR, hand-back). parked.json is
// this runner's alone (one process, the runner lock) and is replaced atomically on every change; a file that cannot be
// read stops every alarm step until it can (nothing is released or started on a guess).
import fs from 'node:fs';
import path from 'node:path';
import { runRecord, type RunRecord } from './runner-state.ts';
import { codeOf, fieldsOf, messageOf } from './unknown.ts';
import { type BoardCall, cardReply, rowsIn } from './board-replies.ts';

export const ALARM_RESULT_RE = /^RESULT:\s*alarm\s+(a-[0-9a-f]{8})\b/;
/** Resumes one run may get; the next fired alarm gives the card back with `alarm limit`. */
export const MAX_RESUMES = 10;

/** An alarm as the board serves it (GET /api/tasks/<card>/alarms, GET /api/alarms). */
export interface BoardAlarm { id: string; card: string; prompt: string; by: string; state: string }
function alarmsReply(v: unknown): BoardAlarm[] {
  return rowsIn(v, 'alarms').map((a) => ({ id: String(a.id ?? ''), card: String(a.card ?? ''), prompt: String(a.prompt ?? ''), by: String(a.by ?? ''), state: String(a.state ?? '') }));
}
/** One parked run. state: parked (waiting for its alarm) or acked (the board's alarm is gone; start it). */
export interface Parked { card: string; session: string; alarm: string; resumes: number; state: 'parked' | 'acked'; at: string; title: string; record: RunRecord; prompt?: string }

/** The alarm id a RESULT line asks to park on, else null. */
export const alarmOf = (result: string): string | null => ALARM_RESULT_RE.exec(result.trim())?.[1] ?? null;

/** The prompt a resumed session gets. */
export const resumePrompt = (alarm: string, prompt: string) => [
  `Alarm ${alarm}: ${prompt}`,
  '',
  'The runner parked this session on that card alarm and resumed it now, in the same worktree and branch. Go on with the card\'s work from where you stopped.',
  'End your final message with exactly one line: `RESULT: built <one-line summary>`, `RESULT: stopped <why>`, or (to wait again) set a new card alarm and end with `RESULT: alarm <id>`.',
].join('\n');

export type Step =
  | { kind: 'resume'; p: Parked; prompt: string }   // ack (unless acked), then start
  | { kind: 'ack'; p: Parked; prompt: string }      // fired, no free slot: ack now (the board would expire it), start later
  | { kind: 'wait'; p: Parked }                     // acked, no free slot yet: the holder's alive beat keeps the claim fresh
  | { kind: 'release'; p: Parked; note: string }    // give the card back through the run
  | { kind: 'check'; p: Parked };                   // not fired: is the alarm still there?

/** One pass: what to do with each parked run, given this machine's fired alarms, the cards with a live run here and the
 *  free build slots. A card with a live run gets nothing; a resume needs a free slot. */
export function pickSteps(parked: readonly Parked[], fired: readonly BoardAlarm[], live: ReadonlySet<string>, free: number): Step[] {
  const out: Step[] = [];
  for (const p of parked) {
    if (live.has(p.card)) continue;
    if (p.state === 'acked') { if (free > 0) { free--; out.push({ kind: 'resume', p, prompt: p.prompt ?? resumePrompt(p.alarm, '') }); } else out.push({ kind: 'wait', p }); continue; }
    const a = fired.find((x) => x.card === p.card && x.id === p.alarm);
    if (!a) { out.push({ kind: 'check', p }); continue; }
    if (p.resumes >= MAX_RESUMES) { out.push({ kind: 'release', p, note: `alarm limit: ${MAX_RESUMES} resumes` }); continue; }
    if (free > 0) { free--; out.push({ kind: 'resume', p, prompt: resumePrompt(a.id, a.prompt) }); }
    else out.push({ kind: 'ack', p, prompt: resumePrompt(a.id, a.prompt) });
  }
  return out;
}

export function readParked(file: string): Parked[] {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (codeOf(e) === 'ENOENT') return []; throw e; } // not-board: runner files
  const j: unknown = JSON.parse(raw);
  if (!Array.isArray(j)) throw new Error('parked.json is not a list');
  return j.map((v, i) => {
    const run = parkedRun(v);
    if (!run) throw new Error(`parked.json entry ${i + 1} cannot be read`);
    return run;
  });
}
function parkedRun(v: unknown): Parked | null {
  const p = fieldsOf(v), record = runRecord(p.record), { card, session, alarm, resumes, state, at, title, prompt } = p;
  const isText = (x: unknown): x is string => typeof x === 'string';
  if (!record || !isText(card) || !isText(session) || !isText(alarm) || !isText(at) || !isText(title) || (prompt !== undefined && !isText(prompt))) return null;
  if (typeof resumes !== 'number' || !Number.isInteger(resumes) || resumes < 0 || (state !== 'parked' && state !== 'acked')) return null;
  return { card, session, alarm, resumes, state, at, title, record, ...(prompt !== undefined ? { prompt } : {}) };
}
function writeParked(file: string, all: Parked[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true }); // not-board: runner files
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 1) + '\n'); // not-board: runner files
  fs.renameSync(tmp, file); // not-board: runner files
}

/** Take a card's entry out. */
export const dropParked = (file: string, card: string): void => writeParked(file, readParked(file).filter((p) => p.card !== card));

export interface ParkIo {
  /** A board call as this runner (throws on a refusal or a board that does not answer). */
  api: BoardCall;
  /** runner@<machine>: the claim a parked run holds. */
  actor: string;
  machine: string;
  /** <runner dir>/parked.json */
  file: string;
  log: (line: string) => void;
  /** Cards with a live run on this runner, and its free build slots. */
  live: () => ReadonlySet<string>;
  free: () => number;
  /** Start the resumed run (the caller puts it back in its running records first). */
  start: (p: Parked, prompt: string) => void;
  /** Give the card back through its run (the run's release names the run, so it never touches a later holder). Once this resolves the
   *  release is done, or recorded among the runner's own runs to be tried again: the entry here goes either way. */
  release: (p: Parked, note: string) => Promise<void>;
  /** Whether the run's worktree is still there to resume in. */
  exists: (p: Parked) => boolean;
}

/** The runner's alarm steps: park() at a build's end, tick() on a timer. */
export function alarmParker(io: ParkIo) {
  const update = (fn: (all: Parked[]) => Parked[]) => writeParked(io.file, fn(readParked(io.file)));
  const same = (a: Pick<Parked, 'card'>, b: Pick<Parked, 'card'>) => a.card === b.card;
  const forget = (p: Parked) => dropParked(io.file, p.card);
  const enc = encodeURIComponent;
  const cardList = async (card: string): Promise<BoardAlarm[]> => alarmsReply(await io.api('GET', `/api/tasks/${enc(card)}/alarms`));

  /** A build ended with `RESULT: alarm <id>`: park it when the board lists that alarm on the card for this runner's
   *  claim. False = not parked (no alarm line, not listed, the board did not answer, or parked.json not written): the
   *  caller ends the run as usual. */
  async function park(run: { card: string; session: string; record: RunRecord; title: string; resumes?: number }, result: string): Promise<boolean> {
    const id = alarmOf(result);
    if (!id) return false;
    try {
      const listed = await cardList(run.card);
      if (!listed.some((a) => a.id === id && a.by === io.actor && (a.state === 'pending' || a.state === 'fired'))) {
        io.log(`${run.card}: RESULT names alarm ${id}, which the board does not list for ${io.actor}: not parked`);
        return false;
      }
      update((all) => {
        const prev = all.find((x) => same(x, run));
        return [...all.filter((x) => x !== prev), { card: run.card, session: run.session, alarm: id, resumes: run.resumes ?? prev?.resumes ?? 0, state: 'parked', at: new Date().toISOString(), title: run.title, record: run.record }];
      });
      io.log(`${run.card}: parked session ${run.session} on alarm ${id} (claim kept, slot free)`);
      return true;
    } catch (e) { io.log(`${run.card}: not parked (${messageOf(e).slice(0, 160)}): the run ends as usual`); return false; }
  }

  async function giveBack(p: Parked, note: string) {
    // The release (which saves the work and removes the worktree) first, then the entry: while the entry is there the
    // runner starts no new run of the card in that worktree, and a release that could not even be recorded is tried again next pass.
    await io.release(p, note);
    forget(p);
    io.log(`${p.card}: parked session ${p.session} given back (${note})`);
  }

  let busy = false;
  async function tick(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      let parked: Parked[];
      try { parked = readParked(io.file); } catch (e) { io.log(`alarms: ${io.file} unreadable (${messageOf(e).slice(0, 120)}): no alarm step until it reads`); return; }
      if (!parked.length) return;
      let fired: BoardAlarm[];
      try { fired = alarmsReply(await io.api('GET', `/api/alarms?state=fired&machine=${enc(io.machine)}`)); }
      catch (e) { io.log(`alarms: fired list not read (${messageOf(e).slice(0, 120)})`); return; }
      for (const s of pickSteps(parked, fired, io.live(), io.free())) {
        try {
          if (s.kind === 'release') { await giveBack(s.p, s.note); continue; }
          if (s.kind === 'check') {
            if (!(await cardList(s.p.card)).some((a) => a.id === s.p.alarm)) await giveBack(s.p, `alarm ${s.p.alarm} is gone before a resume`);
            continue;
          }
          const p = s.p;
          if (s.kind === 'wait') { await io.api('POST', `/api/tasks/${enc(p.card)}/alive`, {}).catch(() => {}); continue; }
          if (!io.exists(p)) { await giveBack(p, 'its worktree is gone'); continue; }
          // Still this run's claim? A holder change since the park: never resume; the release names the run, so the
          // new holder is untouched.
          const t = cardReply(await io.api('GET', `/api/tasks/${enc(p.card)}?log=0`));
          if (t?.claimed_by !== io.actor || (p.record.run_id && t?.run_id !== p.record.run_id)) { await giveBack(p, 'the card has another holder'); continue; }
          if (p.state === 'parked') {
            // acked is on disk before the ack is sent: a runner that stops in between starts the run after its restart.
            update((all) => all.map((x) => (same(x, p) ? { ...x, state: 'acked' as const, prompt: s.prompt } : x)));
            try { await io.api('POST', `/api/tasks/${enc(p.card)}/alarms/${enc(p.alarm)}/ack`, {}); }
            catch (e) {
              // The board may have taken the ack and lost the reply: an alarm no longer listed counts as acked.
              const gone = await cardList(p.card).then((l) => !l.some((a) => a.id === p.alarm), () => false);
              if (!gone) {
                update((all) => all.map((x) => (same(x, p) ? { ...x, state: 'parked' as const } : x)));
                io.log(`${p.card}: alarm ${p.alarm} ack failed (${messageOf(e).slice(0, 120)}): not resumed`);
                continue;
              }
            }
          }
          if (s.kind === 'ack') { io.log(`${p.card}: alarm ${p.alarm} acked; the session resumes when a slot is free`); continue; }
          io.log(`${p.card}: alarm ${p.alarm}: resuming session ${p.session} (resume ${p.resumes + 1}/${MAX_RESUMES})`);
          io.start({ ...p, resumes: p.resumes + 1 }, s.prompt);
          forget(p);
        } catch (e) { io.log(`${s.p.card}: alarm step ${s.kind} failed (${messageOf(e).slice(0, 160)})`); }
      }
    } finally { busy = false; }
  }
  return { park, tick };
}

/** The cards parked here (the runner never claims one of them for a new run: it would reuse the worktree); none when the
 *  file cannot be read (the alarm steps then stop and say so). */
export function parkedCards(file: string): Set<string> {
  try { return new Set(readParked(file).map((p) => p.card)); } catch { return new Set(); }
}

/** The run a board call names for a card parked here: only the parker's own calls on that card (its alarm ack, the
 *  alive beat, the release that gives it back) speak for the parked run. Any other write, a new claim above all, names
 *  none: a claim sent with the old run would continue it on the board instead of starting (and fencing) a new one. */
export function parkedRunFor(route: string, parkedRun: string): string {
  return parkedRun && /^\/api\/tasks\/[^/?#]+\/(?:alarms\/[^/?#]+\/ack|alive|release)$/.test(route) ? parkedRun : '';
}

/** DASKS_RUNNER_ALARM_MS: how often the runner looks for fired alarms; default 60000; 0 = off; a bad value = the default. */
export const alarmPollMs = (v: string | undefined): number => { if (v === undefined || v === '') return 60_000; const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 60_000; };
