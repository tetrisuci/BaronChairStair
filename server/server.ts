/**
 * teto-python bridge server
 *
 * Reads newline-delimited JSON requests from stdin, runs them through
 * the @haelp/teto engine, and writes newline-delimited JSON responses
 * to stdout. Designed to be spawned and driven by the Python client.
 *
 * Protocol:
 *   Request:  { "id": string, "action": "parse_replay", "replay": "<json string>" }
 *   Response: { "id": string, "status": "ok", "clears": [...] }
 *            |{ "id": string, "status": "error", "message": "..." }
 */

import { createInterface } from "node:readline";
import { Engine, Mino, randomSeed } from "@haelp/teto/engine";
import type { LockRes } from "@haelp/teto/engine";

// ─── Types ────────────────────────────────────────────────────────────────────

type ClearType =
  | "perfectClear"
  | "allspin"
  | "single"
  | "tspinSingle"
  | "double"
  | "tspinDouble"
  | "triple"
  | "tspinTriple"
  | "quad";

interface ClearEvent {
  playerId: string;
  username: string;
  round: number;
  frame: number;
  /** Frame divided by 60 — the in-game clock in seconds */
  timeSeconds: number;
  piece: string;
  clearType: ClearType;
  linesCleared: number;
  garbageCleared: number;
  /** Total attack generated (before cancels) */
  attack: number;
  /** Total attack actually sent (after cancels) */
  attackSent: number;
  isBTB: boolean;
  /** Back-to-back counter at time of clear (-1 = no BTB) */
  b2b: number;
  /** Combo counter at time of clear (-1 = no combo) */
  combo: number;
  /**
   * Post-clear board state — visible playfield only (rows 0–19).
   * Row 0 is the bottom, row 19 is the top.
   * Each cell is the engine's mino name ("i","j","l","o","s","t","z",
   * "gb" for garbage, "bomb") or null if empty.
   */
  board: (string | null)[][];
}

interface ParseResult {
  clears: ClearEvent[];
}

// ─── Clear type detection (ported from minomuncher-core lockResult.ts) ────────

function getClearInfo(
  lockResult: LockRes,
  engine: Engine
): { clearType: ClearType; isBTB: boolean } | null {
  if (lockResult.lines === 0) return null;

  const pc = engine.board.perfectClear;
  const spin = lockResult.spin;
  const lines = lockResult.lines;
  const mino = lockResult.mino;

  if (pc) return { clearType: "perfectClear", isBTB: true };
  if (lines >= 4) return { clearType: "quad", isBTB: true };

  if (lines === 3) {
    if (spin === "none") return { clearType: "triple", isBTB: false };
    if (mino === Mino.T) return { clearType: "tspinTriple", isBTB: true };
    return { clearType: "allspin", isBTB: true };
  }

  if (lines === 2) {
    if (spin === "none") return { clearType: "double", isBTB: false };
    if (mino === Mino.T) return { clearType: "tspinDouble", isBTB: true };
    return { clearType: "allspin", isBTB: true };
  }

  // lines === 1
  if (spin === "none") return { clearType: "single", isBTB: false };
  if (spin === "mini") return { clearType: "allspin", isBTB: true };
  if (mino === Mino.T) return { clearType: "tspinSingle", isBTB: true };
  return { clearType: "allspin", isBTB: true };
}

// ─── Engine config (ported from minomuncher-core engineConfig.ts) ─────────────
// Note: boardheight/boardwidth are intentionally swapped here — this matches
// the original minomuncher source, which preserves a quirk in TETR.IO's
// replay options naming.

