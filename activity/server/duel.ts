/**
 * 1v1 duels: the socket, the registry, and the referee.
 *
 * Three things here are load-bearing and easy to undo by accident.
 *
 * **The claim path must not await.** A round is won by whoever's claim arrives
 * first, and `verifyRun` is synchronous, so reading a claim and awarding the
 * point happen in one block the event loop cannot interleave. That is the
 * whole race resolution: no lock, no timestamp comparison, no trust in either
 * client's clock. One `await` between reading `round.winnerId` and setting it
 * — a signature check, a database write, anything — lets two claims in the
 * same tick both through. {@link awardClaim} says so where it matters, and
 * {@link awardRushClaim} carries the rule for the same reason.
 *
 * **Identity is resolved at the handshake, never from a message.** A frame
 * carries no id and is never asked for one; the socket knows who it belongs to
 * because the upgrade did.
 *
 * **Frames are unpoliced by everything else.** `limitBodySize`, all five rate
 * limiters and `maxRequestBodySize` are Hono HTTP middleware, and a WebSocket
 * frame meets none of them. Every bound a duel gets, it gets here.
 *
 * Two modes share all of it. A puzzle duel is rounds: one puzzle, both players,
 * first to solve takes the round. A rush is one clock over one shared stack of
 * puzzles that each player walks alone — see {@link RushMatch}.
 *
 * A finished match is not deleted where it stands. It stays in the registry,
 * phase `over`, for as long as a rematch is worth offering: that window is the
 * whole of the feature, because the pairing it holds — two seats, two sockets
 * and the settings already agreed — is exactly what going back to the lobby
 * list would make the two of them rebuild by hand. {@link sweepDuels} ends it.
 *
 * The registry is in memory, which makes it the first server state in this
 * codebase a restart destroys. That is unavoidable — a duel is two people
 * rendezvoused live, which SQLite cannot reconstruct — so a deploy does not
 * restart this process while a match is on: it starts a newer one beside it on
 * the same port and tells this one to drain ({@link drainDuels}), which keeps
 * every match here to its end and sends everybody else to the new process.
 */

import type { Server, ServerWebSocket } from "bun";
import { playerPrompt, solvedUnderPolicy } from "./solve-verdict";

/** Bun's server, typed with the data this module attaches to each socket. */
type DuelServer = Server<SocketData>;
import type { PlayerProfile } from "./db";
import { type Session, readSession } from "./auth";
import { GUEST_REFUSAL, isPracticeGuest } from "./guest";
import { type GoingAway, sendAway } from "./going-away";
import {
  DUEL_CLAIM_GRACE_MS,
  DUEL_FRAME_BYTES_MAX,
  DUEL_INTERMISSION_MS,
  DUEL_LOBBY_TTL_MS,
  DUEL_PLAYERS,
  DUEL_REMATCH_TTL_MS,
  type DuelCommand,
  type DuelEvent,
  type DuelSettings,
  type DuelView,
  type RoundEnd,
  claimFrameCeiling,
  roundsToWin,
  rushDuelLength,
  sanitizeProgress,
  puzzlesNeededFor,
  sanitizeSettings,
  withinBand,
} from "../shared/duel";
import { decodeBoard, ENGINE_ROWS, type Puzzle } from "../shared/puzzle";
import { isRushEligible, RUSH_SKIPS, rushSequence } from "../shared/rush";
import { type Handling, sanitizeHandling } from "../shared/tetris/handling";
import { type InputEvent, InvalidRunError, parseInputLog, verifyRun } from "../shared/tetris/verify";

/**
 * Frames larger than this are read only as claims, and paid for as claims.
 *
 * A claim carries a log and may run to {@link DUEL_FRAME_BYTES_MAX}, past which
 * the socket closes. Nothing else a client sends comes near this, so a longer
 * frame is charged to {@link CLAIM_LIMIT} before it is parsed: the room a long
 * log needs is not room to flood with.
 */
export const CHATTER_FRAME_BYTES = 64 * 1024;

/**
 * Bun pings a quiet socket at half this and closes at exactly this when no pong
 * comes back, so this value *is* the disconnect detector. Bun's own default is
 * two minutes, which would start a forfeit long after anybody cared.
 */
export const IDLE_TIMEOUT_S = 10;

/** Messages one socket may send inside {@link RATE_WINDOW_MS}. */
const RATE_LIMIT = 120;
const RATE_WINDOW_MS = 10_000;

/**
 * Claims one socket may send inside the same window.
 *
 * A budget of its own because a claim is the only frame that costs a replay,
 * and the message allowance is sized for chatter — `progress` alone is two or
 * three a second. Honest play sends about one claim per puzzle attempt, so even
 * a rush player solving one puzzle a second stays an order of magnitude under
 * this; a client that does not is buying replays, and buys them one error frame
 * at a time instead.
 */
export const CLAIM_LIMIT = 12;

/** Lobbies one player may have open at once. */
const MAX_OPEN_PER_PLAYER = 3;

/** How many lobbies one list carries. */
const LOBBY_LIST_SIZE = 20;

/**
 * How long a change to the open rooms waits before everybody is told.
 *
 * One list goes to every player looking for a room, so without this a host
 * dragging a rule, or a client opening and leaving in a loop, would be repeated
 * to all of them at the rate it was sent.
 */
const LOBBY_NEWS_DELAY_MS = 200;

interface Seat {
  readonly player: PlayerProfile;
  socket: ServerWebSocket<SocketData> | null;
  /** Rounds won in a puzzle duel, puzzles solved in a rush. */
  score: number;
  /**
   * The handling this seat is judged under, agreed when they sat down.
   *
   * A log is replayed under this, so it has to be the handling the player
   * actually played with — judging a tuned player's log under the defaults
   * fails every one of them. Frozen at seat time so a mid-match change cannot
   * re-judge a round already lost.
   */
  readonly handling: Handling;
  /** Rush only: how far into the shared stack this player has got. */
  position: number;
  /** Rush only: skips still in hand. Dealt when the match starts. */
  skipsLeft: number;
  /** Has asked to play the finished match again. Cleared by every start. */
  wantsRematch: boolean;
}

