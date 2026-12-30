// A card's PR links as its own stored versions tell them, between which of them each review pass came in, and the write that
// named the head of its file list: for cards and reviews written before the board logged that (pr-links.ts). Read from git history, or from the SQLite store's export repo
// plus its changes not exported yet, in the order they were written: within one second that order is the only proof.
// Read only; nothing old is rewritten.
//
// Bounded: one `git log` of the card's two files and one `cat-file` of the versions it names, each killed after GIT_MS. An
// answer is kept for the life of the process, because every later change is logged; a failed read is `null` (unknown) and
// stops all lookups in that repo for RETRY_MS, so a slow or broken git never holds up every card read.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import * as boardFiles from './board-files.ts';
import { readBlobs } from './git-blobs.ts';
import { type ListedHead } from './handoff-types.ts';
import { cardFile, parseOptionalVersion } from './handoff-values.ts';
import { parseFrontmatter } from './load.ts';
import { samePr } from './pr-status.ts';

/** From this card version on, the card linked this PR ('' = none). */
export interface PrLink { version: number; pr: string }
/** Where a review pass came in: on the link of version `on`, before the PR change that made version `before` (null: none
 *  since). Bounds, not the card's version then. */
export interface PassPlace { on: number; before: number | null }
/** passes: null for one the history does not order against the links. listed: the head of the card's file list, null for none
 *  or when no stored write is seen to have set it. */
export interface PrHistory { links: PrLink[]; passes: Map<number, PassPlace | null>; listed: ListedHead | null }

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

/** What a stored card file says, or null for a file that is no card. */
function cardIn(text: string | null): (PrLink & ListedHead) | null {
  if (text === null) return null;
  try {
    const { fm } = parseFrontmatter(text);
    return { version: parseOptionalVersion(fm.version) ?? 0, pr: String(fm.pr ?? '').trim(), sha: String(fm.touches_sha ?? '').trim() };
  } catch { return null; }
}
/** The passes in a stored review file. */
function passesIn(text: string | null): number[] {
  return (text ?? '').split('\n').flatMap((l) => { try { return [Number(JSON.parse(l).pass)]; } catch { return []; } });
}

/** One file as one write left it. `write` tells writes apart; `added`: the file was not there before; text null: removed.
 *  before: a card file as the write found it, null when there was none or it is not known. */
interface Change { write: string; rel: string; added: boolean; before: string | null; text: string | null }

/** The committed changes of a card's PR and file list head and of its review rows, oldest first, and always the commit that
 *  brought the card (its `id:` line), with a PR or without; and the card file at `rev`. Throws when git cannot tell. */
function committed(repo: string, rev: string, card: string, reviews: string): { changes: Change[]; last: string | null } {
  const raw = execFileSync('git', ['-C', repo, 'log', '--reverse', `--max-count=${MAX_CHANGES}`, '--format=commit %H', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '-G^(id|pr|touches_sha):|"pass":', rev, '--', card, reviews],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_MS, killSignal: 'SIGKILL' });
  let write = '';
  const rows: { write: string; rel: string; old: string; blob: string; added: boolean }[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('commit ')) { write = line.slice(7); continue; }
    const m = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\t(.+)$/.exec(line);
    if (m) rows.push({ write, old: m[1], blob: m[2], added: m[3] === 'A', rel: m[4].endsWith(reviews) ? reviews : card });
  }
  const now = `${rev}:${card}`, blobs = readBlobs(repo, [now, ...rows.flatMap((r) => (r.rel === card ? [r.old, r.blob] : [r.blob]))], GIT_MS);
  const text = (spec: string) => blobs.get(spec) ?? null;
  return { changes: rows.map(({ write, rel, added, old, blob }) => ({ write, rel, added, before: text(old), text: text(blob) })), last: text(now) };
}

/** The card's links once this change of its file is in. */
function linksAfter(links: PrLink[], c: Change): PrLink[] {
  if (c.text === null) return [NEVER_LINKED]; // removed: a card made again under this id starts anew
  const now = cardIn(c.text);
  if (!now) return links;
  // A file that first appears at a later version has a past nobody kept, whether or not it holds a PR then.
  const past = !c.added ? links : now.version > 1 ? [] : [NEVER_LINKED];
  return distinctLinks([...past, { version: now.version, pr: now.pr }]);
}

/** The head of the card's file list once this change is in: placed only by a write seen to set it, one version after the file
 *  it found. A commit that holds several writes, or a hand edit, does not say which version did. */
function listedAfter(listed: ListedHead | null, c: Change): ListedHead | null {
  const now = cardIn(c.text), was = cardIn(c.before);
  if (!now?.sha) return null;
  if (was && was.sha === now.sha) return listed;
  return (c.added ? now.version <= 1 : !!was && was.version + 1 === now.version) ? { sha: now.sha, version: now.version } : null;
}

function readHistory(root: string, card: string, reviews: string): PrHistory {
  const { repo, rev, pending } = boardFiles.fileHistory(root, [card, reviews]);
  const { changes: all, last } = committed(repo, rev, card, reviews);
  let stored = last;
  for (const c of pending) {
    const text = c.content.toString('utf8');
    all.push({ write: String(c.seq), rel: c.rel, added: !all.some((x) => x.rel === c.rel), before: c.rel === card ? stored : null, text });
    if (c.rel === card) stored = text;
  }
  // One write of both files does not say which came first.
  const inCardWrite = new Set(all.filter((c) => c.rel === card).map((c) => c.write));
  let links: PrLink[] = [], listed: ListedHead | null = null; // nothing is known before the first version found
  const passes: PrHistory['passes'] = new Map();
  for (const c of all) {
    if (c.rel === card) {
      links = linksAfter(links, c); listed = listedAfter(listed, c);
      const made = cardIn(c.text)?.version;
      if (made !== undefined) for (const place of passes.values()) if (place) place.before ??= made;
      continue;
    }
    const on = inCardWrite.has(c.write) ? undefined : links.at(-1)?.version;
    for (const p of passesIn(c.text)) if (!passes.has(p)) passes.set(p, on === undefined ? null : { on, before: null });
  }
  return { links, passes, listed };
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
    const history = readHistory(root, cardFile('tasks', id, 'md'), cardFile('review-runs', id, 'jsonl'));
    if (known.size >= MAX_CARDS) known.delete(known.keys().next().value!);
    known.set(key, history);
    return history;
  } catch (e) {
    retryAt.set(root, Date.now() + RETRY_MS);
    console.error(`handoff: the PR history of ${id} could not be read (${String((e as Error).message).split('\n')[0]}); its older reviews and checks keep counting`);
    return null;
  }
}
