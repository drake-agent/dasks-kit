// What a card's own stored versions tell of its PRs, for what the board's log (pr-links.ts) does not hold: cards and records
// older than the log, and changes made to the card file outside the board. They tell the PRs it linked, the commits each of
// them was at, and between which card versions each review pass came in. The log is read as one of the
// files: a write that names a commit again may change no other. Read from git history, or from the SQLite store's export repo
// plus its changes not exported yet, in the order they were written: within one second that order is the only proof. Read
// only; nothing old is rewritten.
//
// Bounded: one `git log` of the card's four files and one `cat-file` of the versions it names, each killed after GIT_MS. An
// answer is kept while it ends at what the card says now or, for a caller to whom a change undone since would matter, until the
// board's next commit; a failed read is `null` (unknown) and stops all lookups in that repo for RETRY_MS, so a slow or broken
// git never holds up every card read.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import * as boardFiles from './board-files.ts';
import { readBlobs } from './git-blobs.ts';
import { type LatestHead } from './handoff-types.ts';
import { cardFile, parseOptionalVersion, sameSha } from './handoff-values.ts';
import { parseFrontmatter } from './load.ts';
import { samePr } from './pr-status.ts';
import { headSha } from './spec-facts.ts';

/** From this card version on, the card linked this PR ('' = none). gap: links between the one before and this may be missing. */
export interface PrLink { version: number; pr: string; gap?: true }
/** A commit a PR was at, as a write named it: the head of its file list, or the commit its checks ran on, and the card's
 *  version after that write. One whose order among the others is unknown has only its sha. */
export type PrHead = LatestHead | { pr: string; sha: string };
export const isPlaced = (h: PrHead | undefined): h is LatestHead => !!h && 'source' in h && 'version' in h;
/** Where a record came in: while the card linked `pr`, after the change that made version `since`, before the one that made
 *  version `before` (null: none since). Bounds, not the card's version then. next: the first PR linked after it, if any;
 *  named: the last commit its PR was named at after it. */
export interface Place { pr: string; since: number; before: number | null; next: PrLink | null; named?: string }
/** A card's review passes by number, and its evidence bundle, of which it has one at a time, by when and of what it was made. */
export type RecordKey = number | string;
export const bundleKey = (e: { card_version?: unknown; ci_sha?: unknown; recorded_at?: unknown }): string => JSON.stringify([e.recorded_at, e.card_version, e.ci_sha]);
/** The PR of a file list listed without one, when another PR may have taken it since: it is no PR's own, now or later. */
export const UNKNOWN_PR = 'unknown';
/** The PR a card's file list was listed for ('' = none yet: the next one linked; or UNKNOWN_PR), and the card's version then. */
export interface ListedFor { pr: string; version: number }
/** places: null for a record the history does not order against the card. whole: it goes back to the card's creation. begins:
 *  the head it begins at when it does not, unless named again since: all that is known of that one is that it was named by then.
 *  namings: each time it holds that a commit was named, with the PR then, '' for none: `heads` tells the PR it went to since, if known.
 *  last: the card as it ends. listed: whose
 *  its file list is, null without one. */
export interface PrHistory { links: PrLink[]; heads: PrHead[]; places: Map<RecordKey, Place | null>; whole: boolean; begins: PrHead | null; namings: LatestHead[]; last: StoredCard | null; listed: ListedFor | null }

const GIT_MS = 2000;
const RETRY_MS = 60_000;
/** The newest changes of one card that are read. */
const MAX_CHANGES = 500;
const MAX_CARDS = 2000;
/** The card had no PR before this history's first version of it: known only when that version is the one it was created at. */
const NEVER_LINKED: PrLink = { version: 0, pr: '' };

/** `links` without the entries that change nothing: a PR sent again, or written another way. */
export function distinctLinks(links: PrLink[]): PrLink[] {
  const out: PrLink[] = [];
  for (const l of links) if (!out.length || l.gap || !samePr(out.at(-1)!.pr, l.pr)) out.push(l);
  return out;
}

