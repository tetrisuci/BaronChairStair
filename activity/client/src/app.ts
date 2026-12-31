/**
 * Application wiring.
 *
 * Builds the sheet, runs one attempt at a time, and swaps the rails over to the
 * sign-off when the attempt ends. Everything it knows about the outside world
 * arrives through `Connection`; everything the player changes goes back through
 * `SettingsStore`.
 */

import { BOARD_HEIGHT, type PuzzlePrompt, type SolutionStep } from "@shared/puzzle";
import { attachPointerPlay, type PointerPlayHandle } from "./game/pointer";
import type { Handling } from "@shared/tetris/handling";
import type { InputEvent } from "@shared/tetris/verify";
import type { Connection } from "./discord";
import type {
  DailyEntry,
  DailyResponse,
  GalleryLine,
  PuzzleHistoryVersion,
  RetryNotice,
  RushState,
  StoredRun,
  SubmitResponse,
} from "./api";
import type { ArchiveListing } from "@shared/puzzle";
import { filterArchive } from "@shared/archive-filter";
import { ApiError, DAILY_STALE_STATUS, TOO_MANY_STATUS } from "./api";
import { CLIENT_BUILD_ID, type PlayState } from "./build-id";
import { InputRouter } from "./game/input";

import { type LocalAction, keyName } from "@shared/keybinds";
import { RushSession, rushHandInDeadline, type RushSummary } from "./game/rush";
import { PuzzleRun, type RunSnapshot } from "./game/runner";
import { createDailyBoard } from "./ui/daily-board";
import { createDiscoveryBoard } from "./ui/discovery-board";
import { createSolutionsPanel } from "./ui/solutions";
import { createProfile } from "./ui/profile";
import { createLeaderboards } from "./ui/leaderboards";
import { playerAvatar } from "./ui/avatar";
import { createSolutionsMenu } from "./ui/solutions-menu";
import { createHome } from "./ui/home";
import type { DailyTier } from "@shared/daily";
import { activeRun, type PlayMode } from "./game/active-run";
import { SolutionPlayer } from "./game/solution-player";
import { BoardRenderer } from "./render/board";
import type { SettingsStore } from "./settings";
import { createCredits, createMasthead } from "./ui/chrome";
import { el, formatCountdown, panel, replaceChildren } from "./ui/dom";
import { createHud } from "./ui/hud";
import {
  createLeaderboardPanel,
  createVerdictBadge,
  createVerdictPanel,
  type Unsaved,
} from "./ui/results";
import { createExplorer } from "./ui/explorer";
import { createAlternates } from "./ui/alternates";
import { createExploreTabs } from "./ui/explore-tabs";
import { createBuilder, type Builder } from "./ui/builder";
import type { SubmissionVerdict } from "./ui/builder-submit";
import type { SubmissionBody } from "./ui/builder-state";
import { createSittings, type Sittings } from "./sittings";
import { createStartedPuzzles, type StartedPuzzles } from "./started";
import {
  createUnsentSolves,
  type DailyHandIn,
  isFinalRefusal,
  isSameHandIn,
  type UnsentSolve,
  type UnsentSolves,
} from "./unsent";
import { lockedPuzzleIds } from "./daily-lock";
import { afterMatchNote, DuelClient, type DuelClosure } from "./game/duel";
import {
  createDuelIntro,
  createDuelLobby,
  createDuelPanel,
  createDuelResult,
} from "./ui/duel";
import {
  createRushBoard,
  createRushRecords,
  createRushIntro,
  createRushPanel,
  createRushResultCard,
} from "./ui/rush";
import { createSettingsDialog } from "./ui/settings-dialog";
import { createSiteVisibilityRow } from "./ui/site-visibility-row";
import type { ShareFields } from "./ui/share";
import { createUpdateNotice, type UpdateNotice } from "./ui/update-chip";
import { createSessionNotice, type SessionNotice } from "./ui/session-notice";
import { guestPanel, noServerPanel } from "./ui/welcome";

/** A puzzle on the table, and whether playing it counts; see `App.sheet`. */
type Sheet = ScoredSheet | PracticeSheet;

interface SheetBase {
  readonly puzzle: PuzzlePrompt;
  readonly solution: readonly SolutionStep[] | null;
}

/** One of the day's tiers: a solve is filed. */
interface ScoredSheet extends SheetBase {
  readonly scored: true;
  /**
   * The day it was dealt on, which is the day it is filed under.
   *
   * Kept with the sheet rather than read from `daily` when the run ends. A
   * refused filing reads the day again, and another tier dealt from the old
   * day can still be on the board when it does: read from `daily`, that sheet
   * was filed under the new day and replayed against a puzzle the player never
   * saw, which records a miss on it.
   */
  readonly day: number;
}

/** Practice, a replay, a solution being stepped through: nothing is filed. */
interface PracticeSheet extends SheetBase {
  readonly scored: false;
}

const COUNTDOWN_TICK_MS = 1000;
/** Fast enough for a tenth-of-a-second stopwatch to look like one. */
const CLOCK_TICK_MS = 100;
const TOAST_MS = 2200;
/** What a hand-in says while it waits out a restart. */
const RECONNECTING = "Reconnecting…";
/** The same for a hand-in told to slow down, which can wait most of a minute. */
const WAITING_ITS_TURN = "Busy right now — sending again in a moment…";
/** For a sentence that arrives unasked and is the only word on its subject. */
const LONG_TOAST_MS = 7000;
/**
 * How long before the day is asked for again when the last answer did not bring
 * a new one: the server is away, or this clock is ahead of the server's.
 */
const DAY_REREAD_MS = 30_000;
const DAY_ENDED = "That day has ended — today's puzzles are on Home";

/**
 * How long the verdict badge stays on a board that has a solution to read.
 *
 * Long enough to take in "Solved!" and the score under it; short enough that
 * anybody who came to step through the answer never has to dismiss it. The duel
 * clears at 900ms and the rush at 380ms — this one carries a number, so it sits
 * a little longer than either.
 */
const BADGE_LINGER_MS = 1800;

export class App {
  private readonly masthead = createMasthead(() => this.showHome());
  private readonly credits = createCredits();
  private readonly hud = createHud({
    onUndo: () => this.stepHistory("undo"),
    onRedo: () => this.stepHistory("redo"),
  });
  private readonly badge = createVerdictBadge();
  private readonly leaderboard = createLeaderboardPanel();
  private readonly dailyBoard = createDailyBoard(() => void this.enterLeaderboards());
  private readonly discoveryBoard = createDiscoveryBoard();
  /**
   * Opens a db.tetrisatuci.org link, for the settings row that hides a player
   * there. An arrow, so `connection` is read on the click rather than while the
   * fields are still being built.
   */
  private readonly openSite = (url: string): void => this.connection.openLink(url);
  private readonly profile = createProfile();
  private readonly leaderboards = createLeaderboards({
    onPlayer: (id) => void this.enterProfile(id),
  });
  private readonly solutionsMenu = createSolutionsMenu({
    onOpen: (line, puzzle) => this.stepSolution(line, puzzle),
    onVersion: (version) => this.showHistoricalSolutions(version),
    onClose: () => this.backToPuzzle(),
  });
  /** The puzzle whose solutions are being read, and its lines. */
  private solutionsFor: PuzzlePrompt | null = null;
  private solutionsLines: readonly GalleryLine[] = [];
  /** A new request, screen or Explore tab makes an older gallery opening obsolete. */
  private solutionRequest = 0;
  private solutionsHistory: readonly PuzzleHistoryVersion[] = [];
  /** The historical menu currently being read, if any. */
  private historicalSolutions: PuzzleHistoryVersion | null = null;
  private readonly canvas = el("canvas", {
    class: "field",
    attrs: { role: "img", "aria-label": "Puzzle playfield" },
  });
  private readonly renderer = new BoardRenderer(this.canvas);
  private readonly stage = el("div", { class: "stage" }, this.canvas, this.badge.element);

  /**
   * The canvas-local point for a stage-local one; the canvas centres in the stage.
   */
  private onCanvas(localX: number, localY: number): { x: number; y: number } {
    const canvasBox = this.canvas.getBoundingClientRect();
    const stageBox = this.stage.getBoundingClientRect();
    return {
      x: localX - (canvasBox.left - stageBox.left),
      y: localY - (canvasBox.top - stageBox.top),
    };
  }

  /**
   * The play area. Rush borrows it whole for its intro and its sign-off, where
   * there is no board to look at and a card marooned in one rail beside an
   * empty stage reads as something having gone wrong.
   */
  private readonly deck = el("div", { class: "deck" });
  private readonly toastNode = el("div", { class: "toast", attrs: { hidden: true } });

  private readonly input: InputRouter;
  private readonly settingsDialog;
  private readonly verdict;
  private readonly walkthrough = createSolutionsPanel();
  /**
   * The pending auto-dismiss of the verdict badge, if one is running.
   *
   * Held so it can be cancelled. A timer that outlived its badge would hide the
   * *next* one — solve, press "Play again", solve again inside the window, and
   * the second verdict vanishes on the first one's clock.
   */
  private badgeLinger: number | null = null;

  /** Owns the board's pointer lifecycle for the life of this app. */
  private readonly pointerPlay: PointerPlayHandle;

  private readonly rushPanel = createRushPanel(
    () => this.rush?.giveUp(),
    () => this.skipPuzzle(),
  );
  private readonly rushBoard = createRushBoard();
  private readonly rushRecords = createRushRecords((scope) => {
    this.rushScope = scope;
    void this.loadRushRecords();
  });
  /** Which population the record book is showing. Not a day; it never resets. */
  private rushScope: import("./api").RushScope = "global";
  private readonly rushIntro;
  private readonly rushResult;
  private readonly explorer;
  /** Explore's second tab: every alternate solution, across every puzzle. */
  private readonly alternates = createAlternates({
    onOpen: (row) => void this.openAlternate(row.puzzleId, row.solutionId),
    onClose: () => this.leaveExplorer(),
  });
  /**
   * Puzzles | Alternate solutions. Built in the constructor, after the
   * explorer it holds; the open tab is remembered for as long as the page is.
   */
  private readonly exploreTabs;
  private readonly duelIntro;
  private readonly duelLobby;
  private readonly duelResult;
  private readonly duelPanel = createDuelPanel(() => this.skipPuzzle());
  private duel: DuelClient | null = null;
  private duelState: import("@shared/duel").DuelView | null = null;
  /** The puzzle of the round being played, kept so its reveal can be mounted. */
  private duelPuzzle: PuzzlePrompt | null = null;
  /** When the next round is dealt, while a duel is between rounds. */
  private duelIntermissionAt: number | null = null;
  private duelEndsAt = 0;
  private duelTick: ReturnType<typeof setInterval> | null = null;

  private run: PuzzleRun | null = null;
  /**
   * The rush in progress, if any. While it exists it owns the board, the input,
   * and the clock, and the daily's own run is put away — the two modes share one
   * stage and must never both be driving it.
   */
  private rush: RushSession | null = null;
  /**
   * The signed ticket the rush will be handed in with, and the last moment
   * that is worth trying — kept until the server has answered the hand-in,
   * not merely until it was sent, so a restart in between costs a retry
   * rather than the run.
   */
  private rushTicket: { readonly token: string; readonly handInBy: number } | null = null;
  /** Whether the run on screen was a practice run, as opposed to the day's. */
  private rushPractice = false;
  private rushSkips = 0;
  private rushRanked = true;
  private rushState: RushState | null = null;
  private mode: PlayMode = "daily";
  private solutionPlayer: SolutionPlayer | null = null;
  private readonly home = createHome({
    // Straight onto a board. There was a chooser between the two — the same
    // three rows, one click deeper — and folding it into the front door is
    // half of what this screen is for.
    onPick: (tier) => void this.pickTier(tier),
    onRush: () => this.enterRush(),
    onDuel: () => {
      if (this.needsAccount("play 1v1")) return;
      this.enterDuel();
    },
    onExplore: () => this.enterExplorer(),
    onBuild: () => this.enterBuilder(),
  });
  /**
   * Built on first use, then kept for the session.
   *
   * Two hundred grid cells is not something a player who never opens the
   * builder should pay for at boot — and once it exists it holds the board
   * being laid out, which has to survive a trip to the front door and back.
   */
  private builder: Builder | null = null;
  /**
   * The draft being played inside the builder, and the puzzle it was compiled
   * from.
   *
   * Kept apart from `run` on purpose. A test is scored by nobody, files
   * nothing and belongs to no day, so letting it borrow the daily's run would
   * put a draft on the leaderboard's clock — and every one of `finishRun`'s
   * branches reads a `sheet` that a draft has no business having.
   */
  private builderRun: PuzzleRun | null = null;
  private builderPuzzle: PuzzlePrompt | null = null;
  /** Pointer play on the builder's grid, there only while `builderRun` is. */
  private builderPointer: PointerPlayHandle | null = null;
  private daily: DailyResponse | null = null;
  /** The read of the day under way, so everything that wants one shares it. */
  private dayRead: Promise<boolean> | null = null;
  /** When the day was last asked for, and whether an answer came. */
  private dayAsked = { at: 0, answered: false };
  /**
   * Which of the day's tiers is on the board.
   *
   * The day holds one per tier now, and only one can be played at a time — this is
   * the one the sheet, the credits, the submission and the leaderboard are all
   * about. It opens on the easy one: a day should start somewhere anybody can
   * begin, and the other two are a click away.
   */
  private dailyTier: DailyTier = "easy";
  /**
   * The daily runs whose filing is out, so a run is filed once however its
   * finish is reached.
   *
   * Per run, not one flag for the app. It was a single `submitting` boolean,
   * harmless while a filing was one round trip; with the retries a filing can
   * be out for fifteen seconds, and a second tier solved in that time hit the
   * flag and vanished — no verdict, nothing filed, and a solved scored board
   * that `restartAttempt` will not deal again.
   */
  private filingRuns: ReadonlySet<PuzzleRun> = new Set();
  /**
   * Hand-ins sent and not yet answered, of every kind — the daily filing, a
   * rush, a practice clear — retries included. Counted only so the update
   * chip stays down meanwhile; see {@link App.handingIn}.
   */
  private handInsOut = 0;
  /** Daily solves the server has not answered for, kept across the page closing. */
  private readonly unsent: UnsentSolves;
  /** The ones being sent now, first time or again, so none is sent beside itself. */
  private sendingDaily: readonly DailyHandIn[] = [];
  /** The unsent solve whose card is up, and what it was put up over; see {@link App.showsUnsent}. */
  private unsentCard: { readonly solve: UnsentSolve; readonly sheet: Sheet | null; readonly run: PuzzleRun | null } | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private countdownTimer: ReturnType<typeof setInterval> | null = null;

  /** "Update ready", in the header, when the server is serving a build this page is not. */
  private readonly updateNotice: UpdateNotice;
  /** "Your sign-in has run out", from the first request refused for it. */
  private readonly sessionNotice: SessionNotice;

  /**
   * The sheet whose tier the leaderboard panel holds, or null for none. The panel
   * names no tier, so another one's rows in it read as this puzzle's.
   */
  private boardSheet: Sheet | null = null;