function takeSeat(
  player: PlayerProfile,
  socket: ServerWebSocket<SocketData>,
  handling: Handling,
): Seat {
  return {
    player,
    socket,
    score: 0,
    handling,
    position: 0,
    skipsLeft: 0,
    wantsRematch: false,
  };
}

interface Round {
  readonly index: number;
  readonly puzzle: Puzzle;
  readonly endsAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Set the instant a claim verifies, so a later one cannot take the round. */
  winnerId: string | null;
}

interface Duel {
  readonly id: string;
  readonly guildId: string | null;
  /** Mutable: the host may rewrite these, but only while the duel is a lobby. */
  settings: DuelSettings;
  /** Counting down to the next round. Null whenever a round is actually on. */
  intermission: ReturnType<typeof setTimeout> | null;
  readonly hostId: string;
  readonly createdAt: number;
  phase: "lobby" | "playing" | "over";
  seats: Seat[];
  /** Set for a puzzle duel only; a rush has no rounds. */
  round: Round | null;
  /** Set for a rush only; a puzzle duel has no shared stack. */
  rush: RushMatch | null;
  /**
   * Puzzle ids this duel has already dealt, so no round is played twice.
   *
   * Kept for the whole life of the duel, rematches included: a puzzle both
   * players have already solved is not a round, it is a typing race, and it is
   * also the one case in which a log banked on an earlier round would verify.
   */
  readonly dealt: Set<number>;
  roundsPlayed: number;
  /**
   * When the match ended, if it ended with a rematch still worth offering.
   *
   * Null covers three different things on purpose — not finished, finished
   * with nobody left to ask, and restarted since — because they all mean the
   * same to everything downstream: there is no offer standing.
   */
  finishedAt: number | null;
}

export interface SocketData {
  readonly session: Session;
  duelId: string | null;
  /** Fixed-window message counter; see {@link RATE_LIMIT}. */
  windowStartedAt: number;
  windowCount: number;
  /** Claims sent in that same window; see {@link CLAIM_LIMIT}. */
  claimCount: number;
}

const duels = new Map<string, Duel>();
const socketsByPlayer = new Map<string, ServerWebSocket<SocketData>>();

/**
 * Set once this process is going away, to how it is going.
 *
 * `handover` (`SIGHUP`, see `server/lifecycle.ts`): a newer process is
 * listening on the same port. From then on a socket is kept only while it is
 * in a match: everyone else is sent away to reopen on the new process, and a
 * match that ends is not offered again here. `restart` (`SIGINT`/`SIGTERM`):
 * every socket has been closed and the process is about to exit.
 *
 * Either way a socket that opens afterwards is sent away at once — see
 * {@link duelSocket}'s `open` for how one still can.
 */
let goingAway: GoingAway | null = null;

/** Set once at startup, so this module does not load the archive itself. */
let puzzlePool: readonly Puzzle[] = [];

/**
 * How long the pause between rounds lasts, in milliseconds.
 *
 * Injected the way the archive is, and for the same reason: a test that had to
 * sit out a real six-second intermission for every round of every best-of
 * would spend most of its life asleep, and a suite nobody waits for is a suite
 * nobody runs.
 */
let intermissionMs: number = DUEL_INTERMISSION_MS;

export function useIntermission(ms: number): void {
  intermissionMs = ms;
}

export function useArchive(puzzles: readonly Puzzle[]): void {
  // Only puzzles short enough to lose a round to. The archive's longest runs to
  // seventy-four pieces, which is not a round, it is an evening.
  puzzlePool = puzzles.filter(isRushEligible);
}

// ── Views ────────────────────────────────────────────────────────────────────

function view(duel: Duel): DuelView {
  return {
    id: duel.id,
    phase: duel.phase,
    settings: duel.settings,
    poolSize: poolSizeFor(duel.settings),
    poolNeeded: puzzlesNeededFor(duel.settings),
    hostId: duel.hostId,
    round: duel.round?.index ?? 0,
    rematchEndsAt: duel.finishedAt === null ? null : duel.finishedAt + DUEL_REMATCH_TTL_MS,
    players: duel.seats.map((seat) => ({
      id: seat.player.id,
      username: seat.player.username,
      avatarUrl: seat.player.avatarUrl,
      connected: seat.socket !== null,
      score: seat.score,
      wantsRematch: seat.wantsRematch,
    })),
  };
}

function send(socket: ServerWebSocket<SocketData> | null, event: DuelEvent): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify(event));
}

function broadcast(duel: Duel, event: DuelEvent): void {
  for (const seat of duel.seats) send(seat.socket, event);
}

function seatOf(duel: Duel, playerId: string): Seat | undefined {
  return duel.seats.find((seat) => seat.player.id === playerId);
}

function opponentOf(duel: Duel, playerId: string): Seat | undefined {
  return duel.seats.find((seat) => seat.player.id !== playerId);
}

/** Lobbies a player could join: open, in their server, not already theirs. */
function openLobbies(session: Session): DuelView[] {
  const out: DuelView[] = [];
  for (const duel of duels.values()) {
    if (duel.phase !== "lobby" || duel.seats.length >= DUEL_PLAYERS) continue;
    // A lobby belongs to a server. Without this every guild sees every other
    // guild's lobbies, which is both a leak and a nonsense.
    if (duel.guildId !== session.guildId) continue;
    if (seatOf(duel, session.player.id)) continue;
    out.push(view(duel));
    if (out.length >= LOBBY_LIST_SIZE) break;
  }
  return out;
}

/** Guilds whose open rooms have changed since anybody was told. */
const lobbyNews = new Map<string | null, ReturnType<typeof setTimeout>>();

/**
 * Tells everybody still looking for a room in this guild which are open now.
 *
 * Called wherever a lobby opens, fills, changes its rules or goes. Two people
 * waiting on the 1v1 screen is how a match is usually found, and a list sent
 * only on connecting left each of them reading that nobody was there.
 *
 * Whoever is in a room or a match is left out; {@link handle} sends them a list
 * of their own when they leave it.
 */
