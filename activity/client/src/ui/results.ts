/**
 * What the page looks like once the attempt is over.
 *
 * There is no modal. A badge lands on the board, the left rail becomes the
 * result card, and the right rail turns into the solution walkthrough — so the
 * board the player just finished stays visible behind all of it.
 */

import type { ClearName } from "@shared/puzzle";
import type { StoredRun } from "../api";
import type { SolutionPlayer } from "../game/solution-player";
import { el, formatDuration, panel, replaceChildren, stat } from "./dom";
import { copyText, shareText, type ShareFields } from "./share";

const COPIED_MESSAGE_MS = 1600;

export interface VerdictBadge {
  readonly element: HTMLElement;
  show(solved: boolean, note: string): void;
  hide(): void;
}

export function createVerdictBadge(): VerdictBadge {
  const text = el("span", { class: "verdict-badge__text", text: "" });
  const note = el("span", { class: "verdict-badge__note", text: "" });
  const element = el(
    "div",
    { class: "verdict-badge", attrs: { hidden: true, "aria-hidden": "true" } },
    text,
    note,
  );
  return {
    element,
    show(solved, subtitle) {
      text.textContent = solved ? "Solved!" : "So close";
      note.textContent = subtitle;
      element.classList.toggle("verdict-badge--missed", !solved);
      // Re-trigger the drop animation on a repeat result.
      element.hidden = true;
      void element.offsetWidth;
      element.hidden = false;
    },
    hide() {
      element.hidden = true;
    },
  };
}

// ── Result card ──────────────────────────────────────────────────────────────

export interface VerdictHandlers {
  readonly onRetry: () => void;
  /**
   * Play a *filed* sheet again, unscored.
   *
   * Separate from {@link onRetry}, which restarts an attempt that is still the
   * player's to file. Once a daily is filed the run on the board is the one
   * that counts, so playing it again is practice on the same puzzle and cannot
   * move what is recorded.
   */
  readonly onReplay: () => void;
  /** Send a solve the server has not answered for yet again. */
  readonly onSendAgain: () => void;
  readonly onToggleLeaderboard: () => void;
  readonly onPractice: () => void;
  readonly onBackToDaily: () => void;
  /**
   * Open the puzzle's solutions.
   *
   * Offered only once this player has solved this board — see
   * {@link VerdictOptions.cleared}. Reading how other people did it is a reward
   * for having done it, and a shortcut for anybody who has not.
   */
  readonly onSolutions: () => void;
}

export interface VerdictOptions {
  /** Practice puzzles are unscored, so they get no share slip or leaderboard. */
  readonly scored: boolean;
  /**
   * Whether this player has ever solved this puzzle — including just now.
   *
   * Not "did this run solve it": somebody replaying a puzzle they cracked last
   * month should still be offered its solutions, and somebody who has just
   * failed one they have never solved should not.
   */
  readonly cleared: boolean;
  /**
   * A solve the server has not filed. The card would otherwise look exactly
   * like one it had.
   */
  readonly unsaved?: Unsaved;
}

export interface Unsaved {
  /** What happened to it, in the player's words. */
  readonly note: string;
  /**
   * What stands where "Play again" would. "send" sends it again, "wait" is
   * nothing while that is under way, "retry" is the sheet still theirs to
   * file, and "replay" is "Play again" after all, for a day that is over.
   */
  readonly offer: "send" | "wait" | "retry" | "replay";
}

export interface VerdictPanel {
  readonly element: HTMLElement;
  update(fields: ShareFields, run: StoredRun | null, options: VerdictOptions): void;
}