function buildEngineConfig(opts: Record<string, any>, opponents: number[]) {
  return {
    board: {
      width: opts.boardheight ?? 10,
      height: opts.boardwidth ?? 20,
      buffer: 20,
    },
    kickTable: opts.kickset ?? "SRS+",
    options: {
      comboTable: opts.combotable ?? "multiplier",
      garbageBlocking: opts.garbageblocking ?? "combo blocking",
      clutch: opts.clutch ?? true,
      garbageTargetBonus: opts.garbagetargetbonus ?? "none",
      spinBonuses: opts.spinbonuses ?? "all-mini+",
      stock: 0,
    },
    queue: {
      minLength: 10,
      seed: opts.seed ?? randomSeed(),
      type: opts.bagtype ?? "7-bag",
    },
    garbage: {
      cap: {
        absolute: opts.garbageabsolutecap ?? 0,
        increase: opts.garbagecapincrease ?? 0,
        // The engine makes an object for every row a piece lets in. Rows past
        // the top of the tallest board are gone at once, so none is missed.
        max: Math.min(opts.garbagecapmax ?? 40, MAX_ROWS_PER_PIECE),
        value: opts.garbagecap ?? 8,
        marginTime: opts.garbagecapmargin ?? 0,
      },
      boardWidth: opts.boardwidth ?? 10,
      garbage: {
        speed: opts.garbagespeed ?? 20,
        holeSize: opts.garbageholesize ?? 1,
      },
      messiness: {
        change: opts.messiness_change ?? 1,
        nosame: opts.messiness_nosame ?? false,
        timeout: opts.messiness_timeout ?? 0,
        within: opts.messiness_inner ?? 0,
        center: opts.messiness_center ?? false,
      },
      multiplier: {
        value: opts.garbagemultiplier ?? 1,
        increase: opts.garbageincrease ?? 0.008,
        marginTime: opts.garbagemargin ?? 10800,
      },
      bombs: opts.usebombs ?? false,
      specialBonus: opts.garbagespecialbonus ?? false,
      openerPhase: opts.openerphase ?? 0,
      seed: opts.seed ?? randomSeed(),
      rounding: opts.roundmode ?? "down",
    },
    gravity: {
      value: opts.g ?? 0.02,
      increase: opts.gincrease ?? 0,
      marginTime: opts.gmargin ?? 0,
    },
    handling: {
      arr: opts.handling?.arr ?? 0,
      das: opts.handling?.das ?? 6,
      dcd: opts.handling?.dcd ?? 0,
      sdf: opts.handling?.sdf ?? 41,
      safelock: opts.handling?.safelock ?? false,
      cancel: opts.handling?.cancel ?? false,
      may20g: opts.handling?.may20g ?? true,
      irs: opts.handling?.irs ?? "tap",
      ihs: opts.handling?.ihs ?? "tap",
    },
    b2b: {
      chaining: !!opts.b2bchaining,
      charging: opts.b2bcharging
        ? { at: 4, base: opts.b2bcharge_base ?? 3 }
        : false,
    },
    pc: {
      b2b: opts.allclear_b2b ?? 0,
      garbage: opts.allclear_garbage ?? 0,
    },
    misc: {
      allowed: {
        hardDrop: opts.allowharddrop ?? true,
        spin180: opts.allow180 ?? true,
        hold: opts.display_hold ?? true,
        undo: false,
        retry: false,
      },
      infiniteHold: opts.infinite_hold ?? false,
      movement: {
        infinite: false,
        lockResets: opts.lockresets ?? 15,
        lockTime: 30,
        may20G: opts.gravitymay20 ?? true,
      },
      stride: false,
      username: opts.username,
    },
    multiplayer: {
      opponents,
      passthrough: opts.passthrough ?? "zero",
    },
  };
}

// ─── Replay unwrapper ─────────────────────────────────────────────────────────

function unwrapReplay(raw: any): any | null {
  let x = raw;
  while (true) {
    if (!("replay" in x)) return null;
    if ("replay" in x.replay) {
      x = x.replay;
    } else {
      return x;
    }
  }
}

// ─── Text check ──────────────────────────────────────────────────────────────

/** A real replay nests about ten levels deep. */
const MAX_DEPTH = 100;
/**
 * The most objects and arrays one file may hold. A key press is two of them in
 * about 150 bytes, so a file of real ones at the bot's size cap has about half
 * of this.
 */
const MAX_CONTAINERS = 500_000;

const QUOTE = 34, BACKSLASH = 92;
const OPEN_ARRAY = 91, CLOSE_ARRAY = 93, OPEN_OBJECT = 123, CLOSE_OBJECT = 125;

/**
 * Why this text is refused before it is parsed, or null.
 *
 * Every other limit reads the parsed replay, and parsing is what costs here: a
 * bracket is one byte in the file and up to eighty in memory, so sixteen
 * megabytes of "[" took over a gigabyte before anything could look at it.
 *
 * Text that is not JSON is left for JSON.parse to say so. Up to the first
 * mistake in it the two agree on what is inside a string, and JSON.parse builds
 * nothing past there.
 */
