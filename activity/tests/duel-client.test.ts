/**
 * The order the duel client does two things in.
 *
 * Painting a board and mounting the screen it is painted onto are separate
 * steps here, and they are separated by nothing — no await, no frame — so the
 * only thing keeping them in the right order is the order they are written in.
 * That is thin enough to be worth a test: get it backwards and the first frame
 * of a round lands on a playfield that is not on the page yet, leaving whatever
 * was drawn there last on screen. A puzzle has no gravity, so nothing repaints
 * it until the player presses a key.
 *
 * No document is needed for any of this. The runner's view and snapshot are
 * plain data, and the loop it starts is stubbed out below.
 */

import { afterAll, beforeEach, describe, expect, test, setSystemTime } from "bun:test";
import { readFileSync } from "node:fs";
import { DuelClient } from "../client/src/game/duel";
import { DUEL_FRAME_BYTES_MAX, type DuelEvent, type DuelView } from "../shared/duel";
import { decodeBoard, ENGINE_ROWS, type Puzzle, type PuzzlePrompt, solvesPuzzle, toPrompt } from "../shared/puzzle";
import { DEFAULT_HANDLING } from "../shared/tetris/handling";
import { type GameKey, verifyRun } from "../shared/tetris/verify";
import type { RunSnapshot } from "../client/src/game/runner";
import { pump, resetHarness, restoreClock } from "./harness";

// The runner drives itself off animation frames, which exist in a browser.
globalThis.requestAnimationFrame ??= ((): number => 0) as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame ??= ((): void => {}) as typeof cancelAnimationFrame;

const archive: Puzzle[] = JSON.parse(readFileSync("data/puzzles.json", "utf8")).puzzles;
const prompt = toPrompt(archive[0]!);
const duel = { id: "d", phase: "playing", settings: {}, players: [] } as unknown as DuelView;

/** Records which callback ran, in the order they ran, and what each frame showed. */
function trace(): { calls: string[]; client: DuelClient; frames: RunSnapshot[] } {
  const calls: string[] = [];
  const frames: RunSnapshot[] = [];
  const mark = (name: string) => () => void calls.push(name);
  const client = new DuelClient("ws://not-connected", DEFAULT_HANDLING, {
    onFrame: (_view, run) => {
      calls.push("frame");
      frames.push(run);
    },
    onState: mark("state"),
    onRound: mark("round"),
    onRushPuzzle: mark("rush"),
    onOpponent: mark("opponent"),
    onRoundOver: mark("roundOver"),
    onMatchOver: mark("matchOver"),
    onLobbies: mark("lobbies"),
    onError: mark("error"),
    onClosed: mark("closed"),
  });
  return { calls, client, frames };
}

function deliver(client: DuelClient, event: DuelEvent): void {
  (client as unknown as { receive(event: DuelEvent): void }).receive(event);
}

describe("skipping in a rush duel", () => {
  /** The client as if it were connected, with what it sends kept. */
  function connected(): { client: DuelClient; sent: () => string[] } {
    const { client } = trace();
    const kinds: string[] = [];
    (client as unknown as { send(command: { type: string }): void }).send = (command) => void kinds.push(command.type);
    return { client, sent: () => kinds };
  }

  test("a double tap is one skip, and a second press later is another", () => {
    const { client, sent } = connected();
    try {
      setSystemTime(1_000_000);
      client.skip();
      setSystemTime(1_000_130);
      client.skip();
      expect(sent()).toEqual(["skip"]);
      setSystemTime(1_000_600);
      client.skip();
      expect(sent()).toEqual(["skip", "skip"]);
    } finally {
      setSystemTime();
    }
  });

  test("a press while a solve is with the referee is not one", () => {
    const { client, sent } = connected();
    (client as unknown as { claimed: boolean }).claimed = true;
    client.skip();
    expect(sent()).toEqual([]);
  });
});

