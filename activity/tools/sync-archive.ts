#!/usr/bin/env bun
/**
 * Pulls the puzzle archive out of the Google Sheet and into `archive_puzzles`.
 *
 *     bun run sync-archive [--dry-run] [--publish] [--db <path>] [--from <dir>] [--by <name>]
 *
 * The sheet is published, so both tabs come back as CSV from `gviz` with no
 * credentials and nothing to configure. `--from` reads the same two files off
 * disk instead, which is how this is tested and how it is run from a box with
 * no outbound network.
 *
 * **Nothing this writes is playable.** Rows land with `published_at` NULL, and
 * an officer publishes them separately. That is deliberate: the archive's
 * review gate used to be git — a puzzle arrived as a diff in a tracked file
 * that somebody approved — and this would otherwise be a script that silently
 * changes what the club plays tomorrow. Run it as often as you like.
 *
 * **`--publish` is the exception, and it is the bot's.** Discord's
 * `/archive sync` passes it, so every row this run leaves waiting is published
 * once the sync has committed. There is no review step on that path: anyone may
 * run the command, so what the sheet holds is what players get, and edit access
 * to the sheet is the gate. The bot allows it at most once every 10 minutes
 * (`client/sync_window.py`), which limits how often it runs and reviews
 * nothing. Run from a terminal without it, this stays exactly as safe as it
 * always was.
 *
 * Every puzzle is decoded and replayed through the real engine by
 * `decode-archive.ts`, the same module `build-puzzles.ts` uses, so a puzzle
 * that reaches the table has a target somebody can actually be scored against.
 * One that will not replay is reported and skipped.
 *
 * **A sheet that would break the game is refused whole.** Both tabs are read by
 * column position, so a renamed tab or an inserted column still builds every
 * puzzle, each unrated and by "unknown" — and a pool with no easy puzzle is one
 * the server will not deal from. So the headings are checked before anything is
 * built, and the pool the sync would leave is checked before it commits. Either
 * refusal writes nothing, says what to put right in one sentence, and exits
 * {@link EXIT_REFUSED}.
 *
 * **On holding the write lock.** Decoding and replaying the whole sheet takes
 * the better part of a second, and doing it inside the transaction held the WAL
 * write lock for all of it. The server waits for another writer's lock, but only
 * for `STORE_BUSY_TIMEOUT_MS` (five seconds, `server/db.ts`) — and it used
 * to wait not at all — so a lock held through a slow replay can still cost a
 * player's finished solve. So the work is split: every puzzle is built first,
 * with no transaction open, and the transaction wraps only the writes. This
 * connection also sets its own `busy_timeout`, so if the server is mid-write the
 * sync waits for it rather than dying.
 *
 * It creates its one table from {@link ARCHIVE_SCHEMA} rather than constructing
 * a `Store`, for the reason `review-link.ts` gives: a Store construction runs
 * the whole schema plus the `addSlotsToRuns` rebuild, and a one-off command
 * that can take the server's database down is not a one-off command.
 */

import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  archiveEntry,
  pendingArchive,
  publishArchive,
  readPublishedArchive,
  upsertArchive,
  type SyncOutcome,
} from "../server/archive-rows";
import type { ClearRequirement, Puzzle } from "../shared/puzzle";
import { migrateArchive } from "../server/db";
import { emptyTiers, withPublished } from "../server/puzzles";
import { archiveMetaOf, CODES_SHEET, META_SHEET, buildPuzzle, indexById } from "./decode-archive";
import { readSheetTab, requireColumns, SheetProblem, TAB_OF } from "./sheet";

/**
 * How long to wait for another writer before giving up. Generous: the only
 * other writer is the activity server, whose writes are single statements, and
 * waiting a few seconds is always better than a half-applied sync.
 *
 * Overridable so the test can hold a lock for less than ten seconds.
 */
const BUSY_TIMEOUT_MS = Number(process.env.SYNC_BUSY_TIMEOUT_MS ?? 10_000);
import { parseCsv } from "./csv";

/**
 * The sheet was refused and nothing was written. Apart from 1, which is the
 * database's fault or a crash, so the bot can send its reader to the sheet
 * rather than to a terminal (`EXIT_REFUSED` in `client/archive_commands.py`).
 */
const EXIT_REFUSED = 3;

/** The club's file, which the server lays the published rows over. */
const CLUB_FILE = resolve(import.meta.dir, "../data/puzzles.json");

