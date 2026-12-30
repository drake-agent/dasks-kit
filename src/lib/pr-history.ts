// What a card's own stored versions tell of its PRs, for what the board's log (pr-links.ts) does not hold: cards and records
// older than the log, and changes made to the card file outside the board. They tell the PRs it linked, the commits each of
// them was at, and between which card versions each review pass came in. Read from git history, or from the SQLite store's
// export repo plus its changes not exported yet, in the order they were written: within one second that order is the only
// proof. Read only; nothing old is rewritten.
//
// Bounded: one `git log` of the card's three files and one `cat-file` of the versions it names, each killed after GIT_MS. An
// answer is kept while it still ends at what the card says now, so git is asked again only for a card changed since; a failed
// read is `null` (unknown) and stops all lookups in that repo for RETRY_MS, so a slow or broken git never holds up every
// card read.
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
 *  version `before` (null: none since). Bounds, not the card's version then. next: the first PR linked after it, if any. */
export interface Place { pr: string; since: number; before: number | null; next: PrLink | null }
/** A card's review passes by number, and its evidence bundle, of which it has one at a time, by when and of what it was made. */
export type RecordKey = number | string;
export const bundleKey = (e: { card_version?: unknown; ci_sha?: unknown; recorded_at?: unknown }): string => JSON.stringify([e.recorded_at, e.card_version, e.ci_sha]);
/** places: null for a record the history does not order against the card. whole: it goes back to the card's creation. */
export interface PrHistory { links: PrLink[]; heads: PrHead[]; places: Map<RecordKey, Place | null>; whole: boolean }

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

interface Files { card: string; reviews: string; evidence: string }
/** One file as one write left it. `write` tells writes apart; `added`: the file was not there before; text null: removed.
 *  was: the card file before it. */
interface Change { write: string; file: keyof Files; added: boolean; text: string | null; was?: string | null }

/** The committed changes of a card's PR and file list head, of its review rows and of its evidence, oldest first, and always
 *  the commit that brought the card (its `id:` line), with a PR or without. tip: the card file at `rev`, when asked for.
 *  Throws when git cannot tell. */
function committed(repo: string, rev: string, files: Files, fileOf: (rel: string) => keyof Files, wantTip: boolean): { changes: Change[]; tip: string | null } {
  const raw = execFileSync('git', ['-C', repo, 'log', '--reverse', `--max-count=${MAX_CHANGES}`, '--format=commit %H', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '-G^(id|pr|touches_sha):|"(pass|recorded_at|card_version|ci_sha|card_pr)":', rev, '--', ...Object.values(files)],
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
  last: StoredCard | null = null;

  /** alone: the same write stored nothing else of the card. */
  card(c: Change, alone: boolean): void {
    const now = cardIn(c.text), was = this.last;
    if (c.text === null) { this.links = [NEVER_LINKED]; this.heads = []; this.last = null; this.whole = true; return; } // a card made again under this id starts anew
    if (!now) return;
    // A file that first appears at a later version has a past nobody kept, whether or not it holds a PR then.
    if (c.added) { this.whole = now.version <= 1; this.links = this.whole ? [NEVER_LINKED] : []; this.heads = []; }
    // A card file put back to an older version takes back the links made since.
    this.links = distinctLinks([...this.links.filter((l) => l.version <= now.version), { version: now.version, pr: now.pr }]);
    if (now.pr) this.heads = headsLinked(this.heads, now.pr);
    // In a history cut off before this version the head may be older than checks it no longer shows.
    const placed = alone && (c.added || !!was);
    if (now.sha && !(was && was.sha === now.sha && samePr(was.pr, now.pr)))
      this.heads = headNamed(this.heads, { pr: now.pr, sha: now.sha, ...(placed ? { source: 'touches_sha', version: now.version } : {}) });
    for (const place of this.places.values()) if (place) {
      place.before ??= now.version;
      if (place.next && place.next.version > now.version) place.next = null; // taken back
      if (now.pr) place.next ??= { version: now.version, pr: now.pr };
    }
    this.last = now;
  }

  evidence(c: Change, alone: boolean): void {
    const checks = checksIn(c.text), pr = this.links.at(-1)?.pr;
    if (!checks || pr === undefined) return;
    const { sha, version, at } = checks;
    this.heads = headNamed(this.heads, { pr, sha, ...(alone && version !== null ? { source: 'evidence', version, at } : {}) });
  }

  /** Places the records one write brought, once its card change, if any, is followed. A write of both is one card version on
   *  the old link or on the new: the version a record names tells which, unless the card kept its own. */
  place(changes: Change[]): void {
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
    for (const c of changes) if (c.file !== 'card') {
      const records = recordsIn(c.file, c.text);
      if (c.file === 'evidence') for (const key of this.places.keys()) if (typeof key === 'string' && key !== records[0]?.key) this.places.delete(key); // replaced
      for (const { key, version } of records) if (!this.places.has(key)) this.places.set(key, placeOf(version)); // one edited since stays
    }
  }
}

function readHistory(root: string, files: Files): CardPast {
  const { repo, rev, pending } = boardFiles.fileHistory(root, Object.values(files));
  const fileOf = (rel: string): keyof Files => (rel.endsWith(files.reviews) ? 'reviews' : rel.endsWith(files.evidence) ? 'evidence' : 'card');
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
    for (const c of write) if (c.file !== 'reviews') past[c.file](c, !(c.file === 'card' ? checkWrites : cardWrites).has(c.write));
    past.place(write);
  }
  return past;
}