  /**
   * The sheet on the table. Today's puzzle is scored; an archive sheet picked
   * up afterwards is not, so nothing a player does for fun touches the record.
   */
  private sheet: Sheet | null = null;
  private runningPuzzleId: number | null = null;
  /**
   * How long each puzzle has been open and how many restarts it has taken,
   * kept per puzzle so a detour into practice cannot reset the daily's
   * numbers — and in `localStorage`, so closing the panel cannot either.
   *
   * It was a `Map` field, which carried the clock across restarts and across
   * practice detours but not across the panel closing. A Discord activity is
   * closed and reopened constantly, and each reopen built a new app with an
   * empty map, so the clock started again from zero: struggle for ten
   * minutes, reopen, solve in thirty seconds, and the board — sorted
   * ascending on `total_ms` — filed thirty seconds. Reported by a player.
   */
  private readonly sittings: Sittings;
  /**
   * Which of the day's tiers this player has opened, across sessions.
   *
   * Assigned in the constructor rather than here because it is keyed on the
   * player, and a field initialiser cannot see a constructor parameter.
   */
  private readonly started: StartedPuzzles;
  /** When the current puzzle was put in front of the player. */
  private sheetOpenedAt = Date.now();
  /** Keeps the clock moving before the first input and between attempts. */
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private archive: readonly ArchiveListing[] | null = null;
  /**
   * Every puzzle this player has ever solved, however they solved it.
   *
   * Ticks the Explore list and decides whether a puzzle will open its
   * solutions. Refreshed whenever a solve could have added to it, because it is
   * the one piece of state on the client that a run can change.
   */
  private cleared: ReadonlySet<number> = new Set();

  /**
   * @param clientBuild this page's build, compiled in. A parameter so a test
   * can be a real build; under `bun test` the compiled one is always dev,
   * which never offers an update.
   */
  constructor(
    private readonly root: HTMLElement,
    private readonly connection: Connection,
    private readonly settings: SettingsStore,
    clientBuild: string = CLIENT_BUILD_ID,
  ) {
    this.started = createStartedPuzzles(connection.player.id);
    this.sittings = createSittings(connection.player.id);
    this.unsent = createUnsentSolves(connection.practiceOnly ? null : connection.player.id);
    this.sessionNotice = createSessionNotice(connection.signInAgain);
    connection.api.onSessionOver(() => this.sessionNotice.show());
    connection.api.onSessionRenewed(() => this.sessionNotice.hide());
    this.updateNotice = createUpdateNotice({
      clientBuild,
      api: connection.api,
      playState: () => this.playState(),
      reload: () => window.location.reload(),
    });
    this.input = new InputRouter(settings.value.keybinds, {
      onGameKey: (key, down) => {
        if (this.mode === "duel") this.duel?.input(key, down);
        else if (this.mode === "rush") this.rush?.input(key, down);
        else if (this.mode === "build") this.builderRun?.input(key, down);
        else this.run?.input(key, down);
      },
      onLocalAction: (action) => this.handleLocalAction(action),
    });

    this.settingsDialog = createSettingsDialog({
      input: this.input,
      guest: connection.practiceOnly,
      onChange: (patch) => {
        this.settings.update(patch);
        if (patch.keybinds) this.input.setKeybinds(patch.keybinds);
      },
      onClose: ({ handling }) => {
        if (handling) this.restartForNewHandling();
      },
      onReset: () => {
        this.settings.resetToDefaults();
        this.settingsDialog.open(this.settings.value.handling, this.settings.value.keybinds);
      },
      web: createSiteVisibilityRow({
        guest: connection.guest,
        load: () => connection.api.siteVisibility(),
        save: (hidden) => connection.api.setSiteHidden(hidden),
        open: this.openSite,
      }),
    });

    this.verdict = createVerdictPanel({
      onRetry: () => this.retrySheet(),
      onReplay: () => void this.replaySheet(),
      onSendAgain: () => {
        if (this.unsentCard) void this.sendUnsent(this.unsentCard.solve);
      },
      onToggleLeaderboard: () => this.toggleLeaderboard(),
      onPractice: () => void this.startPractice(),
      onBackToDaily: () => this.returnToDaily(),
      onSolutions: () => void this.openSolutions(this.sheet?.puzzle.id ?? -1),
    });

    this.rushIntro = createRushIntro(
      {
        onStart: (practice) => void this.beginRush(practice),
        onBack: () => this.leaveRush(),
      },
      this.skipKeyName(),
      connection.practiceOnly,
    );
    this.rushResult = createRushResultCard(
      () => void this.beginRush(this.rushPractice),
      () => this.leaveRush(),
      (id) => void this.openArchivePuzzle(id),
    );

    this.explorer = createExplorer({
      onChange: (filter) => {
        this.settings.update({ filter });
        this.paintExplorer();
      },
      onPlay: (id) => void this.openArchivePuzzle(id),
      onRandom: () => void this.startPractice(),
      onClose: () => this.leaveExplorer(),
    });
    this.exploreTabs = createExploreTabs(
      { puzzles: this.explorer.element, alternates: this.alternates.element },
      (tab) => {
        this.solutionRequest += 1;
        if (tab !== "alternates") return;
        if (this.connection.practiceOnly) this.alternates.signedOut(this.connection.signIn);
        else void this.loadAlternates();
      },
    );

    this.duelIntro = createDuelIntro({
      onOpen: (settings) => this.duel?.open(settings),
      onJoin: (id) => this.duel?.join(id),
      onBack: () => this.leaveDuel(),
    });
    this.duelLobby = createDuelLobby({
      onStart: () => this.duel?.ready(),
      onConfigure: (settings) => this.duel?.configure(settings),
      onLeave: () => {
        this.duel?.leave();
        this.duelState = null;
        this.showDuelIntro();
      },
    });
    this.duelResult = createDuelResult({
      onRematch: () => this.duel?.rematch(),
      onNewRoom: () => {
        // A result kept through a close has no socket left to find a room on
        // (see `keepDuelResult`), so this is pressing Duel: a new connection.
        if (!this.duel) {
          this.enterDuel();
          return;
        }
        this.duel.leave();
        this.duelState = null;
        this.showDuelIntro();
      },
      onBack: () => this.leaveDuel(),
    });

    this.settings.subscribe((next) => this.input.setKeybinds(next.keybinds));

    // Tap to rotate, drag to place, long-press to hold — on a finger or a
    // mouse, through the one run the player is looking at.
    //
    // The listener lives on the stage, not the canvas, and the whole stage is
    // one gesture surface: a drag anchors at the piece wherever it is and its
    // travel is amplified and virtual, so it may begin on the card, wander
    // far off it, and come back without ending. The sample map is the raw
    // projection onto the board's own frame — fractional and unclamped, in
    // squares — so the tracker sees sub-square travel and the run
    // decides what off-board means. Both pointers share it; only the carry
    // factor differs (a touch at {@link TOUCH_CARRY}, a mouse at 1).
    this.pointerPlay = attachPointerPlay(
      this.stage,
      {
        // The listener is on the stage, so samples are stage-local and are
        // translated into the canvas's own frame first, then to squares.
        sampleAt: (x, y) => {
          const onCard = this.onCanvas(x, y);
          const cell = this.renderer.cellSize;
          const edge = this.renderer.edgeInset;
          return {
            column: (onCard.x - edge) / cell,
            row: (this.canvas.clientHeight - edge - onCard.y) / cell,
          };
        },
        grabBase: () => this.activeRun?.grabBase(),
        carryAt: (shift) => this.activeRun?.carryAt(shift),
        settleAt: () => this.activeRun?.settleAt(),
        slamDrop: (origin) => this.activeRun?.slamDrop(origin),
        cancelCarry: () => this.activeRun?.cancelCarry(),
        // The run counts the fingers on the piece: a placement waiting out
        // its rest cannot commit under one of them.
        contactDown: () => this.activeRun?.contactDown(),
        contactUp: () => this.activeRun?.contactUp(),
        rotate: () => this.activeRun?.tap("rotateCW"),
        hold: () => this.runHold(),
        // The chord gestures share the buttons' path exactly — undo/redo
        // gating, HUD refresh, toasts — so a finger and a click cannot drift.
        undo: () => this.stepHistory("undo"),
        redo: () => this.stepHistory("redo"),
      },
      { touchTarget: this.canvas },
    );

    // The hold bay is a label, not a control; hold lives on the long-press
    // gesture and, on a keyboard, wherever the player has bound it.
  }

  // ── Boot ───────────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    this.mount();
    this.input.attach();
    window.addEventListener("resize", this.relayout);
    window.addEventListener("pagehide", this.onPageHide);
    window.addEventListener("online", this.onOnline);
    document.addEventListener("visibilitychange", this.onVisibility);
    new ResizeObserver(this.relayout).observe(this.stage);
    this.startCountdown();

    try {
      this.daily = await this.connection.api.daily();
    } catch (error) {
      this.showFatal(error);
      return;
    }