interface Options {
  dryRun: boolean;
  db: string;
  from: string | null;
  /** Who to record against a content change. An attribution, not an identity. */
  by: string;
  /** Publish every waiting row once the sync has committed. Ignored on a dry run. */
  publish: boolean;
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = {
    dryRun: false,
    db: process.env.DATABASE_PATH
      ? resolve(process.env.DATABASE_PATH)
      : resolve(import.meta.dir, "../data/daily.sqlite"),
    from: null,
    by: "sync-archive",
    publish: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (flag === "--publish") {
      options.publish = true;
      continue;
    }
    const value = argv[i + 1];
    if (!value) throw new Error(`Missing value for ${flag}`);
    if (flag === "--db") options.db = resolve(value);
    else if (flag === "--from") options.from = resolve(value);
    else if (flag === "--by") options.by = value;
    else throw new Error(`Unknown flag ${flag}`);
    i += 1;
  }
  return options;
}


interface Report {
  added: number[];
  amended: { id: number; fields: readonly string[] }[];
  /**
   * Content changed under an id that was already published. Applied, because a
   * creator may edit their own puzzle — and reported, because it is the moment
   * a finished score stopped describing the puzzle it was set on.
   */
  edited: {
    id: number;
    title: string;
    fields: readonly string[];
    from: string;
    to: string;
    replacedClears: readonly ClearRequirement[] | null;
    nowRequires: readonly ClearRequirement[];
    runsBefore: number | null;
    solutionsVoided: number | null;
  }[];
  unchanged: number;
  /** Puzzles whose answer would not decode or replay. A puzzle problem. */
  failed: { id: number; reason: string }[];
  /**
   * Rows that built fine and could not be written. Kept apart from `failed`
   * because they are not the same thing at all: a locked database reported as
   * "would not replay" blames the puzzle maker for the server being busy, and
   * the command that did it exited 0.
   */
  unwritten: { id: number; reason: string }[];
  /** What `--publish` made playable, or null when it was not asked for. */
  published: number[] | null;
  /** On file, and with no row on the metadata tab: what was on file was kept. */
  unlisted: number[];
}

function record(report: Report, puzzle: Puzzle, outcome: SyncOutcome): void {
  const id = puzzle.id;
  if (outcome.kind === "added") report.added.push(id);
  else if (outcome.kind === "unchanged") report.unchanged += 1;
  else if (outcome.kind === "amended") report.amended.push({ id, fields: outcome.fields });
  else {
    report.edited.push({
      id,
      title: puzzle.title,
      fields: outcome.fields,
      from: outcome.from,
      to: outcome.to,
      replacedClears: outcome.replacedClears,
      nowRequires: outcome.nowRequires,
      runsBefore: outcome.runsBefore,
      solutionsVoided: outcome.solutionsVoided,
    });
  }
}

function describe(report: Report, dryRun: boolean): void {
  const verb = dryRun ? "would add" : "added";
  console.log(`${verb} ${report.added.length}, amended ${report.amended.length}, ` +
    `unchanged ${report.unchanged}`);
  if (report.added.length) console.log(`  new: ${report.added.join(", ")}`);
  if (report.published) console.log(`published ${report.published.length} that were waiting`);
  for (const { id, fields } of report.amended) {
    console.log(`  #${id}: ${fields.join(", ")}`);
  }

  if (report.unlisted.length) {
    console.log(
      `\nno row on the "${TAB_OF[META_SHEET]}" tab, so the title, author, difficulty and set ` +
        `on file were kept: ${report.unlisted.map((id) => `#${id}`).join(", ")}`,
    );
  }

  if (report.failed.length) {
    console.log(`\nskipped ${report.failed.length} that would not replay:`);
    for (const { id, reason } of report.failed) console.log(`  #${id}: ${reason}`);
  }

  if (report.unwritten.length) {
    console.log(
      `\n${report.unwritten.length} puzzle(s) built but could NOT BE WRITTEN — nothing was saved:`,
    );
    for (const { id, reason } of report.unwritten) console.log(`  #${id}: ${reason}`);
    console.log(
      "\nThis is a database problem, not a puzzle problem. The commonest cause is the\n" +
        "activity server holding the write lock: run this when the server is idle, or\n" +
        "stop it first.",
    );
  }

  if (report.edited.length) {
    console.log(
      `\n${report.edited.length} PUBLISHED puzzle(s) were EDITED — the puzzle behind the id changed:`,
    );
    for (const e of report.edited) {
      const runs = e.runsBefore === null ? "" : `, ${e.runsBefore} run(s) already filed`;
      // "content" is what `edited` means; metadata fields are extra, not instead.
      const what = ["content", ...e.fields].join(", ");
      console.log(`  #${e.id} "${e.title}" — ${what}${runs}`);
      console.log(`      ${e.from} -> ${e.to}`);
      if (e.solutionsVoided) {
        console.log(
          `      voided ${e.solutionsVoided} discovered solution(s) — they were lines on the old board.`,
        );
      }
      if (e.replacedClears) {
        const say = (r: readonly ClearRequirement[]) =>
          r.length === 0 ? "nothing" : r.map((c) => `${c.count}x ${c.clear}`).join(", ");
        // Re-derived, not dropped: the rule comes off the answer, so a new
        // answer brings a new rule with it and there is nothing to re-decide.
        // Still worth printing — the editor has just changed what their own
        // puzzle demands of everybody else.
        console.log(
          `      its clear requirement no longer fits the new answer: ` +
            `${say(e.replacedClears)} -> ${say(e.nowRequires)}, re-derived from the new solution.`,
        );
      }
    }
    console.log(
      "\nWhat an edit does and does not do, precisely:\n" +
        "  - Existing scores DO NOT change. Every run stored the target it was judged\n" +
        "    against, and no leaderboard or streak reads a puzzle table.\n" +
        "  - What those scores are ABOUT has moved. Nothing records the board a run was\n" +
        "    played on, so an old score now points at content nobody played it on.\n" +
        "  - A finished day's recap will name the NEW title and goal above the OLD runs.\n" +
        "  - Discovered alternate solutions for the puzzle are VOIDED. They are lines\n" +
        "    on a board that no longer exists, and keeping them would deny the next\n" +
        "    player to genuinely find one on the new board their credit.\n" +
        "  The previous content is in archive_content_log, which is the only place it\n" +
        "  still exists.",
    );
  }

}

