// The stored outcomes of one board by card and by job, kept in memory, so that a lookup touches only the files it is about. It holds
// what it was told of: whoever has it says which files changed (outcome-history.ts). A file that cannot be read as an outcome is kept
// as that error, and stops every lookup until it is whole again or gone: all but one to show a card that the error's `owner` is not.

/** `read` gives a file's facts, or throws why it is damaged; `list` names every file there is. */
export interface OutcomeFiles<T> { list(): string[]; read(file: string): T }

/** The card a damaged file is surely of, undefined when nobody can say. */
export const ownerOf = (why: unknown): unknown => (why instanceof Error && 'owner' in why ? why.owner : undefined);

export class OutcomeIndex<T extends { id: string; job: string }> {
  readonly #from: OutcomeFiles<T>;
  readonly #facts = new Map<string, T>();
  readonly #cards = new Map<string, Set<string>>();
  readonly #jobs = new Map<string, Set<string>>();
  readonly #damaged = new Map<string, unknown>();
  /** `known`: the facts of every file, for one who just read them all. */
  constructor(from: OutcomeFiles<T>, known?: Iterable<[file: string, facts: T]>) {
    this.#from = from;
    if (known) for (const [file, facts] of known) this.#add(file, facts);
    else for (const file of from.list()) this.#take(file, () => true);
  }
  /** Reads these files again: they were written, deleted, or cannot be told. */
  refresh(files: Iterable<string>): void {
    const isThere = this.#listing();
    for (const file of files) { this.#drop(file); this.#take(file, isThere); }
  }
  /** Throws why a file is damaged, after another look at it: a repair counts at once, told or not. `id`: for a lookup of this card alone.
   *  Only damage that is surely this card's is thrown then, the rest is answered: another card's, and what nobody knows the card of. */
  check(id?: string): unknown[] {
    const isThere = this.#listing(), others: unknown[] = [];
    for (const file of [...this.#damaged.keys()]) {
      this.#drop(file); this.#take(file, isThere);
      if (!this.#damaged.has(file)) continue;
      const why = this.#damaged.get(file);
      if (!id || ownerOf(why) === id) throw why;
      others.push(why);
    }
    return others;
  }
  /** The whole files it knows of that are not among `names`. */
  goneFrom(names: ReadonlySet<string>): string[] { return [...this.#facts.keys()].filter((f) => !names.has(f)); }
  /** The facts of every file, null while one is damaged. */
  whole(): ReadonlyMap<string, T> | null { return this.#damaged.size ? null : this.#facts; }
  /** The files of a card, or that have a job, by name (the order of a folder's listing), with their facts. */
  card(id: string): [file: string, facts: T][] { return this.#sorted(this.#cards.get(id)); }
  job(job: string): [file: string, facts: T][] { return this.#sorted(this.#jobs.get(job)); }

  #sorted(files: Set<string> | undefined): [string, T][] { return [...(files ?? [])].sort().map((f) => [f, this.#facts.get(f)!]); }
  /** Is a file that cannot be read still there (damaged), or gone? Told by its name in the folder, as a link that leads nowhere has one
   *  too. The folder is listed at most once for all the files of one look. */
  #listing(): (file: string) => boolean {
    let names: Set<string> | null = null;
    return (file) => { try { return (names ??= new Set(this.#from.list())).has(file); } catch { return true; } }; // nobody can say: not gone then
  }
  #take(file: string, isThere: (file: string) => boolean): void {
    let facts: T;
    try { facts = this.#from.read(file); } catch (e) { if (isThere(file)) this.#damaged.set(file, e); return; }
    this.#add(file, facts);
  }
  #add(file: string, facts: T): void {
    this.#facts.set(file, facts);
    for (const [by, key] of [[this.#cards, facts.id], [this.#jobs, facts.job]] as const) by.set(key, (by.get(key) ?? new Set()).add(file));
  }
  #drop(file: string): void {
    this.#damaged.delete(file);
    const facts = this.#facts.get(file);
    if (!facts) return;
    this.#facts.delete(file);
    for (const [by, key] of [[this.#cards, facts.id], [this.#jobs, facts.job]] as const) { const files = by.get(key)!; files.delete(file); if (!files.size) by.delete(key); }
  }
}
