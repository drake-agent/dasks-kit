// The cards as the read routes serve them, built once per read key, and what else is kept per board version: when a card was
// done, which cards stall. It starts nothing and reads no file itself: the board (src/routes/runtime.ts) passes its inputs in.
import { createHash } from 'node:crypto';
import type { Task } from '../lib/schema.ts';

/** What a served card is made of. Everything here but the clock and the two switches moves `version` when it changes. */
export interface ServedInputs<Card> {
  /** Fixed for the life of the process: its boot id and the store mode. */
  boot: string; store: string;
  version(): number;
  tasks(): readonly Task[];
  /** The hands-off switch (a quiet review card asks nothing) and a failed spec index (a replaced card asks again): both
   *  change without a board write. */
  handsOff(): boolean; specFailed(): boolean;
  /** Minutes the card's stage is held too long at `now`, or null. */
  stall(t: Task, now: Date): number | null;
  /** The card as served now. */
  serve(t: Task): Card;
  /** When the card last moved to done, or null. */
  lastDone(id: string): number | null;
  now?(): Date;
}

export function servedCardCache<Card>(from: ServedInputs<Card>) {
  const now = from.now ?? (() => new Date());
  const inputs = () => `${from.handsOff() ? 'h' : '-'}${from.specFailed() ? 'f' : '-'}`;
  let seenInputs = '';
  let built: { key: string; cards: Map<Task, Card> } | null = null;
  let doneAt: { version: number; at: Map<string, number | null> } | null = null;
  let stalls = { at: '', key: '' };

  /** Which cards stall now, and their minutes, as a short hash ('' while none does): a stall shows without a write. Worked
   *  out at most once per board version and second. */
  function stallKey(): string {
    const time = now(), at = `${from.version()}|${Math.floor(time.getTime() / 1000)}|${from.tasks().length}`;
    if (stalls.at !== at) {
      const tag = from.tasks().flatMap((t) => { const m = from.stall(t, time); return m === null ? [] : [`${t.id}:${m}`]; }).join(',');
      stalls = { at, key: tag ? createHash('sha1').update(tag).digest('hex').slice(0, 12) : '' };
    }
    return stalls.key;
  }
  /** The key of everything built from served cards: the version, the switches (checked again, not only through the version),
   *  the store mode and the stalls. */
  const readKey = () => `${from.boot}-${from.version()}|${inputs()}|${from.store}|${stallKey()}`;

  return {
    stallKey, readKey,
    /** Top of every request: calls `changed` when a switch moved since the last call (not on the first). */
    noteInputs(changed: () => void): void {
      const k = inputs();
      if (k === seenInputs) return;
      if (seenInputs) changed();
      seenInputs = k;
    },
    /** Every card as served, built once per read key. Callers only read the cards; one that adds a field copies first. */
    all(): Map<Task, Card> {
      const key = readKey();
      if (built?.key === key) return built.cards;
      const cards = new Map(from.tasks().map((t) => [t, from.serve(t)]));
      if (readKey() === key) built = { key, cards }; // kept only when no input moved while it was built
      return cards;
    },
    /** The build of all(), only while it is current: never makes one. */
    warm: (): Map<Task, Card> | null => (built?.key === readKey() ? built.cards : null),
    /** lastDone, read once per board version (an activity row is only ever written with a board write). */
    lastDone(id: string): number | null {
      const version = from.version();
      if (doneAt?.version !== version) doneAt = { version, at: new Map() };
      const known = doneAt.at.get(id);
      if (known !== undefined) return known;
      const at = from.lastDone(id);
      doneAt.at.set(id, at);
      return at;
    },
  };
}