/**
 * One puzzle as it should be written: with the metadata on file when the
 * metadata tab has no row for it.
 *
 * A missing row says nothing about the puzzle, where a blank cell in a row that
 * is there says "unrated". Built without one, a published puzzle would lose its
 * author, rating and set to a line somebody deleted by accident.
 */
function keepingMetadata(db: Database, puzzle: Puzzle, report: Report): Puzzle {
  const filed = archiveEntry(db, puzzle.id)?.puzzle;
  if (!filed) return puzzle;
  report.unlisted.push(puzzle.id);
  const { title, author, difficulty, set } = filed;
  return { ...puzzle, title, author, difficulty, set };
}

/**
 * Throws when what this sync leaves would give some day no puzzle of a tier.
 *
 * The pool as the server builds it: the club's file with the published rows
 * over it, counting the waiting rows when this run is about to publish them.
 * Officers' corrections and players' puzzles are left out on purpose — the
 * club's own archive has to be able to deal a day without either.
 */
function requireEveryTier(db: Database, publishing: boolean): void {
  const club = JSON.parse(readFileSync(CLUB_FILE, "utf8")).puzzles as Puzzle[];
  const waiting = publishing ? pendingArchive(db).map((entry) => entry.puzzle) : [];
  const missing = emptyTiers(withPublished(club, [...readPublishedArchive(db), ...waiting]));
  if (missing.length === 0) return;
  throw new SheetProblem(
    `This sync would leave no ${missing.join(" or ")} puzzle, and every day needs one of ` +
      "each, so nothing was synced. Check that the difficulties on the sheet's " +
      `"${TAB_OF[META_SHEET]}" tab are still filled in, then sync again.`,
  );
}

/** Below this many ratings on file, half of them changing is ordinary editing. */
const RATED_ENOUGH_TO_JUDGE = 20;

function ratedCount(db: Database): number {
  return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM archive_puzzles WHERE difficulty > 0").get()!.n;
}

/**
 * Throws when more than half the ratings on file would go in one sync.
 *
 * {@link requireEveryTier} is satisfied by one puzzle of each, so a sheet whose
 * difficulty column was mostly cleared got past it, and every day after was
 * dealt from the handful still rated. A few blanks are ordinary and still sync.
 */