function announceLobbies(guildId: string | null): void {
  if (lobbyNews.has(guildId)) return;
  const timer = setTimeout(() => {
    lobbyNews.delete(guildId);
    // Everybody not in a match is being sent to another process, with other rooms.
    if (goingAway) return;
    for (const socket of socketsByPlayer.values()) {
      const { session, duelId } = socket.data;
      if (session.guildId !== guildId) continue;
      if (isUnfinished(duelId ? duels.get(duelId) : undefined)) continue;
      send(socket, { type: "lobbies", open: openLobbies(session) });
    }
  }, LOBBY_NEWS_DELAY_MS);
  lobbyNews.set(guildId, timer);
}

// ── Rounds ───────────────────────────────────────────────────────────────────

/**
 * The puzzles this room's rules leave to draw from.
 *
 * Never allowed to be empty by the time a match starts — "configure" and
 * "open" both refuse a band that matches nothing, so the host learns in the
 * lobby rather than at the buzzer. The fallback is still here because the
 * archive is loaded once at startup and a band checked against yesterday's
 * pool is not a promise about this one.
 */
function poolFor(duel: Duel): readonly Puzzle[] {
  const banded = puzzlePool.filter((puzzle) => withinBand(puzzle, duel.settings));
  return banded.length > 0 ? banded : puzzlePool;
}

/** How many puzzles a set of rules leaves. The lobby shows this to the host. */
export function poolSizeFor(settings: DuelSettings): number {
  return puzzlePool.filter((puzzle) => withinBand(puzzle, settings)).length;
}

function pickPuzzle(duel: Duel): Puzzle {
  // Chosen here, and the prompt travels in the round message, so there is no
  // seed a client could derive the coming puzzles from ahead of time.
  //
  // Drawn from what this duel has not dealt yet. The archive is far larger than
  // any match, so the fallback is for a pool trimmed down to nothing rather
  // than for a long duel.
  const banded = poolFor(duel);
  const fresh = banded.filter((puzzle) => !duel.dealt.has(puzzle.id));
  const pool = fresh.length > 0 ? fresh : banded;
  return pool[Math.floor(Math.random() * pool.length)]!;
}

function startRound(duel: Duel): void {
  const puzzle = pickPuzzle(duel);
  duel.dealt.add(puzzle.id);
  const endsAt = Date.now() + duel.settings.durationMs;
  const round: Round = { index: duel.roundsPlayed + 1, puzzle, endsAt, timer: null, winnerId: null };
  duel.round = round;
  duel.phase = "playing";

  // The round outlives its own deadline by the grace, which is the only way the
  // grace can admit anything: ending it on the buzzer tears the round down
  // before a claim one hop late can be read against it, and hands that claim to
  // whatever round has replaced it. `endsAt` is untouched, so both ends still
  // count down to the buzzer and a claim past `endsAt + grace` is still refused.
  round.timer = setTimeout(
    () => endRound(duel, null, "expired"),
    duel.settings.durationMs + DUEL_CLAIM_GRACE_MS,
  );
  broadcast(duel, {
    type: "round",
    round: round.index,
    puzzle: playerPrompt(puzzle),
    endsAt,
    duel: view(duel),
  });
}

function endRound(duel: Duel, winnerId: string | null, reason: RoundEnd): void {
  const round = duel.round;
  if (!round) return;
  if (round.timer) clearTimeout(round.timer);
  round.timer = null;
  duel.round = null;
  duel.roundsPlayed++;

  if (winnerId) {
    const seat = seatOf(duel, winnerId);
    if (seat) seat.score++;
  }
  const needed = roundsToWin(duel.settings.rounds);
  const decided = duel.seats.find((seat) => seat.score >= needed);
  const last = Boolean(decided) || duel.roundsPlayed >= duel.settings.rounds;

  broadcast(duel, {
    type: "roundOver",
    round: round.index,
    winnerId,
    reason,
    duel: view(duel),
    solution: round.puzzle.solution ?? null,
    nextRoundAt: last ? null : Date.now() + intermissionMs,
  });

  if (last) {
    // Expired rounds can use the match up before anybody reaches the majority.
    // The player who is ahead then has won it; only level scores are a draw.
    finish(duel, decided?.player.id ?? leaderOf(duel), reason);
    return;
  }

  // A pause, not a stall. The next round is dealt on this timer and nothing
  // else starts it, so every path that ends a duel early has to clear it —
  // see finish, sweepDuels and resetDuels.
  duel.intermission = setTimeout(() => {
    duel.intermission = null;
    // The duel can have been finished, forfeited or swept while this waited.
    if (duel.phase !== "playing" || !duels.has(duel.id)) return;
    startRound(duel);
  }, intermissionMs);
}

/**
 * Ends the match, and keeps the duel for as long as a rematch is plausible.
 *
 * The registry entry outliving the match *is* the rematch: the seats, the
 * settings and both sockets are already here, and hunting each other down in
 * the lobby list again is the thing a rematch exists to avoid. It is kept only
 * when both players are still on the end of a socket — a match that ended
 * because one of them went away has nobody left to offer anything to — and only
 * until {@link sweepDuels} comes for it.
 */
function finish(duel: Duel, winnerId: string | null, reason: RoundEnd): void {
  duel.phase = "over";
  if (duel.round?.timer) clearTimeout(duel.round.timer);
  if (duel.rush?.timer) clearTimeout(duel.rush.timer);
  if (duel.intermission) clearTimeout(duel.intermission);
  duel.intermission = null;
  duel.round = null;
  duel.rush = null;
  for (const seat of duel.seats) seat.wantsRematch = false;
  // No rematch on a process that is leaving: it would be a second match for
  // the deploy to wait on, on the one process nobody can reach any more.
  duel.finishedAt = bothSeated(duel) && goingAway === null ? Date.now() : null;
  // Sent after that, so the view inside it already says whether there is
  // anything to ask for.
  broadcast(duel, { type: "matchOver", winnerId, reason, duel: view(duel) });
  if (duel.finishedAt === null) discard(duel);
  if (goingAway) {
    for (const seat of duel.seats) if (seat.socket) sendAway(seat.socket, goingAway);
  }
}

/** Two seats, both still on a socket: everything a rematch needs. */
function bothSeated(duel: Duel): boolean {
  return duel.seats.length === DUEL_PLAYERS && duel.seats.every((seat) => seat.socket !== null);
}

