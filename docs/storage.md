# Board storage

The board keeps its cards, specs, goals, activity and the rest as files under `data/` in the board's data repo
(`~/.dasks/data` by default). `data/decisions/` (the signed decision ledger) is not part of this: it stays a plain file
on disk.

## Outside edits (git store)

The server watches `data/` and reloads what changed, so a hand edit or another process's commit shows within a second
or two. macOS can drop file events on a busy machine, so every 2 seconds the server also stats the files under `data/`
(no reads; not `decisions/`, temp or dot files) and reloads each file that changed or went away since it last looked.
An event for a file whose stamp (mtime, size, inode) did not change, such as a mode change, reloads nothing; an event
that names a folder sweeps that folder's files instead of reloading the whole board. The sweep goes in steps of 1,000 files
with other requests in between, and rests nine times as long as it took: every 2 seconds up to some 50,000 files, every 5
or so at 100,000. Past 300,000 files it turns itself off and says so in the log; the watcher and the 10-minute full reload
still run. The SQLite store has neither: its cards are not files under `data/`.

The stored outcomes of runs (`data/outcomes/`) are kept in memory by card and by job (`src/lib/outcome-index.ts`), so
showing a card reads its own outcomes and looks at no other file. The server learns of an outside edit to one as above;
for these files the sweep also compares the change time (ctime), so an edit that puts the old mtime back is found too.
All of them are looked at again on the 10-minute reload. A write that depends on them (a claim at the retry cap, a new
outcome) does not rely on any of that: it looks at every file first, and reads those that changed. The SQLite store tells
that somebody wrote to it, so there both use the index, and what was written is read again ("Writes by other programs").

A damaged outcome stops every decision (a claim, a new outcome, a retry count) on the card it is of with a 503 that names
the file, until it is repaired or gone: what it held may count. Its card is known when the text is still JSON, and the job,
run and attempt in it are the ones its file is named after, and the answer stored in it is of no other card: then the card
it names is as sure as that of a whole one, and decisions on other cards go on. Only an outcome for the same job is
refused, whichever card sends it. When the text is cut off, empty, holds Git's conflict marks, or names another file,
nobody can say whose it is: decisions on every card stop.

Cards are shown all the same, with the outcomes that can be read. A card that the damaged one is of, or may be of, then
has `outcomes_incomplete: true` in `GET /api/tasks/<id>`, the panel says so above its activity, and stderr names the file.

What a restart costs: the server listens first and then goes through the outcomes a few milliseconds at a time. Only a
request that needs them (one card, a write to a card) waits for that; every other one is answered meanwhile. The few
fields it needs of each outcome (card, job, time, state, cause; no note and no answer) are kept in
`run/outcome-facts.json`, for your user only, and used again when the outcomes are provably the same:

| | First start, or the file is gone | Every later start |
|---|---|---|
| git store | reads and checks every outcome | reads those whose stamp (size, inode, mtime, ctime) changed. The stamps are those of the sweep that each start makes of `data/` anyway, so no outcome is looked at twice |
| SQLite store | reads and checks every row | reads none when no program wrote anything to the store since the last stop; after a kill, the rows that the write-ahead log leads to; else every row: it compares each one's SHA-256 and checks those that changed |

In git mode a start still asks the disk once for the stamp of every file under `data/`, before it listens: a hand edit
leaves no other trace that can be trusted (a folder's mtime does not move with an edit in place, and an uncommitted edit
is in no commit). Whatever changes after that sweep is told by the watcher, or by the next sweep 2 seconds later. An
outcome that is a link, or a folder of more files than a sweep takes, is looked at on its own.

In SQLite mode the evidence is the store's files, not anything inside the db: SQL cannot tell of every write (a BLOB
written in place fires no trigger). When the server stops it empties the write-ahead log into the db and keeps the size,
inode, mtime and ctime of both with the facts. Each write, of any kind and by any program, moves a ctime, which no program
can set; a restored copy has a new one. Opening the store to read it changes neither. So these starts read every row:
the first one; one after any other program wrote to the store while the server was stopped, an export included (the last
program to close the store empties the log); one after a kill when the log was moved into the db since the facts were kept,
as SQLite does every 1,000 pages; one while a stored outcome is damaged; and every start of a store with more than 300,000
outcomes, or right after a write on a disk without a ctime finer than a second.