function requireMostRatings(before: number, after: number): void {
  if (before < RATED_ENOUGH_TO_JUDGE || after * 2 >= before) return;
  throw new SheetProblem(
    `This sync would take the difficulty off ${before - after} of ${before} puzzles, so nothing was ` +
      `synced. Check the difficulties on the sheet's "${TAB_OF[META_SHEET]}" tab, then sync again.`,
  );
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  const [codesCsv, metaCsv] = await Promise.all([
    readSheetTab(options.from, CODES_SHEET),
    readSheetTab(options.from, META_SHEET),
  ]);
  const codesRows = parseCsv(codesCsv);
  const metaRows = parseCsv(metaCsv);
  requireColumns(codesRows, CODES_SHEET);
  requireColumns(metaRows, META_SHEET);
  const codesById = indexById(codesRows.slice(1));
  const metaById = indexById(metaRows.slice(1));

  // Build everything BEFORE opening the database, let alone a transaction. The
  // replay is the slow part, and it needs no database at all.
  const report: Report = {
    added: [], amended: [], edited: [], unchanged: 0, failed: [], unwritten: [],
    published: null, unlisted: [],
  };
  const built: { puzzle: Puzzle; meta: ReturnType<typeof archiveMetaOf> }[] = [];
  for (const [id, codes] of [...codesById].sort(([a], [b]) => a - b)) {
    if (!codes[1]) continue; // no puzzle blueprint: a metadata row, not a puzzle yet
    try {
      const meta = metaById.get(id);
      built.push({ puzzle: buildPuzzle(id, codes, meta), meta: archiveMetaOf(meta) });
    } catch (error) {
      report.failed.push({ id, reason: (error as Error).message });
    }
  }

  // Same reasoning as the audit: the headings can be right over a tab with
  // nothing under them. Syncing "nothing" over a live archive must not look
  // like a successful no-op.
  if (built.length === 0 && report.failed.length === 0) {
    throw new SheetProblem(
      "the sheet yielded no puzzles at all — nothing was read. Check that the tabs " +
        `are still named "${TAB_OF[CODES_SHEET]}" and "${TAB_OF[META_SHEET]}", and ` +
        "that the document is still shared with anyone who has the link.",
    );
  }

  const db = new Database(options.db, { create: true });
  const now = Date.now();
  try {
    // Wait for the server rather than failing instantly. The server waits for
    // us in turn, but only for STORE_BUSY_TIMEOUT_MS, which is why the
    // transaction below holds nothing but the writes.
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    migrateArchive(db);

    // IMMEDIATE: the write lock is taken at BEGIN, where busy_timeout waits
    // for it. A DEFERRED transaction began by reading, and if the game
    // committed a hand-in before the first write, that write failed at once —
    // a stale snapshot is never retried — so a sync run while anybody played
    // could report every changed puzzle as "database is locked". Held only for
    // the loop below, which reads and writes rows and replays nothing:
    // milliseconds, far inside the game's own wait.
    const writeAll = db.transaction(() => {
      const ratedBefore = ratedCount(db);
      for (const { puzzle, meta } of built) {
        // A SAVEPOINT per puzzle, because the catch below is INSIDE the
        // transaction: without one, a puzzle that throws half-way through its
        // writes has that half committed with everything else at the end. One
        // puzzle failing must leave that puzzle untouched, not partly written.
        db.run("SAVEPOINT puzzle");
        try {
          const incoming = metaById.has(puzzle.id) ? puzzle : keepingMetadata(db, puzzle, report);
          record(report, incoming, upsertArchive(db, incoming, now, options.by, meta));
          db.run("RELEASE puzzle");
        } catch (error) {
          db.run("ROLLBACK TO puzzle");
          db.run("RELEASE puzzle");
          // A write that fails is not a puzzle that will not replay.
          report.unwritten.push({ id: puzzle.id, reason: (error as Error).message });
        }
      }
      // Inside the transaction, so a refusal takes every write above with it,
      // and before the dry run ends, so a dry run says it too.
      requireEveryTier(db, options.publish);
      requireMostRatings(ratedBefore, ratedCount(db));
      if (options.dryRun) throw new DryRun();
    });
    try {
      writeAll.immediate();
    } catch (error) {
      // The lock was never had: BEGIN IMMEDIATE outwaited busy_timeout. Nothing
      // was written, and every puzzle is reported as unwritten, under the same
      // heading a write that fails part-way uses — a database problem, never a
      // broken puzzle.
      if (!isLocked(error)) throw error;
      for (const { puzzle } of built) {
        report.unwritten.push({ id: puzzle.id, reason: (error as Error).message });
      }
      throw new NothingWritten();
    }
    // After the commit, never inside it: publishing is a decision about what
    // the sync wrote, so it is only taken once that is on file. A dry run
    // never reaches this line — its transaction threw above.
    if (options.publish) {
      const waiting = pendingArchive(db).map((entry) => entry.puzzle.id);
      report.published = publishArchive(db, waiting, options.by, now);
    }
  } catch (error) {
    if (!(error instanceof DryRun) && !(error instanceof NothingWritten)) throw error;
  } finally {
    db.close();
  }

  describe(report, options.dryRun);
  if (options.dryRun) console.log("\n--dry-run: nothing was written.");
  // An unwritten row means the sync did not do its job. An edit is not a
  // failure — it is expected work — but it is the one thing somebody has to
  // read, so a scheduled run should still surface it.
  if (report.unwritten.length) process.exitCode = 1;
  else if (report.edited.length) process.exitCode = 2;
}

/** Rolls a dry run's transaction back without pretending an error happened. */
class DryRun extends Error {}

/** The write lock never came: the report already says so, puzzle by puzzle. */
class NothingWritten extends Error {}

/** SQLite's "database is locked" (SQLITE_BUSY and its extended codes). */
function isLocked(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code.startsWith("SQLITE_BUSY") : /database is locked/.test(String(error));
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    if (!(error instanceof SheetProblem)) throw error;
    console.error(error.message);
    process.exitCode = EXIT_REFUSED;
  }
}
