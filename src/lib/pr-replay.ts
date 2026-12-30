// Follows one card through its stored changes, oldest first, to tell the PRs it linked, the commits each of them was at, whose
// its file list is and between which card versions each record came in. Pure: pr-history.ts reads the changes.
import { cardFile, parseOptionalVersion, sameSha } from './handoff-values.ts';
import { type LatestHead } from './handoff-types.ts';
import { parseFrontmatter } from './load.ts';
import { type CardState, distinctLinks, headNamed, headsLinked, isHead, isPlaced, listOwner, NO_LOG, parsePrLog, type PrHead, type PrLink, type PrLog, UNKNOWN_PR } from './pr-log.ts';
import { bundleKey, type RecordKey } from './pr-records.ts';
import { samePr } from './pr-status.ts';

/** The files of a card that tell of its PRs. */
export interface CardFiles { card: string; reviews: string; evidence: string; log: string }
export const cardFiles = (id: string): CardFiles => ({ card: cardFile('tasks', id, 'md'), reviews: cardFile('review-runs', id, 'jsonl'), evidence: cardFile('evidence', id, 'json'), log: cardFile('pr-links', id, 'json') });
/** One file as one write left it. `write` tells writes apart; `added`: the file was not there before; text null: removed.
 *  was: the card file before it. */
export interface Change { write: string; file: keyof CardFiles; added: boolean; text: string | null; was?: string | null }

/** Where a record came in: while the card linked `pr`, after the change that made version `since`, before the one that made
 *  version `before` (null: none since). Bounds, not the card's version then. next: the first PR linked after it, if any;
 *  named: the last commit its PR was named at after it. */
export interface Place { pr: string; since: number; before: number | null; next: PrLink | null; named?: string }
/** What a card's stored versions tell. */
export interface PrHistory {
  links: PrLink[];
  heads: PrHead[];
  /** null for a record the history does not order against the card. */
  places: Map<RecordKey, Place | null>;
  /** It goes back to the card's creation. */
  whole: boolean;
  /** The head it begins at when it does not, unless named again since: all that is known of that one is that it was named by then. */
  begins: PrHead | null;
  /** Each time it holds that a commit was named, with the PR then, '' for none: `heads` tells the PR it went to since, if known. */
  namings: LatestHead[];
  /** The card as it ends. */
  last: CardState | null;
  /** The PR the card's file list was listed for ('' = none yet: the next one linked; or UNKNOWN_PR), and the card's version
   *  then; null without a file list. */
  listed: { pr: string; version: number } | null;
  /** How many writes recorded checks, by the log it ends at. */
  checked: number;
}

/** The card had no PR before this history's first version of it: known only when that version is the one it was created at. */
const NEVER_LINKED: PrLink = { version: 0, pr: '' };

