/**
 * Three things a player meets around a duel, over real sockets: who a match
 * went to when its rounds ran out, a solve whose log is long, and the list of
 * rooms somebody waiting on the 1v1 screen is looking at.
 *
 * Driven through the real entrypoint on a real port, the way
 * `tests/duel.test.ts` is. The answers come from the tracked archive rather
 * than `data/solutions.json`, so none of this is skipped on a fresh checkout.
 */

import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trackedAnswers } from "../server/archive-solutions";
import { shapeKey } from "../server/puzzles";
import {
  DEFAULT_DUEL_SETTINGS,
  DUEL_CLAIM_GRACE_MS,
  DUEL_FRAME_BYTES_MAX,
  DUEL_LOBBY_TTL_MS,
  DUEL_ROUND_MS_MIN,
  type DuelCommand,
  type DuelEvent,
  type DuelSettings,
} from "../shared/duel";
import type { Puzzle } from "../shared/puzzle";
import type { GameKey, InputEvent } from "../shared/tetris/verify";
import { archive } from "./archive";
import { type DuelSocket, openDuelSocket } from "./duel-socket";
import { solvingLog } from "./solving-log";

/** The one database every server-importing suite names; see `tests/duel.test.ts`. */
const DATABASE = join(tmpdir(), `puzzle-routes-${process.pid}.sqlite`);
const GUILD = "rooms-guild";

/** Longer than the referee waits before telling anybody the rooms changed. */
const NEWS_MS = 500;

type AuthModule = typeof import("../server/auth");
type DuelModule = typeof import("../server/duel");

let server: ReturnType<typeof Bun.serve>;
let mintSession: AuthModule["mintSession"];
let duels: DuelModule;
const answers = trackedAnswers("data/archive/puzzles.sqlite");
/** The puzzles a test can solve: a few have no answer in the tracked archive. */
const answerable = archive.flatMap((puzzle): Puzzle[] => {
  const solution = answers.get(shapeKey(puzzle));
  return solution ? [{ ...puzzle, solution }] : [];
});

beforeAll(async () => {
  process.env.DATABASE_PATH = DATABASE;
  process.env.ALLOW_GUEST_PLAY = "true";
  process.env.NODE_ENV = "test";
  delete process.env.DISCORD_CLIENT_SECRET;
  const { entrypoint } = await import("../server/index");
  ({ mintSession } = await import("../server/auth"));
  duels = await import("../server/duel");
  duels.useIntermission(1);
  duels.useArchive(answerable);
  server = Bun.serve({ ...entrypoint, hostname: "127.0.0.1", port: 0 });
});

afterAll(() => {
  duels.useArchive(archive);
  server?.stop(true);
});

interface Player extends DuelSocket {
  readonly id: string;
}

const live: DuelSocket[] = [];
let minted = 0;

async function connect(name: string, guildId: string | null = GUILD): Promise<Player> {
  const id = `${name}-${++minted}`;
  const { token } = await mintSession({ id, username: name, avatarUrl: null }, guildId);
  const url = `ws://127.0.0.1:${server.port}/api/duel?token=${encodeURIComponent(token)}`;
  const socket = await openDuelSocket(url, id);
  live.push(socket);
  return { ...socket, id };
}

afterEach(() => {
  jest.useRealTimers();
  for (const socket of live.splice(0)) socket.close();
  duels.resetDuels();
});

const bestOf = (rounds: number): DuelSettings => ({
  ...DEFAULT_DUEL_SETTINGS,
  rounds,
  durationMs: DUEL_ROUND_MS_MIN,
});

async function openRoom(host: Player, settings = bestOf(3)): Promise<string> {
  host.send({ type: "open", settings });
  return (await host.take("duel")).duel.id;
}

async function seated(rounds: number) {
  const host = await connect("host");
  const guest = await connect("guest");
  const duelId = await openRoom(host, bestOf(rounds));
  guest.send({ type: "join", duelId });
  await guest.take("duel");
  return { host, guest };
}

type RoundFrame = Extract<DuelEvent, { type: "round" }>;