describe("a round is put on screen before it is drawn", () => {
  test("the round frame mounts the playfield before the first board frame", () => {
    const { calls, client } = trace();
    deliver(client, {
      type: "round",
      round: 1,
      puzzle: prompt,
      endsAt: Date.now() + 60_000,
      duel,
    });
    expect(calls[0]).toBe("round");
    expect(calls).toContain("frame");
    expect(calls.indexOf("round")).toBeLessThan(calls.indexOf("frame"));
  });

  test("a rush puzzle does the same", () => {
    const { calls, client } = trace();
    deliver(client, {
      type: "rush",
      index: 0,
      puzzle: prompt,
      endsAt: Date.now() + 60_000,
      solved: 0,
      skipsLeft: 2,
      duel,
    });
    expect(calls.indexOf("rush")).toBeLessThan(calls.indexOf("frame"));
  });

  test("a spent rush stack still tells the screen, and paints nothing", () => {
    const { calls, client } = trace();
    deliver(client, {
      type: "rush",
      index: 0,
      puzzle: null,
      endsAt: Date.now() + 60_000,
      solved: 3,
      skipsLeft: 0,
      duel,
    });
    expect(calls).toEqual(["rush"]);
  });
});

describe("a solve whose log the server would not take", () => {
  beforeEach(resetHarness);
  afterAll(restoreClock);

  /** Four rows with the right-hand column open: one upright I clears them all. */
  const well: PuzzlePrompt = {
    ...prompt,
    board: Array.from({ length: 4 }, () => "GGGGGGGGG."),
    queue: ["I"],
    hold: null,
    targetAttack: 4,
    requiredClears: undefined,
  };

  type Dealt = Extract<DuelEvent, { type: "round" | "rush" }>;
  const endsAt = Date.now() + 60_000;
  const round: Dealt = { type: "round", round: 3, puzzle: well, endsAt, duel };
  const rush: Dealt = { type: "rush", index: 3, puzzle: well, endsAt, solved: 3, skipsLeft: 0, duel };

  for (const dealt of [round, rush]) {
    test(`costs the attempt, not the ${dealt.type}: the puzzle is dealt again and can be solved`, () => {
      const { calls, client, frames } = trace();
      const sent: string[] = [];
      (client as unknown as { socket: unknown }).socket = {
        readyState: WebSocket.OPEN,
        send: (frame: string) => sent.push(frame),
        close: () => undefined,
      };
      const claims = () => sent.filter((frame) => frame.startsWith('{"type":"claim"'));
      const tap = (key: GameKey) => {
        client.input(key, true);
        client.input(key, false);
        pump(1);
      };
      const solve = () => {
        tap("rotateCW");
        for (let step = 0; step < 6; step++) tap("moveRight");
        tap("hardDrop");
      };

      deliver(client, dealt);
      const first = client.currentRun!;
      for (let taps = 0; taps < 5_000; taps++) tap(taps % 2 === 0 ? "moveLeft" : "moveRight");
      solve();
      expect(first.snapshot().phase).toBe("solved");
      expect(claims()).toHaveLength(0);
      expect(calls.filter((call) => call === "error")).toHaveLength(1);

      // The fresh board is the one in play, and the last one drawn.
      expect(client.currentRun!.snapshot()).toMatchObject({ phase: "ready", piecesPlaced: 0, resets: 1 });
      expect(frames.at(-1)).toMatchObject({ phase: "ready", piecesPlaced: 0 });

      // And a shorter solve of it is claimed, for the same place in the match.
      solve();
      expect(client.currentRun!.snapshot().phase).toBe("solved");
      expect(claims()).toHaveLength(1);
      expect(claims()[0]!.length).toBeLessThan(DUEL_FRAME_BYTES_MAX);
      const claim = JSON.parse(claims()[0]!);
      expect(claim.position).toBe(3);
      const replayed = verifyRun({ ...well, board: decodeBoard(well.board, ENGINE_ROWS) }, DEFAULT_HANDLING, claim.events);
      expect(solvesPuzzle(replayed.attack, replayed.clears, well)).toBe(true);
      client.close();
    });
  }
});