export function createVerdictPanel(handlers: VerdictHandlers): VerdictPanel {
  const body = el("div", { style: { display: "grid", gap: "8px" } });
  const caption = el("h2", { class: "panel__caption", text: "Result" });
  const element = el("section", { class: "panel" }, caption, body);

  function copyButton(text: string): HTMLElement {
    const button = el("button", { class: "btn btn--primary", text: "Copy result" });
    button.addEventListener("click", async () => {
      button.textContent = (await copyText(text)) ? "Copied!" : "Copy failed";
      setTimeout(() => {
        button.textContent = "Copy result";
      }, COPIED_MESSAGE_MS);
    });
    return button;
  }

  return {
    element,
    update(fields, run, options) {
      const offer = options.unsaved?.offer ?? (fields.solved ? "replay" : "retry");
      caption.textContent = options.scored ? "Result" : "Practice";
      replaceChildren(
        body,
        stat("Attack", `${fields.attack} / ${fields.targetAttack}`),
        stat("Time", formatDuration(fields.durationMs)),
        stat("Restarts", fields.resets),
        run && !run.solved ? stat("Recorded", "unsolved") : null,
        options.scored ? el("pre", { class: "share", text: shareText(fields) }) : null,
        options.unsaved
          ? el("p", { class: "welcome__problem", text: options.unsaved.note, attrs: { role: "status" } })
          : null,
        el(
          "div",
          { class: "btnrow" },
          options.scored ? copyButton(shareText(fields)) : null,
          options.scored
            ? el("button", {
                class: "btn",
                text: "Leaderboard",
                on: { click: () => handlers.onToggleLeaderboard() },
              })
            : el("button", {
                class: "btn",
                text: "Today's puzzle",
                on: { click: () => handlers.onBackToDaily() },
              }),
          // Solved, and filed: the attempt is over, so the offer is to play it
          // again rather than to try again — the second would suggest the
          // result is still in play. Unsolved and still the player's to file:
          // "Try again", which is exactly what it does.
          //
          // A filed miss gets both, and they are different things: retry the
          // sheet that is still open, or replay one already closed.
          //
          // Solved and *not* filed is neither: the run is not on the board, so
          // there is nothing for a replay to stand beside, and the offer is to
          // send the one they made.
          offer === "send"
            ? el("button", {
                class: "btn btn--primary",
                text: "Send again",
                title: "Send this solve to the server again. It keeps the time you made.",
                on: { click: () => handlers.onSendAgain() },
              })
            : null,
          offer === "replay"
            ? el("button", {
                class: "btn",
                text: "Play again",
                title: "Play this puzzle again. Your filed run stands — this one is not recorded.",
                on: { click: () => handlers.onReplay() },
              })
            : null,
          offer === "retry"
            ? el("button", {
                class: "btn",
                text: "Try again",
                on: { click: () => handlers.onRetry() },
              })
            : null,
          el("button", {
            class: "btn",
            text: "Random puzzle",
            title: "Play one from the archive. Not recorded.",
            on: { click: () => handlers.onPractice() },
          }),
          // Last, and absent rather than disabled when it is not earned. A
          // greyed control here would advertise that there is something to read
          // and refuse to say what — which is worse than not mentioning it, and
          // is itself a small reveal about a puzzle nobody has solved.
          options.cleared
            ? el("button", {
                class: "btn",
                text: "Solutions",
                title: "Every way this puzzle has been solved, including yours.",
                on: { click: () => handlers.onSolutions() },
              })
            : null,
        ),
      );
    },
  };
}

// ── Leaderboard ──────────────────────────────────────────────────────────────

export interface LeaderboardPanel {
  readonly element: HTMLElement;
  update(entries: readonly StoredRun[], selfId: string): void;
  /** A sentence where the rows would be, while there are none to show. */
  say(message: string): void;
  setVisible(visible: boolean): void;
}

export function createLeaderboardPanel(): LeaderboardPanel {
  const body = el("div", { class: "board-list" });
  const element = panel("Leaderboard", {}, body);
  element.hidden = true;
  const say = (message: string): void => replaceChildren(body, el("p", { class: "note", text: message }));

  return {
    element,
    say,
    setVisible(visible) {
      element.hidden = !visible;
    },
    update(entries, selfId) {
      if (entries.length === 0) {
        say("Nobody has solved it yet. Be first.");
        return;
      }
      replaceChildren(
        body,
        ...entries.map((entry, index) =>
          el(
            "div",
            {
              class: `board-list__row${entry.player.id === selfId ? " board-list__row--self" : ""}`,
            },
            el("span", { class: "board-list__rank", text: String(index + 1) }),
            el("span", { class: "board-list__name", text: entry.player.username }),
            el("span", {
              class: "board-list__score",
              text: entry.solved
                ? formatDuration(entry.totalMs)
                : `${entry.attack}/${entry.targetAttack}`,
            }),
          ),
        ),
      );
    },
  };
}