function answered(round: RoundFrame): Puzzle {
  const puzzle = answerable.find((entry) => entry.id === round.puzzle.id);
  if (!puzzle) throw new Error(`Dealt puzzle ${round.puzzle.id}, which has no answer here`);
  return puzzle;
}

function claim(player: Player, round: RoundFrame, events = solvingLog(answered(round))): void {
  player.send({ type: "claim", position: round.round, events });
}

describe("a match whose rounds run out", () => {
  /** Plays a best of three: each entry is who solves that round, or nobody. */
  async function play(outcomes: readonly ("host" | "guest" | null)[]) {
    const seats = await seated(3);
    jest.useFakeTimers();
    seats.host.send({ type: "ready" });
    for (const winner of outcomes) {
      const round = await seats.host.take("round");
      await seats.guest.take("round");
      if (winner) claim(seats[winner], round);
      else jest.advanceTimersByTime(DUEL_ROUND_MS_MIN + DUEL_CLAIM_GRACE_MS);
      await seats.host.take("roundOver");
      jest.advanceTimersByTime(1);
    }
    const over = await seats.host.take("matchOver");
    jest.useRealTimers();
    expect(await seats.guest.take("matchOver")).toEqual(over);
    return { ...seats, over };
  }

  test("goes to the player who is ahead, though nobody has a majority", async () => {
    const { host, over } = await play(["host", null, null]);
    expect(over.duel.players.map((player) => player.score)).toEqual([1, 0]);
    expect(over.winnerId).toBe(host.id);
  });

  test("goes to whoever solves the last round of it", async () => {
    const { guest, over } = await play([null, null, "guest"]);
    expect(over.reason).toBe("solved");
    expect(over.winnerId).toBe(guest.id);
  });

  test("is a draw when the scores are level", async () => {
    expect((await play(["host", "guest", null])).over.winnerId).toBeNull();
    expect((await play([null, null, null])).over.winnerId).toBeNull();
  });
});

describe("a long frame", () => {
  /** A solve with this many idle taps in front of it, as somebody thinking makes. */
  function fidgeted(round: RoundFrame, taps: number): InputEvent[] {
    const idle = Array.from({ length: taps }, (_, index): InputEvent[] => {
      const key: GameKey = index % 2 === 0 ? "moveLeft" : "moveRight";
      return [
        { frame: index * 2, type: "keydown", data: { key, subframe: 0 } },
        { frame: index * 2 + 1, type: "keyup", data: { key, subframe: 0 } },
      ];
    }).flat();
    const solve = solvingLog(answered(round)).map((event) => ({ ...event, frame: event.frame + taps * 2 }));
    return [...idle, ...solve];
  }

  /** Not a claim, and the size of a long one. */
  const oversized = { type: "progress", padding: "x".repeat(100_000) } as unknown as DuelCommand;

  test("carrying a solve takes the round, and does not forfeit the match", async () => {
    const { host, guest } = await seated(3);
    host.send({ type: "ready" });
    const round = await host.take("round");

    const events = fidgeted(round, 600);
    expect(JSON.stringify(events).length).toBeGreaterThan(duels.CHATTER_FRAME_BYTES);
    claim(host, round, events);

    expect(await guest.take("roundOver")).toMatchObject({ winnerId: host.id, reason: "solved" });
    expect(host.isOpen()).toBe(true);
  });

  test("that is not a claim is refused, and spends the claim budget", async () => {
    const { host } = await seated(3);
    host.send({ type: "ready" });
    const round = await host.take("round");

    for (let sent = 0; sent < duels.CLAIM_LIMIT; sent++) host.send(oversized);
    for (let read = 0; read < duels.CLAIM_LIMIT; read++) {
      expect((await host.take("error")).message).toBe("That message is too long");
    }
    // Spent: neither another of them nor a claim is read again this window.
    host.send(oversized);
    expect((await host.take("error")).message).toBe("Too many claims at once");
    claim(host, round);
    expect((await host.take("error")).message).toBe("Too many claims at once");
    expect(host.isOpen()).toBe(true);
  });

  test("carrying a claim is charged for once", async () => {
    const { host } = await seated(3);
    host.send({ type: "ready" });
    const round = await host.take("round");
    // Unsolved, so the round stands and every one of them is answered.
    const events = fidgeted(round, 600).slice(0, 1200);

    for (let sent = 0; sent <= duels.CLAIM_LIMIT; sent++) claim(host, round, events);
    const refusals: string[] = [];
    while (refusals.length <= duels.CLAIM_LIMIT) refusals.push((await host.take("error")).message);
    expect(refusals.slice(0, -1)).toEqual(
      Array.from({ length: duels.CLAIM_LIMIT }, () => "That log does not solve this round"),
    );
    expect(refusals.at(-1)).toBe("Too many claims at once");
  });

  test("past the largest claim still closes the socket", async () => {
    const { host } = await seated(3);
    host.send({ type: "progress", padding: "x".repeat(DUEL_FRAME_BYTES_MAX) } as unknown as DuelCommand);
    await host.closed;
    expect(host.isOpen()).toBe(false);
  });
});