The kept file is derived: delete it whenever you like. When it is damaged, of another board or of a kit with other rules,
or cannot be written, the server says so on stderr where it is a fault, and reads everything. A disk that gets another
device number after a reboot costs one full read in git mode.

### Writes by other programs (SQLite store)

An export, an older kit, the `sqlite3` tool or a script can write to the store while the board serves it, a BLOB in place
included. SQLite says only that somebody did. What was written is on the pages that each commit leaves in the write-ahead
log (`board.db-wal`), whoever writes and however, so nothing has to cooperate and no store has to be changed for it. The
server reads the log from where it last stood (`src/lib/board-log.ts`), checks its checksums, and reads again the outcomes
whose rows are on the changed pages: a handful, their neighbours on a page included. An export changes none of those pages.
Names that are gone are found in the index of names, without the rows.

It reads every row instead whenever the log does not prove that this is all:

- a changed page that no changed row or free list leads to, such as a long row changed in the middle, where nothing says
  which row it is;
- the log was started over (SQLite does that when all of it is in the db, after some 1,000 pages) and something was
  written before that which the server had not looked at yet, or it was started over twice, or emptied;
- `VACUUM` or another change of the schema, a db with `auto_vacuum`, reserved bytes or another text encoding than UTF-8;
- the store's tables are not exactly as the import made them (rebuilt `WITHOUT ROWID`, with another column order or one
  more column), or the db has a trigger, which can write more than a commit says: then every row is read after each write,
  the board's own too;
- another program held the write lock for more than a quarter of a second at the time of the look;
- more than 64 MB of log were written since the last look: the log is followed to its end, without its pages in memory.

A write of the board (a claim, an outcome, any change of a card, spec or list) takes SQLite's write lock before it reads
anything and keeps it until it is stored, so what it was decided on is still so. It waits up to 2 seconds for another
program's open transaction and then counts what that one stored: a claim over the retry cap or a job of another card is
refused (409), and neither write is lost. The server answers nobody while it waits, so after 2 seconds the answer is a 503
with nothing read or written and `Retry-After: 2`, which agents and the runner take as "try again". Keep a script's
transactions short. Import, export and the other `bin/` programs, and the migration at a server's start, wait up to 15 seconds.
Another program in turn waits for the board's write; give it a busy timeout. Pages and other reads wait for nobody.

