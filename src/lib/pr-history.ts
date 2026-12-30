// What a card's own stored versions tell of its PRs, for cards and records written before the board logged it (pr-links.ts):
// the PRs it linked, the commits each of them was at, and between which card versions each review pass came in. Read from git
// history, or from the SQLite store's export repo plus its changes not exported yet, in the order they were written: within
// one second that order is the only proof. Read only; nothing old is rewritten.
//
// Bounded: one `git log` of the card's three files and one `cat-file` of the versions it names, each killed after GIT_MS. An
// answer is kept for the life of the process, because every later change is logged; a failed read is `null` (unknown) and
// stops all lookups in that repo for RETRY_MS, so a slow or broken git never holds up every card read.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import * as boardFiles from './board-files.ts';
import { readBlobs } from './git-blobs.ts';
import { type LatestHead } from './handoff-types.ts';
import { cardFile, parseOptionalVersion, sameSha } from './handoff-values.ts';
import { parseFrontmatter } from './load.ts';
import { samePr } from './pr-status.ts';

/** From this card version on, the card linked this PR ('' = none). */
export interface PrLink { version: number; pr: string }
/** A commit a PR was at, as a write named it: the head of its file list, or the commit its checks ran on, and the card's
 *  version after that write. One whose order among the others is unknown has only its sha. */
export type PrHead = LatestHead | { pr: string; sha: string };
export const isPlaced = (h: PrHead | undefined): h is LatestHead => !!h && 'source' in h && 'version' in h;
/** Where a review pass came in: on the link of version `on`, after the change that made version `since`, before the one that
 *  made version `before` (null: none since). Bounds, not the card's version then. */
export interface PassPlace { on: number; since: number; before: number | null }
/** passes: null for one the history does not order against the card. */
export interface PrHistory { links: PrLink[]; heads: PrHead[]; passes: Map<number, PassPlace | null> }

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
  for (const l of links) if (!out.length || !samePr(out.at(-1)!.pr, l.pr)) out.push(l);
  return out;
}

export const isHead = (h: PrHead, pr: string, sha: string) => samePr(h.pr, pr) && sameSha(h.sha, sha);
/** `heads` once a write names this one: the latest of its PR, also when it was named before. */
export const headNamed = (heads: PrHead[], head: PrHead): PrHead[] => [...heads.filter((h) => !isHead(h, head.pr, head.sha)), head];
/** Work without a PR goes with the next one linked. */
export const headsLinked = (heads: PrHead[], pr: string): PrHead[] => heads.map((h) => (h.pr ? h : { ...h, pr }));

interface StoredCard { version: number; pr: string; sha: string }
/** What a stored card file says, or null for a file that is no card. */
function cardIn(text: string | null): StoredCard | null {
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
/** The passes in a stored review file. */
function passesIn(text: string | null): number[] {
  return (text ?? '').split('\n').flatMap((l) => { try { return [Number(JSON.parse(l).pass)]; } catch { return []; } });
}

interface Files { card: string; reviews: string; evidence: string }
/** One file as one write left it. `write` tells writes apart; `added`: the file was not there before; text null: removed. */
interface Change { write: string; file: keyof Files; added: boolean; text: string | null }

/** The committed changes of a card's PR and file list head, of its review rows and of its evidence, oldest first, and always
 *  the commit that brought the card (its `id:` line), with a PR or without. Throws when git cannot tell. */
function committed(repo: string, rev: string, files: Files, fileOf: (rel: string) => keyof Files): Change[] {
  const raw = execFileSync('git', ['-C', repo, 'log', '--reverse', `--max-count=${MAX_CHANGES}`, '--format=commit %H', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '-G^(id|pr|touches_sha):|"pass":|"recorded_at":', rev, '--', ...Object.values(files)],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_MS, killSignal: 'SIGKILL' });
  let write = '';
  const rows: { write: string; file: keyof Files; blob: string; added: boolean }[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('commit ')) { write = line.slice(7); continue; }
    const m = /^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) ([A-Z])\t(.+)$/.exec(line);
    if (m) rows.push({ write, blob: m[1], added: m[2] === 'A', file: fileOf(m[3]) });
  }
  const blobs = readBlobs(repo, rows.map((r) => r.blob), GIT_MS);
  return rows.map(({ write, file, added, blob }) => ({ write, file, added, text: blobs.get(blob) ?? null }));
}