describe("the list of open rooms", () => {
  const listed = async (player: Player) =>
    (await player.take("lobbies")).open.map((duel) => ({ id: duel.id, rounds: duel.settings.rounds }));
  const lists = (player: Player) => player.received.filter((event) => event.type === "lobbies");

  test("reaches somebody already waiting as a room opens, changes, fills, frees and closes", async () => {
    const watcher = await connect("watcher");
    expect((await watcher.take("welcome")).open).toEqual([]);
    const host = await connect("host");
    const guest = await connect("guest");

    const id = await openRoom(host);
    expect(await listed(watcher)).toEqual([{ id, rounds: 3 }]);

    host.send({ type: "configure", settings: bestOf(5) });
    expect(await listed(watcher)).toEqual([{ id, rounds: 5 }]);

    guest.send({ type: "join", duelId: id });
    expect(await listed(watcher)).toEqual([]);

    guest.send({ type: "leave" });
    expect(await listed(watcher)).toEqual([{ id, rounds: 5 }]);

    host.close();
    expect(await listed(watcher)).toEqual([]);
  });

  test("drops a room nobody joined in time", async () => {
    const watcher = await connect("watcher");
    await openRoom(await connect("host"));
    expect(await listed(watcher)).toHaveLength(1);
    duels.sweepDuels(Date.now() + DUEL_LOBBY_TTL_MS);
    expect(await listed(watcher)).toEqual([]);
  });

  test("is sent to a player as they leave a room or a match", async () => {
    const { host, guest } = await seated(3);
    const other = await connect("other");
    const id = await openRoom(other);
    // Both are in a room, so neither was told about the one that opened.
    await Bun.sleep(NEWS_MS);
    expect(lists(host)).toHaveLength(0);
    host.send({ type: "ready" });
    await guest.take("round");

    guest.send({ type: "leave" });
    await guest.take("lobbies");
    expect(lists(guest).at(-1)).toMatchObject({ open: [{ id }] });
    await host.take("matchOver");
    host.send({ type: "leave" });
    await host.take("lobbies");
    expect(lists(host).at(-1)).toMatchObject({ open: [{ id }] });
  });

  test("goes no further than the server the room is in", async () => {
    const elsewhere = await connect("elsewhere", "another-guild");
    const nowhere = await connect("nowhere", null);
    await openRoom(await connect("host"));
    await Bun.sleep(NEWS_MS);
    expect(lists(elsewhere)).toHaveLength(0);
    expect(lists(nowhere)).toHaveLength(0);
  });

  test("is not repeated to everybody for every change in a burst", async () => {
    const watcher = await connect("watcher");
    const host = await connect("host");
    await openRoom(host);
    for (let sent = 0; sent < 50; sent++) host.send({ type: "configure", settings: bestOf(sent % 2 ? 5 : 7) });
    await Bun.sleep(NEWS_MS);
    expect(lists(watcher).length).toBeLessThanOrEqual(2);
    expect(lists(watcher).at(-1)).toMatchObject({ open: [{ settings: { rounds: 5 } }] });
  });

  test("comes with whether the player belongs to a server at all", async () => {
    expect((await (await connect("member")).take("welcome")).inServer).toBe(true);
    expect((await (await connect("nowhere", null)).take("welcome")).inServer).toBe(false);
  });
});