In both stores a write that adds to a file (a card's activity, an archive) stops when that file is there but cannot be read
(`EIO`, say): 503 with its name, nothing written. A page or a read that is about that file says so too; a list of cards
goes on without what the file told. A folder of cards or goals that cannot be listed is no empty folder: a write that looks
there stops with the same 503, a reload keeps the board as it was, and a server does not start on it.

A program that changes the bytes of `board.db` without SQLite while the board runs is not seen, as before. When another file
is put in the place of `board.db`, the running board goes on with the one it opened, and keeps nothing for the next start,
which then reads every row. Stop the board to restore a store.

## The SQLite store (optional)

Every write in git mode takes a lock folder, writes a journal, runs `git add` and `git commit`. On a large board that
is most of a write's time. The SQLite store keeps the same files as rows of one SQLite file instead: a row holds the
file's exact bytes, and a write is one transaction (WAL, `synchronous = FULL`) holding the 409 expect check, the new
rows and one change row with the commit message and the bytes it wrote. It uses `node:sqlite`, built into Node; no
npm dependency.

`config.json`:

```json
{ "store": { "mode": "sqlite", "sqlite_path": "~/.dasks/store/board.db" } }
```

- `store.mode`: `git` (the default; unchanged) or `sqlite`.
- `store.sqlite_path`: the SQLite file, `~` expanded; `""` (the default) = `<Dasks home>/store/board.db`. Its folder
  also holds the store's export repo (`export.git/`), so give each store its own folder.

### Switching on

1. Stop the board.
2. `node bin/board-store.ts import --root ~/.dasks/data`, then `compare` (`differing files: 0`).
3. Set `store.mode` to `sqlite` in `config.json` and start the board.

### Rollback to git

1. Stop the board, then `node bin/board-store.ts export --root ~/.dasks/data` and `compare --export` (0).
2. Set `store.mode` to `git` (or remove `store`).
3. In the data repo: `git fetch <folder of the db>/export.git <branch>` and `git merge --no-edit FETCH_HEAD`. The export
   commits touch only `data/`, so the merge is clean.
4. `node bin/board-store.ts compare --root ~/.dasks/data`: 0 differing files. Start the board.

### What changes in sqlite mode

The server:

- opens the store at start without creating it, and exits 2 (printing why and the import command) when the file is
  missing, is not a board store, holds no files, has no recorded import, was imported from another data repo, the data
  repo is on another branch or its HEAD does not descend from the imported commit, or the export repo is missing or
  not this store's;
- answers every board read from the store with node:fs semantics (`ENOENT`, `ENOTDIR`, `EISDIR`; a stat's `ino` is the
  change that last wrote the file, a folder's mtime its newest file's);
- writes every `commitFiles` into the store (`sqlite:<seq>`); `withRepoLock` runs its function under the
  store's write lock (above), with no lock folder;
- builds the spec index from the store (its head is `sqlite:<seq>`, so the index rebuilds after every write);
- skips the `data/` file watcher and its 2-second sweep, the start-up git recovery and the write journal (nothing edits
  the store by hand; the 10-minute full reload stays);
- reads git history (the digest, the decisions witness history, the PR links of an old card) from the store's export repo; the witness check also
  counts the store's current witness, which may not be exported yet;
- before a schema migration, keeps a checked copy of the db (`.git/dasks-backups/<time>-schema-<n>.db`, below)
  instead of a git bundle;
- backs up by exporting first and pushing the export branch (below).

`dasks check`, `dasks-digest` and `bin/verify-decisions.ts` open the configured store the same way (a store that
cannot be used is exit 2, never a pass).

The data repo itself is never written in sqlite mode: its `data/` stays as it was at the import.

### Copies before a risky step

Two steps take a checked copy of the db first:

- a schema migration at server start: `.git/dasks-backups/<time>-schema-<n>.db` in the data repo;
- a runner update of the kit (docs/runner.md "Staying current") on a Mac whose `config.json` sets `store.mode` to
  `sqlite` and has the db on its disk: `<folder of the db>/backups/<time>-pre-update.db`, taken right before the kit
  moves.

The copy is SQLite's own consistent snapshot of the live db (`VACUUM INTO`, an online copy: the server keeps writing,
the copy holds one transaction's state), switched to `journal_mode = DELETE` so it is one file with no `-wal` or `-shm`
beside it. Then `PRAGMA integrity_check` runs on the copy, and only an answer of exactly `ok` keeps it. Any other answer,
or any error, removes the copy and stops the step with nothing changed: the migration does not run (`/api/health` is
not ready and names the reason), the update holds and the runner says why. Each kind keeps its 5 newest copies; older
ones, and any `-wal`, `-shm` or temp file left beside a copy, are removed after a new copy is kept. `restore --from`
(below) takes either kind.

### Commands

Each takes `--root R` (the data repo) and the db from `--db F`, else R's `store.sqlite_path`. Only `import` creates
the db file; every other command refuses a store that cannot stand for R (as the server does) and exits 2.

| Command | What it does |
|---|---|
| `node bin/board-store.ts import --root R` | Clone R bare into `<folder of the db>/export.git` (its branch at R's HEAD, marked with the store's id), then fill the empty store with the bytes HEAD holds for R's tracked `data/` files (not `data/decisions/`; git's bytes, so working-tree line-ending filters change nothing) in one transaction with the import's record (R's real path, branch and HEAD). Runs under an import lock. Refuses a store that has files, another import of the same db, an `export.git` already in the folder (never removed), a link or submodule on a board path, and uncommitted or untracked files under `data/`. |
| `node bin/board-store.ts compare --root R [--export]` | The store against R's `data/` files on disk, hashed through the repo's filters as git would store them, or with `--export` the export branch's tree (blob ids, nothing checked out): counts, files only in one side, files whose bytes differ. Exit 1 on any difference. |
| `node bin/board-store.ts export --root R` | Replay pending changes, oldest first, as commits on the export branch (below). Stops at the first failure; that change and the rest stay pending. A ref lock older than 10 s left in the export repo by a killed git is removed first (only this store writes that repo, under its export lock). |
| `node bin/board-store.ts restore --root R --from COPY [--discard-pending]` | With the board stopped: put a db copy (such as the one a schema migration keeps) back as the store, and the export branch back at the commit that copy last exported, so the export resumes. Refuses while the current db holds unexported changes (it says how many) unless `--discard-pending`. The branch moves first, then the current db is kept as `<db>.before-restore-<time>`; a failure at either step leaves the db and the branch as they were. The old branch tip is kept as `refs/board-store/before-restore-<time>`; what was exported after the copy was made leaves the branch, as it left the db (the backup push then refuses until a person decides: it is never forced). Refuses a copy of another store, or one whose last export is not on the branch. |
| `node bin/board-store.ts status --root R` | Mode, db, files, head, pending changes and the export repo. |