/** Does what is known of a card's PR end at what its file says now? Told without git: the link and the head of the file list are
 *  the known ones and, where a change and its undoing would matter (`open`), so is the version: they show nowhere else. */
export const endsAt = (end: { pr: string; seen?: number }, listed: boolean, card: StoredCard, open: () => boolean): boolean =>
  samePr(end.pr, card.pr) && (!card.sha || listed) && (end.seen === card.version || !open());
/** Has the card reviews or checks, which may have been made before its next PR? */
export const hasRecords = (root: string, id: string) => [cardFile('review-runs', id, 'jsonl'), cardFile('evidence', id, 'json')].some((f) => boardFiles.existsSync(path.join(root, f)));

/** One answer: the card's version then, `asked`, the card and the board's head it was read for, and the log it was read to
 *  complete. */
interface Known { past: CardPast; seen: number; asked: string; log?: string }
const known = new Map<string, Known>();
/** Board -> when its history may be asked again after a failed read. */
const retryAt = new Map<string, number>();

/** The PR history of a card that now reads `card`, or null when it cannot be read (now). record: one it should hold. log: the
 *  board's log to merge it with; a history read for an earlier log may lack what the board wrote since, also when the card
 *  says the same again. exact: nor will one read at an earlier version do. fresh: nor one read before the board's last commit.
 *  A change not committed yet is in no history: that is asked again once per commit, not on every read. */
export function prHistory(root: string, id: string, card: StoredCard, { record, log, exact = false, fresh = false }: { record?: RecordKey; log?: string; exact?: boolean; fresh?: boolean }): PrHistory | null {
  const key = `${path.resolve(root)}\n${id}`, hit = known.get(key);
  const inStep = !!hit && (log === undefined || hit.log === log);
  if (hit && inStep && !fresh && (!exact || hit.seen === card.version) && endsAt({ pr: hit.past.last?.pr ?? '', seen: hit.seen }, hit.past.last?.sha === card.sha, card, () => !card.pr && hasRecords(root, id)) && (record === undefined || hit.past.places.has(record))) return hit.past;
  const asked = [card.version, card.pr, card.sha, headSha(root)].join('\n');
  if (hit && inStep && hit.asked === asked) return hit.past;
  if (Date.now() < (retryAt.get(root) ?? 0)) return null;
  try {
    const past = readHistory(root, { card: cardFile('tasks', id, 'md'), reviews: cardFile('review-runs', id, 'jsonl'), evidence: cardFile('evidence', id, 'json') });
    if (known.size >= MAX_CARDS) known.delete(known.keys().next().value!);
    known.set(key, { past, seen: card.version, asked, log });
    return past;
  } catch (e) {
    retryAt.set(root, Date.now() + RETRY_MS);
    console.error(`handoff: the PR history of ${id} could not be read (${String((e as Error).message).split('\n')[0]}); its older reviews and checks keep counting`);
    return null;
  }
}