/** Drops a duel from the registry and unpins the sockets that were in it. */
function discard(duel: Duel): void {
  duels.delete(duel.id);
  for (const seat of duel.seats) {
    if (seat.socket) seat.socket.data.duelId = null;
  }
}

/** Cancels a match without declaring a result, and releases every timer. */
function cancel(duel: Duel): void {
  if (duel.round?.timer) clearTimeout(duel.round.timer);
  if (duel.rush?.timer) clearTimeout(duel.rush.timer);
  if (duel.intermission) clearTimeout(duel.intermission);
  duel.round = null;
  duel.rush = null;
  duel.intermission = null;
  duel.phase = "over";
  discard(duel);
}

/**
 * Takes the offer off the table and drops the duel.
 *
 * Whoever is still here is told with a `duel` view and not a second
 * `matchOver`: the match ended once, and it ended when it ended. What has
 * changed is only that there is nothing left to ask for, which is exactly what
 * a null `rematchEndsAt` says.
 */
function dropRematch(duel: Duel): void {
  duel.finishedAt = null;
  for (const seat of duel.seats) seat.wantsRematch = false;
  broadcast(duel, { type: "duel", duel: view(duel) });
  discard(duel);
}

/**
 * Refuses a log that reaches further than the clock it was played against.
 *
 * The replay is what a claim costs, and what it costs is set by the last
 * event's frame: nothing locks on its own in a puzzle, so one event parked at
 * the far end makes the engine tick every frame up to it — tens of milliseconds
 * of a loop that serves everything else, for a frame small enough to send
 * hundreds of. So the cheap impossibility is checked first, the way
 * `parseRushSegments` checks it on the HTTP rush path.
 *
 * An honest log cannot trip it. The client builds a fresh engine for every
 * puzzle and every restart, so its frame counter starts at zero each round and
 * cannot outrun the round's own wall clock.
 */
function checkReach(events: readonly InputEvent[], durationMs: number): void {
  const last = events[events.length - 1];
  if (last && last.frame > claimFrameCeiling(durationMs)) {
    throw new InvalidRunError("That log is longer than the round");
  }
}

/**
 * Reads a claim and, if it really solves the round, awards it.
 *
 * Nothing in here may await. `verifyRun` is synchronous, so this runs inside
 * one turn of the event loop and two claims arriving in the same tick are
 * decided by the order the socket delivered them — the only ordering either
 * player can be held to. An `await` between reading `round.winnerId` and
 * setting it lets both through, and no test or type will notice.
 */
function awardClaim(duel: Duel, playerId: string, position: number, rawEvents: unknown): void {
  const round = duel.round;
  if (!round || round.winnerId !== null) return;
  // Judged under the handling this player sat down with. Replaying a tuned
  // player's log under the defaults fails every one of them, which is a player
  // who can never win a round rather than a player who was beaten.
  const seat = seatOf(duel, playerId);
  if (!seat) return;
  if (position !== round.index) throw new InvalidRunError("That log was played on another puzzle");
  // Admitted late, never reordered: the check above means a claim inside the
  // grace can never take a round the opponent has already won.
  if (Date.now() > round.endsAt + DUEL_CLAIM_GRACE_MS) return;

  const events = parseInputLog(rawEvents);
  checkReach(events, duel.settings.durationMs);
  const verified = verifyRun(
    {
      board: decodeBoard(round.puzzle.board, ENGINE_ROWS),
      queue: round.puzzle.queue,
      hold: round.puzzle.hold,
    },
    seat.handling,
    events,
  );
  if (!solvedUnderPolicy(verified.attack, verified.clears, round.puzzle, "duel round")) {
    throw new InvalidRunError("That log does not solve this round");
  }

  round.winnerId = playerId;
  endRound(duel, playerId, "solved");
}

// ── Rush ─────────────────────────────────────────────────────────────────────

/**
 * A rush duel: one stack of puzzles, one clock, two players moving through it
 * at their own pace.
 *
 * The stack is derived from a seed this process picks and never sends, and
 * puzzles leave it one at a time, so neither player can see what is coming —
 * the same property {@link pickPuzzle} gets from choosing late. Deriving it
 * with `rushSequence` is also what makes "the same puzzles for both" a fact
 * rather than an intention: there is one array, and two positions into it.
 */
