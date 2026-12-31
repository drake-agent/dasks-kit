// The captain (docs/captain.md): one long-lived agent session that steers the board. The board hands out one lease at a
// time (run/captain.json): a second captain gets 409 with the holder until the lease is released or runs out. Renewing
// needs the lease id, so a second session under the same name cannot take over a live lease either.
// Captain chat (run/captain-chat.jsonl): the logged-in human and the lease holder talk. Chat is information only: it
// never approves anything; approvals stay the passphrase-gated board actions.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseJson } from './unknown.ts';
import { boardText, HttpError, rowsAfter } from './write-commit.ts';

export interface Lease { holder: string; lease_id: string; since: string; expires_at: string }

export class CaptainLease {
  private root: string;
  private file: string;
  /** undefined: not read yet. A file that cannot be read is a 503 until it can: somebody may hold the lease. */
  private lease: Lease | null | undefined;
  constructor(root: string) { this.root = root; this.file = path.join(root, 'run', 'captain.json'); }
  private stored(): Lease | null {
    const text = boardText(this.root, 'run/captain.json');
    try {
      const j = parseJson(text) as Lease | null;
      return j && typeof j.holder === 'string' && typeof j.lease_id === 'string' && !Number.isNaN(Date.parse(j.expires_at)) ? j : null;
    } catch { return null; }
  }
  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.lease) + '\n');
    fs.renameSync(tmp, this.file);
  }
  /** The live lease, or null (none, or run out). */
  current(now = new Date()): Lease | null {
    if (this.lease === undefined) this.lease = this.stored();
    return this.lease && Date.parse(this.lease.expires_at) > now.getTime() ? this.lease : null;
  }
  /** Take the lease (no lease_id) or renew it (the lease_id it was given). 409 while someone else holds it. */
  take(holder: string, ttlSec: number, leaseId: string | undefined, now = new Date()): Lease {
    const cur = this.current(now);
    if (cur && !(leaseId && cur.lease_id === leaseId && cur.holder === holder))
      throw new HttpError(409, `the captain lease is held by ${cur.holder} until ${cur.expires_at}`, { rule: 'captain-lease', holder: cur.holder, expires_at: cur.expires_at });
    if (!cur && leaseId) throw new HttpError(409, 'that lease ran out or was released; take a new one', { rule: 'captain-lease', holder: '' });
    // A renewal never shortens the lease: a long hold taken for a merge outlives a shorter heartbeat renewal.
    const want = now.getTime() + ttlSec * 1000;
    const expires_at = new Date(cur ? Math.max(want, Date.parse(cur.expires_at)) : want).toISOString();
    this.lease = cur ? { ...cur, expires_at } : { holder, lease_id: randomUUID(), since: now.toISOString(), expires_at };
    this.save();
    return this.lease;
  }
  /** Does `holder` hold the live lease under exactly this lease id? */
  holds(holder: string, leaseId: unknown, now = new Date()): boolean {
    const cur = this.current(now);
    return !!cur && typeof leaseId === 'string' && cur.lease_id === leaseId && cur.holder === holder;
  }
  release(leaseId: string, now = new Date()): void {
    const cur = this.current(now);
    if (!cur || cur.lease_id !== leaseId) throw new HttpError(409, 'not the live lease; nothing released', { rule: 'captain-lease', holder: cur?.holder ?? '' });
    this.lease = null;
    this.save();
  }
}

export interface ChatMessage { seq: number; at: string; from: string; text: string }
export const CHAT_MAX = 2000;

export class CaptainChat {
  private root: string;
  private file: string;
  private read: ChatMessage[] | null = null;
  constructor(root: string) { this.root = root; this.file = path.join(root, 'run', 'captain-chat.jsonl'); }
  /** Read once. While the file cannot be read this is a 503: the next number is not known. */
  private get rows(): ChatMessage[] {
    return this.read ??= boardText(this.root, 'run/captain-chat.jsonl').split('\n').flatMap((l) => {
      try { const m = JSON.parse(l); return Number.isInteger(m?.seq) && typeof m.text === 'string' ? [m] : []; } catch { return []; /* blank or torn */ }
    });
  }
  get lastSeq(): number { return this.rows.length ? this.rows[this.rows.length - 1].seq : 0; }
  post(from: string, text: unknown, now = new Date()): ChatMessage {
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'text is required');
    const t = text.replace(/\r\n?/g, '\n').trim();
    if (t.length > CHAT_MAX) throw new HttpError(400, `text is at most ${CHAT_MAX} characters`);
    if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(t)) throw new HttpError(400, 'text must not contain control characters');
    const m: ChatMessage = { seq: this.lastSeq + 1, at: now.toISOString(), from, text: t };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const row = rowsAfter(boardText(this.root, 'run/captain-chat.jsonl'), [m]);
    // An append that failed may have stored the whole row (the disk was full at its newline): read again, or its number is given twice.
    try { fs.appendFileSync(this.file, row); } catch (e) { this.read = null; throw e; }
    this.rows.push(m);
    return m;
  }
  /** At most limit messages, oldest first: the next ones after seq, so that a reader who goes on from its last one gets all; without a
   *  seq, for a first look, the newest. */
  since(seq: number | null, limit = 200): ChatMessage[] {
    if (seq === null) return this.rows.slice(-limit);
    return this.rows.filter((m) => m.seq > seq).slice(0, limit);
  }
}