export const isHead = (h: PrHead, pr: string, sha: string) => samePr(h.pr, pr) && sameSha(h.sha, sha);
/** `heads` once a write names this one: the latest of its PR, also when it was named before. */
export const headNamed = (heads: PrHead[], head: PrHead): PrHead[] => [...heads.filter((h) => !isHead(h, head.pr, head.sha)), head];
/** Work without a PR goes with the next one linked. */
export const headsLinked = (heads: PrHead[], pr: string): PrHead[] => heads.map((h) => (h.pr ? h : { ...h, pr }));

/** Do the commits a log holds without a PR provably still wait, or go to the PR the card has now, when only the log can tell? Only
 *  when the card is at the last version the log names or has seen: with a version in between, another PR may have taken them.
 *  A gap says nothing of what was seen to wait since. */
export function waitsAt(version: number, { end, heads, seen }: { end?: PrLink; heads: PrHead[]; seen?: number }): boolean {
  const known = Math.max(end?.version ?? -1, seen ?? -1, ...heads.filter(isPlaced).map((h) => h.version));
  return !!end && !end.pr && (!end.gap || seen === version) && known === version;
}
/** The commits of such a log for a card that has this PR now: without a proof they are no known PR's. */
export const headsAt = (heads: PrHead[], pr: string, waits: boolean): PrHead[] => (!waits ? heads.filter((h) => h.pr) : pr ? headsLinked(heads, pr) : heads);

/** What a card file says of its PR: the link, and the head its file list names. */
export interface StoredCard { version: number; pr: string; sha: string }
/** The same as read from the file, or null for a file that is no card. */
export function cardIn(text: string | null): StoredCard | null {
  if (text === null) return null;
  try {
    const { fm } = parseFrontmatter(text);
    return { version: parseOptionalVersion(fm.version) ?? 0, pr: String(fm.pr ?? '').trim(), sha: String(fm.touches_sha ?? '').trim() };
  } catch { return null; }
}
/** The commit a stored evidence file names, with the card version it was recorded at, or null for none. */
function checksIn(text: string | null): { sha: string; version: number | null; at: string } | null {
  try {
    const e: { ci_sha?: unknown; card_version?: unknown; recorded_at?: unknown } | null = JSON.parse(text ?? 'null');
    return typeof e?.ci_sha === 'string' && e.ci_sha ? { sha: e.ci_sha, version: parseOptionalVersion(e.card_version), at: String(e.recorded_at ?? '') } : null;
  } catch { return null; }
}
/** The records in a stored file: review passes or an evidence bundle, each with the card version it names. */
function recordsIn(file: 'reviews' | 'evidence', text: string | null): { key: RecordKey; version: number | null }[] {
  return (file === 'reviews' ? (text ?? '').split('\n') : [text ?? '']).flatMap((l) => {
    try { const r = JSON.parse(l); return [{ key: file === 'reviews' ? Number(r.pass) : bundleKey(r), version: parseOptionalVersion(r.card_version) }]; } catch { return []; }
  });
}

/** What a stored log says (PrLog in pr-links.ts). named, checked: how many writes named a commit, each then the last of `heads`,
 *  and recorded checks; 0 for none told. end: the card's last link. listed: undefined in format 1. */
interface StoredLog { named: number; checked: number; heads: PrHead[]; end?: PrLink; listed?: string; listedFor?: string; seen?: number }
function logIn(text: string | null): StoredLog {
  try {
    const log = JSON.parse(text ?? '{}');
    return {
      named: parseOptionalVersion(log.named) ?? 0, checked: parseOptionalVersion(log.checked) ?? 0, heads: Array.isArray(log.heads) ? log.heads : [],
      end: Array.isArray(log.links) ? log.links.at(-1) : undefined, listed: log.v === 2 ? String(log.listed ?? '') : undefined, listedFor: log.listed_for, seen: parseOptionalVersion(log.seen) ?? undefined,
    };
  } catch { return { named: 0, checked: 0, heads: [] }; }
}

interface Files { card: string; reviews: string; evidence: string; log: string }
/** One file as one write left it. `write` tells writes apart; `added`: the file was not there before; text null: removed.
 *  was: the card file before it. */
interface Change { write: string; file: keyof Files; added: boolean; text: string | null; was?: string | null }

/** The committed changes of a card's PR and file list head, of its review rows and of its evidence, oldest first, and always
 *  the commit that brought the card (its `id:` line), with a PR or without. tip: the card file at `rev`, when asked for.
 *  Throws when git cannot tell. */
