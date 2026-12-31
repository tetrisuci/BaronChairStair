/**
 * The client and the server give one log one verdict.
 *
 * The client decides when a run is over and never sends one it calls failed, so
 * a run the server would have accepted but the client did not is a solve the
 * player is simply refused. That was live: a T slid into its seat instead of
 * spun scores a plain double and breaks back-to-back, the client credited the
 * T-spin but wrote it over the list it had played, and nothing after it was ever
 * re-scored — so the puzzle's own answer ended "failed" on #71, #92 and #135
 * while `verifyRun` gave the same keys full marks.
 *
 * Two halves. The first plays those losing routes. The second plays every
 * puzzle in the tracked archive with seeded, untidy hands — keys and drags,
 * slides and spins, holds, undo, redo and wrong turnings — and asks after every
 * single action whether the two still agree.
 *
 * The answers come from `data/archive/puzzles.sqlite`, which is in git, rather
 * than from `data/solutions.json`, which is not: these must run everywhere.
 */

import { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { PuzzleRun } from "../client/src/game/runner";
import {
  type ClearName,
  decodeBoard,
  ENGINE_ROWS,
  type Mino,
  type PuzzlePrompt,
  type SolutionStep,
  solvesPuzzle,
} from "../shared/puzzle";
import { randomFrom } from "../shared/rng";
import { toLetter } from "../shared/tetris/engine";
import { DEFAULT_HANDLING, type Handling } from "../shared/tetris/handling";
import {
  type MoveKey,
  RoutePlanner,
  softDropTicks,
  type TargetCells,
} from "../shared/tetris/pathfinder";
import { type GameKey, parseInputLog, verifyRun } from "../shared/tetris/verify";
import { pump, resetHarness, restoreClock, SAFE_LOCK_FRAMES } from "./harness";

afterAll(() => {
  restoreClock();
});

beforeEach(() => {
  resetHarness();
});

// ── The archive, answers included ────────────────────────────────────────────

interface Answered {
  readonly prompt: PuzzlePrompt;
  readonly solution: readonly SolutionStep[];
}

const PUZZLES: ReadonlyMap<number, Answered> = (() => {
  const db = new Database(resolve(import.meta.dir, "../data/archive/puzzles.sqlite"), {
    readonly: true,
  });
  try {
    const rows = db.query("SELECT * FROM archive_puzzles ORDER BY id").all() as Record<string, any>[];
    return new Map(
      rows.map((row) => [
        row.id as number,
        {
          prompt: {
            id: row.id,
            title: row.title,
            author: row.author,
            difficulty: row.difficulty,
            goal: row.goal,
            set: row.set_name,
            board: JSON.parse(row.board),
            queue: JSON.parse(row.queue),
            hold: row.hold,
            targetAttack: row.target_attack,
            ...(row.required_clears ? { requiredClears: JSON.parse(row.required_clears) } : {}),
          } as PuzzlePrompt,
          solution: JSON.parse(row.solution),
        },
      ]),
    );
  } finally {
    db.close();
  }
})();

/** The prompt a server with `GOAL_ENFORCEMENT` at `off` or `log` hands out. */
function withoutClears({ requiredClears: _withheld, ...loose }: PuzzlePrompt): PuzzlePrompt {
  return loose;
}

// ── Hands ────────────────────────────────────────────────────────────────────

/** A run, with what the engine itself named each lock as it happened. */
interface Played {
  readonly run: PuzzleRun;
  readonly prompt: PuzzlePrompt;
  readonly asPlayed: (ClearName | null)[];
}

function start(prompt: PuzzlePrompt, handling: Handling = DEFAULT_HANDLING): Played {
  const asPlayed: (ClearName | null)[] = [];
  const run = new PuzzleRun(prompt, handling, {
    onFrame: () => {},
    onFinish: () => {},
    onLock: (clear) => asPlayed.push(clear),
  });
  return { run, prompt, asPlayed };
}

/** The live engine, read to find routes and never written to. */
function engineOf(run: PuzzleRun) {
  return (run as unknown as { engine: ConstructorParameters<typeof RoutePlanner>[0] }).engine;
}

/** The clears so far as the engine named them, before any crediting. */
function engineNamed(run: PuzzleRun): ClearName[] {
  const { placed } = run as unknown as { placed: readonly { clear: ClearName | null }[] };
  return placed.flatMap(({ clear }) => (clear ? [clear] : []));
}

function isOver(run: PuzzleRun): boolean {
  const { phase } = run.snapshot();
  return phase === "solved" || phase === "failed";
}

function press(run: PuzzleRun, key: GameKey): void {
  run.input(key, true);
  // Long enough to fall the whole field, however slowly this handling drops.
  pump(key === "softDrop" ? softDropTicks(run.handling.sdf, ENGINE_ROWS) : 1);
  run.input(key, false);
  pump(1);
}

function playKeys(run: PuzzleRun, route: readonly MoveKey[]): void {
  for (const key of route) press(run, key);
  press(run, "hardDrop");
  pump(SAFE_LOCK_FRAMES);
}

/** Commits these squares the way a finished drag does, best kick and all. */
function drag(run: PuzzleRun, cells: TargetCells): boolean {
  (run as unknown as { aim: { cells: TargetCells; legal: boolean } }).aim = { cells, legal: true };
  const placed = run.placeAt();
  pump(SAFE_LOCK_FRAMES);
  return placed;
}

/**
 * Routes that finish by sliding or dropping into the seat, so the engine does
 * not call it a spin: a route to a neighbouring square, then the one key over.
 */
function routesSlidInto(run: PuzzleRun, cells: TargetCells): MoveKey[][] {
  const planner = new RoutePlanner(engineOf(run));
  const from = (dx: number, dy: number, last: MoveKey): MoveKey[][] =>
    planner
      .routesTo(cells.map(([x, y]) => [x + dx, y + dy] as const))
      .map((route) => [...route, last]);
  return [...from(1, 0, "moveLeft"), ...from(-1, 0, "moveRight"), ...from(0, 1, "softDrop")];
}

/** Brings `piece` into play, by a hold if it takes one. */
function bringUp(run: PuzzleRun, piece: Mino): boolean {
  if (toLetter(engineOf(run).falling.symbol) === piece) return true;
  if (run.snapshot().hold !== piece && run.snapshot().upcoming[0] !== piece) return false;
  press(run, "hold");
  return toLetter(engineOf(run).falling.symbol) === piece;
}

// ── The two verdicts ─────────────────────────────────────────────────────────

/** What the client says of the run as it stands, in the server's terms. */
function clientSays({ run }: Played) {
  const { attack, clears, piecesPlaced, phase } = run.snapshot();
  return { attack, clears: [...clears], piecesPlaced, solved: phase === "solved" };
}

/** What the server would say if this log were handed in now. */
function serverSays({ run, prompt }: Played) {
  const verified = verifyRun(
    { board: decodeBoard(prompt.board, ENGINE_ROWS), queue: prompt.queue, hold: prompt.hold },
    run.handling,
    parseInputLog(structuredClone(run.log())),
  );
  return {
    attack: verified.attack,
    clears: [...verified.clears],
    piecesPlaced: verified.placements.length,
    solved: solvesPuzzle(verified.attack, verified.clears, prompt),
  };
}

const SPINS: ReadonlySet<ClearName | null> = new Set<ClearName | null>(["tss", "tsd", "tst"]);

// ── The three the bug was reported on ────────────────────────────────────────

describe("a T slid into its seat does not cost the puzzle its answer", () => {
  /**
   * Plays the stored answer once for every way of sliding its first clearing T
   * into place, and calls `judge` on each run where that lost the spin.
   *
   * `afterEach` runs between placements, for a test that wants to undo there.
   */
  function playLosingRoutes(
    { prompt, solution }: Answered,
    handling: Handling,
    judge: (played: Played) => void,
    afterEach: (played: Played) => void = () => {},
  ): void {
    const firstT = solution.findIndex((step) => step.piece === "T" && step.clear !== null);
    let lost = 0;
    for (let choice = 0, more = true; more; choice++) {
      resetHarness();
      const played = start(prompt, handling);
      let losing = false;
      for (const [index, step] of solution.entries()) {
        expect(bringUp(played.run, step.piece)).toBe(true);
        if (index === firstT) {
          const route = routesSlidInto(played.run, step.cells)[choice];
          more = route !== undefined;
          if (!route) break;
          playKeys(played.run, route);
          const named = played.asPlayed.at(-1) ?? null;
          losing = named !== null && !SPINS.has(named);
          // A kick that kept the spin, or a slow soft drop that seated the
          // piece elsewhere: either way, not one of the bug's routes.
          if (!losing) break;
        } else {
          expect(drag(played.run, step.cells)).toBe(true);
        }
        if (!isOver(played.run)) afterEach(played);
      }
      if (losing) {
        lost++;
        judge(played);
      }
      played.run.dispose();
    }
    // A test that found no losing route has tested nothing.
    expect(lost).toBeGreaterThan(0);
  }

  for (const id of [71, 92, 135]) {
    const { prompt, solution } = PUZZLES.get(id)!;
    const solved = {
      attack: prompt.targetAttack,
      clears: solution.flatMap((step) => (step.clear ? [step.clear] : [])),
      piecesPlaced: solution.length,
      solved: true,
    };

    for (const [label, asked] of [
      ["with its clears asked for", prompt],
      ["with the attack alone asked for", withoutClears(prompt)],
    ] as const) {
      for (const sdf of [5, 20, 41]) {
        test(`#${id}, ${label}, at soft drop ${sdf}`, () => {
          playLosingRoutes({ prompt: asked, solution }, { ...DEFAULT_HANDLING, sdf }, (played) => {
            expect(clientSays(played)).toEqual(solved);
            expect(serverSays(played)).toEqual(solved);
          });
        });
      }
    }

    test(`#${id}, with every placement undone and redone on the way`, () => {
      playLosingRoutes(
        { prompt, solution },
        DEFAULT_HANDLING,
        (played) => {
          expect(clientSays(played)).toEqual(solved);
          expect(serverSays(played)).toEqual(solved);
        },
        (played) => {
          const before = clientSays(played);
          expect(before).toEqual(serverSays(played));
          expect(played.run.undo()).toBe(true);
          expect(played.run.snapshot().piecesPlaced).toBe(before.piecesPlaced - 1);
          expect(clientSays(played)).toEqual(serverSays(played));
          expect(played.run.redo()).toBe(true);
          expect(clientSays(played)).toEqual(before);
        },
      );
    });
  }
});

// ── Everything else ──────────────────────────────────────────────────────────

describe("the client and the server agree after every action", () => {
  /** Runs that lost a T's spin and cleared again after it: the bug's shape. */
  let shaped = 0;
  let solves = 0;

  /** One untidy attempt at a puzzle, decided entirely by `seed`. */
  function attempt(id: number, seed: number): void {
    resetHarness();
    const { prompt, solution } = PUZZLES.get(id)!;
    const random = randomFrom(seed);
    const pick = <T>(items: readonly T[]): T | undefined => items[Math.floor(random() * items.length)];
    const handling = { ...DEFAULT_HANDLING, sdf: pick([5, 20, 41, 41])! };
    const played = start(seed % 2 === 0 ? prompt : withoutClears(prompt), handling);
    const { run } = played;
    const done: string[] = [];
    let lostSpin = false;

    const place = (): void => {
      const step = solution[run.snapshot().piecesPlaced];
      const onBook = random() < 0.95 && step !== undefined && bringUp(run, step.piece);
      if (isOver(run)) return;
      const seats = new RoutePlanner(engineOf(run)).restingPlacements();
      const cells = onBook ? step.cells : pick(seats)!;
      const how = random();
      // Slides more than anything, because a slid T is what loses a spin.
      const route =
        how < 0.65
          ? pick(routesSlidInto(run, cells))
          : how < 0.85
            ? pick(new RoutePlanner(engineOf(run)).routesTo(cells))
            : undefined;
      if (route) {
        done.push(`keys ${route.join(" ")}`);
        playKeys(run, route);
      } else if (drag(run, cells)) {
        done.push("drag");
      } else {
        // Off the book, its squares may be out of reach. Anywhere will do.
        done.push("drop");
        playKeys(run, []);
      }
    };

    for (let turn = 0; turn < 40 && !isOver(run); turn++) {
      const choice = random();
      if (choice < 0.12) {
        done.push(`undo ${run.undo()}`);
      } else if (choice < 0.24) {
        done.push(`redo ${run.redo()}`);
      } else if (choice < 0.3) {
        done.push("hold");
        press(run, "hold");
      } else {
        place();
      }
      // Credited on something, and since then cleared something else.
      const { clears } = run.snapshot();
      const credited = clears.findIndex((clear) => SPINS.has(clear));
      if (credited >= 0 && credited < clears.length - 1 && !SPINS.has(engineNamed(run)[credited]!)) {
        lostSpin = true;
      }
      expect(clientSays(played), `#${id} seed ${seed}: ${done.join(" | ")}`).toEqual(
        serverSays(played),
      );
    }

    if (lostSpin) shaped++;
    if (run.snapshot().phase === "solved") solves++;
    run.dispose();
  }

  // In slices, so that no one test holds the clock for the whole archive.
  const ids = [...PUZZLES.keys()];
  const SLICE = 20;
  for (let first = 0; first < ids.length; first += SLICE) {
    const slice = ids.slice(first, first + SLICE);
    test(`puzzles #${slice[0]} to #${slice.at(-1)}`, () => {
      for (const id of slice) {
        for (let round = 0; round < 3; round++) attempt(id, id * 1000 + round);
      }
    }, 60_000);
  }

  test("and the attempts above were worth asking about", () => {
    // Few boards let a T slide into a seat a spin would have been paid for and
    // still have clears to come, so a handful is all there is to find.
    expect(shaped).toBeGreaterThan(0);
    expect(solves).toBeGreaterThan(100);
  });
});