/** What a card file says of its PR, or null for a file that is no card. */
export function cardIn(text: string | null): CardState | null {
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

/** Do the commits a log holds without a PR provably still wait, or go to the PR the card has now, when only the log can tell? Only
 *  when the card is at the last version the log names or has seen: with a version in between, another PR may have taken them.
 *  A gap says nothing of what was seen to wait since. */
export function waitsAt(version: number, { links, heads, seen }: PrLog): boolean {
  const end = links.at(-1), known = Math.max(end?.version ?? -1, seen ?? -1, ...heads.filter(isPlaced).map((h) => h.version));
  return !!end && !end.pr && (!end.gap || seen === version) && known === version;
}
/** The commits of such a log for a card that has this PR now: without a proof they are no known PR's. */
export const headsAt = (heads: PrHead[], pr: string, waits: boolean): PrHead[] => (!waits ? heads.filter((h) => h.pr) : pr ? headsLinked(heads, pr) : heads);

class CardReplay implements PrHistory {
  links: PrLink[] = []; // nothing is known before the first version found
  heads: PrHead[] = [];
  places: PrHistory['places'] = new Map();
  whole = false;
  begins: PrHistory['begins'] = null;
  namings: PrHistory['namings'] = [];
  last: PrHistory['last'] = null;
  listed: PrHistory['listed'] = null;
  private stored: PrLog = NO_LOG;
  private checkedAgain = false;

  get checked(): number { return this.stored.checked; }

  /** All one write changed: the card and its checks first, as the log and the records are read by them. */
  follow(write: Change[], id: string): void {
    const has = (file: keyof CardFiles) => write.some((c) => c.file === file), alone = !(has('card') && has('evidence')); // one write of both does not say which came first
    for (const c of write) if (c.file === 'card') this.card(c, alone); else if (c.file === 'evidence') this.evidence(c, alone);
    // The board creates a card with a log that names no commit yet: there the history is whole.
    const begins = write.some((c) => c.file === 'card' && c.added) ? this.last : null;
    for (const c of write) if (c.file === 'log') {
      const log = parsePrLog(id, c.text);
      if (begins && (!this.whole || log.heads.length)) this.begin(log, begins); else this.log(log);
    }
    this.place(write);
  }

  private name(head: PrHead): void {
    if (isPlaced(head)) this.namings.push(head);
    if (this.begins && isHead(this.begins, head.pr, head.sha)) this.begins = null;
    this.heads = headNamed(this.heads, head);
    for (const place of this.places.values()) if (place && samePr(place.pr || place.next?.pr, head.pr)) place.named = head.sha;
  }

  /** alone: the write does not leave open whether checks came before or after this. */
  private card(c: Change, alone: boolean): void {
    if (c.text === null) { // a card made again under this id starts anew
      this.links = [NEVER_LINKED]; this.heads = []; this.begins = this.last = this.listed = null; this.whole = true;
      return;
    }
    const now = cardIn(c.text);
    if (!now) return;
    // A file that first appears at a later version has a past nobody kept, whether or not it holds a PR then.
    if (c.added) { this.whole = now.version <= 1; this.links = this.whole ? [NEVER_LINKED] : []; this.heads = []; this.begins = null; }
    this.link(now);
    this.list(now, c, alone);
    this.last = now;
  }

  private link(now: CardState): void {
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
  }

  /** Whose the file list is now, and the commit it names when it is new. */
  private list(now: CardState, c: Change, alone: boolean): void {
    if (!now.sha) { this.listed = null; return; }
    const was = this.last, before = was ?? (c.added ? null : cardIn(c.was ?? null)), kept = before?.sha === now.sha;
    // Left as it was when the PR changed, it is still of the PR it was listed for: it names nothing for the new one.
    const owner = (kept && (was ? this.listed?.pr : before?.pr)) || now.pr, isNew = !was || !kept;
    // One listed before any PR went to this one with its place among the commits, which may be before newer checks.
    if (isNew && samePr(owner, now.pr)) {
      // In a history cut off before this version the head may be older than checks it no longer shows.
      const placed = alone && (c.added || !!was);
      this.name({ pr: now.pr, sha: now.sha, ...(placed ? { source: 'touches_sha', version: now.version } : {}) });
    }
    if (isNew || (!this.listed?.pr && now.pr)) this.listed = { pr: owner, version: now.version };
    if (!was && !this.whole && (c.added || kept)) this.begins = { pr: owner, sha: now.sha };
  }

  private evidence(c: Change, alone: boolean): void {
    const checks = checksIn(c.text), pr = this.links.at(-1)?.pr;
    if (!checks || pr === undefined) return;
    const { sha, version, at } = checks;
    this.name({ pr, sha, ...(alone && version !== null ? { source: 'evidence', version, at } : {}) });
  }

  /** A history cut off before a write that stored the card, its log and its checks at once: no order among the files. The log
   *  is the facts up to the last card version it names or has seen; only what the card file shows beyond it is news. Commits and the file
   *  list the log holds without a PR go to the one the card has now, or still wait, when the card is at that very version; when
   *  versions came between, another PR may have taken them, so they are no known PR's, and nothing later brings them back. */
  private begin(log: PrLog, { pr, version, sha }: CardState): void {
    const waits = waitsAt(version, log), heads = headsAt(log.heads, pr, waits);
    const leftOut = (sha: string) => !waits && log.heads.some((h) => !h.pr && sameSha(h.sha, sha));
    const inLog = (h: PrHead) => heads.some((x) => isHead(x, h.pr, h.sha));
    // A file list and checks for the same unplaced commit cannot establish each other's owner.
    const owner = log.list?.sha === sha ? listOwner(log, sha) || (waits ? pr : UNKNOWN_PR) : leftOut(sha) ? UNKNOWN_PR : pr;
    if (sha) this.listed = { pr: owner, version };
    const isNews = !!sha && samePr(owner, pr) && ((log.list && log.list.sha !== sha) || !inLog({ pr, sha }));
    // Checks the log lacks are in no known order.
    const others = this.heads.filter((h) => !isHead(h, pr, sha) && !inLog(h) && !leftOut(h.sha));
    this.heads = [...others, ...heads, ...(isNews ? [{ pr, sha, source: 'touches_sha' as const, version }] : [])].reduce(headNamed, []);
    this.links = [{ version, pr }];
    this.begins = null; this.whole = false; this.stored = log;
    this.namings = log.heads.filter(isPlaced);
  }

  /** The board's own word that a write named a commit or recorded checks, also where they were the same again and no other
   *  file shows it. A lower count is an older log put back by hand: no news. */
  private log(now: PrLog): void {
    const head = now.heads.at(-1);
    if (now.named > this.stored.named && isPlaced(head)) {
      this.name(head);
      // The board may list the same commit for another PR, which leaves the card file's list as it was.
      if (this.last && head.source === 'touches_sha' && head.sha === this.last.sha) this.listed = { pr: head.pr, version: head.version };
    }
    this.checkedAgain = now.checked > this.stored.checked;
    this.stored = now;
  }

  /** Places the records one write brought, once its card change, if any, is followed: also checks it recorded
   *  again, which are now of the time they were sent last. */
  private place(write: Change[]): void {
    const changes = write.filter((c) => c.file !== 'log'), changed = changes.find((c) => c.file === 'card'), now = this.last;
    // The board creates a card before it has records: one that came with them has a past nobody kept, at any version.
    if (changed?.added && now && changes.length > 1) { this.whole = false; this.links = [{ version: now.version, pr: now.pr }]; }
    const bundles = () => [...this.places.keys()].filter((key) => typeof key === 'string');
    if (this.checkedAgain) for (const key of bundles()) this.places.set(key, this.placeOf(null, changed));
    this.checkedAgain = false;
    for (const c of changes) if (c.file === 'reviews' || c.file === 'evidence') {
      const records = recordsIn(c.file, c.text);
      if (c.file === 'evidence') for (const key of bundles()) if (key !== records[0]?.key) this.places.delete(key); // replaced
      for (const { key, version } of records) if (!this.places.has(key)) this.places.set(key, this.placeOf(version, changed)); // one edited since stays
    }
  }

  /** The place of a record that names this version, stored with this change of the card, if any. A write of both is one card
   *  version on the old link or on the new: the version a record names tells which, unless the card kept its own. */
  private placeOf(version: number | null, changed: Change | undefined): Place | null {
    const now = this.last;
    if (!now || !this.links.length) return null;
    const after: Place = { pr: now.pr, since: now.version, before: null, next: null };
    if (!changed) return after;
    const was = cardIn(changed.was ?? null);
    if (!was || now.version - was.version > 1 || now.version < was.version) return null; // more than one change of the card
    if (samePr(was.pr, now.pr)) return after;
    if (version === null || was.version === now.version) return null;
    if (version === now.version) return after;
    return version === was.version ? { pr: was.pr, since: was.version, before: now.version, next: now.pr ? { version: now.version, pr: now.pr } : null } : null;
  }
}

/** What these changes of card `id` tell, in the order they were stored; those of one write stand together. */
export function replay(id: string, changes: Change[]): PrHistory {
  const past = new CardReplay();
  for (let i = 0, end = 0; i < changes.length; i = end) {
    while (end < changes.length && changes[end].write === changes[i].write) end++;
    past.follow(changes.slice(i, end), id);
  }
  return past;
}
