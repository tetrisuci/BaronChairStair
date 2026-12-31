/**
 * The activity's public address, as production runs it: signing in from a
 * browser, and what a guest may and may not do.
 *
 * A process of its own, because every one of these answers depends on
 * `NODE_ENV=production`, which `server/config.ts` reads once at import — the
 * route suites share one test-mode import. Discord is `discord-stand-in.ts`,
 * preloaded into it, so nothing here reaches the network.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Subprocess } from "bun";
import { trackedAnswers } from "../server/archive-solutions";
import { Store } from "../server/db";
import { shapeKey } from "../server/puzzles";
import { COMMUNITY_ID_BASE, type Puzzle } from "../shared/puzzle";
import { DEFAULT_HANDLING } from "../shared/tetris/handling";
import { archive } from "./archive";
import { solvingLog } from "./solving-log";

const ACTIVITY = resolve(import.meta.dir, "..");
const REDIRECT = "https://puzzle.test/";
const HOME_SERVER = "stand-in-server";
const BOOT_TIMEOUT_MS = 15_000;
/** Every table a player's play can leave a row in. */
const PLAYER_TABLES = ["players", "runs", "rush_runs", "puzzle_clears", "puzzle_clear_attempts", "preferences"];

const work = mkdtempSync(join(tmpdir(), "web-play-"));
const database = join(work, "daily.sqlite");
const servers: Subprocess[] = [];
let origin: string;

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (typeof address === "object" && address ? done(address.port) : fail()));
    });
  });
}

async function startProduction(name: string, settings: Record<string, string>): Promise<string> {
  const port = await freePort();
  const child = Bun.spawn(
    [process.execPath, "--preload", join(import.meta.dir, "discord-stand-in.ts"), join(ACTIVITY, "server/index.ts")],
    {
      cwd: work,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? work,
        TMPDIR: tmpdir(),
        NODE_ENV: "production",
        TRUST_PROXY: "true",
        PORT: String(port),
        DATABASE_PATH: name === "open" ? database : join(work, `${name}.sqlite`),
        SESSION_SECRET: `web-play-${crypto.randomUUID()}`,
        DISCORD_CLIENT_ID: "stand-in-client",
        DISCORD_CLIENT_SECRET: "stand-in-secret",
        ...settings,
      },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
    },
  );
  servers.push(child);
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (;;) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return base;
    } catch {
      // Not listening yet.
    }
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`${name} never started`);
    await Bun.sleep(25);
  }
}

let caller = 0;
/** One request, from an address of its own so no test spends another's rate limit. */
async function call(method: string, path: string, { token, body, base = origin }: { token?: string; body?: unknown; base?: string } = {}) {
  caller += 1;
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      "Cf-Connecting-Ip": `10.0.${caller >> 8}.${caller & 255}`,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as any };
}

const signIn = (body: Record<string, unknown>) => call("POST", "/api/session", { body });
const guestToken = async (): Promise<string> => (await signIn({})).body.token;

function sessionIn(token: string): { player: { id: string }; guildId: string | null } {
  return JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8"));
}