function committed(repo: string, rev: string, files: Files, fileOf: (rel: string) => keyof Files, wantTip: boolean): { changes: Change[]; tip: string | null } {
  const raw = execFileSync('git', ['-C', repo, 'log', '--reverse', `--max-count=${MAX_CHANGES}`, '--format=commit %H', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '-G^(id|pr|touches_sha):|"(pass|recorded_at|card_version|ci_sha|card_pr|named|checked|heads)":', rev, '--', ...Object.values(files)],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_MS, killSignal: 'SIGKILL' });
  let write = '';
  const rows: { write: string; file: keyof Files; old: string; blob: string; added: boolean }[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('commit ')) { write = line.slice(7); continue; }
    const m = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\t(.+)$/.exec(line);
    if (m) rows.push({ write, old: m[1], blob: m[2], added: m[3] === 'A', file: fileOf(m[4]) });
  }
  const tip = `${rev}:${files.card}`;
  const blobs = readBlobs(repo, [...rows.flatMap((r) => (r.file === 'card' && !r.added ? [r.old, r.blob] : [r.blob])), ...(wantTip ? [tip] : [])], GIT_MS);
  return { changes: rows.map(({ write, file, added, old, blob }) => ({ write, file, added, text: blobs.get(blob) ?? null, was: blobs.get(old) ?? null })), tip: blobs.get(tip) ?? null };
}

/** Follows one card through its stored changes, oldest first. */
class CardPast {
  links: PrLink[] = []; // nothing is known before the first version found
  heads: PrHead[] = [];
  places: PrHistory['places'] = new Map();
  whole = false;
  begins: PrHistory['begins'] = null;
  namings: PrHistory['namings'] = [];
  last: StoredCard | null = null;
  listed: ListedFor | null = null;
  counts = logIn(null);
  private checkedAgain = false;

  private name(head: PrHead): void {
    if (isPlaced(head)) this.namings.push(head);
    if (this.begins && isHead(this.begins, head.pr, head.sha)) this.begins = null;
    this.heads = headNamed(this.heads, head);
    for (const place of this.places.values()) if (place && samePr(place.pr || place.next?.pr, head.pr)) place.named = head.sha;
  }

  /** alone: the same write stored nothing else of the card. */
  card(c: Change, alone: boolean): void {
    const now = cardIn(c.text), was = this.last;
    if (c.text === null) { this.links = [NEVER_LINKED]; this.heads = []; this.begins = null; this.last = this.listed = null; this.whole = true; return; } // a card made again under this id starts anew
    if (!now) return;
    // A file that first appears at a later version has a past nobody kept, whether or not it holds a PR then.
    if (c.added) { this.whole = now.version <= 1; this.links = this.whole ? [NEVER_LINKED] : []; this.heads = []; this.begins = null; }
    // A card file put back to an older version takes back the links made since.
    this.links = distinctLinks([...this.links.filter((l) => l.version <= now.version), { version: now.version, pr: now.pr }]);
    if (now.pr) {
      this.heads = headsLinked(this.heads, now.pr);
      if (this.begins) [this.begins] = headsLinked([this.begins], now.pr);
    }
    for (const place of this.places.values()) if (place) {
      place.before ??= now.version;
      if (place.next && place.next.version > now.version) place.next = null; // taken back
      if (now.pr) place.next ??= { version: now.version, pr: now.pr };
    }
    // In a history cut off before this version the head may be older than checks it no longer shows.
    const placed = alone && (c.added || !!was);
    // A file list left as it was when the PR changed is still of the PR it was listed for: it names nothing for the new one.
    const before = was ?? (c.added ? null : cardIn(c.was ?? null)), kept = !!now.sha && before?.sha === now.sha;
    const of = (kept && (was ? this.listed?.pr : before?.pr)) || now.pr;
    if (now.sha && (!was || !kept || (!this.listed?.pr && now.pr))) {
      // One listed before any PR went to this one with its place among the commits, which may be before newer checks.
      if (samePr(of, now.pr) && (!was || !kept)) this.name({ pr: now.pr, sha: now.sha, ...(placed ? { source: 'touches_sha', version: now.version } : {}) });
      this.listed = { pr: of, version: now.version };
    }
    if (!now.sha) this.listed = null;
    if (!was && !this.whole && now.sha && (c.added || kept)) this.begins = { pr: of, sha: now.sha };
    this.last = now;
  }