    this.showHome();
    void this.sendUnsent();
  }

  /**
   * The page is going, and this app with it — unless the browser is keeping the
   * page to come back to. Pressing Back then shows it exactly as it was left,
   * with nothing run again, so an app put away on the way out was a board that
   * took no touch and a clock that had stopped. `beforeunload` cannot tell the
   * two apart, and fires for a download too.
   */
  private readonly onPageHide = (event: PageTransitionEvent): void => {
    if (!event.persisted) this.dispose();
  };

  private readonly onOnline = (): void => void this.sendUnsent();

  private readonly onVisibility = (): void => {
    if (document.visibilityState !== "visible") return;
    void this.renewDay(true);
    // Back from signing in again in another tab, which may have sent it too.
    void this.sendUnsent();
  };

  /**
   * Whether this needs a Discord account and there is none, saying so if not.
   *
   * The server refuses a guest anyway; asked first so that a press gets a
   * sentence about what to do rather than an empty screen and an error.
   */
  private needsAccount(what: string): boolean {
    if (!this.connection.practiceOnly) return false;
    this.toast(
      this.connection.signIn ? `Sign in with Discord to ${what}` : `Open the activity in Discord to ${what}`,
    );
    return true;
  }

  /**
   * The prologue every screen shares.
   *
   * Each `enter*`/`show*` used to hand-roll these four lines, and two of the
   * screens added with the front door forgot the first one — so clicking Home
   * mid-rush left the rush running: its frame loop, its buzzer, and five
   * minutes later a filed run yanking whatever screen you had moved to. A duel
   * left the socket open while the keyboard stopped routing to it, which is a
   * forfeit nobody chose. `disposeActiveMode`'s own comment says it exists so
   * "the next mode added" is not the one that forgets; the next screen added
   * forgot, so the prologue is now one place instead of eight.
   */
  private leaveForScreen(): void {
    // `relayout` draws the solution player in preference to the live board, so
    // a reader who stepped a solution and then went anywhere else had that
    // board painted over whatever they went to.
    this.solutionPlayer = null;
    this.disposeActiveMode();
    this.mode = "daily";
    this.input.setGameInputEnabled(false);
    this.badge.hide();
  }

  /**
   * The front door: the day's tiers, where else to go, and a board.
   *
   * Every mode leaves through here and the activity opens on it, so it is the
   * screen most often looked at and the one that had least on it. It is now
   * also the chooser — pressing one of the day's sheets goes straight to a board.
   */
  private showHome(): void {
    if (!this.daily) return;
    this.leaveForScreen();
    this.paintHome();
    const { practiceOnly, signIn, noServer } = this.connection;
    if (practiceOnly) {
      this.home.mountBoard(guestPanel(signIn));
    } else {
      this.home.mountBoard(
        ...(noServer ? [noServerPanel()] : []),
        this.dailyBoard.element,
        this.discoveryBoard.element,
      );
      void this.loadDiscoveries();
    }
    // `full` rather than `wide`+`fill`: two columns want the deck's whole width,
    // and they want a row exactly as tall as the screen so the board beside the
    // day can scroll inside itself instead of stretching the page.
    this.showScreen({ full: true }, this.home.element);
    void this.loadLeaderboard();
    void this.renewDay(true);
  }

  /** The day as it stands, on the home screen. Safe while it is already up. */
  private paintHome(): void {
    if (!this.daily) return;
    const { day, puzzles, streak } = this.daily;
    this.home.update(
      day,
      puzzles,
      streak,
      // What the server cannot know: a daily run is filed only when it solves,
      // so a puzzle somebody opened and walked away from looks untouched from
      // its side of the wire.
      this.startedToday(),
      new Set(this.unsent.all().filter(({ request }) => request.day === day).map(({ request }) => request.tier)),
    );
  }

  private get homeShowing(): boolean {
    return this.home.element.isConnected;
  }

  /**
   * One of the day's sheets, pressed on Home.
   *
   * The day is read again first if it has ended: a sheet dealt from the old one
   * is refused when it is handed in, however well it was played. Pressing a
   * card that has just been replaced deals nothing — the clock starts the
   * moment a puzzle is dealt, and this is not the one they chose.
   */
  private async pickTier(tier: DailyTier): Promise<void> {
    if (this.dayIsOver) {
      const day = this.daily?.day;
      const read = await this.renewDay(true);
      if (!this.homeShowing) return;
      if (!read) {
        this.toast("Could not read today's puzzles. Check your connection.");
        return;
      }
      if (this.daily?.day !== day) {
        this.toast("A new day — these are today's puzzles");
        return;
      }
    }
    this.showDailyTier(tier);
  }

  /**
   * Puts one of the day's tiers on the board.
   *
   * The single funnel for it: the sheet, the credits strip, the goal panel and
   * whether a filed run is shown all have to agree about which puzzle is in
   * front of the player, and they only do that if one place sets them.
   */
  private showDailyTier(tier: DailyTier): void {
    if (!this.daily) return;
    // Clicking the tier you are already playing is a no-op, not a restart:
    // rebuilding here would throw away an attempt in progress. It cannot fire
    // from the front door, which arrives through `leaveForScreen` with the run
    // already disposed, but the masthead and the wordmark are one press away.
    if (tier === this.dailyTier && this.run) return;
    this.dailyTier = tier;
    const entry = this.dailyEntry;
    if (!entry) return;
    this.sheet = { puzzle: entry.puzzle, solution: entry.solution, scored: true, day: this.daily.day };
    // Whatever tier it was open for, it was not this one.
    this.leaderboard.setVisible(false);
    this.credits.update(entry.puzzle);
    this.hud.setPuzzle(entry.puzzle);
    // Rebuilt rather than left alone: a filed tier puts the walkthrough in this
    // rail, and switching from it to an unplayed one would otherwise keep the
    // last puzzle's solution where the queue belongs.
    replaceChildren(
      this.hud.right,
      this.hud.panels.goal,
      this.hud.panels.queue,
    );
    // The board itself. The chooser is a screen and holds the whole deck, so
    // without this the run starts correctly and invisibly, underneath it —
    // which is what clicking a tier appeared to do: nothing.
    this.input.setGameInputEnabled(true);
    this.showPlayfield();
    // Mounted first, painted second, as everywhere else: showPlayfield relays
    // out, a relayout resizes the canvas, and resizing a canvas clears it.
    const unsent = this.unsent.find(this.daily.day, tier);
    if (entry.run) this.showFiledRun(entry.puzzle, entry.run, entry.solution);
    // Solved already, and only the sending is left. Dealt again, the player
    // would be timed on an answer they know, over the time they really made.
    else if (unsent) this.showUnsentSolve(unsent);
    else this.startRun();
  }

  // ── Practice ───────────────────────────────────────────────────────────────

  /** The day's puzzles this player has opened, by id. */
  private startedToday(): ReadonlySet<number> {
    const day = this.daily?.day ?? 0;
    return new Set(
      (this.daily?.puzzles ?? [])
        .map((entry) => entry.puzzle.id)
        .filter((id) => this.started.has(day, id)),
    );
  }

  /** The one of the day's tiers currently on the board. */
  private get dailyEntry(): DailyEntry | null {
    return this.daily?.puzzles.find((entry) => entry.tier === this.dailyTier) ?? null;
  }

  /**
   * The puzzles practice will not open. The rule lives in `daily-lock.ts`.
   *
   * Today's puzzle, while it is still the player's to file: practising it
   * before filing would be a free rehearsal for the one run that counts, so it
   * is kept out of the shuffle and shown greyed in the explorer until the
   * daily is on the board. Afterwards it is just another puzzle.
   */
  private lockedPuzzleIds(): ReadonlySet<number> {
    return lockedPuzzleIds(this.daily?.puzzles ?? []);
  }

  private async loadArchive(): Promise<readonly ArchiveListing[]> {
    if (!this.archive) {
      const { puzzles, cleared } = await this.connection.api.archive();
      this.archive = puzzles;
      this.takeCleared(cleared);
    }
    return this.archive;
  }

  /** Picks a sheet from the archive at random and plays it unscored. */
  private async startPractice(): Promise<void> {
    try {
      const archive = await this.loadArchive();
      const locked = this.lockedPuzzleIds();
      const choices = filterArchive(archive, this.settings.value.filter).filter(
        // Never the puzzle already on the table, so "random" always changes it.
        (entry) => !locked.has(entry.id) && entry.id !== this.sheet?.puzzle.id,
      );
      const pick = choices[Math.floor(Math.random() * choices.length)];
      if (!pick) {
        this.toast("Nothing matches your filters");
        return;
      }
      await this.openArchivePuzzle(pick.id);
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : "Could not open the archive");
    }
  }

  /**
   * Plays the sheet on the board again, unscored.
   *
   * Offered once a daily is filed, where "Try again" is withdrawn because the
   * run that counts is already on the leaderboard. A player who has just solved
   * one wants to try the line they thought of afterwards, or show somebody, or
   * simply enjoy it a second time — and the alternative on the card is "Random
   * puzzle", which is not this puzzle.
   *
   * Routed through `openArchivePuzzle` rather than `startRun`, because that is
   * the path that already means "play this one unscored": it sets
   * `scored: false`, so the run is not scored and no leaderboard moves. A solve
   * still goes to the clear route, which files the line it played: a second
   * line found this way reaches the puzzle's Solutions like any other.
   * `lockedPuzzleIds` lets it through — a solved sheet is not locked, and the
   * lock exists to stop a *rehearsal before filing*, which is precisely the
   * thing that has already happened here.
   */
  private async replaySheet(): Promise<void> {
    const id = this.sheet?.puzzle.id;
    if (id === undefined) return;
    // A replay starts its own clock. `sittings` is keyed by puzzle, so that a
    // detour into practice and back cannot hand the daily a fresh clock and a
    // zeroed restart tally — a free place at the top of a board sorted by time.
    // Replaying the *same* puzzle inherits that sitting, and the practice card
    // then reports the minutes since the puzzle was first opened rather than
    // the run just played.
    //
    // Safe to drop precisely here, and nowhere else: this puzzle's scored run
    // is already filed, so there is no longer a time for the tally to protect.
    // Asked rather than assumed: one that is still to be filed is refused below,
    // and used to lose its clock on the way there.
    if (!this.lockedPuzzleIds().has(id)) this.sittings.forget(this.daily?.day ?? 0, id);
    await this.openArchivePuzzle(id);
  }

  /**
   * Opens a puzzle to *read* rather than to play: the board, and every way it
   * has been solved.
   *
   * No run is started, and that is the whole difference from
   * {@link openArchivePuzzle}. There is nothing to score, nothing to file and
   * no clock — the keyboard does nothing because `activeRun` answers null with
   * no run in flight, which is the same state a duel sits in between rounds.
   *
   * Reached from the explorer, where a row says how many lines a puzzle has.
   * That is the entry point the feature needed: the panel beside the board has
   * always appeared *after* a run, so a player who wanted to see how others
   * solved something had to solve it again first.
   */
  /**
   * The player's own record.
   *
   * `leaveForScreen` rather than a hand-rolled prologue: it was extracted
   * precisely because the next screen added forgot one of its four lines, and
   * three of the existing `enter*` paths still hand-roll it. This one does not.
   *
   * Fetched on every open. It is a page somebody navigates to deliberately, the
   * numbers move whenever they play, and a cached profile that still says 0
   * after a solve reads as broken.
   */
  private async enterProfile(id?: string): Promise<void> {
    this.leaveForScreen();
    this.credits.update(null);
    // Same reason as the boards: the screen goes up on the click, not on the
    // response. Blanked rather than left showing the last profile, because
    // unlike the boards this screen's *subject* changes — leaving somebody
    // else's numbers under a new name for a round trip would be a lie rather
    // than merely stale.
    this.profile.loading();
    this.showScreen({ wide: true }, this.profile.element);
    try {
      // Back to the boards, not to wherever they were before: a profile opened
      // from a row is read *about* that row, and the reader is mid-comparison.
      const onBack = id ? () => void this.enterLeaderboards() : undefined;
      this.profile.update(await this.connection.api.profile(id), onBack, (puzzleId) =>
        void this.openSolutions(puzzleId),
      );
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : "Could not read that profile");
      // `loading()` blanked every card on the way in; without this the screen
      // reads "Reading…" for the rest of the session.
      this.profile.failed();
    }
  }

  /**
   * Every board on one page.
   *
   * Fetched on every open, like the profile: the numbers move whenever anybody
   * plays, and a cached board that still shows this morning reads as broken.
   * One request for all five — see `/api/leaderboards`.
   */
  private async enterLeaderboards(): Promise<void> {
    this.leaveForScreen();
    this.credits.update(null);
    // Shown *before* the request, not after it. Awaiting first meant a press of
    // the button did nothing at all for a whole round trip — the old screen sat
    // there, then the page appeared — which reads as the app having missed the
    // click. It is a millisecond and a half on this box and a real trip through
    // Discord's proxy from a player's browser.
    //
    // The second visit keeps the boards it already has on screen while the new
    // ones are fetched. They are the same five boards; the numbers may have
    // moved, and showing yesterday's number for 200ms is better than showing
    // nothing for 200ms.
    this.showScreen({ wide: true }, this.leaderboards.element);
    try {
      const { categories, daily } = await this.connection.api.leaderboards();
      this.leaderboards.update(categories, this.connection.player.id, daily);
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : "Could not read the boards");
    }
  }

  private async openSolutions(id: number): Promise<void> {
    if (this.needsAccount("see other players' solutions")) return;
    const request = ++this.solutionRequest;
    // The gate in `loadSolutions` reads `cleared`, which only the archive
    // fills — so without this a line opened before Explore ever was, from a
    // profile, told somebody who had solved it to solve it first.
    if (!this.cleared.has(id) && !(await this.archiveRead(request))) return;
    const loaded = await this.loadSolutions(id, request);
    if (!loaded || request !== this.solutionRequest) return;
    this.solutionsFor = loaded.puzzle;
    this.solutionsLines = loaded.solutions;
    this.solutionsHistory = loaded.versions;
    this.historicalSolutions = null;
    this.showSolutionsMenu();
  }

  /**
   * Loads the archive, and with it what this player has solved, for a gallery
   * about to be opened. False when it could not be, having said so.
   */
  private async archiveRead(request: number): Promise<boolean> {
    try {
      await this.loadArchive();
      return true;
    } catch (error) {
      if (request === this.solutionRequest) {
        this.toast(error instanceof ApiError ? error.message : "Could not load the archive");
      }
      return false;
    }
  }

  /**
   * Fetches a puzzle and its gallery behind the gates the server enforces.
   * Only a current caller may commit them or show an error: the player can
   * leave or choose another line while either request is still on the wire.
   * Null means refused, failed or superseded.
   *
   * Shared by the Solutions menu and the alternates tab, which both open a
   * puzzle's lines and must refuse the same puzzles for the same reasons.
   */
  private async loadSolutions(
    id: number,
    request: number,
  ): Promise<{
    puzzle: PuzzlePrompt;
    solutions: readonly GalleryLine[];
    versions: readonly PuzzleHistoryVersion[];
  } | null> {
    if (id < 0 || request !== this.solutionRequest) return null;
    if (this.lockedPuzzleIds().has(id)) {
      this.toast("That is one of today's — play it on the daily first");
      return null;
    }
    // The gate the server enforces, asked here too so a player gets a sentence
    // instead of a 403. Reading how other people did it is a reward for having
    // done it; the server is what makes that true rather than merely displayed.
    if (!this.cleared.has(id)) {
      this.toast("Solve it yourself first — then you can read how others did");
      return null;
    }
    try {
      const [{ puzzle }, { solutions }, { versions }] = await Promise.all([
        this.connection.api.archivePuzzle(id),
        this.connection.api.puzzleSolutions(id),
        this.connection.api.puzzleHistory(id),
      ]);
      return request === this.solutionRequest ? { puzzle, solutions, versions } : null;
    } catch (error) {
      if (request === this.solutionRequest) {
        this.toast(error instanceof ApiError ? error.message : "Could not open that puzzle");
      }
      return null;
    }
  }

  /**
   * One line from the alternates tab, straight onto the board.
   *
   * Through the puzzle's own gallery rather than a route of its own: that is
   * where the placements are, behind the gate that decides who may read them,
   * and it leaves "← All solutions" in the rail meaning what it always meant.
   * The archive is awaited first because the gate reads `cleared`, which it
   * fills — a click that beat the first listing would otherwise be refused.
   *
   * A line can leave the gallery between the list being drawn and the click —
   * an officer's edit voids it — so a miss shows the puzzle's Solutions menu
   * instead, which is the nearest thing to what was asked for.
   */
  private async openAlternate(puzzleId: number, solutionId: number): Promise<void> {
    const request = ++this.solutionRequest;
    if (!(await this.archiveRead(request))) return;
    const loaded = await this.loadSolutions(puzzleId, request);
    if (!loaded || request !== this.solutionRequest) return;
    this.solutionsFor = loaded.puzzle;
    this.solutionsLines = loaded.solutions;
    this.solutionsHistory = loaded.versions;
    this.historicalSolutions = null;
    const line = this.solutionsLines.find((one) => one.solutionId === solutionId);
    if (!line) {
      this.showSolutionsMenu();
      return;
    }
    // The prologue `showSolutionsMenu` runs before a line is picked from it.
    this.leaveForScreen();
    this.stepSolution(line);
  }

  /**
   * Fetched on every open of the tab, like the boards: lines are found all
   * day, and a list that missed the one just filed reads as broken. The rows
   * already on screen stay while the new ones come.
   */
  private async loadAlternates(): Promise<void> {
    try {
      const { alternates } = await this.connection.api.alternates();
      this.alternates.update(alternates, this.connection.player.id);
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : "Could not read the alternate solutions");
      this.alternates.failed();
    }
  }

  /**
   * The gallery as its own screen.
   *
   * It used to be a card in the rail beside the board and did not survive a
   * real puzzle: list, stepper and sentence in a 300px column, the sentence
   * clipped mid-word. Comparing lines is also the one thing a single board
   * cannot do, which is what the previews are for.
   */
  private showSolutionsMenu(): void {
    const puzzle = this.solutionsFor;
    if (!puzzle) return;
    this.historicalSolutions = null;
    this.leaveForScreen();
    this.solutionsMenu.update(
      puzzle,
      this.solutionsLines,
      this.connection.player.id,
      this.solutionsHistory,
    );
    this.credits.update(puzzle);
    this.showScreen({ wide: true }, this.solutionsMenu.element);
  }

  /**
   * One line from the menu, stepped out on the real board.
   *
   * The board is what a solution has to be read on, one placement at a time,
   * and the app already has a good one. Nothing is playable here: no run is
   * started, so `activeRun` answers null and the keyboard does nothing.
   */
  private stepSolution(line: GalleryLine, selectedPuzzle?: PuzzlePrompt): void {
    const puzzle = selectedPuzzle ?? this.solutionsFor;
    if (!puzzle) return;
    const historicalVersion = this.historicalSolutions;
    this.disposeActiveMode();
    this.mode = "daily";
    this.sheet = { puzzle, solution: line.placements, scored: false };
    this.credits.update(puzzle);
    this.hud.setPuzzle(puzzle);
    replaceChildren(this.hud.left, this.hud.panels.hold);
    // Reading, not playing: no run is started, so the deck keeps its text
    // selection rather than becoming a gesture surface.
    this.showPlayfield({ live: false });
    this.playSolution(puzzle, line.placements);
    replaceChildren(
      this.hud.right,
      this.hud.panels.goal,
      // The way back to the list, at the top of the rail where the way back
      // lives on every other screen here.
      panel(
        "Reading",
        { class: "solutions selectable" },
        el("p", { class: "note", text: this.creditFor(line) }),
        el(
          "div",
          { class: "btnrow" },
          el("button", {
            class: "btn",
            text: "← All solutions",
            on: {
              click: () =>
                historicalVersion
                  ? this.showHistoricalSolutions(historicalVersion)
                  : this.showSolutionsMenu(),
            },
          }),
        ),
      ),
      this.walkthrough.element,
    );
    // Deliberately no `show([line])`. It would fill the rail's list with a
    // single row that cannot be clicked to anywhere, under a note reading "One
    // solution on file" — one click after the menu said "4 ways through this
    // board". The line's credit is already printed in the panel above.
    //
    // Cleared rather than merely not set: the panel is one long-lived instance,
    // so a reader who came through the post-run gallery would otherwise still
    // be looking at the note that path wrote.
    this.walkthrough.readingOnly();
    this.relayout();
  }

  private showHistoricalSolutions(version: PuzzleHistoryVersion): void {
    this.historicalSolutions = version;
    this.leaveForScreen();
    this.solutionsMenu.update(
      version.puzzle,
      version.lines,
      this.connection.player.id,
      [],
      true,
    );
    this.showScreen({ wide: true }, this.solutionsMenu.element);
  }

  /**
   * Back out of the solutions, to the puzzle they are about.
   *
   * Opens the board unplayed rather than returning to whatever screen launched
   * this: a player arrives here from the results card *and* from a board they
   * were reading, and "the puzzle" is the one thing both of those mean.
   */
  private backToPuzzle(): void {
    const puzzle = this.solutionsFor;
    if (!puzzle) {
      this.showHome();
      return;
    }
    void this.openArchivePuzzle(puzzle.id);
  }

  /** Who a line belongs to, for the header over the board. */
  private creditFor(line: GalleryLine): string {
    if (line.source !== "player" || !line.finder) return "The maker's answer";
    return line.finder.id === this.connection.player.id
      ? "Your line"
      : `Found by ${line.finder.username}`;
  }

  private async openArchivePuzzle(id: number): Promise<void> {
    if (this.lockedPuzzleIds().has(id)) {
      this.toast("That is one of today's — play it on the daily first");
      return;
    }
    try {
      const { puzzle, solution } = await this.connection.api.archivePuzzle(id);
      this.sheet = { puzzle, solution, scored: false };
      this.credits.update(puzzle);
      // Unconditional. Three things open a puzzle from the archive — the
      // explorer's list, the random-practice button, and the "play it" link on
      // the rush result card — and only the first two were ever in `explore`.
      // From the rush card the mode stayed `rush`, so `activeRun` answered null
      // and the board that had just been opened took no input at all.
      this.mode = "daily";
      replaceChildren(this.hud.left, this.hud.panels.hold, this.hud.panels.progress);
      this.showPlayfield();
      this.startRun();
      this.toast(`Practice · ${puzzle.title || `sheet ${puzzle.id}`}`);
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : "Could not open that puzzle");
    }
  }

  // ── Modes ──────────────────────────────────────────────────────────────────

  /**
   * Puts away whatever was running, whichever mode it belonged to.
   *
   * The masthead buttons stay live on every screen, so any mode can be started
   * from inside any other — and nothing left behind is idle. An abandoned rush
   * keeps its own frame loop drawing to the shared canvas, disables the
   * keyboard at its buzzer and files the truncated run, which for a ranked
   * rush is the day's only one. An abandoned duel keeps the socket, the clock
   * and first claim on every keystroke. Doing it in one place is what stops
   * the next mode added from being the one that gets forgotten.
   */
  private disposeActiveMode(): void {
    this.pointerPlay.reset();
    this.run?.dispose();
    this.run = null;
    this.runningPuzzleId = null;

    this.rush?.dispose();
    this.rush = null;
    this.rushTicket = null;

    if (this.duelTick !== null) clearInterval(this.duelTick);
    this.duelTick = null;
    this.duel?.close();
    this.duel = null;
    this.duelState = null;

    this.endBuilderRun();
    // Whichever way the screen was left, the builder's board goes back to
    // being something to paint on rather than a frozen last frame with the
    // palette still hidden behind it.
    this.builder?.endTest();
  }

  // ── Explorer ───────────────────────────────────────────────────────────────

  private enterExplorer(): void {
    if (this.mode === "explore") return;
    this.disposeActiveMode();
    this.mode = "explore";
    this.badge.hide();
    this.input.setGameInputEnabled(false);
    this.paintExplorer();
    this.showScreen({ wide: true, fill: true }, this.exploreTabs.element);
    if (this.exploreTabs.active === "alternates") void this.loadAlternates();
    void this.loadArchive().then(() => this.paintExplorer()).catch((error) => {
      this.toast(error instanceof ApiError ? error.message : "Could not load the archive");
    });
  }

  private paintExplorer(): void {
    this.explorer.update(
      this.archive ?? [],
      this.settings.value.filter,
      this.lockedPuzzleIds(),
      this.cleared,
    );
  }

  private leaveExplorer(): void {
    this.disposeActiveMode();
    this.mode = "daily";
    replaceChildren(this.hud.left, this.hud.panels.hold, this.hud.panels.progress);
    this.showPlayfield();
    this.input.setGameInputEnabled(true);
    this.returnToDaily();
  }

  private returnToDaily(): void {
    if (!this.daily) return;
    // Home, not the last puzzle. Leaving a rush or a duel means leaving the
    // thing you were doing, and the front door is where the next choice gets
    // made — and where the day's tiers now are.
    this.showHome();
  }

  /**
   * The three-column layout: rails either side of a centre stage.
   *
   * Two things mount this way — the game and the builder — and only the deck
   * knows the shape, so the shape is written once here. Removing
   * `deck--screen` is half of it: without that the deck is still the one
   * stretched column a screen sits in, and the middle of three landed in it
   * alone with the rails stacked below the fold.
   */
  private showColumns(left: HTMLElement, centre: HTMLElement, right: HTMLElement): void {
    this.solutionRequest += 1;
    this.pointerPlay.reset();
    this.deck.classList.remove("deck--screen");
    // The builder mounts through here too; its rails are content, not the
    // game's chrome, and narrow.css keys the phone's board-plus-column shape
    // off this class. Each mount states its own shape.
    this.deck.classList.remove("deck--play");
    // Every mount that leaves the playfield leaves the gesture surface with it;
    // the two playfields that put it back say so themselves.
    this.deck.classList.remove("deck--gestures");
    replaceChildren(this.deck, left, centre, right);
  }

  /**
   * The play layout: the HUD rails either side of the game's canvas.
   *
   * `deck--play` is on for exactly as long as the rails hold the game's HUD —
   * narrow.css collapses the phone's three bands to board-plus-info-column
   * under it — and comes off the moment the rails change jobs, which is why
   * it lives here and not only beside `deck--screen`.
   */
  private showPlayfield(options: { live?: boolean } = {}): void {
    this.showColumns(this.hud.left, this.stage, this.hud.right);
    this.deck.classList.add("deck--play");
    // A live run is a gesture surface end to end — a drag can begin anywhere on
    // the deck, so text selection there is only ever in the way — and the
    // solutions' reading screen mounts the same board with nothing playable, so
    // it says so and keeps its selection.
    this.deck.classList.toggle("deck--gestures", options.live ?? true);
    this.relayout();
  }

  /** Swaps the falling piece into hold, wherever a run is live. */
  private runHold(): void {
    this.activeRun?.tap("hold");
  }

  /** One place that updates the undo/redo affordances after a placement. */
  private syncHistory(): void {
    const run = this.activeRun;
    this.hud.setHistory(run?.canUndo ?? false, run?.canRedo ?? false);
  }

  /**
   * The strip credits the puzzle on the board, so it says nothing when there
   * is no board.
   *
   * `showPlayfield` is the only mount that has one, and its four callers set
   * the credits in the breath before it — so blanking them belongs to the two
   * mounts that do not: every screen, and the builder. Without it the strip
   * outlives the board it describes and names yesterday's puzzle at the foot
   * of the front door.
   */
  private clearCredits(): void {
    this.credits.update(null);
  }

  /** One centred column, for a moment when there is nothing to play. */
  private showScreen(
    options: { wide?: boolean; full?: boolean; fill?: boolean },
    ...cards: HTMLElement[]
  ): void {
    this.solutionRequest += 1;
    this.pointerPlay.reset();
    this.clearCredits();
    this.deck.classList.add("deck--screen");
    this.deck.classList.remove("deck--play");
    // A screen replaces the playfield, so this is a transition out of live
    // play like any other: the gesture marker drops with `deck--play`, or
    // Home and every screen after a run keep the deck's reading surfaces
    // inert under `.deck--gestures .selectable`. `showColumns` clears it for
    // column mounts; this and the verdict are the exits that bypass it.
    this.deck.classList.remove("deck--gestures");
    const modifiers = [
      options.wide && "screen--wide",
      options.full && "screen--full",
      options.fill && "screen--fill",
    ]
      .filter(Boolean)
      .join(" ");
    replaceChildren(this.deck, el("div", { class: `screen ${modifiers}`.trim() }, ...cards));
  }

  // ── Builder ────────────────────────────────────────────────────────────────

  /**
   * The authoring screen. No mode of its own: nothing is running behind it, the
   * keyboard belongs to whatever is focused inside it, and `leaveForScreen`
   * has already put away the run, rush or duel that was live when Build was
   * clicked — which is the whole of what a screen has to do here.
   *
   * It takes the play layout rather than a centred card, because the board is
   * what the screen is for and a card gave it a narrow column beside its own
   * controls. Not `showPlayfield`, which mounts the *game's* HUD and relays out
   * a canvas that is not on screen; the builder brings its own three parts.
   * Home and the wordmark still lead out through `showScreen`, which puts
   * `deck--screen` back.
   */
  private enterBuilder(): void {
    this.leaveForScreen();
    this.builder ??= createBuilder(
      {
        onClose: () => this.showHome(),
        onTest: (puzzle) => this.startBuilderTest(puzzle),
        onStopTest: () => this.stopBuilderTest(),
        onSubmit: (draft) => this.submitPuzzle(draft),
      },
      // Read once, at the moment the builder is built, which is safe only
      // because a connection is made before any screen opens and never
      // changes afterwards — `connect` hands back one `Connection` for the
      // life of the page. A guest who signs in reloads the activity.
      this.connection.guest,
    );
    this.clearCredits();
    this.showColumns(this.builder.left, this.builder.board, this.builder.right);
  }

  /**
   * Plays a draft on the builder's own board.
   *
   * The app owns the run because it owns the handling and the keyboard, and
   * because a run built anywhere else would be one `disposeActiveMode` cannot
   * put away. Nothing else about the screen moves: the deck still holds the
   * builder's three columns, and the frames go back to it rather than to the
   * game's canvas, which is not mounted.
   */
  private startBuilderTest(puzzle: PuzzlePrompt): void {
    // Through the same door as every other way out of a test: the run being
    // replaced here is the one a handling change or the R key just restarted,
    // and its log is as much a record of what the author did as the last one's.
    this.endBuilderRun();
    this.builderPuzzle = puzzle;
    this.mode = "build";
    // Read once and carried alongside the log rather than looked up again when
    // the run ends. `PuzzleRun` freezes handling for the life of an attempt,
    // and the server replays a whole log under one handling — so an author who
    // opens the settings between the last piece and Submit would otherwise have
    // their run replayed under controls they never played it with.
    const handling = this.settings.value.handling;
    const run = new PuzzleRun(puzzle, handling, {
      onFrame: (view, snapshot) => this.builder?.showTest(view, snapshot),
      // The end of a run is the only artefact a submission can be built from.
      // Nothing is filed here — the builder holds it, and holds it only while
      // the draft it was played on is still the draft on the screen.
      onFinish: (snapshot, events) => this.keepBuilderSolve(snapshot, events, handling),
      onLock: () => undefined,
    });
    this.builderRun = run;
    if (this.builder) this.builderPointer = this.attachBuilderPointer(this.builder, run);
    this.input.setGameInputEnabled(true);
    run.renderOnce();
    this.updateNotice.refresh();
  }

  /**
   * The game's own pointer play, on the grid a test is played on.
   *
   * The stage it is attached to for every other mode is not mounted here, and a
   * phone has no other way to play: without this a phone author could draw a
   * puzzle and never make the solve that Submit needs. Attached per run and not
   * once per builder, because between tests the same grid is a canvas to paint
   * on and every contact on it belongs to the brush.
   */
  private attachBuilderPointer(builder: Builder, run: PuzzleRun): PointerPlayHandle {
    return attachPointerPlay(builder.playSurface.element, {
      sampleAt: builder.playSurface.sampleAt,
      grabBase: () => run.grabBase(),
      carryAt: (shift) => run.carryAt(shift),
      settleAt: () => run.settleAt(),
      slamDrop: (origin) => run.slamDrop(origin),
      cancelCarry: () => run.cancelCarry(),
      contactDown: () => run.contactDown(),
      contactUp: () => run.contactUp(),
      rotate: () => run.tap("rotateCW"),
      hold: () => run.tap("hold"),
      undo: () => this.stepHistory("undo"),
      redo: () => this.stepHistory("redo"),
    });
  }

  private stopBuilderTest(): void {
    this.endBuilderRun();
    this.mode = "daily";
    this.input.setGameInputEnabled(false);
    this.builder?.endTest();
  }

  /**
   * Puts the builder's run away, keeping its log on the way past.
   *
   * `dispose` never fires `onFinish`, and every way out of a test but playing
   * the queue to its end goes through it — Stop, the wordmark, the R key, a
   * handling change. **An abandoned run counts.** The log is the same artefact
   * either way: the server derives the target and the reference solution from
   * what it replays, never from a claim about how the attempt ended, and the
   * case being protected is the ordinary one — an author whose goal names no
   * attack figure plays the four pieces that make the shape they wanted out of
   * a queue of ten and presses Stop, because there is nothing left to show.
   * Requiring a finished run would lose exactly those, and leave them told to
   * "play your own puzzle first" having just done it.
   *
   * `log()` is the mid-attempt reader a rush already needed for the same
   * reason, which is why there is nothing new in the runner for this.
   */
  private endBuilderRun(): void {
    // First, while there is still a run for a live drag to be cancelled on.
    this.builderPointer?.dispose();
    this.builderPointer = null;
    const run = this.builderRun;
    // `run.handling`, not the settings: a handling change is one of the things
    // that ends a run this way, and by now the settings hold the new one.
    if (run) this.keepBuilderSolve(run.snapshot(), run.log(), run.handling);
    run?.dispose();
    this.builderRun = null;
    this.builderPuzzle = null;
  }

  /**
   * Hands a run's log to the builder, which keeps it for as long as the draft
   * on the screen is the one it was played on.
   *
   * Copied out of the run rather than passed by reference: `log()` hands back
   * the live array, and a log that changed under the thing holding it would be
   * a solve for a run nobody watched.
   *
   * A run that ends and is then put away arrives here twice carrying the same
   * events, so this replaces rather than accumulates. Whether a log is worth
   * keeping at all is the builder's call, not this one's — it is the side that
   * knows which draft is on the screen.
   */
  private keepBuilderSolve(
    snapshot: RunSnapshot,
    events: readonly InputEvent[],
    handling: Handling,
  ): void {
    this.builder?.keepSolve({ snapshot, events: [...events], handling });
  }

  /**
   * Files a draft the builder compiled.
   *
   * The same split `onTest` is under, read the other way: the builder owns the
   * screen and this owns the network, so what crosses back is the server's own
   * reading of the run and nothing else. No `toast` and no `try` — a failure
   * belongs beside the button that caused it rather than in a strip that times
   * out, and `ApiError` already carries the server's sentence for the builder
   * to print. Letting the rejection through is how it gets there.
   *
   * Nothing about the day, the sheet or the leaderboard moves: a submission is
   * not a run, files no attempt, and the puzzle does not exist until an officer
   * says so.
   */
  private async submitPuzzle(draft: SubmissionBody): Promise<SubmissionVerdict> {
    const response = await this.connection.api.submitPuzzle(draft);
    return { attack: response.verified.attack };
  }

  // ── 1v1 ────────────────────────────────────────────────────────────────────

  private enterDuel(): void {
    // Both, not the mode alone. The mode used to outlive a closed socket, so
    // after the server dropped one, pressing Duel again did nothing at all.
    // A closed duel now leaves the mode (see `onClosed` below), and a mode
    // with no client behind it is still not a duel to return early from.
    if (this.mode === "duel" && this.duel) return;
    this.disposeActiveMode();
    this.mode = "duel";
    this.badge.hide();
    this.input.setGameInputEnabled(false);

    const self = () => this.duel?.playerId ?? "";
    this.duel = new DuelClient(
      this.connection.api.socketUrl("/api/duel"),
      // Frozen for the match, like every other run: the server replays every
      // claim under one handling and a change mid-match would rescore rounds
      // already played.
      this.settings.value.handling,
      {
        onFrame: (view, run) => {
          this.renderer.draw(view);
          this.hud.update(run);
        },
        onLobbies: (open) => {
          const noServer = this.connection.inDiscord ? "discord" : "browser";
          this.duelIntro.setLobbies(open, this.duel?.inServer === false ? noServer : null);
        },
        onState: (duel) => {
          // A finished match's frame only ever follows its `matchOver`, so
          // one arriving with no result on screen is about a match the
          // player has already walked away from — a rival's rematch request
          // or exit crossing their own leave. It is not this screen's state.
          if (duel.phase === "over" && !this.duelResult.element.isConnected) return;
          this.duelState = duel;
          // A room of its own, rather than the create form with its middle
          // hidden: setting a match up and waiting in one are different moments.
          if (duel.phase === "lobby") this.showDuelLobby(duel);
          // A finished duel keeps sending these while a rematch is on the
          // table, which is how each side learns the other has asked.
          else if (duel.phase === "over") this.showRematchState(duel);
        },
        onRound: (_round, puzzle, endsAt, duel) => this.beginDuelRound(puzzle, endsAt, duel),
        onRushPuzzle: (puzzle, endsAt, _solved, skips, duel) => {
          this.duelPanel.setSkips(puzzle ? skips : 0);
          if (puzzle) this.beginDuelRound(puzzle, endsAt, duel);
          else this.duelPanel.say("Stack cleared — wait for the clock.");
        },
        onOpponent: (progress) => this.duelPanel.setOpponent(progress),
        onRoundOver: (winnerId, duel, solution, nextRoundAt) => {
          this.duelState = duel;
          this.input.setGameInputEnabled(false);
          this.stampBadge(winnerId === self(), winnerId === self() ? "Round won" : "Round lost");
          window.setTimeout(() => this.badge.hide(), 900);
          this.duelIntermissionAt = nextRoundAt;
          // Both players watch it, the loser most of all: it is the only look
          // they get at the puzzle that just beat them, on the board they were
          // playing it on a second ago.
          //
          // Only when there is a pause to watch it in. The round that decides a
          // match is followed by the result screen, which arrives in the same
          // breath, so a reveal there would be mounted and torn down without
          // ever being seen.
          if (solution && nextRoundAt !== null && this.duelPuzzle) {
            this.attachWalkthrough(this.duelPuzzle, solution);
          }
        },
        onMatchOver: (winnerId, duel) => this.endDuel(winnerId, duel),
        onError: (message) => {
          // Once the match is over the result card is the screen, and anything
          // the server says then is about it: a rematch it will not deal, or —
          // in the breath before it hangs up for a deploy — that it is going.
          // Said on the card, where the close that follows replaces it, rather
          // than toasted on top of the line that close is about to add.
          if (this.readingDuelResult) {
            this.duelResult.say(message);
            return;
          }
          this.toast(message);
          // A refused rule change gets an error and no duel frame, so the form
          // is left showing rules the referee never accepted — and would keep
          // sending them. Put the last agreed rules back on screen.
          if (this.duelState?.phase === "lobby") this.showDuelLobby(this.duelState);
        },
        // The server, or the network, ended it — once, with why. Whatever was
        // on screen cannot continue without a socket (Open, Join and Rematch
        // all send on it), so the duel is left the way Back leaves it, and
        // pressing Duel opens a fresh connection. After a handover that is
        // the whole remedy: the new server is already listening.
        //
        // Except a match that has already ended, whose result is still being
        // read: see `keepDuelResult`.
        onClosed: (closure) => {
          if (this.mode !== "duel") return;
          if (this.readingDuelResult) {
            this.keepDuelResult(closure);
            return;
          }
          this.toast(closure.message);
          this.leaveDuel();
        },
      },
    );
    this.duel.connect();
    this.showDuelIntro();
    this.updateNotice.refresh();
  }

  /** A round started: put the board back and hand the keyboard over. */
  private beginDuelRound(
    puzzle: PuzzlePrompt,
    endsAt: number,
    duel: import("@shared/duel").DuelView,
  ): void {
    this.duelState = duel;
    this.duelEndsAt = endsAt;
    this.duelPuzzle = puzzle;
    // The pause is over, and with it the reveal. Dropped before the board is
    // mounted, because relayout draws the solution player whenever there is
    // one and would otherwise paint the last round's answer over this round.
    this.duelIntermissionAt = null;
    // And the countdown to it, which nothing else would ever take down.
    this.duelPanel.say("");
    this.solutionPlayer = null;
    this.badge.hide();
    this.hud.setPuzzle(puzzle);
    this.credits.update(puzzle);
    replaceChildren(this.hud.left, this.duelPanel.element, this.hud.panels.hold);
    replaceChildren(this.hud.right, this.hud.panels.goal, this.hud.panels.queue);
    this.showPlayfield();
    this.input.setGameInputEnabled(true);
    this.startDuelClock();
  }

  /** The countdown is drawn here; the server is the one enforcing it. */
  private startDuelClock(): void {
    if (this.duelTick !== null) return;
    this.duelTick = setInterval(() => {
      if (!this.duelState) return;
      this.duelPanel.update(
        this.duelState,
        this.duel?.playerId ?? "",
        this.duelEndsAt - Date.now(),
      );
      if (this.duelIntermissionAt === null) return;
      const left = Math.max(0, this.duelIntermissionAt - Date.now());
      this.duelPanel.say(`Next round in ${Math.ceil(left / 1000)}s`);
    }, CLOCK_TICK_MS);
  }

  private showDuelIntro(): void {
    this.duelState = null;
    this.input.setGameInputEnabled(false);
    this.showScreen({ wide: true, fill: true }, this.duelIntro.element);
  }

  private showDuelLobby(duel: import("@shared/duel").DuelView): void {
    this.input.setGameInputEnabled(false);
    this.duelLobby.update(duel, this.duel?.playerId ?? "");
    // Mounted once. Every accepted rule change broadcasts a duel frame, and
    // re-running showScreen would move the lobby into a fresh container each
    // time — which takes the focused control out of the document and hands
    // focus back to the body, mid-edit, on every keystroke that lands.
    if (!this.duelLobby.element.isConnected) {
      this.showScreen({ wide: true, fill: true }, this.duelLobby.element);
    }
  }

  /**
   * Who has asked to go again.
   *
   * `rematchEndsAt` is the only thing that retires the button on time: the
   * sweep that drops a finished duel runs on its own interval and reports
   * later than the offer actually lapses.
   */
  private showRematchState(duel: import("@shared/duel").DuelView): void {
    const self = this.duel?.playerId ?? "";
    const mine = duel.players.find((player) => player.id === self);
    const other = duel.players.find((player) => player.id !== self);
    const open =
      duel.rematchEndsAt !== null &&
      Date.now() < duel.rematchEndsAt &&
      other?.connected === true;
    this.duelResult.setRematch(
      mine?.wantsRematch === true,
      other?.wantsRematch === true,
      open,
    );
  }

  /** The result, with the score both players can read and a way to go again. */
  private endDuel(winnerId: string | null, duel: import("@shared/duel").DuelView): void {
    this.duelState = duel;
    this.input.setGameInputEnabled(false);
    if (this.duelTick !== null) clearInterval(this.duelTick);
    this.duelTick = null;
    // No round is coming, and nothing should still be holding the last one's
    // answer: relayout draws the solution player whenever there is one.
    this.duelIntermissionAt = null;
    this.duelPuzzle = null;
    this.solutionPlayer = null;
    const self = this.duel?.playerId ?? "";
    this.badge.hide();
    this.duelResult.update(duel, self, winnerId);
    this.showRematchState(duel);
    this.showScreen({ wide: true, fill: true }, this.duelResult.element);
  }

  /**
   * The result card is the screen, and the match it shows is over.
   *
   * Both, because the phase alone outlives the card: Back to 1v1 takes the
   * card down while the server can still be describing the finished match.
   * Something said to a card that is not on the page is said to nobody.
   */
  private get readingDuelResult(): boolean {
    return this.duelState?.phase === "over" && this.duelResult.element.isConnected;
  }

  /**
   * The socket closed under a match that had already ended.
   *
   * The result stays on screen. A server handing over keeps a match running to
   * its end and then sends `matchOver` and closes in the same breath, so going
   * Home here showed the result for one frame and nobody learned who won.
   * Everything that needed the socket goes — the client, the rematch offer —
   * and the mode with it, exactly as leaving would, so pressing Duel opens a
   * fresh connection. One line on the card says so; no toast.
   */
  private keepDuelResult(closure: DuelClosure): void {
    this.disposeActiveMode();
    this.mode = "daily";
    this.duelResult.withdrawRematch(afterMatchNote(closure));
  }

  private leaveDuel(): void {
    this.disposeActiveMode();
    this.mode = "daily";
    this.badge.hide();
    replaceChildren(this.hud.left, this.hud.panels.hold, this.hud.panels.progress);
    this.showPlayfield();
    this.input.setGameInputEnabled(true);
    this.returnToDaily();
  }

  // ── Rush ───────────────────────────────────────────────────────────────────

  /** What the skip binding is currently on, for the intro to name. */
  private skipKeyName(): string {
    const bound = this.settings.value.keybinds.skip[0];
    return bound ? keyName(bound) : "the unbound skip key";
  }

  /**
   * Puts the rush intro on the table.
   *
   * The daily's run is disposed rather than paused. A rush takes over the board
   * and the keyboard for five minutes, and a half-live daily attempt underneath
   * it would keep its own frame loop running and its own clock ticking against
   * a puzzle nobody is looking at.
   */
  private enterRush(): void {
    if (this.mode === "rush") return;
    this.disposeActiveMode();
    this.mode = "rush";
    this.badge.hide();
    this.input.setGameInputEnabled(false);

    this.rushIntro.update({
      durationMs: this.rushState?.durationMs ?? 300_000,
      skips: this.rushState?.skips ?? 2,
      best: this.rushState?.best ?? 0,
      playedToday: this.rushState?.run ?? null,
    });
    this.showScreen({}, this.rushIntro.element, ...this.rushBoards());
    void this.loadRushRecords();
    void this.loadRushState();
  }

  /** The boards under a rush card: none for a guest, who may not read them. */
  private rushBoards(): HTMLElement[] {
    return this.connection.practiceOnly ? [] : [this.rushBoard.element, this.rushRecords.element];
  }

  private async loadRushState(): Promise<void> {
    try {
      const state = await this.connection.api.rush();
      this.rushState = state;
      this.rushBoard.update(state.leaderboard, this.connection.player.id);
      if (this.mode === "rush" && !this.rush) {
        this.rushIntro.update({
          durationMs: state.durationMs,
          skips: state.skips,
          best: state.best,
          playedToday: state.run,
        });
      }
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : "Could not load the rush board");
    }
  }

  private async beginRush(practice: boolean): Promise<void> {
    if (this.rush) return;
    this.rushIntro.setBusy(true);
    try {
      const start = await this.connection.api.startRush(practice);
      // Which mode this was, kept apart from whether it counted: a second run
      // at the day's own stack is unranked but it is not practice, and "play
      // again" after one should deal that stack rather than a random one.
      this.rushPractice = practice;
      // Now, on this clock: the moment the start landed is the ticket's own
      // start as this page sees it — see `rushHandInDeadline`.
      this.rushTicket = { token: start.ticket, handInBy: rushHandInDeadline(Date.now(), start.durationMs) };
      this.rushSkips = start.skips;
      this.rushRanked = start.ranked;
      this.mode = "rush";
      // The last rush's sign-off is still on the stage: it is shown when a rush
      // ends and deliberately never times out, because the result screen covers
      // the board and it is only ever seen again if the board comes back. "Play
      // again" is exactly that, and it enters here rather than through
      // `enterRush`, which is where the other two ways in clear it.
      this.badge.hide();

      // The handling is frozen for the whole rush, not per puzzle: the server
      // replays every segment under the one it is given, so a mid-rush change
      // would rescore puzzles the player already finished.
      const handling = this.settings.value.handling;
      this.rush = new RushSession(start.puzzles, handling, start.durationMs, start.skips, {
        onFrame: (view, run, snapshot) => {
          this.renderer.draw(view);
          this.hud.update(run);
          this.rushPanel.update(snapshot, this.rushSkips);
          const live = this.rush?.currentRun;
          this.hud.setHistory(live?.canUndo ?? false, live?.canRedo ?? false);
        },
        onPuzzle: (puzzle) => {
          this.hud.setPuzzle(puzzle);
          this.credits.update(puzzle);
          this.relayout();
        },
        onSolved: (snapshot) => {
          this.stampBadge(true, `${snapshot.solved} solved`);
          window.setTimeout(() => this.badge.hide(), 380);
        },
        onFinish: (summary) => void this.finishRush(summary),
      });

      // Hold belongs in a rush as much as in the daily — more, since the pieces
      // are unfamiliar and there is a clock. `hud.update` has been keeping the
      // bay painted all along; it was simply never put on the rail.
      replaceChildren(this.hud.left, this.rushPanel.element, this.hud.panels.hold);
      replaceChildren(this.hud.right, this.hud.panels.goal, this.hud.panels.queue);
      this.showPlayfield();
      this.input.setGameInputEnabled(true);
      this.updateNotice.refresh();
      this.toast(practice ? "Practice rush — go" : "Today's rush — go");
    } catch (error) {
      this.toast(error instanceof ApiError ? error.message : "Could not start a rush");
      // A refused start means the clock never began, so the intro is still the
      // honest thing to be looking at.
      void this.loadRushState();
    } finally {
      this.rushIntro.setBusy(false);
    }
  }

  private async finishRush(summary: RushSummary): Promise<void> {
    const ticket = this.rushTicket;
    // Which rush this hand-in is for. Retries can hold it open for seconds,
    // and a player who presses Home in that time has left — and must not be
    // pulled back to this one's result, or into the middle of the next rush.
    const session = this.rush;
    // Read now for the same reason: the next rush sets it anew.
    const practice = this.rushPractice;
    this.input.setGameInputEnabled(false);
    this.stampBadge(summary.solved > 0, `${summary.solved} solved`);
    if (!ticket) return;

    try {
      const response = await this.handingIn(() =>
        this.connection.api.submitRush(
          {
            ticket: ticket.token,
            // What it was played under, which is not what is set now if the
            // player changed it on the way: the server replays every segment
            // under this one.
            handling: session?.handling ?? this.settings.value.handling,
            segments: summary.segments.map((segment) => ({ events: segment.events })),
            timeToLastSolveMs: summary.timeToLastSolveMs,
            skipsUsed: summary.skipsUsed,
          },
          // Retried through a restart until the server would refuse it anyway:
          // its own start, five minutes, and its grace. At the buzzer that is
          // the whole of the grace; handed in early, the schedule runs out first.
          {
            deadline: ticket.handInBy,
            onRetrying: (notice) => this.showReconnecting(notice),
          },
        ),
      );
      this.clearReconnecting();
      // A rush files a clear for every puzzle it solved, so the set the
      // Solutions gate reads is stale the moment one ends. Re-read rather than
      // reconstructed: the server decided which segments counted.
      void this.refreshCleared();
      this.rushResult.update({
        run: response.run,
        played: response.played,
        ranked: response.ranked,
        // The server remembers which signed ticket filed the ranked run, so
        // this remains exact even if another device filed during a retry.
        isFirst: response.isFirst,
        best: response.best,
        practice,
      });
      this.rushBoard.update(response.leaderboard, this.connection.player.id);
      if (response.ranked) this.rushState = null;
    } catch (error) {
      // The run happened even if filing it did not, so the player still sees
      // what they did rather than an error where their score should be.
      this.rushResult.update({
        run: {
          solved: summary.solved,
          attempted: summary.segments.length,
          skipsUsed: summary.skipsUsed,
          timeToLastSolveMs: summary.timeToLastSolveMs,
        },
        // The server never answered, so there is no account of which puzzles
        // were solved. Better to show none than to invent one.
        played: [],
        ranked: false,
        isFirst: false,
        best: this.rushState?.best ?? summary.solved,
        practice,
        problem: error instanceof ApiError ? error.message : "Something went wrong.",
      });
      this.toast(error instanceof ApiError ? error.message : "Could not file the rush");
    } finally {
      // The ticket is let go only now, with the server's answer — or the
      // last retry's failure — in hand. If the player has moved on,
      // `disposeActiveMode` already put this rush away and the screen is
      // theirs; the rush board above has still taken the new standings.
      if (this.rush === session) {
        this.rush?.dispose();
        this.rush = null;
        this.rushTicket = null;
        this.showScreen({}, this.rushResult.element, ...this.rushBoards());
      }
      void this.loadRushRecords();
    }
  }

  /** Leaves rush for the daily, abandoning a run in progress if there is one. */
  private leaveRush(): void {
    this.disposeActiveMode();
    this.mode = "daily";
    this.badge.hide();
    this.input.setGameInputEnabled(true);
    replaceChildren(this.hud.left, this.hud.panels.hold, this.hud.panels.progress);
    this.showPlayfield();
    this.returnToDaily();
  }

  private mount(): void {
    this.showPlayfield();
    replaceChildren(
      this.root,
      this.masthead.element,
      this.deck,
      this.credits.element,
      this.settingsDialog.element,
      this.toastNode,
    );
    // Ahead of the controls, where it reads as a remark about the page rather
    // than one more place to go — and hidden until there is something to say.
    this.masthead.mountControl(this.updateNotice.element);
    this.masthead.mountControl(this.sessionNotice.element);
    // First control, and the only one that is a way *back* rather than a way
    // somewhere else: every screen can be left without knowing which one it is.
    this.masthead.mountControl(
      el("button", {
        class: "btn",
        text: "Home",
        title: "The day, the boards, and everything else",
        on: { click: () => this.showHome() },
      }),
    );
    const { practiceOnly, signIn, signOut } = this.connection;
    if (!practiceOnly) {
      this.masthead.mountControl(
        el("button", {
          class: "btn",
          text: "Leaderboards",
          title: "Every leaderboard, and whose name is on them",
          on: { click: () => void this.enterLeaderboards() },
        }),
      );
    }
    this.masthead.mountControl(
      el("button", {
        class: "btn",
        text: "Explore",
        title: "Browse the whole archive",
        on: { click: () => this.enterExplorer() },
      }),
    );
    this.masthead.mountControl(
      el("button", {
        class: "btn",
        text: "Rush",
        title: "Five minutes, as many puzzles as you can",
        on: { click: () => this.enterRush() },
      }),
    );
    this.masthead.mountControl(
      el("button", {
        class: "btn",
        text: "Settings",
        title: "Handling and key bindings (Esc)",
        on: { click: () => this.openSettings() },
      }),
    );
    if (signOut) {
      this.masthead.mountControl(
        el("button", {
          class: "btn",
          text: "Sign out",
          title: "Forget this sign-in on this browser",
          on: { click: signOut },
        }),
      );
    }
    // A guest has no record to open, so the corner holds the way to get one.
    if (practiceOnly) {
      if (signIn) {
        this.masthead.mountControl(
          el("button", { class: "btn btn--primary", text: "Sign in", title: "Sign in with Discord", on: { click: signIn } }),
        );
      }
      return;
    }
    // Your own face, not the word "Profile". It is the one control here that is
    // about *you* rather than about a place, and every app the players already
    // use puts the account behind a portrait in exactly this corner. It keeps a
    // `title` and an `aria-label`, because a picture is not a word.
    this.masthead.mountControl(
      el(
        "button",
        {
          class: "btn masthead__me",
          title: "What you have solved, and how long it took",
          attrs: { "aria-label": "Your profile" },
          on: { click: () => void this.enterProfile() },
        },
        playerAvatar(this.connection.player, { size: 22 }),
      ),
    );
  }

  // ── Run lifecycle ──────────────────────────────────────────────────────────

  private startRun(): void {
    const sheet = this.sheet;
    if (!sheet) return;

    // A retry or reopened puzzle must never inherit a contact from the run
    // being replaced, even if the browser omitted its release/cancel event.
    this.pointerPlay.reset();

    // The clock and the restart tally belong to a *puzzle*, not to whatever ran
    // last. Keyed on the previous run alone, wandering off to a practice puzzle
    // and back would hand the daily a fresh clock and a zeroed tally — which is
    // a free place at the top of a leaderboard sorted by time.
    // `open` never moves an existing clock forward, so this is also what
    // resumes one after the panel was closed and reopened.
    const history = this.sittings.open(this.daily?.day ?? 0, sheet.puzzle.id);
    const previous = this.run?.snapshot();
    const resumingSame = previous !== undefined && this.runningPuzzleId === sheet.puzzle.id;
    // Running out of pieces and starting over counts the same as pressing R.
    const carriedResets = resumingSame
      ? previous.resets + (previous.phase === "failed" ? 1 : 0)
      : history.resets;
    this.sittings.record(this.daily?.day ?? 0, sheet.puzzle.id, carriedResets);
    this.sheetOpenedAt = history.openedAt;

    this.runningPuzzleId = sheet.puzzle.id;
    // Opening one of the day's counts, whether or not it is ever finished: a
    // daily run reaches the server only when it solves, so this is the only
    // record that a puzzle was ever looked at. Practice is not the day's.
    if (sheet.scored && this.daily) this.started.add(this.daily.day, sheet.puzzle.id);
    this.run?.dispose();
    this.badge.hide();
    this.leaderboard.setVisible(false);
    this.solutionPlayer = null;
    this.hud.setPuzzle(sheet.puzzle);

    this.run = new PuzzleRun(sheet.puzzle, this.settings.value.handling, {
      onFrame: (view, snapshot) => {
        this.renderer.draw(view);
        this.hud.update(snapshot);
      },
      onFinish: (snapshot, events) => void this.finishRun(snapshot, events),
      // A placement is the only thing that changes what there is to undo.
      onLock: () => this.syncHistory(),
    },
    carriedResets,
    this.sheetOpenedAt);

    this.hud.setHistory(false, false);
    const { hold, progress, goal, queue } = this.hud.panels;
    replaceChildren(this.hud.left, hold, progress);
    replaceChildren(this.hud.right, goal, queue);
    this.input.setGameInputEnabled(true);
    this.startClock();
    // The rails hold the game's HUD again, so the narrow-screen shape comes
    // back with them: a retry arrives from the verdict, which mounts its own
    // panel into a rail and drops `deck--play` — without this, every retry
    // after the first run fell back to the banded layout on a phone.
    // Idempotent where the playfield is already up: same nodes, one relayout.
    this.showPlayfield();
    // A run is under way, so "Update ready" gets out of its way at once.
    this.updateNotice.refresh();
  }

  /**
   * Handling cannot change under a running attempt without the score diverging
   * from what was played, so a change starts the attempt over. Nothing is lost
   * once the puzzle is already finished.
   */
  private restartForNewHandling(): void {
    if (this.mode === "build") {
      if (this.replayBuilderTest()) this.toast("Handling changed — test restarted");
      return;
    }
    // A rush is replayed whole under one handling, so it keeps its own.
    if (this.rush) {
      this.toast("Handling changed — it applies from your next rush");
      return;
    }
    const phase = this.run?.snapshot().phase;
    if (phase !== "ready" && phase !== "playing") return;
    this.startRun();
    this.toast("Handling changed — attempt restarted");
  }

  private async finishRun(snapshot: RunSnapshot, events: readonly InputEvent[]): Promise<void> {
    const sheet = this.sheet;
    // The run that finished, which is the one on screen as it does.
    const finished = this.run;
    if (!sheet || !finished || this.filingRuns.has(finished)) return;
    this.input.setGameInputEnabled(false);
    this.stopClock();
    this.showBadge(snapshot.phase === "solved", snapshot);
    // Whether this run is still what the player is looking at. A hand-in
    // rides out a restart, so its answer can land seconds later — after "Try
    // again" has dealt a new run of the same sheet, or the player has gone
    // Home and on to another — and mounting this run's verdict then would put
    // a result card over a board that is not its own. Keyed on the run, which
    // every way off this board replaces or clears, and on the sheet with it.
    const stillShowing = (): boolean => this.run === finished && this.sheet === sheet;

    if (!sheet.scored) {
      this.presentVerdict(this.toShareFields(snapshot), null);
      // A practice solve is still somebody solving a board. It reaches the
      // server for one reason only — so it counts towards what this player has
      // cleared, which ticks the Explore list and opens this puzzle's
      // solutions. Nothing about it is scored.
      if (sheet.solution) this.attachWalkthrough(sheet.puzzle, sheet.solution);
      // Filed after the verdict is on screen, but the card is re-rendered when
      // it lands: `presentVerdict` reads `cleared` synchronously, so the first
      // ever solve of a puzzle used to miss the Solutions button it had just
      // earned by one round trip.
      if (snapshot.phase === "solved") {
        void this.fileClear(sheet.puzzle, events, stillShowing).then(() => {
          if (stillShowing()) this.presentVerdict(this.toShareFields(snapshot), null);
        });
      }
      return;
    }
    if (snapshot.phase !== "solved") {
      this.presentVerdict(this.toShareFields(snapshot), null);
      return;
    }

    this.filingRuns = new Set([...this.filingRuns, finished]);
    try {
      await this.fileDailyRun(sheet, snapshot, events, stillShowing);
    } finally {
      this.filingRuns = new Set([...this.filingRuns].filter((run) => run !== finished));
    }
  }

  /**
   * Files a solved daily sheet, and shows what the server made of it — if the
   * run is still on screen when the answer lands.
   *
   * The answer is *kept* either way: the day's filed run, its streak and the
   * cleared gate are about the player, not about the screen, and a player who
   * went Home while this retried comes back to a tier that says it is filed.
   * What it *shows* — the result card, the leaderboard, the walkthrough and
   * the sentences about this sheet — waits on `stillShowing`, or a filing
   * held open by a restart would land its result over whatever they went to.
   */
  private async fileDailyRun(
    sheet: ScoredSheet,
    snapshot: RunSnapshot,
    events: readonly InputEvent[],
    stillShowing: () => boolean,
  ): Promise<void> {
    const request: DailyHandIn = {
      // Which tier this log was played on. The server replays it
      // against that board, so naming the wrong one fails to solve rather
      // than filing anything.
      tier: this.dailyTier,
      // The day the sheet was dealt on, from the sheet: `daily` may
      // already be the next day, read again after another tier's filing
      // was refused. The server refuses this one too once its day is
      // over, rather than replaying the log against tomorrow's puzzle of
      // this tier.
      day: sheet.day,
      // The handling the attempt was played under, not whatever is set now.
      handling: this.run?.handling ?? this.settings.value.handling,
      events,
      resets: snapshot.resets,
      totalMs: snapshot.elapsedMs,
    };
    const solve: UnsentSolve = { request, card: this.toShareFields(snapshot) };
    // Before it is sent rather than after it fails: the retries can run for
    // seconds, and a page closed inside them never gets to the failure.
    this.unsent.keep(solve);
    this.toast(this.connection.practiceOnly ? "Checking your solve…" : "Filing sheet…");
    // Whether the filing needed a retry, for the one sentence that would
    // otherwise misread one — see `presentFiling`.
    let retried = false;
    try {
      const response = await this.sendDaily(request, (notice) => {
        retried = true;
        this.showReconnecting(notice);
        // This wait can be most of a minute, which is too long to leave a
        // player with a solved board and no card.
        if (notice.status === TOO_MANY_STATUS && stillShowing()) this.presentUnsent(solve, "sending");
      });
      this.clearReconnecting();
      if (stillShowing()) this.presentFiling(sheet.puzzle, snapshot, response, retried);
      // Gone Home and back while it was out, to the card that said so.
      else if (this.showsUnsent(request)) this.showFiledRun(sheet.puzzle, response.run, response.solution);
    } catch (error) {
      if (stillShowing() || this.showsUnsent(request)) this.presentUnsent(solve, App.unsentState(error));
      // Said even to a player who has moved on: it is the only word they get
      // that the solve they walked away from has not reached the board.
      this.toast(error instanceof ApiError ? error.message : "Could not file the sheet");
    }
  }

  /**
   * Sends one daily solve and takes in the answer, whoever is looking.
   *
   * The one way a solve is sent, the first time and every time after, so that
   * what the server says is kept in one place: the solve stops being unsent the
   * moment it is judged, and not before.
   */
  private async sendDaily(
    request: DailyHandIn,
    onRetrying?: (notice: RetryNotice) => void,
  ): Promise<SubmitResponse> {
    this.sendingDaily = [...this.sendingDaily, request];
    try {
      const response = await this.handingIn(() => this.connection.api.submitRun(request, { onRetrying }));
      this.unsent.drop(request);
      this.recordFiling(request, response);
      return response;
    } catch (error) {
      if (isFinalRefusal(error)) this.unsent.drop(request);
      // The day this sheet was dealt on is over. The server's sentence says
      // so, and that is final for this sheet: nothing files it again, and
      // since it carries its own day, nothing can file it under the next one.
      // Reading the day again deals today's sheets from here on and unlocks
      // this one for practice, so "Play again" opens it unscored.
      if (error instanceof ApiError && error.status === DAILY_STALE_STATUS) void this.refreshDaily();
      throw error;
    } finally {
      this.sendingDaily = this.sendingDaily.filter((each) => each !== request);
    }
  }

  /** What a filed run changes about the player, wherever they are by now. */
  private recordFiling(request: DailyHandIn, response: SubmitResponse): void {
    // Remember the filed sheet so returning from practice restores it.
    // Only the tier that was filed. The other two are untouched — and their
    // solutions must stay null, or filing the easy one would reveal them.
    // And only on its own day: the next one can be read while this was out.
    if (this.daily?.day === request.day) {
      this.daily = {
        ...this.daily,
        // The run that just landed is what moves these, and the response is
        // the only place the new values exist — `api.daily()` runs once a
        // day. They used to be spent immediately on the masthead tallies, so
        // nothing needed to keep them; with those gone and the front page
        // naming the streak in its own sentence, not carrying them here left
        // that sentence printing the number from before the solve. A player
        // extending a 6-day streak was told it was 6, and a player starting
        // one today was told to start one.
        streak: response.streak,
        totalSolved: response.totalSolved,
        puzzles: this.daily.puzzles.map((entry) =>
          entry.tier === response.tier
            ? { ...entry, run: response.run, solution: response.solution }
            : entry,
        ),
      };
    }
    // The server has just recorded a clear for this puzzle if the run solved
    // it. Without this the gate it opens stays shut on the client — and before
    // the card is drawn, which offers the Solutions the solve has just earned.
    if (response.run.solved) {
      this.cleared = new Set([...this.cleared, response.run.puzzleId]);
    }
    // The board of discoveries is on the front door, so it is refreshed
    // whether or not the player is still here to be told about the line.
    if (response.discovery?.isNew) void this.loadDiscoveries();
    if (this.homeShowing) {
      this.paintHome();
      void this.loadLeaderboard();
    }
  }

  // ── Solves the server has not answered for ─────────────────────────────────

  /**
   * Sends what is still unsent: everything, by itself, or the one the player
   * asked for.
   *
   * By itself it is quiet until something is settled. Asked, it says what is
   * happening, because somebody is watching the card.
   */
  private async sendUnsent(asked?: UnsentSolve): Promise<void> {
    const filed: DailyTier[] = [];
    const over: DailyTier[] = [];
    for (const solve of asked ? [asked] : this.unsent.all()) {
      const { request } = solve;
      if (this.sendingDaily.some((each) => isSameHandIn(each, request))) continue;
      // Settled by another run of this loop since it began. Not by another tab:
      // this page has not heard the answer, and asking again is how it does.
      if (!this.unsent.find(request.day, request.tier)) continue;
      const elsewhere = this.unsent.isAnsweredElsewhere(request);
      if (this.showsUnsent(request)) this.presentUnsent(solve, "sending");
      try {
        const response = await this.sendDaily(request, asked ? this.showReconnecting : undefined);
        filed.push(request.tier);
        const puzzle = this.sheet?.puzzle;
        if (puzzle && this.showsUnsent(request)) this.showFiledRun(puzzle, response.run, response.solution);
      } catch (error) {
        const state = App.unsentState(error);
        // Over by now, but it may have been filed in time from the other tab,
        // which has told the player whichever it was.
        const isAnswered = elsewhere && state === "over";
        if (this.showsUnsent(request)) this.presentUnsent(solve, isAnswered ? "answered" : state);
        if (isAnswered) continue;
        if (state === "over") over.push(request.tier);
        else if (asked || state === "refused") {
          this.toast(error instanceof ApiError ? error.message : "Could not file the sheet");
        }
        // Nobody is there to answer for the rest either.
        if (state === "waiting") break;
      }
    }
    if (over.length > 0) {
      this.toast(`That day is over, so your ${over.join(" and ")} solve can no longer be sent`, LONG_TOAST_MS);
    } else if (filed.length > 0) {
      this.toast(
        this.connection.practiceOnly ? this.guestResultNote() : `Filed your ${filed.join(" and ")} puzzle`,
        LONG_TOAST_MS,
      );
    }
  }

  /** What a failure to send leaves a solve as. */
  private static unsentState(error: unknown): "waiting" | "over" | "refused" {
    if (!isFinalRefusal(error)) return "waiting";
    return (error as ApiError).status === DAILY_STALE_STATUS ? "over" : "refused";
  }

  /**
   * Whether the card on screen is this unsent solve's. By what it was put up
   * over as well as by name: Home and every other screen leave the sheet where
   * it was.
   */
  private showsUnsent(request: DailyHandIn): boolean {
    const shown = this.unsentCard;
    return (
      shown !== null &&
      isSameHandIn(shown.solve.request, request) &&
      shown.sheet === this.sheet &&
      shown.run === this.run &&
      this.verdict.element.isConnected
    );
  }

  /** A tier solved earlier whose solve is still to be sent: its card, not a fresh board. */
  private showUnsentSolve(solve: UnsentSolve): void {
    this.input.setGameInputEnabled(false);
    this.stampBadge(true, `${solve.card.attack} / ${solve.card.targetAttack} attack`);
    const sending = this.sendingDaily.some((each) => isSameHandIn(each, solve.request));
    this.presentUnsent(solve, sending ? "sending" : "waiting");
  }

  /** The result card of a solve that is not on the board, saying so. */
  private presentUnsent(
    solve: UnsentSolve,
    state: "sending" | "waiting" | "over" | "refused" | "answered",
  ): void {
    this.unsentCard = { solve, sheet: this.sheet, run: this.run };
    const yet = this.connection.practiceOnly ? "Not checked yet." : "Not saved yet.";
    if (state === "waiting" && this.unsent.isAnsweredElsewhere(solve.request)) {
      const note = "This solve was sent from another tab. Send it again to see its result here.";
      this.presentVerdict(solve.card, null, { offer: "send", note });
      return;
    }
    const cards: Record<typeof state, Unsaved> = {
      sending: { offer: "wait", note: `${yet} Sending it again…` },
      waiting: {
        offer: "send",
        note: this.unsent.isStored(solve.request)
          ? `${yet} This solve is kept in this browser, and is sent again when you are back online or next open the game.`
          : `${yet} Keep this page open and send it again.`,
      },
      over: { offer: "replay", note: "Not saved. That day is over, so this solve no longer counts." },
      refused: { offer: "retry", note: "Not saved. The server did not accept this solve." },
      answered: { offer: "replay", note: "This solve was sent from another tab, and its day is now over." },
    };
    this.presentVerdict(solve.card, null, cards[state]);
  }

  /** What a guest is told about a result, which is judged and never kept. */
  private guestResultNote(): string {
    return this.connection.signIn
      ? "Not saved — sign in with Discord to keep your results"
      : "Not saved — guests' results are not kept";
  }

  /** The filed run's result, on the board it was played on. */
  private presentFiling(
    puzzle: PuzzlePrompt,
    snapshot: RunSnapshot,
    response: SubmitResponse,
    retried: boolean,
  ): void {
    this.presentVerdict(this.toShareFields(snapshot, response.run), response.run);
    this.leaderboard.update(response.leaderboard, this.connection.player.id);
    this.boardSheet = this.sheet;
    this.attachWalkthrough(puzzle, response.solution);
    if (this.connection.practiceOnly) {
      this.toast(this.guestResultNote());
      return;
    }
    if (response.discovery?.isNew) {
      // Only for a line nobody had. Saying "one of 4 known" to everybody else
      // would turn a discovery into a scoreboard nobody asked for, and would
      // quietly tell a player how many answers a puzzle has — which is the
      // reveal the whole archive is careful not to give away.
      //
      // Two sentences because a discovery is now two things. A line credited
      // without solving is one that out-attacked the target by another route,
      // and calling that "solved it this way" tells a player they met a goal
      // the same screen has just told them they missed.
      this.toast(
        response.run.solved
          ? "New line! Nobody had solved it this way."
          : "New line! Nobody had sent that much attack this way.",
      );
    }
    // Not after a retry. The likeliest reason a retry finds the sheet
    // already filed is that the first attempt landed and its answer was
    // lost in the restart — which is the player's run, filed once, and
    // telling them otherwise would be about the wire, not about them.
    if (!response.isFirst && !retried) this.toast("Today's sheet was already filed");
  }

  /** Whether the day on hand has ended, by this page's clock. */
  private get dayIsOver(): boolean {
    return this.daily !== null && Date.now() >= this.daily.resetsAt;
  }

  /**
   * Reads the day again once the one on hand has ended, so that a page left open
   * overnight does not go on offering yesterday's puzzles.
   *
   * Whether `daily` is fit to deal from is the answer. That is what the server
   * last said and not what this clock says: a clock that runs ahead calls the
   * day over early, and must not keep a player from it.
   *
   * @param asked somebody is waiting on it, so a failure a moment ago is worth
   * trying again. The once-a-second tick leaves it a while.
   */
  private async renewDay(asked = false): Promise<boolean> {
    if (!this.dayIsOver) return true;
    const { at, answered } = this.dayAsked;
    if (Date.now() - at < DAY_REREAD_MS && (answered || !asked)) return answered;
    return this.refreshDaily();
  }

  /**
   * Reads the day again, because it has ended or the server has said so. True
   * once the server has answered.
   *
   * Quiet on failure: the old day stays, and the next filing — or the next
   * look at it — asks again.
   */
  private refreshDaily(): Promise<boolean> {
    this.dayRead ??= this.readDay().finally(() => {
      this.dayRead = null;
    });
    return this.dayRead;
  }

  private async readDay(): Promise<boolean> {
    this.dayAsked = { at: Date.now(), answered: false };
    try {
      const daily = await this.connection.api.daily();
      this.dayAsked = { at: Date.now(), answered: true };
      // The same day again has nothing this page does not, and could be older
      // than a filing that landed while it was on its way.
      if (daily.day !== this.daily?.day) {
        this.daily = daily;
        this.dayTurned();
      }
      return true;
    } catch {
      // Whatever needed the day says so itself; a second message would be noise.
      return false;
    }
  }

  /**
   * A new day has been read. Home takes it at once. A sheet on the board stays
   * there: it carries its own day, and nobody has a puzzle taken from under
   * them — but they are told, while there is still time not to spend on it.
   */
  private dayTurned(): void {
    if (this.homeShowing) {
      this.paintHome();
      void this.loadLeaderboard();
      return;
    }
    // Its locks are the day's: yesterday's puzzles open, and today's do not.
    if (this.mode === "explore") this.paintExplorer();
    const phase = this.run?.snapshot().phase;
    if (this.sheet?.scored && phase !== undefined && phase !== "solved") {
      this.toast(DAY_ENDED, LONG_TOAST_MS);
    }
  }

  /**
   * The board only redraws while a piece is moving, but the clock runs from the
   * moment the puzzle appears — including while the player is just thinking.
   */
  private startClock(): void {
    this.stopClock();
    this.clockTimer = setInterval(() => this.run?.renderOnce(), CLOCK_TICK_MS);
  }

  private stopClock(): void {
    if (this.clockTimer) clearInterval(this.clockTimer);
    this.clockTimer = null;
  }

  private toShareFields(snapshot: RunSnapshot, run?: StoredRun): ShareFields {
    const sheet = this.sheet;
    return {
      // The sheet's own day, for the reason `ScoredSheet.day` gives.
      day: sheet?.scored ? sheet.day : (this.daily?.day ?? 0),
      puzzleId: this.sheet?.puzzle.id ?? 0,
      solved: snapshot.phase === "solved",
      attack: run?.attack ?? snapshot.attack,
      targetAttack: snapshot.targetAttack,
      durationMs: run?.totalMs ?? snapshot.elapsedMs,
      resets: snapshot.resets,
      piecesPlaced: run?.piecesPlaced ?? snapshot.piecesPlaced,
      clears: run?.clears ?? snapshot.clears,
    };
  }

  /** Restores the sign-off for a day the player has already filed. */
  private showFiledRun(
    puzzle: PuzzlePrompt,
    run: StoredRun,
    solution: readonly SolutionStep[] | null,
  ): void {
    this.input.setGameInputEnabled(false);
    this.stampBadge(run.solved, `${run.attack} / ${run.targetAttack} attack`);
    this.presentVerdict(
      {
        day: run.day,
        puzzleId: run.puzzleId,
        solved: run.solved,
        attack: run.attack,
        targetAttack: run.targetAttack,
        durationMs: run.totalMs,
        resets: run.resets,
        piecesPlaced: run.piecesPlaced,
        clears: run.clears,
      },
      run,
    );
    if (solution) this.attachWalkthrough(puzzle, solution);
    void this.loadLeaderboard();
  }

  /** @param unsaved said on the card when this is a solve the server has not filed. */
  private presentVerdict(fields: ShareFields, run: StoredRun | null, unsaved?: Unsaved): void {
    // `cleared` is about the player, not this run: somebody replaying a puzzle
    // they cracked last month is still owed its solutions, and somebody who has
    // just failed one they have never solved is not.
    const id = this.sheet?.puzzle.id;
    this.verdict.update(fields, run, {
      scored: this.sheet?.scored ?? true,
      // Or this very run did, filed before the page was last opened: `cleared`
      // is empty until something has read the archive.
      cleared: run?.solved === true || (id !== undefined && this.cleared.has(id)),
      unsaved,
    });
    replaceChildren(this.hud.left, this.verdict.element, this.leaderboard.element);
    this.hud.showFinal(fields.attack, fields.targetAttack, fields.clears);
    // The left rail has just become verdict-plus-leaderboard: content, not
    // the game's chrome. The phone's board-plus-column shape keys off the
    // class this drops, so the settled run falls back to the banded layout.
    this.deck.classList.remove("deck--play");
    // The run is over, so the deck stops being a gesture surface: the goal
    // and walkthrough this verdict mounts are reading text, and the marker
    // left standing would keep exactly those inert under `.deck--gestures`.
    this.deck.classList.remove("deck--gestures");
    this.relayout();
  }

  /**
   * @param solution null on a server with no `data/solutions.json`, which is
   * every ordinary deploy. Guarded here rather than at each call site: the type
   * used to promise non-null, so the one caller that trusted it stepped into
   * `new SolutionPlayer(..., null)` — which throws — inside the `try` that files
   * the run. The run was already filed, so the player was told the sheet could
   * not be filed about a sheet that had been. One guard, and no future caller
   * can reintroduce it.
   */
  private attachWalkthrough(
    puzzle: PuzzlePrompt,
    solution: readonly SolutionStep[] | null,
  ): void {
    if (!solution) return;
    // The maker's answer immediately, from what the run response already
    // carried, as a one-line gallery rather than as a bare stepper. One path
    // in, so there is no moment where the panel has been emptied and not yet
    // refilled — an earlier version showed it, then wiped it, and a player
    // whose fetch failed was left with no step controls at all.
    this.showGallery(puzzle, [App.makerLine(solution)]);
    // And it clears itself, because a solution appearing IS the player asking to
    // read the board.
    //
    // Hiding it only on the first press was half the fix: the walkthrough is
    // attached in the same breath as the badge is shown, so the two arrive
    // together and the stamp sits over the middle of the field — squares the
    // solution is about — until something is pressed. A player stepping through
    // an answer should not have to dismiss the verdict first.
    //
    // A timer rather than hiding it outright, because the badge is the answer
    // to "did I solve it" and that deserves its moment. The duel and the rush
    // already clear theirs at 900ms and 380ms; this one lingers longer because
    // it carries a score to read, not just a word.
    this.clearBadgeLinger();
    this.badgeLinger = window.setTimeout(() => {
      this.badgeLinger = null;
      this.badge.hide();
    }, BADGE_LINGER_MS);
    this.mountWalkthrough();
  }

  /**
   * Puts the solutions panel in the rail, in place of the queue.
   *
   * Its own method because the gallery can arrive *after* the decision to show
   * it: a puzzle with no reference answer has nothing worth mounting until the
   * fetch lands, and mounting an empty card in the meantime would replace the
   * queue with the words "No solutions on file".
   *
   * Idempotent — `replaceChildren` sets the rail rather than adding to it — so
   * the seeded path and the fetched path can both call it.
   */
  private mountWalkthrough(): void {
    replaceChildren(
      this.hud.right,
      this.hud.panels.goal,
      this.walkthrough.element,
    );
    this.relayout();
  }

  /**
   * Puts a gallery in the panel and its first line on the board.
   *
   * The one place either path renders, so the seeded maker's answer and the
   * fetched gallery cannot disagree about how a line is loaded.
   */
  private showGallery(puzzle: PuzzlePrompt, lines: readonly GalleryLine[]): void {
    this.walkthrough.show(lines, this.connection.player.id, (line) => {
      this.playSolution(puzzle, line.placements);
    });
  }

  /**
   * The maker's own answer as a gallery line, for the moment before the real
   * gallery lands.
   *
   * Not fetched, because the run response already carried it — the panel would
   * otherwise sit empty across a round trip on every single solve. The id is a
   * sentinel: this row is a stand-in and never one the server sent.
   */
  private static makerLine(solution: readonly SolutionStep[]): GalleryLine {
    return {
      solutionId: -1,
      placements: solution,
      attack: solution.reduce((sum, step) => sum + (step.attack ?? 0), 0),
      clears: solution.flatMap((step) => (step.clear ? [step.clear] : [])),
      source: "reference",
      finder: null,
      foundAt: 0,
      solvedStrict: true,
    };
  }

  /** Loads one line onto the board and points the stepper at it. */
  private playSolution(puzzle: PuzzlePrompt, placements: readonly SolutionStep[]): void {
    this.solutionPlayer = new SolutionPlayer(puzzle, placements, BOARD_HEIGHT);
    this.walkthrough.bind(this.solutionPlayer, (stepped) => {
      // A fast player who reaches for the controls before the badge has cleared
      // itself. Still worth keeping alongside the timer in `attachWalkthrough`:
      // pressing a step is an unambiguous "I am reading the board now".
      if (stepped) this.badge.hide();
      if (this.solutionPlayer) this.renderer.draw(this.solutionPlayer.view());
    });
  }

  /**
   * Files a practice solve, and remembers it locally the moment it lands.
   *
   * The log goes with it because the server replays it: a client that could
   * simply assert "I solved #92" would fill this player's record with puzzles
   * they never played, and that record is what the Explore ticks, the Archive
   * board and their own profile are made of.
   *
   * Quietly on failure. A player who has just solved a puzzle for fun is owed
   * nothing by this call, and an error toast over a practice board would be
   * reporting the failure of something they never asked for. The clear is
   * recoverable: solving it again files it again.
   */
  /**
   * Re-reads what this player has solved.
   *
   * `cleared` gates the Solutions control and the Explore ticks, and it used to
   * be filled once by `loadArchive` — which only runs when somebody opens the
   * explorer. So the server would record a daily or rush solve, open the gate,
   * and the client would go on refusing: the button never appeared on the run
   * that earned it, and a profile row saying "read it" answered with a toast
   * saying the opposite.
   *
   * Quiet on failure: this is a refresh of something already on screen.
   */
  private async refreshCleared(): Promise<void> {
    try {
      const { cleared } = await this.connection.api.archive();
      this.takeCleared(cleared);
    } catch {
      // Whatever is known stays known.
    }
  }

  /**
   * The server's list, which is the whole truth about anybody but a guest. It
   * keeps nothing for them, so theirs is always empty and is added to what this
   * visit has seen them solve rather than replacing it.
   */
  private takeCleared(cleared: readonly number[]): void {
    this.cleared = new Set([...(this.connection.practiceOnly ? this.cleared : []), ...cleared]);
  }

  /**
   * The practice clear itself (documented above `refreshCleared`). It rides
   * out a restart like the other hand-ins, and quietly: no "Reconnecting…"
   * over a board played for fun.
   *
   * @param stillShowing whether the run that solved is still the one on
   * screen. A retry can land seconds late, after the player has moved on.
   */
  private async fileClear(
    puzzle: PuzzlePrompt,
    events: readonly InputEvent[],
    stillShowing: () => boolean,
  ): Promise<void> {
    try {
      const { solved, solution } = await this.handingIn(() =>
        this.connection.api.clearPuzzle(puzzle.id, {
          handling: this.run?.handling ?? this.settings.value.handling,
          events,
        }),
      );
      // Locally too, so the Solutions control opens without a round trip and
      // the Explore tick is there when they go back to the list.
      if (solved) this.cleared = new Set([...this.cleared, puzzle.id]);
      // The answer this solve just earned. The sheet was fetched before the
      // puzzle was cleared, so it carries no solution and the reveal above it
      // did nothing — without this, cracking a board for the first time would
      // show no walkthrough and the second visit would. Guarded on the run
      // still being the one on screen: this lands a round trip later — or a
      // restart later — and by then the player may have moved on, or be
      // playing it again, with the queue in the rail this would replace.
      if (solution && stillShowing()) {
        this.attachWalkthrough(puzzle, solution);
      }
    } catch {
      // Nothing here is worth a message over a board played for fun.
    }
  }

  /** The all-time board. Its own call: it does not change when a day does. */
  private async loadRushRecords(): Promise<void> {
    if (this.connection.practiceOnly) return;
    try {
      const { entries, scope } = await this.connection.api.rushRecords(this.rushScope);
      this.rushRecords.update(entries, scope, this.connection.player.id);
    } catch {
      // A record book is not worth an error where somebody's result should be.
    }
  }

  /** @param sheet one of the day's, to fill the panel beside its result as well. */
  private async loadLeaderboard(sheet?: ScoredSheet): Promise<void> {
    if (this.connection.practiceOnly) return;
    try {
      const { day, board, rush, tierBoard } = await this.connection.api.leaderboard(sheet && this.dailyTier);
      const self = this.connection.player.id;
      // One call, two readers: the home screen shows the day whole, and the
      // panel beside a board shows the tier being played.
      this.dailyBoard.update(board, rush, self);
      // Second reader of the same response: the front door's Rush row says how
      // busy the mode has been today, which is the one live number any of the
      // four rows there has and is worth no request of its own.
      this.home.setRush(rush);
      // The verdict rail's panel wants one tier's rows, which the day board
      // does not carry, so they are asked for by name — and dropped if the
      // player has moved on to another sheet since.
      if (!sheet || this.sheet !== sheet) return;
      if (day !== sheet.day) {
        this.leaderboard.say("That day is over, so its board is no longer shown here.");
        return;
      }
      // An older server, which a rollback leaves an open page talking to, does
      // not know the question. Rows this sheet already has are kept.
      if (!tierBoard) throw new Error("The server sent no board for this puzzle");
      this.leaderboard.update(tierBoard, self);
      this.boardSheet = sheet;
    } catch {
      // The result card is still useful without the leaderboard. The panel is
      // open and empty, though, unless it already had this tier's rows.
      if (sheet && this.sheet === sheet && this.boardSheet !== sheet) {
        this.leaderboard.say("Could not read the leaderboard.");
      }
    }
  }

  /**
   * The discovery board, fetched apart from the day's.
   *
   * Its own request rather than a field on the leaderboard response, because it
   * is the one board here that does not change when a day does: it moves only
   * when somebody finds a line nobody had, which is rare enough that tying it
   * to the daily refresh would mostly re-fetch an identical list. It is also
   * the one board that is not this server's, so it has nothing to say about the
   * day the leaderboard response is about. Failing quietly for the same reason
   * the board beside it does — an empty card is a better morning than an error
   * where a name should be.
   */
  private async loadDiscoveries(): Promise<void> {
    try {
      const { board, self } = await this.connection.api.discoveries();
      this.discoveryBoard.update(board, this.connection.player.id, self);
    } catch {
      // A standing offer is not worth an error message.
    }
  }

  private toggleLeaderboard(): void {
    if (this.needsAccount("see the leaderboard")) return;
    const { sheet } = this;
    const showing = !this.leaderboard.element.hidden;
    this.leaderboard.setVisible(!showing);
    if (showing || !sheet?.scored) return;
    if (this.boardSheet !== sheet) this.leaderboard.say("Reading…");
    void this.loadLeaderboard(sheet);
  }

  /** The badge names what happened; the subtitle says how close it was. */
  private showBadge(solved: boolean, snapshot: RunSnapshot): void {
    this.stampBadge(solved, `${snapshot.attack} / ${snapshot.targetAttack} attack`);
  }

  /**
   * Puts a verdict on the board, and cancels any auto-dismiss still pending.
   *
   * One way in, because the auto-dismiss added for the walkthrough is a timer
   * with no idea which badge it was started for. Cancelling it only where it is
   * *set* leaves it able to reach the next one: solve a daily, press "Play
   * again", and a verdict landing inside the window is wiped by the previous
   * run's clock. Every `badge.show` in this file goes through here so that
   * cannot depend on which path showed it.
   */
  private stampBadge(ok: boolean, text: string): void {
    this.clearBadgeLinger();
    this.badge.show(ok, text);
  }

  // ── Chrome ─────────────────────────────────────────────────────────────────

  /**
   * Dispatched per action rather than by falling through to restart.
   *
   * The fallthrough was fine while `reset` and `settings` were the only local
   * actions, but it meant any action added later silently wiped the board
   * instead of doing nothing — and the types could not catch it, because every
   * `LocalAction` reached the same statement.
   */
  private handleLocalAction(action: LocalAction): void {
    if (action === "settings") {
      if (this.settingsDialog.isOpen) this.settingsDialog.close();
      else this.openSettings();
      return;
    }
    // A dialog is on top; the keys under it belong to whoever is typing in it.
    if (this.settingsDialog.isOpen) return;

    switch (action) {
      case "reset":
        if (this.mode === "duel") this.duel?.restart();
        else if (this.mode === "rush") this.rush?.restart();
        // Rebuilt rather than restarted: `restart` refuses on a solved run,
        // and a draft the author has just solved is exactly the one they want
        // to play again.
        else if (this.mode === "build") this.replayBuilderTest();
        else this.restartAttempt();
        return;
      case "skip":
        this.skipPuzzle();
        return;
      case "undo":
        this.stepHistory("undo");
        return;
      case "redo":
        this.stepHistory("redo");
        return;
      default: {
        const unreachable: never = action;
        throw new Error(`Unhandled local action: ${String(unreachable)}`);
      }
    }
  }

  /**
   * Takes a placement back, or puts it back.
   *
   * Works wherever a run is live, daily included. It is a gentler restart, and
   * a restart already undoes everything at once, so this opens no door that
   * was not already wide open — it just costs the player less to walk through.
   */
  /**
   * The run the player is actually looking at, if there is one.
   *
   * Every caller that repaints the board needs this rather than `this.run`.
   * `this.run` is the daily's, and it is null for the whole of a duel or a
   * rush — so anything that redraws through it draws nothing at all in the two
   * modes that have their own runs. The choice itself lives in `active-run.ts`,
   * where it can be tested without a browser.
   */
  private get activeRun(): PuzzleRun | null {
    return activeRun(this.mode, {
      daily: this.run,
      rush: this.rush?.currentRun,
      duel: this.duel?.currentRun,
      build: this.builderRun,
    });
  }

  private stepHistory(direction: "undo" | "redo"): void {
    const run = this.activeRun;
    if (!run) return;
    const moved = direction === "undo" ? run.undo() : run.redo();
    if (!moved) this.toast(direction === "undo" ? "Nothing to undo" : "Nothing to redo");
    this.hud.setHistory(run.canUndo, run.canRedo);
  }

  /** Rush only. In the daily there is nothing after the puzzle you are on. */
  private skipPuzzle(): void {
    // A rush duel has skips too, bounded by the server rather than by us.
    if (this.mode === "duel") {
      this.duel?.skip();
      return;
    }
    if (this.mode !== "rush" || !this.rush) return;
    if (this.rush.skip()) return;
    this.toast("No skips left");
  }

  /**
   * `R` during a run wipes the attempt; after a run it starts a new one. Once a
   * scored sheet is solved and filed there is nothing left to redo.
   */
  private restartAttempt(): void {
    const snapshot = this.run?.snapshot();
    if (!snapshot) return;
    if (snapshot.phase === "solved" && this.sheet?.scored) return;
    if (snapshot.phase === "ready" || snapshot.phase === "playing") this.run?.restart();
    else this.retrySheet();
  }

  /** Deals the sheet on the board again, unless its day ended while it was played. */
  private retrySheet(): void {
    if (this.sheet?.scored && this.daily && this.sheet.day !== this.daily.day) {
      this.toast(DAY_ENDED);
      this.showHome();
      return;
    }
    this.startRun();
  }

  /** The draft on the board again, from the top. False when none is loaded. */
  private replayBuilderTest(): boolean {
    if (!this.builderPuzzle) return false;
    this.startBuilderTest(this.builderPuzzle);
    return true;
  }

  private openSettings(): void {
    this.settingsDialog.open(this.settings.value.handling, this.settings.value.keybinds);
  }

  /** Stops a pending auto-dismiss, so it cannot reach a later badge. */
  private clearBadgeLinger(): void {
    if (this.badgeLinger === null) return;
    window.clearTimeout(this.badgeLinger);
    this.badgeLinger = null;
  }

  /** Frees the pointer capture and the last active run's frame loop. */
  dispose(): void {
    window.removeEventListener("pagehide", this.onPageHide);
    window.removeEventListener("online", this.onOnline);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.pointerPlay.dispose();
    this.disposeActiveMode();
    // A timer outliving the app it was started in fires against a badge that
    // is no longer on screen.
    this.clearBadgeLinger();
    // The same for the once-a-second tick, which now reads the modes too.
    if (this.countdownTimer !== null) clearInterval(this.countdownTimer);
    this.countdownTimer = null;
  }

  private readonly relayout = (): void => {
    const rows = BOARD_HEIGHT;
    const box = this.stage.getBoundingClientRect();
    // The 200 matches `.stage { min-height }`; if it were larger the renderer
    // would draw a board the stage then clipped.
    // Resizing the canvas clears it, so every layout has to be followed by a
    // repaint of whatever should be on it. This runs from a ResizeObserver on
    // the stage, which fires just after the playfield is mounted — so on the
    // first puzzle of a duel or a rush it lands immediately after that puzzle
    // was painted, wipes it, and used to redraw nothing, because the run it
    // asked for was the daily's and the daily is not what is on screen.
    this.renderer.layout(Math.max(160, box.width), Math.max(200, box.height), rows);
    if (this.solutionPlayer) this.renderer.draw(this.solutionPlayer.view());
    else this.activeRun?.renderOnce();
  };

  private startCountdown(): void {
    this.tickChrome();
    this.countdownTimer = setInterval(() => this.tickChrome(), COUNTDOWN_TICK_MS);
  }

  /**
   * The once-a-second refresh of the page's furniture: the countdown, and
   * whether the update chip may show.
   *
   * The chip is *hidden* the moment a run, a rush, a duel or a test begins —
   * each of those refreshes it itself — and *shown* again from here, up to a
   * second after it ends. Showing late costs nothing; hooking
   * every way a mode can end would be a dozen call sites, and the next one
   * added would be the one that forgot.
   */
  private tickChrome(): void {
    if (this.daily) {
      this.credits.setCountdown(formatCountdown(this.daily.resetsAt - Date.now()));
    }
    // A hidden tab asks when it is looked at again, not at midnight with
    // every other one.
    if (document.visibilityState !== "hidden") void this.renewDay();
    this.updateNotice.refresh();
  }

  /** What a reload would interrupt, for the update chip to stay out of the way of. */
  private playState(): PlayState {
    return {
      runPhase: this.run?.snapshot().phase ?? null,
      rushLive: this.rush !== null,
      duelOpen: this.duel !== null,
      testing: this.builderRun !== null,
      handingIn: this.handInsOut > 0,
    };
  }

  /**
   * Sends a hand-in, counted in `handInsOut` for as long as it is out.
   *
   * Counted here rather than read off the modes, because a hand-in outlives
   * them: the daily's board already says "solved" while it is filed, and a
   * player who goes Home mid-retry leaves no run and no rush behind — only the
   * request, which a reload would throw away. The chip is taken down at once
   * and comes back on the once-a-second tick after the answer.
   */
  private async handingIn<T>(send: () => Promise<T>): Promise<T> {
    this.handInsOut += 1;
    this.updateNotice.refresh();
    try {
      return await send();
    } finally {
      this.handInsOut -= 1;
    }
  }

  /**
   * Shows a message briefly. Any state the player could wonder about is
   * spoken here — a refusal, a clock, a mode — and each speaker owns its
   * wording; this only paints and times it.
   *
   * @param holdMs how long it stays. Longer only for "Reconnecting…", which
   * has to outlast the wait it describes or it blinks out between retries.
   */
  private toast(message: string, holdMs: number = TOAST_MS): void {
    this.toastNode.textContent = message;
    this.toastNode.hidden = false;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toastNode.hidden = true;
    }, holdMs);
  }

  /**
   * Says "Reconnecting…" for as long as a hand-in waits to try again, plus
   * the attempt itself; whatever the attempt brings back speaks over it.
   */
  private readonly showReconnecting = (notice: RetryNotice): void => {
    this.toast(notice.status === TOO_MANY_STATUS ? WAITING_ITS_TURN : RECONNECTING, notice.delayMs + TOAST_MS);
  };

  /** Takes "Reconnecting…" down once the hand-in it was about has landed. */
  private clearReconnecting(): void {
    if (![RECONNECTING, WAITING_ITS_TURN].includes(this.toastNode.textContent ?? "")) return;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = null;
    this.toastNode.hidden = true;
  }

  private showFatal(error: unknown): void {
    const message = error instanceof ApiError ? error.message : "Could not load today's puzzle.";
    replaceChildren(
      this.root,
      el(
        "div",
        { class: "fatal" },
        el("p", { class: "fatal__title", text: "No puzzle today" }),
        el("p", { class: "fatal__detail", text: message }),
      ),
    );
  }
}
