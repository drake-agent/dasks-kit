// A card's own stored versions, read for what the board's PR log (pr-log.ts) does not hold: cards and records older than the
// log, and changes made to the card file outside the board. pr-replay.ts tells what they say. The log is read as one of the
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
import { type CardState } from './pr-log.ts';
import { type RecordKey } from './pr-records.ts';
import { cardFiles, type CardFiles, type Change, type PrHistory, replay } from './pr-replay.ts';
import { samePr } from './pr-status.ts';
import { headSha } from './spec-facts.ts';

const GIT_MS = 2000;
const RETRY_MS = 60_000;
/** The newest changes of one card that are read. */
const MAX_CHANGES = 500;
const MAX_CARDS = 2000;

/** The committed changes of a card's PR and file list head, of its review rows and of its evidence, oldest first, and always
 *  the commit that brought the card (its `id:` line), with a PR or without. tip: the card file at `rev`, when asked for.
 *  Throws when git cannot tell. */
function committed(repo: string, rev: string, files: CardFiles, fileOf: (rel: string) => keyof CardFiles, wantTip: boolean): { changes: Change[]; tip: string | null } {
  const raw = execFileSync('git', ['-C', repo, 'log', '--reverse', `--max-count=${MAX_CHANGES}`, '--format=commit %H', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '-G^(id|pr|touches_sha):|"(pass|recorded_at|card_version|ci_sha|card_pr|named|checked|heads)":', rev, '--', ...Object.values(files)],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_MS, killSignal: 'SIGKILL' });
  let write = '';
  const rows: { write: string; file: keyof CardFiles; old: string; blob: string; added: boolean }[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('commit ')) { write = line.slice(7); continue; }
    const m = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\t(.+)$/.exec(line);
    if (m) rows.push({ write, old: m[1], blob: m[2], added: m[3] === 'A', file: fileOf(m[4]) });
  }
  const tip = `${rev}:${files.card}`;
  const blobs = readBlobs(repo, [...rows.flatMap((r) => (r.file === 'card' && !r.added ? [r.old, r.blob] : [r.blob])), ...(wantTip ? [tip] : [])], GIT_MS);
  return { changes: rows.map(({ write, file, added, old, blob }) => ({ write, file, added, text: blobs.get(blob) ?? null, was: blobs.get(old) ?? null })), tip: blobs.get(tip) ?? null };
}

/** Every stored change of the card: those in git, then those the SQLite store has not exported yet. */
function storedChanges(root: string, files: CardFiles): Change[] {
  const { repo, rev, pending } = boardFiles.fileHistory(root, Object.values(files));
  const fileOf = (rel: string): keyof CardFiles => (['reviews', 'evidence', 'log'] as const).find((k) => rel.endsWith(files[k])) ?? 'card';
  const { changes, tip } = committed(repo, rev, files, fileOf, pending.some((c) => fileOf(c.rel) === 'card'));
  let was = tip;
  for (const c of pending) {
    const file = fileOf(c.rel), text = c.content.toString('utf8');
    changes.push({ write: String(c.seq), file, added: !changes.some((x) => x.file === file), text, was });
    if (file === 'card') was = text;
  }
  return changes;
}

/** One answer, and `asked`, the card and the board's head it was read for. */
interface Known { past: PrHistory; asked: string }
const known = new Map<string, Known>();
/** Board -> when its history may be asked again after a failed read. */
const retryAt = new Map<string, number>();
/** Did the board's history fail to be read just now? What a card's log says without it may be a guess. */
export const historyUnread = (root: string) => Date.now() < (retryAt.get(root) ?? 0);

/** What the caller needs the answer to hold. record: this one; checked: the checks recorded that often. latest: every change up
 *  to the board's last commit; else one that ends at the card's PR and file list will do. */
interface Need { record?: RecordKey; checked?: number; latest?: boolean }
function answers(past: PrHistory, card: CardState, { record, checked, latest }: Need): boolean {
  const endsAtCard = samePr(past.last?.pr, card.pr) && (!card.sha || past.last?.sha === card.sha);
  return !latest && endsAtCard && (record === undefined || past.places.has(record)) && (checked === undefined || past.checked === checked);
}

/** The PR history of a card that now reads `card`, or null when it cannot be read (now). A change not committed yet is in no
 *  history: that is asked again once per commit, not on every read. */
export function prHistory(root: string, id: string, card: CardState, need: Need = {}): PrHistory | null {
  const key = `${path.resolve(root)}\n${id}`, hit = known.get(key);
  if (hit && answers(hit.past, card, need)) return hit.past;
  const asked = [card.version, card.pr, card.sha, headSha(root)].join('\n');
  if (hit?.asked === asked) return hit.past;
  if (historyUnread(root)) return null;
  try {
    const past = replay(id, storedChanges(root, cardFiles(id)));
    if (known.size >= MAX_CARDS) known.delete(known.keys().next().value!);
    known.set(key, { past, asked });
    return past;
  } catch (e) {
    retryAt.set(root, Date.now() + RETRY_MS);
    console.error(`handoff: the PR history of ${id} could not be read (${String((e as Error).message).split('\n')[0]}); its older reviews and checks keep counting`);
    return null;
  }
}