### The export

Git sees a sqlite-mode write only after an export. The export writes only the store's export repo
(`<folder of the db>/export.git`, a bare clone the import made: no working tree, no shared index), on its export
branch (the data repo's branch at the import). Under the export lock (one export per store, a dead holder's lock is
taken over):

1. The board check runs on the store itself; any error exports nothing and every change stays pending.
2. The branch must be at the commit the store made last. One commit past it is accepted only when it is exactly the
   commit this store writes for its next pending change (same parent, message, trailer, paths and bytes): an export
   that stopped after moving the branch and before it recorded that. Anything else (a hand commit, another copy of the
   store) refuses, nothing marked.
3. One commit per change, through a private index (`GIT_INDEX_FILE`): `hash-object`, `update-index`, `write-tree`,
   `commit-tree -p <tip>` with the change's message plus `Board-Change: <store id>:<seq>` and the change's time as
   author and committer date, then `update-ref <branch> <new> <tip>` (a compare-and-swap: a branch moved meanwhile
   refuses). The change is marked exported and its kept bytes dropped in one transaction.

With `backup.remote` set, each backup tick runs the export in a child process and then pushes the export branch to the
backup branch, fast-forward only, with the same path checks as in git mode. A failed export is a failed push. The
first push after switching on is a fast-forward of what git mode pushed, since the export branch starts at the data
repo's HEAD.

What lags until the next export: the digest and the witness history (the export repo's), and the backup. Commits made
to the data repo after the import (for example `config.json` changes) are not on the export branch.

### Limits

- One server process writes the store. `dasks-digest` writes through it from its own process (SQLite serializes the
  transactions, and a digest run whose `.last-run` or digest file moved since it read them gives up); nothing else
  should.
- The decisions witness in sqlite mode catches a deleted or cut ledger through the store's witness and the exported
  history. A ledger restored together with an older copy of the db is caught only once the newer witness was exported.
- Losing the db loses the writes since the last export. The export repo (and the backup branch) hold everything up to
  it: merge it into the data repo as in the rollback and import into a new db folder.

### Recovering a lost or 0-byte `board.db` from `export.git`

If `board.db` is lost or truncated to 0 bytes while `<store dir>/export.git` still exists, `init.ts` and `board-store import` refuse to overwrite existing history with stale working-tree files. To recover safely (with the board stopped):

1. **Prefer an automatic snapshot if available** in `<store dir>/backups/`:
   ```bash
   node bin/board-store.ts restore --root ~/.dasks-team/data --from ~/.dasks-team/store/backups/<latest>.db
   ```
2. **Otherwise recover from `export.git`:**
   ```bash
   git -C ~/.dasks-team/data fetch ~/.dasks-team/store/export.git main
   git -C ~/.dasks-team/data merge --ff-only FETCH_HEAD
   mv ~/.dasks-team/store ~/.dasks-team/store.broken-$(date +%Y%m%d%H%M%S)
   DASKS_HOME=~/.dasks-team node bin/board-store.ts import --root ~/.dasks-team/data
   ```

## For contributors: one door for board reads

Every read, list and stat of a board file in `src/` and `bin/` goes through `src/lib/board-files.ts`. Its calls mirror
node:fs (`readFileSync`, `readdirSync`, `existsSync`, `statSync`): same arguments, same return values, same errors
(`ENOENT`, `ENOTDIR`), so callers catch what they caught before. Writes go through `commitFiles` inside
`withRepoLock` (`src/lib/write.ts`), as before.

`test/board-files-seam.test.ts` keeps it that way. It reads every `src/` and `bin/` file that names a data path
(`'data'`, `"data/…"`, `` `data/…` ``; `data/decisions/` does not count). Each line there that calls a node:fs file
function must either use board-files or end with `// not-board: <why>`: it touches something else, such as `run/`,
`config.json`, a log, `.git`, the ledger, or the git store's own write and recovery steps in `write.ts`.

With the default store (git) board-files is plain node:fs.
