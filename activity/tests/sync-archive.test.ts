/**
 * The sync tool, run as the command it actually is.
 *
 * A subprocess rather than an import, because the things worth checking here
 * are the ones a unit test of `upsertArchive` cannot see: that `--dry-run`
 * really rolls its transaction back, that a puzzle which will not replay is
 * skipped rather than written half-formed, and that a drift exits non-zero so a
 * scheduled run cannot report success while quietly refusing to apply the
 * sheet.
 *
 * The fixture is three real rows off the club's sheet: two that build, and #13,
 * whose recorded answer has a step the router cannot reach.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  archiveCounts,
  archiveEntry,
  contentHistory,
  publishArchive,
  readPublishedArchive,
} from "../server/archive-rows";
import { ARCHIVE_SCHEMA } from "../server/db";

const TOOL = resolve(import.meta.dir, "../tools/sync-archive.ts");
const SHEET = resolve(import.meta.dir, "fixtures/archive-sheet");
const CODES = "Copy of Puzzles Archive - blueprint urls.csv";
const META = "Copy of Puzzles Archive - Puzzles.csv";
/** The tracked archive: every club puzzle with the Blueprint codes it was built from. */
const TRACKED = resolve(import.meta.dir, "../data/archive/puzzles.sqlite");

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sync-archive-"));
  dbPath = join(dir, "daily.sqlite");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function sync(...args: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(["bun", "run", TOOL, "--db", dbPath, "--from", SHEET, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, out: out + err };
}

/** The fixture, with #1 and #2's blueprints swapped: an id kept, its puzzle replaced. */
function sheetWithSwappedPuzzles(): string {
  const swapped = join(dir, "swapped");
  cpSync(SHEET, swapped, { recursive: true });
  const path = join(swapped, CODES);
  const rows = readFileSync(path, "utf8").split("\n");
  // The fixture is minimally quoted, so an id is a bare leading field.
  const at = (id: string) => rows.findIndex((row) => row.split(",")[0]?.trim() === id);
  const [one, two] = [at("1"), at("2")];
  if (one < 0 || two < 0) throw new Error("fixture lost puzzle 1 or 2");
  const body = (row: string) => row.slice(row.indexOf(",") + 1);
  [rows[one], rows[two]] = [`1,${body(rows[two]!)}`, `2,${body(rows[one]!)}`];
  writeFileSync(path, rows.join("\n"));
  return swapped;
}

describe("syncing from a sheet", () => {
  test("writes the puzzles that replay, and skips the one that does not", async () => {
    const { code, out } = await sync();

    expect(code).toBe(0);
    expect(out).toContain("added 2");
    expect(out).toContain("#13:");

    const db = new Database(dbPath);
    try {
      expect(archiveCounts(db)).toEqual({ published: 0, pending: 2 });
      expect(archiveEntry(db, 13)).toBeNull();
      // The target is the engine's reading of the answer, not a sheet column.
      expect(archiveEntry(db, 1)!.puzzle.targetAttack).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test("a second run changes nothing", async () => {
    await sync();
    const { out } = await sync();

    expect(out).toContain("added 0, amended 0, unchanged 2");
  });

  test("--dry-run rolls back everything it did", async () => {
    const { code, out } = await sync("--dry-run");

    expect(code).toBe(0);
    expect(out).toContain("would add 2");
    expect(out).toContain("nothing was written");

    const db = new Database(dbPath);
    try {
      expect(archiveCounts(db)).toEqual({ published: 0, pending: 0 });
    } finally {
      db.close();
    }
  });
});

describe("--publish, which Discord's /archive sync passes", () => {
  const counts = () => {
    const db = new Database(dbPath);
    try {
      return archiveCounts(db);
    } finally {
      db.close();
    }
  };

  test("publishes what the sync wrote, under the name it was run by", async () => {
    const { code, out } = await sync("--publish", "--by", "discord:an officer");

    expect(code).toBe(0);
    expect(out).toContain("published 2 that were waiting");
    expect(counts()).toEqual({ published: 2, pending: 0 });
    const db = new Database(dbPath);
    try {
      const row = db
        .query<{ published_by: string }, []>("SELECT published_by FROM archive_puzzles WHERE id = 1")
        .get();
      expect(row?.published_by).toBe("discord:an officer");
    } finally {
      db.close();
    }
  });

  test("also publishes rows an earlier, unpublished sync left waiting", async () => {
    await sync();
    expect(counts()).toEqual({ published: 0, pending: 2 });

    await sync("--publish");

    expect(counts()).toEqual({ published: 2, pending: 0 });
  });

  test("without it the sync is exactly as safe as it always was", async () => {
    await sync();

    expect(counts()).toEqual({ published: 0, pending: 2 });
  });

  test("a dry run publishes nothing, even when asked to", async () => {
    await sync();
    const { out } = await sync("--dry-run", "--publish");

    expect(out).not.toContain("that were waiting");
    expect(counts()).toEqual({ published: 0, pending: 2 });
  });
});

describe("when a creator edits a published puzzle", () => {
  test("the edit is applied, reported, and the old puzzle is recoverable", async () => {
    await sync();
    const db = new Database(dbPath);
    const before = archiveEntry(db, 1)!.contentHash;
    publishArchive(db, [1, 2], "an officer", Date.now());
    db.close();

    const proc = Bun.spawn(
      ["bun", "run", TOOL, "--db", dbPath, "--from", sheetWithSwappedPuzzles(), "--by", "a creator"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;

    expect(out).toContain("were EDITED");
    expect(out).toContain("Existing scores DO NOT change");
    // Not a failure — expected work — but the one thing somebody has to read.
    expect(code).toBe(2);

    const after = new Database(dbPath);
    try {
      // Applied, still published, and the previous puzzle still recoverable.
      expect(archiveEntry(after, 1)!.contentHash).not.toBe(before);
      expect(archiveEntry(after, 1)!.publishedBy).toBe("an officer");
      const history = contentHistory(after, 1);
      expect(history).toHaveLength(1);
      expect(history[0]?.wasHash).toBe(before);
      expect(history[0]?.by).toBe("a creator");
      expect(history[0]?.wasPublished).toBe(true);
    } finally {
      after.close();
    }
  });

  test("an unpublished puzzle changing is a plain amendment, not an edit", async () => {
    await sync();

    const proc = Bun.spawn(
      ["bun", "run", TOOL, "--db", dbPath, "--from", sheetWithSwappedPuzzles()],
      { stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;

    // Nobody could have played it, so there is nothing to warn anyone about.
    expect(out).not.toContain("were EDITED");
    expect(code).toBe(0);

    const db = new Database(dbPath);
    try {
      // Still logged — the history is worth having either way — but marked as
      // having happened while the puzzle was not playable.
      const history = contentHistory(db, 1);
      expect(history).toHaveLength(1);
      expect(history[0]?.wasPublished).toBe(false);
      // null, not 0, for both: the sync creates only the archive tables, so this
      // database has no `runs` and no `puzzle_solutions` at all. "Nobody played
      // it" and "there is nobody here to have played it" are different answers,
      // and these columns keep them apart.
      expect(history[0]?.runsBefore).toBeNull();
      expect(history[0]?.solutionsVoided).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("when the database is busy", () => {
  /**
   * The failure this guards is not the lost write — it is the *label* on it.
   * A first version funnelled every error into the same list as a puzzle whose
   * answer would not replay, so a locked database read as "these 148 puzzles
   * are broken", blamed the makers for the server being busy, and exited 0.
   */
  test("says the write failed, and does not call it a broken puzzle", async () => {
    // Create the schema, then take the write lock and hold it.
    const seed = new Database(dbPath, { create: true });
    seed.run(ARCHIVE_SCHEMA);
    seed.run("BEGIN IMMEDIATE");
    seed.run(
      `INSERT INTO archive_puzzles (id, title, author, difficulty, goal, set_name, board,
        queue, hold, target_attack, solution, required_clears, source_puzzle, source_solution,
        content_hash, synced_at, published_at, published_by)
       VALUES (9001,'x','x',1,'x',NULL,'[]','[]',NULL,1,'[]',NULL,'','','h',1,NULL,NULL)`,
    );

    try {
      const proc = Bun.spawn(
        ["bun", "run", TOOL, "--db", dbPath, "--from", SHEET],
        { stdout: "pipe", stderr: "pipe", env: { ...process.env, SYNC_BUSY_TIMEOUT_MS: "150" } },
      );
      const out = await new Response(proc.stdout).text();
      const code = await proc.exited;

      expect(out).toContain("could NOT BE WRITTEN");
      expect(out).toContain("database problem, not a puzzle problem");

      // The point of the test: which SECTION each id lands in. A lock error
      // must be under the write failures, and only the genuinely unreplayable
      // puzzle under "would not replay".
      const replaySection = out.slice(
        out.indexOf("would not replay"),
        out.indexOf("could NOT BE WRITTEN"),
      );
      const writeSection = out.slice(out.indexOf("could NOT BE WRITTEN"));
      expect(replaySection).not.toContain("database is locked");
      expect(replaySection).toContain("#13");
      expect(writeSection).toContain("#1: database is locked");
      expect(writeSection).toContain("#2: database is locked");
      expect(code).toBe(1);
    } finally {
      seed.run("ROLLBACK");
      seed.close();
    }
  });
});

describe("when the game holds the write lock for a moment", () => {
  /**
   * The case a handover makes ordinary: the game commits a hand-in while the
   * sync is under way. The sync's transaction used to be DEFERRED, so it began
   * by reading, and when the game committed before the sync's first write that
   * write failed at once with "database is locked" — busy_timeout never applies
   * to a read transaction whose snapshot went stale. Taking the write lock at
   * BEGIN (IMMEDIATE) makes the sync wait for the game instead.
   */
  test("waits for it, then writes everything", async () => {
    const seed = new Database(dbPath, { create: true });
    seed.run(ARCHIVE_SCHEMA);
    seed.close();

    const holder = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
          const { Database } = require("bun:sqlite");
          const db = new Database(${JSON.stringify(dbPath)});
          db.exec("BEGIN IMMEDIATE");
          db.exec("CREATE TABLE IF NOT EXISTS held (x)");
          console.log("locked");
          setTimeout(() => { db.exec("COMMIT"); db.close(); }, 600);
        `,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const first = await holder.stdout.getReader().read();
    expect(new TextDecoder().decode(first.value)).toContain("locked");

    const { code, out } = await sync();
    expect(await holder.exited).toBe(0);

    expect(out).not.toContain("could NOT BE WRITTEN");
    expect(out).toContain("added 2");
    expect(code).toBe(0);
  });
});

describe("when the sheet cannot be read", () => {
  test("syncing nothing over a live archive is a failure, not a no-op", async () => {
    // A renamed tab answers 200 with another tab's CSV: well-formed, and
    // entirely the wrong data. Every id fails to parse, and without this guard
    // the sync reports a clean "added 0, amended 0, unchanged 0".
    //
    // The headings catch that one now, below. Right headings over a tab with
    // nothing under them are what is left for this guard.
    const empty = join(dir, "wrong-tab");
    cpSync(SHEET, empty, { recursive: true });
    for (const name of [CODES, META]) {
      const [header] = readFileSync(join(SHEET, name), "utf8").split("\n");
      writeFileSync(join(empty, name), `${header}\n`);
    }

    const proc = Bun.spawn(["bun", "run", TOOL, "--db", dbPath, "--from", empty], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);

    expect(await proc.exited).not.toBe(0);
    expect(out + err).toContain("no puzzles at all");
  });
});

/*
 * Both tabs are read by column position, and a tab that has been renamed answers
 * with another tab's CSV. The codes tab still builds every puzzle either way, so
 * these used to exit 0 with every published puzzle unrated and by "unknown" —
 * and the game could not start again, because no day had an easy puzzle.
 */
describe("a sheet that would break the game", () => {
  type Row = string[];
  interface Sheet {
    codes: Row[];
    meta: Row[];
  }

  /** The club's whole sheet, as it would have to read to build the tracked archive. */
  function clubSheet(): Sheet {
    const db = new Database(TRACKED, { readonly: true });
    try {
      const rows = db
        .query<
          { id: number; title: string; author: string; difficulty: number; set_name: string | null; p: string; s: string },
          []
        >(
          `SELECT id, title, author, difficulty, set_name, source_puzzle AS p, source_solution AS s
             FROM archive_puzzles ORDER BY id`,
        )
        .all();
      return {
        codes: [
          ["id (#)", "puzzle url", "answer url", "hide answer", "title"],
          ...rows.map((r) => [String(r.id), r.p, r.s, "", r.title]),
        ],
        meta: [
          ["ID (#)", "title", "Difficulty", "creator ", "creation date", "puzzle", "solution", "set", "solve count?"],
          ...rows.map((r) => [
            String(r.id), r.title, r.difficulty ? String(r.difficulty) : "", r.author, "4/3/26", "", "", r.set_name ?? "", "1",
          ]),
        ],
      };
    } finally {
      db.close();
    }
  }

  const csv = (rows: Row[]) =>
    rows.map((row) => row.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(",")).join("\n");

  async function syncSheet(sheet: Sheet, ...args: string[]): Promise<{ code: number; out: string }> {
    const from = mkdtempSync(join(dir, "sheet-"));
    writeFileSync(join(from, CODES), csv(sheet.codes));
    writeFileSync(join(from, META), csv(sheet.meta));
    // The later --from wins over the fixture's.
    return sync("--from", from, ...args);
  }

  /** Every row, whatever the sync could have touched. */
  function rows(): unknown[] {
    const db = new Database(dbPath);
    try {
      return db.query("SELECT * FROM archive_puzzles ORDER BY id").all();
    } finally {
      db.close();
    }
  }

  function published(id: number) {
    const db = new Database(dbPath);
    try {
      return readPublishedArchive(db).find((puzzle) => puzzle.id === id)!;
    } finally {
      db.close();
    }
  }

  const withColumn = (table: Row[], at: number) => table.map((row) => row.toSpliced(at, 0, "new"));

  let sheet: Sheet;
  let before: unknown[];

  beforeEach(async () => {
    sheet = clubSheet();
    expect((await syncSheet(sheet, "--publish")).code).toBe(0);
    before = rows();
    expect(before.length).toBeGreaterThan(100);
  });

  /** Two puzzles of every rating keep theirs, so no tier is empty. */
  function mostlyUnrated(good: Sheet): Sheet {
    const kept = new Map<string, number>();
    return {
      ...good,
      meta: good.meta.map((row, i) => {
        const seen = kept.get(row[2]!) ?? 0;
        kept.set(row[2]!, seen + 1);
        return i === 0 || seen < 2 ? row : row.with(2, "");
      }),
    };
  }

  const broken: [string, (good: Sheet) => Sheet, string][] = [
    ["the metadata tab renamed, so the first tab answers", (good) => ({ ...good, meta: [["read me"], ["how to add a puzzle"]] }), '"Puzzles" tab'],
    ["the metadata tab empty", (good) => ({ ...good, meta: [] }), '"Puzzles" tab'],
    ["the metadata tab answering with the codes tab", (good) => ({ ...good, meta: good.codes }), '"Puzzles" tab'],
    ["a column inserted before the difficulty", (good) => ({ ...good, meta: withColumn(good.meta, 2) }), "column C's heading"],
    ["a column inserted before the set", (good) => ({ ...good, meta: withColumn(good.meta, 7) }), "column H's heading"],
    ["a column inserted on the codes tab", (good) => ({ ...good, codes: withColumn(good.codes, 1) }), '"blueprint urls" tab'],
    ["every difficulty blanked", (good) => ({ ...good, meta: good.meta.map((row, i) => (i ? row.with(2, "") : row)) }), "no easy"],
    ["most difficulties blanked, with one of each tier left", mostlyUnrated, "take the difficulty off"],
  ];

  test.each(broken)("%s: writes nothing, exits 3, and says what to fix", async (_what, damage, says) => {
    const { code, out } = await syncSheet(damage(sheet), "--publish");

    expect(code).toBe(3);
    expect(out).toContain(says);
    expect(out).toContain("nothing was synced");
    // A sentence for whoever edits the sheet, not a stack for whoever wrote this.
    expect(out).not.toContain("sync-archive.ts:");
    expect(rows()).toEqual(before);
  });

  test("a dry run refuses the same sheet", async () => {
    const blank = sheet.meta.map((row, i) => (i ? row.with(2, "") : row));

    expect((await syncSheet({ ...sheet, meta: blank }, "--dry-run")).code).toBe(3);
  });

  test("a first --publish that would empty a tier publishes nothing", async () => {
    dbPath = join(dir, "fresh.sqlite");
    const blank = sheet.meta.map((row, i) => (i ? row.with(2, "") : row));

    expect((await syncSheet({ ...sheet, meta: blank }, "--publish")).code).toBe(3);
    expect(rows()).toEqual([]);
  });

  test("ordinary edits, a few blank difficulties, a tidied heading and a new puzzle still sync", async () => {
    const meta = sheet.meta.map((row) => [...row]);
    meta[0]![3] = "Creator";
    meta[0]![8] = "solves";
    meta[1]![1] = "a better title";
    meta[2]![2] = "";
    meta[3]![2] = "";
    const id = "9000";
    const codes = [...sheet.codes, sheet.codes[1]!.with(0, id)];
    meta.push(meta[1]!.with(0, id).with(1, "brand new"));

    const { code, out } = await syncSheet({ codes, meta }, "--publish");

    expect(out).toContain("new: 9000");
    expect(code).toBe(0);
    expect(published(Number(meta[1]![0])).title).toBe("a better title");
    expect(published(Number(meta[2]![0])).difficulty).toBe(0);
    expect(published(9000).title).toBe("brand new");
  });

  test("a puzzle whose metadata row is missing keeps what is on file, and is named", async () => {
    const id = Number(sheet.meta[1]![0]);
    const filed = published(id);

    const { code, out } = await syncSheet({ ...sheet, meta: sheet.meta.toSpliced(1, 1) }, "--publish");

    expect(code).toBe(0);
    expect(out).toContain(`on file were kept: #${id}`);
    expect(published(id)).toEqual(filed);
  });

  test("a good sheet repairs a database an older sync already wrecked", async () => {
    const db = new Database(dbPath);
    db.run("UPDATE archive_puzzles SET difficulty = 0, author = 'unknown', set_name = NULL");
    db.close();

    expect((await syncSheet(sheet, "--publish")).code).toBe(0);
    expect(rows().map((row) => (row as { difficulty: number }).difficulty)).toEqual(
      before.map((row) => (row as { difficulty: number }).difficulty),
    );
  });
});