  evidence(c: Change, alone: boolean): void {
    const checks = checksIn(c.text), pr = this.links.at(-1)?.pr;
    if (!checks || pr === undefined) return;
    const { sha, version, at } = checks;
    this.name({ pr, sha, ...(alone && version !== null ? { source: 'evidence', version, at } : {}) });
  }

  /** A history cut off before a write that stored the card, its log and its checks at once: no order among the files. The log
   *  is the facts up to the last card version it names or has seen; only what the card file shows beyond it is news. Commits and the file
   *  list the log holds without a PR go to the one the card has now, or still wait, when the card is at that very version; when
   *  versions came between, another PR may have taken them, so they are no known PR's, and nothing later brings them back. */
  begin(c: Change): void {
    const log = logIn(c.text), { pr, version, sha } = this.last!, { end } = log;
    const waiting = waitsAt(version, log), heads = headsAt(log.heads, pr, waiting);
    const leftOut = (sha: string) => !waiting && log.heads.some((h) => !h.pr && sameSha(h.sha, sha));
    // A file list and checks for the same unplaced commit cannot establish each other's owner.
    const listedFor = log.listed === sha ? log.listedFor || end?.pr || (waiting ? pr : UNKNOWN_PR) : leftOut(sha) ? UNKNOWN_PR : pr;
    if (sha) this.listed = { pr: listedFor, version };
    const inLog = (h: PrHead) => heads.some((x) => isHead(x, h.pr, h.sha));
    const news = sha && samePr(listedFor, pr) && ((log.listed ?? sha) !== sha || !inLog({ pr, sha }));
    // Checks the log lacks are in no known order.
    const others = this.heads.filter((h) => !isHead(h, pr, sha) && !inLog(h) && !leftOut(h.sha));
    this.heads = [...others, ...heads, ...(news ? [{ pr, sha, source: 'touches_sha' as const, version }] : [])].reduce(headNamed, []);
    this.links = [{ version, pr }];
    this.begins = null; this.whole = false; this.counts = log;
    this.namings = log.heads.filter(isPlaced);
  }

  /** The board's own word that a write named a commit or recorded checks, also where they were the same again and no other
   *  file shows it. A lower count is an older log put back by hand: no news. */
  log(c: Change): void {
    const now = logIn(c.text), head = now.heads.at(-1);
    if (now.named > this.counts.named && isPlaced(head)) {
      this.name(head);
      // The board may list the same commit for another PR, which leaves the card file's list as it was.
      if (this.last && head.source === 'touches_sha' && head.sha === this.last.sha) this.listed = { pr: head.pr, version: head.version };
    }
    this.checkedAgain = now.checked > this.counts.checked;
    this.counts = now;
  }

  /** Places the records one write brought, once its card change, if any, is followed: also checks it recorded
   *  again, which are now of the time they were sent last. A write of both is one card version on the old link or on
   *  the new: the version a record names tells which, unless the card kept its own. */
  place(write: Change[]): void {
    const changes = write.filter((c) => c.file !== 'log');
    const changed = changes.find((c) => c.file === 'card'), was = changed ? cardIn(changed.was ?? null) : null, now = this.last;
    const placeOf = (version: number | null): Place | null => {
      if (!now || !this.links.length) return null;
      const after: Place = { pr: now.pr, since: now.version, before: null, next: null };
      if (!changed) return after;
      if (!was || now.version - was.version > 1 || now.version < was.version) return null; // more than one change of the card
      if (samePr(was.pr, now.pr)) return after;
      if (version === null || was.version === now.version) return null;
      if (version === now.version) return after;
      return version === was.version ? { pr: was.pr, since: was.version, before: now.version, next: now.pr ? { version: now.version, pr: now.pr } : null } : null;
    };
    // The board creates a card before it has records: one that came with them has a past nobody kept, at any version.
    if (changed?.added && now && changes.length > 1) { this.whole = false; this.links = [{ version: now.version, pr: now.pr }]; }
    if (this.checkedAgain) for (const key of this.places.keys()) if (typeof key === 'string') this.places.set(key, placeOf(null));
    this.checkedAgain = false;
    for (const c of changes) if (c.file === 'reviews' || c.file === 'evidence') {
      const records = recordsIn(c.file, c.text);
      if (c.file === 'evidence') for (const key of this.places.keys()) if (typeof key === 'string' && key !== records[0]?.key) this.places.delete(key); // replaced
      for (const { key, version } of records) if (!this.places.has(key)) this.places.set(key, placeOf(version)); // one edited since stays
    }
  }
}