/** Follows one card through its stored changes, oldest first. */
class CardPast {
  links: PrLink[] = []; // nothing is known before the first version found
  heads: PrHead[] = [];
  passes: PrHistory['passes'] = new Map();
  private last: StoredCard | null = null;

  /** alone: the same write stored nothing else of the card. */
  card(c: Change, alone: boolean): void {
    const now = cardIn(c.text), was = this.last;
    if (c.text === null) { this.links = [NEVER_LINKED]; this.heads = []; this.last = null; return; } // a card made again under this id starts anew
    if (!now) return;
    // A file that first appears at a later version has a past nobody kept, whether or not it holds a PR then.
    if (c.added) { this.links = now.version > 1 ? [] : [NEVER_LINKED]; this.heads = []; }
    this.links = distinctLinks([...this.links, { version: now.version, pr: now.pr }]);
    if (now.pr) this.heads = headsLinked(this.heads, now.pr);
    // In a history cut off before this version the head may be older than checks it no longer shows.
    const placed = alone && (c.added || !!was);
    if (now.sha && !(was && was.sha === now.sha && samePr(was.pr, now.pr)))
      this.heads = headNamed(this.heads, { pr: now.pr, sha: now.sha, ...(placed ? { source: 'touches_sha', version: now.version } : {}) });
    for (const place of this.passes.values()) if (place) place.before ??= now.version;
    this.last = now;
  }

  evidence(c: Change, alone: boolean): void {
    const checks = checksIn(c.text), pr = this.links.at(-1)?.pr;
    if (!checks || pr === undefined) return;
    const { sha, version, at } = checks;
    this.heads = headNamed(this.heads, { pr, sha, ...(alone && version !== null ? { source: 'evidence', version, at } : {}) });
  }

  reviews(c: Change, alone: boolean): void {
    const on = this.links.at(-1)?.version, since = this.last?.version;
    for (const p of passesIn(c.text)) if (!this.passes.has(p)) this.passes.set(p, !alone || on === undefined || since === undefined ? null : { on, since, before: null });
  }
}

function readHistory(root: string, files: Files): PrHistory {
  const { repo, rev, pending } = boardFiles.fileHistory(root, Object.values(files));
  const fileOf = (rel: string): keyof Files => (rel.endsWith(files.reviews) ? 'reviews' : rel.endsWith(files.evidence) ? 'evidence' : 'card');
  const all = committed(repo, rev, files, fileOf);
  for (const c of pending) { const file = fileOf(c.rel); all.push({ write: String(c.seq), file, added: !all.some((x) => x.file === file), text: c.content.toString('utf8') }); }
  // One write of the card and a record does not say which came first.
  const cardWrites = new Set(all.filter((c) => c.file === 'card').map((c) => c.write)), checkWrites = new Set(all.filter((c) => c.file === 'evidence').map((c) => c.write));
  const past = new CardPast();
  for (const c of all) past[c.file](c, !(c.file === 'card' ? checkWrites : cardWrites).has(c.write));
  return { links: past.links, heads: past.heads, passes: past.passes };
}

const known = new Map<string, PrHistory>();
/** Board -> when its history may be asked again after a failed read. */
const retryAt = new Map<string, number>();

/** The PR history of a card, or null when it cannot be read (now). */
export function prHistory(root: string, id: string): PrHistory | null {
  const key = `${path.resolve(root)}\n${id}`, hit = known.get(key);
  if (hit) return hit;
  if (Date.now() < (retryAt.get(root) ?? 0)) return null;
  try {
    const history = readHistory(root, { card: cardFile('tasks', id, 'md'), reviews: cardFile('review-runs', id, 'jsonl'), evidence: cardFile('evidence', id, 'json') });
    if (known.size >= MAX_CARDS) known.delete(known.keys().next().value!);
    known.set(key, history);
    return history;
  } catch (e) {
    retryAt.set(root, Date.now() + RETRY_MS);
    console.error(`handoff: the PR history of ${id} could not be read (${String((e as Error).message).split('\n')[0]}); its older reviews and checks keep counting`);
    return null;
  }
}