function rowsByTable(): Record<string, number> {
  const db = new Database(database, { readonly: true });
  try {
    const tables = new Set(
      db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    );
    const found = PLAYER_TABLES.filter((table) => tables.has(table));
    // The solutions table holds the archive's own answers too; only a
    // player's line has a finder.
    return Object.fromEntries([
      ...found.map((table) => [table, db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n]),
      ["found", db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM puzzle_solutions WHERE found_by IS NOT NULL").get()!.n],
    ]);
  } finally {
    db.close();
  }
}

/** A puzzle none of today's tiers deals, with the answer the repository ships for it. */
async function solvable(token: string): Promise<Puzzle> {
  const answers = trackedAnswers(join(ACTIVITY, "data/archive/puzzles.sqlite"));
  const { puzzles } = (await call("GET", "/api/daily", { token })).body;
  const today = new Set(puzzles.map((entry: { puzzle: { id: number } }) => entry.puzzle.id));
  for (const puzzle of archive) {
    const solution = answers.get(shapeKey(puzzle));
    if (solution && !today.has(puzzle.id)) return { ...puzzle, solution };
  }
  throw new Error("The tracked archive answers none of the puzzles");
}

beforeAll(async () => {
  const store = new Store(database);
  const author = { id: "author-1", username: "Ada", avatarUrl: null };
  const { submissionId } = store.recordSubmission({
    player: author,
    guildId: null,
    title: "A player's puzzle",
    goal: "Clear 1 TSD",
    claimedDifficulty: 4,
    board: ["GGGG.GGGGG"],
    queue: ["T"],
    hold: null,
    targetAttack: 4,
    solution: [{ piece: "T", cells: [[3, 1], [4, 1], [5, 1], [4, 0]], clear: "tsd", attack: 4 }],
    events: [{ frame: 0, type: "keydown", data: { key: "hardDrop", subframe: 0 } }],
    handling: DEFAULT_HANDLING,
    piecesPlaced: 1,
    clears: ["tsd"],
    requiredClears: null,
  });
  store.acceptSubmission(submissionId, { reviewedBy: "an officer", difficulty: 5, note: null });
  // Somebody who has played from a server before, and one who last played from
  // a server they have since left. Dated by the store, so written in order.
  const rush = { solved: 1, attempted: 1, skipsUsed: 0, timeToLastSolveMs: 1, elapsedMs: 1 };
  store.recordRushRun(1, { id: "returning", username: "R", avatarUrl: null }, "a-server-from-long-ago", rush);
  await Bun.sleep(2);
  store.recordRushRun(2, { id: "returning", username: "R", avatarUrl: null }, HOME_SERVER, rush);
  store.recordRushRun(1, { id: "departed", username: "D", avatarUrl: null }, "a-server-they-left", rush);
  store.close();

  origin = await startProduction("open", { ALLOW_GUEST_PLAY: "true", WEB_SIGN_IN_REDIRECT: REDIRECT });
}, 2 * BOOT_TIMEOUT_MS);

afterAll(async () => {
  for (const server of servers) {
    server.kill("SIGKILL");
    await server.exited;
  }
  rmSync(work, { recursive: true, force: true });
});

describe("signing in from a browser", () => {
  test("the page is told where Discord will return it to", async () => {
    expect((await call("GET", "/api/config")).body).toMatchObject({ webSignIn: REDIRECT, guestPlay: "practice" });
  });

  test("a browser's code is exchanged with the redirect it came back to", async () => {
    const { status, body } = await signIn({ code: "browser:newcomer", web: true });
    expect(status).toBe(200);
    expect(body).toMatchObject({ player: { id: "newcomer" }, guest: false });
    expect(sessionIn(body.token)).toMatchObject({ player: { id: "newcomer" }, guildId: null });
  });

  test("and Discord's own access token stays on the server", async () => {
    const { body } = await signIn({ code: "browser:newcomer", web: true });
    expect(body).not.toHaveProperty("accessToken");
    // What it is told instead: how long the session it will keep is good for.
    expect(body.expiresInMs).toBe(24 * 3_600_000);
  });

  test("the activity's sign-in is unchanged: no redirect, and its access token back", async () => {
    const { status, body } = await signIn({ code: "sdk:in-discord", guildId: HOME_SERVER });
    expect(status).toBe(200);
    expect(body.accessToken).toBe("access:in-discord");
    expect(sessionIn(body.token).guildId).toBe(HOME_SERVER);
  });

  test("a returning player plays for the server they last played from", async () => {
    const { body } = await signIn({ code: "browser:returning", web: true });
    expect(sessionIn(body.token).guildId).toBe(HOME_SERVER);
  });

  test("but not for one Discord says they have left", async () => {
    const { body } = await signIn({ code: "browser:departed", web: true });
    expect(sessionIn(body.token).guildId).toBeNull();
  });

  test("and a server named by the browser is not believed", async () => {
    const { body } = await signIn({ code: "browser:newcomer", web: true, guildId: HOME_SERVER });
    expect(sessionIn(body.token).guildId).toBeNull();
  });
});

describe("a guest in production", () => {
  test("solves an archive puzzle, is shown the answer, and leaves nothing behind", async () => {
    const token = await guestToken();
    const puzzle = await solvable(token);
    const before = rowsByTable();
    const { status, body } = await call("POST", `/api/puzzles/${puzzle.id}/clear`, {
      token,
      body: { handling: DEFAULT_HANDLING, events: solvingLog(puzzle) },
    });
    expect(status).toBe(200);
    expect(body.solved).toBe(true);
    expect(body.solution.length).toBeGreaterThan(0);
    expect(rowsByTable()).toEqual(before);
  });

  test("gets a practice rush whatever it asks for, and leaves nothing behind", async () => {
    const token = await guestToken();
    const before = rowsByTable();
    const start = await call("POST", "/api/rush/start", { token, body: { practice: false } });
    expect(start.status).toBe(200);
    expect(start.body.ranked).toBe(false);
    const answers = trackedAnswers(join(ACTIVITY, "data/archive/puzzles.sqlite"));
    const first = start.body.puzzles[0] as Puzzle;
    const solution = answers.get(shapeKey(first));
    const segments = solution ? [{ events: solvingLog({ ...first, solution }) }] : [];
    const { status, body } = await call("POST", "/api/rush/run", {
      token,
      body: { ticket: start.body.ticket, handling: DEFAULT_HANDLING, segments, timeToLastSolveMs: 0, skipsUsed: 0 },
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ ranked: false, leaderboard: [] });
    expect(rowsByTable()).toEqual(before);
  });

  test("solves one of today's, twice, and it is logged nowhere", async () => {
    const token = await guestToken();
    const before = rowsByTable();
    const { day, puzzles } = (await call("GET", "/api/daily", { token })).body;
    const answers = trackedAnswers(join(ACTIVITY, "data/archive/puzzles.sqlite"));
    const dealt = puzzles.find((entry: { puzzle: Puzzle }) => answers.has(shapeKey(entry.puzzle)));
    const puzzle: Puzzle = { ...dealt.puzzle, solution: answers.get(shapeKey(dealt.puzzle)) };
    const run = { tier: dealt.tier, day, handling: DEFAULT_HANDLING, events: solvingLog(puzzle), resets: 1, totalMs: 60_000 };
    // Twice, as two guests would: the first must not have used the day up.
    for (const _guest of [1, 2]) {
      const { status, body } = await call("POST", "/api/daily/run", { token, body: run });
      expect(status).toBe(200);
      expect(body).toMatchObject({ isFirst: true, streak: 0, totalSolved: 0, discovery: null, leaderboard: [] });
      expect(body.run).toMatchObject({ solved: true, puzzleId: puzzle.id, day, resets: 1, totalMs: 60_000 });
      expect(body.solution.length).toBeGreaterThan(0);
    }
    // "Play again" from the result card.
    const again = await call("POST", `/api/puzzles/${puzzle.id}/clear`, { token, body: run });
    expect(again.body.solved).toBe(true);
    expect(rowsByTable()).toEqual(before);
    expect((await call("GET", "/api/daily", { token })).body.puzzles.every((entry: { run: unknown }) => entry.run === null)).toBe(true);
  });

  test("learns no answer from a daily it did not solve", async () => {
    const token = await guestToken();
    const { day } = (await call("GET", "/api/daily", { token })).body;
    const run = { tier: "easy", day, handling: DEFAULT_HANDLING, events: [], resets: 0, totalMs: 0 };
    const { status, body } = await call("POST", "/api/daily/run", { token, body: run });
    expect(status).toBe(200);
    expect(body.run.solved).toBe(false);
    expect(body.solution).toBeNull();
  });

  test("a signed-in player's daily is still kept, and today's still shut to practice", async () => {
    const { token } = (await signIn({ code: "browser:daily-player", web: true })).body;
    const { day, puzzles } = (await call("GET", "/api/daily", { token })).body;
    const clear = await call("POST", `/api/puzzles/${puzzles[0].puzzle.id}/clear`, { token, body: { events: [] } });
    expect(clear.status).toBe(403);
    const runs = rowsByTable().runs!;
    const run = { tier: "easy", day, handling: DEFAULT_HANDLING, events: [], resets: 0, totalMs: 0 };
    expect((await call("POST", "/api/daily/run", { token, body: run })).status).toBe(200);
    expect(rowsByTable().runs).toBe(runs + 1);
  });

  test("is shown no route with a player in it, and may write to none", async () => {
    const token = await guestToken();
    const refused = [
      "GET /api/leaderboards",
      "GET /api/daily/leaderboard",
      "GET /api/discoveries",
      "GET /api/rush/records?scope=global",
      "GET /api/rush/leaderboard",
      "GET /api/alternates",
      "GET /api/profile",
      "GET /api/profile/author-1",
      "GET /api/puzzles/1/solutions",
      "GET /api/puzzles/1/history",
      "GET /api/site-visibility",
      "PUT /api/site-visibility",
      "PUT /api/prefs",
      "POST /api/submissions",
    ];
    const answers: Record<string, number> = {};
    for (const route of refused) {
      const [method, path] = route.split(" ") as [string, string];
      answers[route] = (await call(method, path, { token, ...(method === "GET" ? {} : { body: {} }) })).status;
    }
    expect(answers).toEqual(Object.fromEntries(refused.map((route) => [route, 403])));
    expect((await call("GET", "/api/rush", { token })).body.leaderboard).toEqual([]);
  });

  test("is refused under Discord's proxy prefix just the same", async () => {
    expect((await call("GET", "/.proxy/api/leaderboards", { token: await guestToken() })).status).toBe(403);
  });

  test("cannot open a duel", async () => {
    const response = await fetch(`${origin}/api/duel?token=${encodeURIComponent(await guestToken())}`, {
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" },
    });
    expect(response.status).toBe(403);
  });

  test("is not shown a player-written puzzle, which a signed-in player is", async () => {
    const listed = async (token: string) =>
      (await call("GET", "/api/archive", { token })).body.puzzles.some((puzzle: { id: number }) => puzzle.id === COMMUNITY_ID_BASE);
    const guest = await guestToken();
    const player = (await signIn({ code: "browser:newcomer", web: true })).body.token as string;
    expect(await listed(player)).toBe(true);
    expect(await listed(guest)).toBe(false);
    expect((await call("GET", `/api/archive/${COMMUNITY_ID_BASE}`, { token: guest })).status).toBe(404);
  });

  test("the gate is for guests: a signed-in player still reads the boards", async () => {
    const { token } = (await signIn({ code: "browser:newcomer", web: true })).body;
    expect((await call("GET", "/api/leaderboards", { token })).status).toBe(200);
  });
});

describe("a production server with neither setting", () => {
  test("offers neither, and refuses both", async () => {
    const base = await startProduction("closed", {});
    expect((await call("GET", "/api/config", { base })).body).toMatchObject({ webSignIn: null, guestPlay: "off" });
    expect((await call("POST", "/api/session", { base, body: {} })).status).toBe(401);
    expect((await call("POST", "/api/session", { base, body: { code: "browser:newcomer", web: true } })).status).toBe(400);
  }, 2 * BOOT_TIMEOUT_MS);

  test("and one with a redirect that is not a bare address does not start", async () => {
    const child = Bun.spawn([process.execPath, "-e", `import ${JSON.stringify(join(ACTIVITY, "server/config.ts"))}`], {
      cwd: work,
      env: { PATH: process.env.PATH ?? "", WEB_SIGN_IN_REDIRECT: "https://puzzle.test/callback" },
      stdout: "ignore",
      stderr: "pipe",
    });
    expect(await child.exited).not.toBe(0);
    expect(await new Response(child.stderr).text()).toContain("WEB_SIGN_IN_REDIRECT");
  });
});