function textProblem(text: string): string | null {
  let depth = 0;
  let containers = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    // By number: text[i] would make a string for every character of an emoji.
    const char = text.charCodeAt(i);
    if (inString) {
      if (char === BACKSLASH) i++; // whatever it escapes, a quote included
      else if (char === QUOTE) inString = false;
    } else if (char === QUOTE) {
      inString = true;
    } else if (char === OPEN_ARRAY || char === OPEN_OBJECT) {
      if (++depth > MAX_DEPTH) return "it is nested too deeply";
      if (++containers > MAX_CONTAINERS) return "it has too many parts";
    } else if (char === CLOSE_ARRAY || char === CLOSE_OBJECT) {
      depth--;
    }
  }
  return null;
}

// ─── Frame check ─────────────────────────────────────────────────────────────

/**
 * The most frames one replay may ask for, over every player in every round:
 * about 23 hours of play. A long first-to-seven is under an hour, and simulating
 * this many takes the engine a few seconds, so a file under the bot's size cap
 * reaches it only if somebody wrote the number in.
 */
const MAX_TOTAL_FRAMES = 5_000_000;

/**
 * Why the feed loop below could not finish this replay, or null if it can.
 *
 * That loop ticks the engine up to the next event's frame and then takes the
 * events whose frame is exactly the engine's. An event in the past, between two
 * frames or with no frame at all is therefore never taken, and the loop spins
 * for good; an event far enough in the future is as bad. So every frame is
 * checked before anything is simulated.
 */
function frameProblem(rounds: any[]): string | null {
  let total = 0;
  for (const players of rounds) {
    for (const { replay } of players) {
      let last = 0;
      for (const { type, frame } of replay.events) {
        if (type === "end") {
          // Never taken, only ticked up to, so an odd one ends the round
          // early rather than hanging it. Only its size matters.
          const end = Number(frame);
          if (end > last) last = end;
          break;
        }
        if (!Number.isInteger(frame) || frame < last) {
          return "its events are out of order or have no frame";
        }
        last = frame;
      }
      total += last;
      if (total > MAX_TOTAL_FRAMES) return "it is far too long";
    }
  }
  return null;
}

// ─── Size check ──────────────────────────────────────────────────────────────

/**
 * How much one replay may make the bridge hold. The file's own size bounds none
 * of this: it names the board's size, a name is repeated in every clear, and a
 * few hundred bytes with fast enough gravity clear lines for as long as the
 * frames last. The bridge shares its box with the game, so running out of
 * memory here would not stop at the bot.
 */
const MAX_BOARD_SIDE = 100;
/** TETR.IO's own names are at most 16 characters, and its ids 24. */
const MAX_NAME = 64;
const MAX_TARGETS = 1_000;
const MAX_ROWS_PER_PIECE = 1_000;

/**
 * The most that may be kept while playing a replay back, in board cells: every
 * clear is answered with a copy of the board. This is 25,000 clears on the
 * ordinary 10 by 20, about three times what fits in a file under the bot's size
 * cap when somebody really played it.
 */
const MAX_KEPT = 5_000_000;
/** A clear costs at least this, however small its board: it has other fields. */
const MIN_CLEAR_COST = 200;
/** A garbage row received or an attack sent, which the engine keeps a while. */
const GARBAGE_COST = 10;

/** Thrown out of the simulation once it has kept more than MAX_KEPT. */
class TooMuchError extends Error {}

/** Why this replay is refused for a size it states outright, or null. */
function sizeProblem(rounds: any[]): string | null {
  const badSide = (side: unknown) =>
    side != null && !(Number.isInteger(side) && (side as number) >= 1 && (side as number) <= MAX_BOARD_SIDE);
  const badName = (name: unknown) =>
    name != null && !(typeof name === "string" && name.length <= MAX_NAME);

  for (const players of rounds) {
    for (const { id, username, replay } of players) {
      if (badName(id) || badName(username)) return "a player's name is too long";
      if (badSide(replay.options.boardwidth) || badSide(replay.options.boardheight)) {
        return `its board is not between 1 and ${MAX_BOARD_SIDE} cells a side`;
      }
      for (const event of replay.events) {
        if (event.data?.data?.targets?.length > MAX_TARGETS) return "it has too many targets";
      }
    }
  }
  return null;
}

// ─── Core parser ─────────────────────────────────────────────────────────────