function readHistory(root: string, files: Files): CardPast {
  const { repo, rev, pending } = boardFiles.fileHistory(root, Object.values(files));
  const fileOf = (rel: string): keyof Files => (rel.endsWith(files.reviews) ? 'reviews' : rel.endsWith(files.evidence) ? 'evidence' : rel.endsWith(files.log) ? 'log' : 'card');
  const { changes: all, tip } = committed(repo, rev, files, fileOf, pending.some((c) => fileOf(c.rel) === 'card'));
  let was = tip;
  for (const c of pending) {
    const file = fileOf(c.rel), text = c.content.toString('utf8');
    all.push({ write: String(c.seq), file, added: !all.some((x) => x.file === file), text, was });
    if (file === 'card') was = text;
  }
  // One write of the card and a record does not say which came first.
  const cardWrites = new Set(all.filter((c) => c.file === 'card').map((c) => c.write)), checkWrites = new Set(all.filter((c) => c.file === 'evidence').map((c) => c.write));
  const past = new CardPast();
  for (let i = 0, end = 0; i < all.length; i = end) {
    while (end < all.length && all[end].write === all[i].write) end++;
    const write = all.slice(i, end);
    for (const c of write) if (c.file === 'card' || c.file === 'evidence') past[c.file](c, !(c.file === 'card' ? checkWrites : cardWrites).has(c.write));
    // The board creates a card with a log that names no commit yet: there the history is whole.
    const cut = write.some((c) => c.file === 'card' && c.added) && past.last;
    for (const c of write) if (c.file === 'log') { if (cut && (!past.whole || logIn(c.text).heads.length)) past.begin(c); else past.log(c); }
    past.place(write);
  }
  return past;
}

/** One answer, and `asked`, the card and the board's head it was read for. */
interface Known { past: CardPast; asked: string }
const known = new Map<string, Known>();
/** Board -> when its history may be asked again after a failed read. */
const retryAt = new Map<string, number>();
/** Did the board's history fail to be read just now? What a card's log says without it may be a guess. */
export const historyUnread = (root: string) => Date.now() < (retryAt.get(root) ?? 0);

/** The PR history of a card that now reads `card`, or null when it cannot be read (now). record: one it should hold;
 *  checked: with the checks recorded that often. latest: it must hold every change up to the board's last commit; else one that
 *  ends at the card's PR and file list will do.
 *  A change not committed yet is in no history: that is asked again once per commit, not on every read. */
export function prHistory(root: string, id: string, card: StoredCard, { record, checked, latest = false }: { record?: RecordKey; checked?: number; latest?: boolean } = {}): PrHistory | null {
  const key = `${path.resolve(root)}\n${id}`, hit = known.get(key), last = hit?.past.last;
  if (hit && !latest && samePr(last?.pr, card.pr) && (!card.sha || last?.sha === card.sha) && (record === undefined || hit.past.places.has(record)) && (checked === undefined || hit.past.counts.checked === checked)) return hit.past;
  const asked = [card.version, card.pr, card.sha, headSha(root)].join('\n');
  if (hit?.asked === asked) return hit.past;
  if (historyUnread(root)) return null;
  try {
    const past = readHistory(root, { card: cardFile('tasks', id, 'md'), reviews: cardFile('review-runs', id, 'jsonl'), evidence: cardFile('evidence', id, 'json'), log: cardFile('pr-links', id, 'json') });
    if (known.size >= MAX_CARDS) known.delete(known.keys().next().value!);
    known.set(key, { past, asked });
    return past;
  } catch (e) {
    retryAt.set(root, Date.now() + RETRY_MS);
    console.error(`handoff: the PR history of ${id} could not be read (${String((e as Error).message).split('\n')[0]}); its older reviews and checks keep counting`);
    return null;
  }
}