interface RushMatch {
  readonly sequence: readonly Puzzle[];
  /** One deadline for the whole match. A rush has no per-puzzle clock. */
  readonly endsAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

function startRushMatch(duel: Duel): void {
  const seed = (Math.random() * 0x1_0000_0000) >>> 0;
  const rush: RushMatch = {
    sequence: rushSequence(poolFor(duel), seed, rushDuelLength(duel.settings.durationMs)),
    endsAt: Date.now() + duel.settings.durationMs,
    timer: null,
  };
  duel.rush = rush;
  duel.phase = "playing";
  for (const seat of duel.seats) {
    seat.position = 0;
    seat.skipsLeft = RUSH_SKIPS;
  }

  // Ended a grace after the buzzer, for the reason a round outlives its own:
  // a solve made in time but read a hop late has to still find a match here.
  rush.timer = setTimeout(() => endRushMatch(duel), duel.settings.durationMs + DUEL_CLAIM_GRACE_MS);
  // Sent one seat at a time, not broadcast: from the second solve onwards the
  // two are on different puzzles, and this is the message that says which.
  for (const seat of duel.seats) sendRushPuzzle(duel, seat);
}

/** The puzzle this player is on, addressed to them and to nobody else. */
function sendRushPuzzle(duel: Duel, seat: Seat): void {
  const rush = duel.rush;
  if (!rush) return;
  // Nothing new after the buzzer. The match is kept alive for the grace so a
  // last solve can be read, not so the stack can creep forward once the clock
  // the player is watching has run out.
  if (Date.now() > rush.endsAt) return;
  const puzzle = rush.sequence[seat.position];
  send(seat.socket, {
    type: "rush",
    index: seat.position,
    // Null rather than an ending: the stack is spent but the clock is not, and
    // the opponent can still be catching up.
    puzzle: puzzle ? playerPrompt(puzzle) : null,
    endsAt: rush.endsAt,
    solved: seat.score,
    skipsLeft: seat.skipsLeft,
    duel: view(duel),
  });
}

function advanceRush(duel: Duel, seat: Seat): void {
  seat.position++;
  sendRushPuzzle(duel, seat);
}

/**
 * Reads a rush claim against the puzzle that player is on, and moves them on.
 *
 * Nothing in here may await, for {@link awardClaim}'s reason and one of its
 * own: the deadline is checked here and enforced by a timer, so an await
 * between the check and the increment would let a solve be counted after
 * `matchOver` had already gone out with the final score in it.
 *
 * A rush claim never ends the match. Only the clock does.
 */
function awardRushClaim(duel: Duel, seat: Seat, position: number, rawEvents: unknown): void {
  const rush = duel.rush;
  if (!rush) return;
  // Which puzzle of the stack this log was played on. A mismatch is a log from
  // before a skip, or from before a rematch re-seated everyone at zero.
  if (position !== seat.position) {
    throw new InvalidRunError("That log was played on another puzzle");
  }
  if (Date.now() > rush.endsAt + DUEL_CLAIM_GRACE_MS) return;
  const puzzle = rush.sequence[seat.position];
  if (!puzzle) return;

  const events = parseInputLog(rawEvents);
  checkReach(events, duel.settings.durationMs);
  const verified = verifyRun(
    {
      board: decodeBoard(puzzle.board, ENGINE_ROWS),
      queue: puzzle.queue,
      hold: puzzle.hold,
    },
    seat.handling,
    events,
  );
  if (!solvedUnderPolicy(verified.attack, verified.clears, puzzle, "duel rush")) {
    throw new InvalidRunError("That log does not solve this puzzle");
  }

  seat.score++;
  advanceRush(duel, seat);
  // The opponent is owed the score and nothing more. Which puzzle this player
  // reached would tell them what is coming, and their board is never sent.
  send(opponentOf(duel, seat.player.id)?.socket ?? null, { type: "duel", duel: view(duel) });
}

/**
 * Gives up on a puzzle and takes the next one.
 *
 * Bounded, because it is the only way off a puzzle a player cannot see the
 * answer to, and unbounded it would be a way to riffle the stack for the easy
 * ones. {@link RUSH_SKIPS} is the same allowance a single-player rush gives,
 * for the same reason.
 */
function skipRushPuzzle(duel: Duel, seat: Seat): void {
  const rush = duel.rush;
  if (!rush || seat.position >= rush.sequence.length) return;
  if (seat.skipsLeft <= 0) throw new InvalidRunError(`A rush allows ${RUSH_SKIPS} skips`);
  seat.skipsLeft--;
  advanceRush(duel, seat);
}

/** Whoever has the higher score, in either mode; level scores are a draw. */
function leaderOf(duel: Duel): string | null {
  const [first, second] = [...duel.seats].sort((a, b) => b.score - a.score);
  if (!first) return null;
  return second && second.score === first.score ? null : first.player.id;
}

function endRushMatch(duel: Duel): void {
  finish(duel, leaderOf(duel), "expired");
}

// ── Rematches ────────────────────────────────────────────────────────────────

/** Deals the first round, or the whole stack. The one place the modes fork. */
function startMatch(duel: Duel): void {
  if (duel.settings.mode === "rush") startRushMatch(duel);
  else startRound(duel);
}

/** Whether asking to go again would still mean anything. */
function rematchStands(duel: Duel | undefined, now = Date.now()): duel is Duel {
  if (!duel || duel.phase !== "over" || duel.finishedAt === null) return false;
  return now - duel.finishedAt < DUEL_REMATCH_TTL_MS;
}

/** Both of them have asked, and both are still here to play it. */
function bothWantRematch(duel: Duel): boolean {
  return bothSeated(duel) && duel.seats.every((seat) => seat.wantsRematch);
}

/**
 * Notes that a player wants to go again, and starts the match if that was the
 * second of them.
 *
 * An offer, never an order: one player asking changes nothing except what the
 * other is told. That is also why asking twice is asking once — it says "I am
 * willing", which is not a thing that can be said harder.
 */
function offerRematch(duel: Duel, seat: Seat): void {
  if (seat.wantsRematch) return;
  seat.wantsRematch = true;
  // Both ends, always: the asker needs to see their ask land, and the opponent
  // needs to know they are being asked rather than staring at a dead button.
  broadcast(duel, { type: "duel", duel: view(duel) });
  if (bothWantRematch(duel)) restart(duel);
}

/**
 * Plays the finished match again: the same duel, from nothing.
 *
 * The same seats and the settings the host originally chose, because that is
 * what both players just agreed to; a fresh puzzle or a fresh stack, because
 * one already solved is not a match. Progress, positions and skips are dealt
 * out by the start itself, so this only undoes what a match accumulates.
 */
function restart(duel: Duel): void {
  duel.finishedAt = null;
  duel.roundsPlayed = 0;
  for (const seat of duel.seats) {
    seat.score = 0;
    seat.wantsRematch = false;
  }
  startMatch(duel);
}

// ── Commands ─────────────────────────────────────────────────────────────────

/**
 * Bounds a rule set and refuses one no puzzle answers.
 *
 * The bounding is shared with the client; the pool check cannot be, because
 * only this side holds the archive. Refusing here means "deals from an empty
 * pool" is not a state the referee has to survive — every later reader of
 * duel.settings is looking at rules something matched.
 */
function requirePlayableRules(input: unknown): DuelSettings {
  const settings = sanitizeSettings(input);
  const have = poolSizeFor(settings);
  const need = puzzlesNeededFor(settings);
  if (have < need) {
    // Named numbers, because "no" is not actionable and the host has two ways
    // out of this: widen the band, or ask for a shorter match.
    throw new InvalidRunError(
      have === 0
        ? "No puzzle in the archive matches those rules"
        : `Those rules need ${need} puzzles and leave ${have} — widen the band or shorten the match`,
    );
  }
  return settings;
}

/** `paid` is whether {@link readCommand} has already charged the claim budget. */
function handle(socket: ServerWebSocket<SocketData>, command: DuelCommand, paid: boolean): void {
  const { session } = socket.data;
  const current = socket.data.duelId ? duels.get(socket.data.duelId) : undefined;

  switch (command.type) {
    case "open": {
      if (isUnfinished(current)) throw new InvalidRunError("You are already in a duel");
      const mine = [...duels.values()].filter((duel) => duel.hostId === session.player.id);
      if (mine.length >= MAX_OPEN_PER_PLAYER) {
        throw new InvalidRunError("You already have too many lobbies open");
      }
      const settings = requirePlayableRules(command.settings);
      releaseFinished(socket, current);
      const duel: Duel = {
        id: crypto.randomUUID().slice(0, 8),
        guildId: session.guildId,
        settings,
        hostId: session.player.id,
        createdAt: Date.now(),
        phase: "lobby",
        seats: [takeSeat(session.player, socket, sanitizeHandling(command.handling))],
        round: null,
        rush: null,
        intermission: null,
        dealt: new Set(),
        roundsPlayed: 0,
        finishedAt: null,
      };
      duels.set(duel.id, duel);
      socket.data.duelId = duel.id;
      send(socket, { type: "duel", duel: view(duel) });
      announceLobbies(duel.guildId);
      return;
    }

    case "join": {
      if (isUnfinished(current)) throw new InvalidRunError("You are already in a duel");
      const duel = duels.get(String(command.duelId));
      if (!duel || duel.phase !== "lobby") throw new InvalidRunError("That lobby is gone");
      if (duel.guildId !== session.guildId) throw new InvalidRunError("That lobby is gone");
      if (duel.seats.length >= DUEL_PLAYERS) throw new InvalidRunError("That lobby is full");
      if (seatOf(duel, session.player.id)) throw new InvalidRunError("You are already in it");

      releaseFinished(socket, current);
      duel.seats.push(takeSeat(session.player, socket, sanitizeHandling(command.handling)));
      socket.data.duelId = duel.id;
      broadcast(duel, { type: "duel", duel: view(duel) });
      announceLobbies(duel.guildId);
      return;
    }

    case "configure": {
      // Host-only and lobby-only, in that order, so a guest poking at it is
      // told they are not the host rather than that the match has begun.
      if (!current) throw new InvalidRunError("You are not in a duel");
      if (current.hostId !== session.player.id) {
        throw new InvalidRunError("Only the host sets the rules");
      }
      if (current.phase !== "lobby") {
        // Two different situations wearing one sentence otherwise: a match in
        // progress, and one that is over and waiting on a rematch. The second
        // is the one a host is actually likely to hit, having just watched the
        // result and reached for the rules before asking to go again.
        throw new InvalidRunError(
          current.phase === "over"
            ? "That match is over — the rules are set when the room opens"
            : "It has already started",
        );
      }
      // Replaced rather than edited in place: a half-applied rule set is a
      // state no reader of this duel should ever be able to observe.
      current.settings = requirePlayableRules(command.settings);
      broadcast(current, { type: "duel", duel: view(current) });
      announceLobbies(current.guildId);
      return;
    }

    case "ready": {
      if (!current) throw new InvalidRunError("You are not in a duel");
      if (current.hostId !== session.player.id) throw new InvalidRunError("Only the host starts it");
      if (current.phase !== "lobby") throw new InvalidRunError("It has already started");
      if (current.seats.length < DUEL_PLAYERS) throw new InvalidRunError("Nobody has joined yet");
      startMatch(current);
      return;
    }

    case "rematch": {
      // One message for a duel that is gone, an offer that has lapsed and a
      // match still being played: what the player asked for is not on offer,
      // and which of the three it is is not theirs to act on. Refused here as
      // well as swept on a timer, so the deadline the view hands the client is
      // the one the referee actually keeps.
      if (!rematchStands(current)) throw new InvalidRunError("There is no match to play again");
      const seat = seatOf(current, session.player.id);
      if (seat) offerRematch(current, seat);
      return;
    }

    case "claim": {
      if (!current || current.phase !== "playing") return;
      if (!paid && !withinClaimRate(socket)) throw new InvalidRunError("Too many claims at once");
      if (current.settings.mode !== "rush") {
        // Between rounds there is no round to claim. Refused out loud rather
        // than dropped, so a claim that lost the race is told it lost — and so
        // "the referee read this and turned it down" stays distinguishable
        // from "this never arrived", which is the only thing that makes a
        // count of round endings worth anything.
        if (!current.round) throw new InvalidRunError("That round is over");
        awardClaim(current, session.player.id, command.position, command.events);
        return;
      }
      const seat = seatOf(current, session.player.id);
      if (seat) awardRushClaim(current, seat, command.position, command.events);
      return;
    }

    case "skip": {
      if (!current || current.phase !== "playing") return;
      if (current.settings.mode !== "rush") return;
      const seat = seatOf(current, session.player.id);
      if (seat) skipRushPuzzle(current, seat);
      return;
    }

    case "progress": {
      if (!current || current.phase !== "playing") return;
      // How far along, never the board: a board part-way through a puzzle is a
      // partial solution to it, and losing must not come with a hint.
      //
      // Bounded rather than forwarded, because this is the one frame one client
      // writes and another renders, and a socket frame meets no middleware on
      // the way through.
      send(opponentOf(current, session.player.id)?.socket ?? null, {
        type: "opponent",
        progress: sanitizeProgress(command.progress),
      });
      return;
    }

    case "leave": {
      if (current) depart(current, session.player.id);
      socket.data.duelId = null;
      // Back to looking for a room, with whatever list they had before this one.
      send(socket, { type: "lobbies", open: openLobbies(session) });
      return;
    }
  }
}

/** A duel a player cannot walk out of just by opening or joining another. */
function isUnfinished(duel: Duel | undefined): duel is Duel {
  return duel !== undefined && duel.phase !== "over";
}

/**
 * Walks a player out of the match they have already finished.
 *
 * Opening or joining another duel is how a player declines a rematch, so it
 * cannot be refused as "you are already in a duel". It happens only once the
 * new duel is certain: a refused open must not cost somebody an offer that was
 * standing when they asked.
 */
function releaseFinished(socket: ServerWebSocket<SocketData>, duel: Duel | undefined): void {
  if (!duel || duel.phase !== "over") return;
  depart(duel, socket.data.session.player.id);
  // `depart` unseats this socket before dropping the duel, so it is the one
  // socket `discard` cannot reach.
  socket.data.duelId = null;
}

/** A player left, by command or because their socket closed. */
function depart(duel: Duel, playerId: string, cause: "leave" | "disconnect" = "leave"): void {
  if (duel.phase === "lobby") {
    announceLobbies(duel.guildId);
    duel.seats = duel.seats.filter((seat) => seat.player.id !== playerId);
    if (duel.seats.length === 0 || duel.hostId === playerId) {
      duels.delete(duel.id);
      broadcast(duel, { type: "matchOver", winnerId: null, reason: "forfeit", duel: view(duel) });
      return;
    }
    broadcast(duel, { type: "duel", duel: view(duel) });
    return;
  }
  const seat = seatOf(duel, playerId);
  if (seat) seat.socket = null;
  if (duel.phase === "over") {
    // Nothing left to forfeit — only an offer to withdraw. It dies with the
    // player who left, so the one still here is never sat waiting on somebody
    // who is already gone.
    dropRematch(duel);
    return;
  }
  if (cause === "disconnect" && goingAway === "handover") {
    // The new listener cannot restore this process's match. A dropped socket
    // during a drain is therefore a no contest, not a forfeit: send the other
    // player to the new process without a result. An explicit leave still
    // concedes the match, even while draining.
    cancel(duel);
    for (const remaining of duel.seats) {
      if (remaining.socket) sendAway(remaining.socket, "handover");
    }
    return;
  }
  // Mid-match, leaving hands the match to whoever stayed. A grace period for a
  // dropped connection is the next slice; until it exists this is correct, just
  // unkind to bad wifi.
  finish(duel, opponentOf(duel, playerId)?.player.id ?? null, "forfeit");
}

// ── The socket ───────────────────────────────────────────────────────────────

function withinRate(socket: ServerWebSocket<SocketData>): boolean {
  const now = Date.now();
  const data = socket.data;
  if (now - data.windowStartedAt > RATE_WINDOW_MS) {
    data.windowStartedAt = now;
    data.windowCount = 0;
    data.claimCount = 0;
  }
  data.windowCount++;
  return data.windowCount <= RATE_LIMIT;
}

/**
 * The claim budget inside the window {@link withinRate} keeps.
 *
 * Refused rather than closed: a client sending too many claims is far more
 * likely to be a bug than an attack, and closing the socket would forfeit a
 * match over it. The cost of a refusal is a comparison; the cost of reading the
 * claim is the replay, which is the thing being rationed.
 */
function withinClaimRate(socket: ServerWebSocket<SocketData>): boolean {
  socket.data.claimCount++;
  return socket.data.claimCount <= CLAIM_LIMIT;
}

/**
 * Parses a frame, charging a long one to the claim budget first.
 *
 * Before the parse rather than after it, because by then the parse has been
 * paid for: this is what keeps {@link DUEL_FRAME_BYTES_MAX} from being
 * {@link RATE_LIMIT} half-megabyte parses a window.
 */
function readCommand(
  socket: ServerWebSocket<SocketData>,
  raw: string | Buffer,
): { command: DuelCommand; paid: boolean } {
  const long = Buffer.byteLength(raw) > CHATTER_FRAME_BYTES;
  if (long && !withinClaimRate(socket)) throw new InvalidRunError("Too many claims at once");
  const command = JSON.parse(String(raw)) as DuelCommand;
  if (long && command.type !== "claim") throw new InvalidRunError("That message is too long");
  return { command, paid: long };
}

export const duelSocket = {
  idleTimeout: IDLE_TIMEOUT_S,
  maxPayloadLength: DUEL_FRAME_BYTES_MAX,

  open(socket: ServerWebSocket<SocketData>) {
    // The lifecycle refuses an upgrade that arrives once the process is going
    // away, but it can only look before the route runs, and the route awaits
    // the token check before it upgrades. An upgrade that arrived just before
    // the drain is upgraded just after it, and lands here.
    //
    // Sent away before it touches the registry. A player whose match is on
    // this process and who opens a second tab would ordinarily lose the first
    // tab to it, and with it the match; while handing over, the second tab
    // would have reached the new process had it been a moment later, and the
    // match here would have carried on — so that is what happens.
    if (goingAway) {
      sendAway(socket, goingAway);
      return;
    }
    const playerId = socket.data.session.player.id;
    const previous = socketsByPlayer.get(playerId);
    // One socket per player: a second tab would otherwise hold both seats, or
    // race the first tab's claims.
    if (previous && previous !== socket) previous.close(1000, "Opened elsewhere");
    socketsByPlayer.set(playerId, socket);
    const { session } = socket.data;
    send(socket, {
      type: "welcome",
      playerId,
      open: openLobbies(session),
      inServer: session.guildId !== null,
    });
  },

  message(socket: ServerWebSocket<SocketData>, raw: string | Buffer) {
    if (!withinRate(socket)) {
      socket.close(1008, "Too many messages");
      return;
    }
    try {
      const { command, paid } = readCommand(socket, raw);
      handle(socket, command, paid);
    } catch (error) {
      // A bad frame is one player's problem. It never ends the match, and it
      // never reaches the other player.
      const message =
        error instanceof InvalidRunError || error instanceof SyntaxError
          ? error.message
          : "That did not work";
      send(socket, { type: "error", message });
    }
    // Whatever that command was, a socket it left outside a match — a leave, a
    // forfeit — has nothing left to wait for on a process that is leaving.
    if (goingAway && !inMatch(socket)) sendAway(socket, goingAway);
  },

  close(socket: ServerWebSocket<SocketData>) {
    const playerId = socket.data.session.player.id;
    if (socketsByPlayer.get(playerId) === socket) socketsByPlayer.delete(playerId);
    const duel = socket.data.duelId ? duels.get(socket.data.duelId) : undefined;
    if (duel) depart(duel, playerId, "disconnect");
  },
};

/**
 * Answers the upgrade, before Hono ever sees the request.
 *
 * It has to happen here rather than in a route. Discord serves the activity
 * under `/.proxy`, and the middleware that strips that prefix re-dispatches
 * through a *copy* of the request — which Bun will not upgrade, because it
 * binds the socket to the object it was handed. Recognising the path here, on
 * the original request, works under either prefix. A second route registered
 * at `/.proxy/api/duel` would not, and would sit outside every rate limiter
 * besides, since `app.use("/api/*")` does not match a proxied path.
 *
 * The token travels as a query parameter because a browser cannot set headers
 * on a WebSocket handshake. It is the same signed session token every other
 * route takes, and `readSession` already accepts a bare string.
 */
export async function openDuelSocket(
  request: Request,
  server: DuelServer | undefined,
  url: URL,
): Promise<Response> {
  if (!server) {
    return Response.json({ error: "Expected a WebSocket upgrade" }, { status: 400 });
  }
  let session: Session;
  try {
    session = await readSession(url.searchParams.get("token") ?? undefined);
  } catch {
    return Response.json({ error: "Not signed in" }, { status: 401 });
  }
  // The upgrade is answered before Hono, so the gate every other route stands
  // behind never sees it. Every guest is one player here, and a player has one
  // socket: a second guest would close the first one's match.
  if (isPracticeGuest(session)) {
    return Response.json({ error: GUEST_REFUSAL }, { status: 403 });
  }
  const data: SocketData = {
    session,
    duelId: null,
    windowStartedAt: Date.now(),
    windowCount: 0,
    claimCount: 0,
  };
  if (server.upgrade(request, { data })) return new Response(null);
  return Response.json({ error: "Expected a WebSocket upgrade" }, { status: 400 });
}

/**
 * Drops what nobody is in: lobbies nobody joined, and finished matches nobody
 * went back into. Called on a timer by the server.
 *
 * A rematch offer needs no timer of its own precisely because this exists. The
 * cost is that the offer outlives its deadline by up to one sweep, which is why
 * {@link rematchStands} checks the clock rather than trusting the registry.
 */
export function sweepDuels(now = Date.now()): number {
  let swept = 0;
  for (const duel of [...duels.values()]) {
    if (duel.phase === "lobby" && now - duel.createdAt >= DUEL_LOBBY_TTL_MS) {
      broadcast(duel, { type: "matchOver", winnerId: null, reason: "forfeit", duel: view(duel) });
      discard(duel);
      announceLobbies(duel.guildId);
      swept++;
      continue;
    }
    if (duel.finishedAt !== null && now - duel.finishedAt >= DUEL_REMATCH_TTL_MS) {
      dropRematch(duel);
      swept++;
    }
  }
  return swept;
}

/** Test seam: the registry is process-local and otherwise unreachable. */
export function resetDuels(): void {
  for (const duel of duels.values()) {
    if (duel.round?.timer) clearTimeout(duel.round.timer);
    if (duel.rush?.timer) clearTimeout(duel.rush.timer);
    if (duel.intermission) clearTimeout(duel.intermission);
  }
  for (const timer of lobbyNews.values()) clearTimeout(timer);
  lobbyNews.clear();
  duels.clear();
  socketsByPlayer.clear();
  goingAway = null;
}

// ── Going away ───────────────────────────────────────────────────────────────

/** Whether this socket's player is in a match being played right now. */
function inMatch(socket: ServerWebSocket<SocketData>): boolean {
  const duel = socket.data.duelId ? duels.get(socket.data.duelId) : undefined;
  return duel?.phase === "playing";
}

/** What a deploy would cut short, for the status file. Counts only. */
export function duelCounts(): { duelsInMatch: number; lobbies: number } {
  let duelsInMatch = 0;
  let lobbies = 0;
  for (const duel of duels.values()) {
    if (duel.phase === "playing") duelsInMatch++;
    else if (duel.phase === "lobby") lobbies++;
  }
  return { duelsInMatch, lobbies };
}

/**
 * The handover: every socket not in a match is closed with 1012 "handover",
 * every connected match is kept to its end, and none is played again here.
 * A match whose socket drops is cancelled without a result, because a
 * reconnect cannot return to this process. A socket that opens from now on
 * is closed the same way as soon as it opens.
 *
 * Lobbies and finished matches are dropped from the registry *before* their
 * sockets close, quietly. Closing a host's socket with its lobby still
 * registered would run `depart`, which broadcasts a forfeit to the guest an
 * instant before the guest is sent away too — a result for a match nobody
 * played.
 */
export function drainDuels(): void {
  goingAway = "handover";
  for (const duel of [...duels.values()]) {
    if (duel.phase !== "playing") discard(duel);
  }
  for (const socket of [...socketsByPlayer.values()]) {
    if (!inMatch(socket)) sendAway(socket, "handover");
  }
}

/**
 * The stop: every socket closed with 1012 "restart", matches included, and
 * any that opens in the moment before the process exits closed the same way
 * rather than left to die with it.
 *
 * The registry is emptied first, for the reason {@link drainDuels} empties the
 * lobbies: closing one player's socket with their match still registered
 * would hand the other a forfeit win, and a restart is nobody's forfeit.
 */
export function closeEveryDuel(): void {
  goingAway = "restart";
  const sockets = [...socketsByPlayer.values()];
  for (const duel of [...duels.values()]) cancel(duel);
  for (const socket of sockets) sendAway(socket, "restart");
}

/**
 * Puzzles this player is being asked to solve right now.
 *
 * The archive hands out solutions freely and a round names its puzzle, so
 * without this a duellist can look the answer up mid-round. It closes the lazy
 * path and nothing more: `data/puzzles.json` ships in a public repository, so
 * a determined player already has every answer on disk and never makes the
 * request this blocks. Tidiness, not a boundary.
 */
export function puzzlesInPlayFor(playerId: string): ReadonlySet<number> {
  const socket = socketsByPlayer.get(playerId);
  const duel = socket?.data.duelId ? duels.get(socket.data.duelId) : undefined;
  if (!duel || duel.phase !== "playing") return new Set();
  if (duel.round) return new Set([duel.round.puzzle.id]);
  const seat = seatOf(duel, playerId);
  // A rush hides the stack ahead too: knowing what is coming is worth as much
  // as knowing the answer to what is here.
  const ahead = duel.rush?.sequence.slice(seat?.position ?? 0) ?? [];
  return new Set(ahead.map((puzzle) => puzzle.id));
}