function parseReplay(replayString: string): ParseResult | { error: string } {
  const unreadable = textProblem(replayString);
  if (unreadable) return { error: `This replay cannot be played back: ${unreadable}` };

  let raw: any;
  try {
    raw = unwrapReplay(JSON.parse(replayString));
    if (!raw) return { error: "Invalid replay structure — missing 'replay' key" };
  } catch (e) {
    return { error: `JSON parse failed: ${e}` };
  }

  const problem = frameProblem(raw.replay.rounds) ?? sizeProblem(raw.replay.rounds);
  if (problem) return { error: `This replay cannot be played back: ${problem}` };

  const allClears: ClearEvent[] = [];
  let kept = 0;

  for (let roundIdx = 0; roundIdx < raw.replay.rounds.length; roundIdx++) {
    for (const round of raw.replay.rounds[roundIdx]) {
      // Collect opponent game IDs so the engine can handle passthrough correctly
      const opponents: number[] = [];
      for (const event of round.replay.events) {
        const gameid = event.data?.data?.gameid;
        if (gameid != null && !opponents.includes(gameid)) opponents.push(gameid);
        for (const target of event.data?.data?.targets ?? []) {
          if (!opponents.includes(target)) opponents.push(target);
        }
      }

      const engine = new Engine(buildEngineConfig(round.replay.options, opponents) as any);
      const events = [...round.replay.events];

      engine.events.on("falling.lock", (lockResult: LockRes) => {
        const info = getClearInfo(lockResult, engine);

        // Counted here because every piece passes through, so nothing can pile
        // up between two looks at the total.
        const rows = lockResult.garbageAdded ? lockResult.garbageAdded.length : 0;
        const sends = lockResult.garbage.length * (engine.multiplayer?.targets.length ?? 0);
        kept += GARBAGE_COST * (rows + sends);
        if (info) kept += Math.max(MIN_CLEAR_COST, engine.board.width * engine.board.height);
        if (kept > MAX_KEPT) throw new TooMuchError();

        if (!info) return;

        // Capture the visible playfield (bottom 20 rows) after the clear.
        // engine.board.state[0] = bottom row, state[height-1] = top visible row.
        const boardHeight = engine.board.height;
        const board = engine.board.state
          .slice(0, boardHeight)
          .map(row => row.map(tile => tile ? tile.mino : null));

        allClears.push({
          playerId: round.id,
          username: round.username,
          round: roundIdx,
          frame: engine.frame,
          timeSeconds: Math.round((engine.frame / 60) * 1000) / 1000,
          piece: lockResult.mino,
          clearType: info.clearType,
          linesCleared: lockResult.lines,
          garbageCleared: lockResult.garbageCleared,
          attack: lockResult.rawGarbage.reduce((a, b) => a + b, 0),
          attackSent: lockResult.garbage.reduce((a, b) => a + b, 0),
          isBTB: info.isBTB,
          b2b: lockResult.stats.b2b,
          combo: lockResult.stats.combo,
          board,
        });
      });

      // Feed events into the engine frame by frame
      loop: while (events.length > 0) {
        // Advance engine to the next event's frame
        while (engine.frame < events[0].frame) engine.tick([]);

        if (events[0].type === "end") break loop;

        // Batch all events on the same frame
        const batch: any[] = [];
        while (events.length > 0 && events[0].frame === engine.frame) {
          if (events[0].type === "end") break loop;
          batch.push(events.shift());
        }
        engine.tick(batch);
      }

      engine.events.removeAllListeners();
    }
  }

  // Sort by round then frame so multi-round replays are chronological
  allClears.sort((a, b) => a.round - b.round || a.frame - b.frame);

  return { clears: allClears };
}

// ─── NDJSON stdio server loop ─────────────────────────────────────────────────

function respond(obj: object) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

const rl = createInterface({ input: process.stdin, terminal: false });

// Signal to the Python client that the server is up and ready
respond({ type: "ready" });

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;

  let request: any;
  try {
    request = JSON.parse(trimmed);
  } catch {
    respond({ id: null, status: "error", message: "Request is not valid JSON" });
    continue;
  }

  const { id, action, replay } = request;

  if (action === "parse_replay") {
    if (typeof replay !== "string") {
      respond({ id, status: "error", message: "'replay' must be a JSON string" });
      continue;
    }
    let result: ReturnType<typeof parseReplay>;
    try {
      result = parseReplay(replay);
    } catch (e) {
      if (e instanceof TooMuchError) {
        result = { error: "This replay cannot be played back: it has far too much in it" };
      } else {
        // A file that is JSON but not a replay. Uncaught, this ended the process,
        // and the bot posted the stack trace into the channel.
        console.error(e);
        result = { error: "This file is not a replay the engine can play back" };
      }
    }
    if ("error" in result) {
      respond({ id, status: "error", message: result.error });
    } else {
      respond({ id, status: "ok", ...result });
    }
  } else {
    respond({ id, status: "error", message: `Unknown action: ${action}` });
  }
}