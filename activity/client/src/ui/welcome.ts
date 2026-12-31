/**
 * The first screen in a browser, before there is a player.
 *
 * Inside Discord nobody sees it: the activity already knows who opened it.
 */

import { SITE_ORIGIN } from "@shared/site";
import { el, panel, replaceChildren } from "./dom";

export interface WelcomeOptions {
  /** Leaves for Discord. Null while the server has browser sign-in off. */
  readonly onSignIn: (() => void) | null;
  /** Null while the server has guest play off. */
  readonly onGuest: (() => void) | null;
  /** Why the last attempt did not work, or null on a first visit. */
  readonly problem: string | null;
}

/**
 * Said before the button is pressed, because it cannot be taken back after:
 * hiding reaches the site, never a copy somebody already saved.
 */
const WHAT_SIGNING_IN_SHOWS =
  "Signing in shows your Discord name and results on the leaderboards and, after each day ends, " +
  "on db.tetrisatuci.org. You can hide yourself there in Settings.";

export function showWelcome(root: HTMLElement, options: WelcomeOptions): void {
  const { onSignIn, onGuest, problem } = options;
  const buttons = [
    onSignIn && el("button", { class: "btn btn--primary", text: "Sign in with Discord", on: { click: onSignIn } }),
    onGuest && el("button", { class: "btn", text: "Play as a guest", on: { click: onGuest } }),
  ].filter((button) => button !== null);

  const explain =
    onSignIn && onGuest
      ? "Sign in to keep your results and your streak, and for the leaderboards and 1v1. " +
        "Guests can play every puzzle, today's included, but no result is saved."
      : onSignIn
        ? "Four Tetris puzzles a day. Sign in to play them and keep your streak."
        : onGuest
          ? "Guests can play every puzzle, today's included, but no result is saved. " +
            "To keep yours, play inside Discord."
          : "Today's puzzles are played inside Discord. Open the activity from a voice channel there.";

  replaceChildren(
    root,
    el(
      "div",
      { class: "welcome" },
      panel(
        "Puzzle",
        { class: "welcome__card" },
        el("p", { class: "welcome__text", text: explain }),
        onSignIn ? el("p", { class: "note", text: WHAT_SIGNING_IN_SHOWS }) : null,
        problem ? el("p", { class: "welcome__problem", text: problem, attrs: { role: "alert" } }) : null,
        buttons.length > 0 ? el("div", { class: "btnrow" }, ...buttons) : null,
        el("a", {
          class: "site-link",
          text: "Browse the puzzle database",
          attrs: { href: SITE_ORIGIN, rel: "noopener" },
        }),
      ),
    ),
  );
}

/** Says the page is busy between a press and the game, which is a round trip. */
export function showWelcomeBusy(root: HTMLElement): void {
  for (const button of root.querySelectorAll<HTMLButtonElement>(".welcome button")) button.disabled = true;
}

/**
 * Over the boards, for somebody signed in whose results reach no club's.
 *
 * Both steps, because opening the activity in Discord is not enough: the
 * server goes by where a result was last filed from, and asks only at sign-in.
 */
export function noServerPanel(): HTMLElement {
  const element = panel(
    "Not playing for a club yet",
    {},
    el("p", {
      class: "note",
      text:
        "Your results are saved, but they do not count for a Discord server yet, and 1v1 shows you no " +
        "server's rooms. Open the activity in your club's server and finish one of the day's puzzles or a rush there, then sign out and in again here.",
    }),
  );
  // The column's panels share out its height, which is for lists that grow.
  element.style.flex = "none";
  return element;
}

/** The home screen's side column for a guest, where the boards would be. */
export function guestPanel(onSignIn: (() => void) | null): HTMLElement {
  return panel(
    "Playing as a guest",
    {},
    el("p", {
      class: "note",
      text: "Every puzzle is open to you, today's included. Your settings stay in this browser, but no result is saved.",
    }),
    el("p", {
      class: "note",
      text: onSignIn
        ? "Sign in to keep your results and a streak, and for the leaderboards and 1v1."
        : "To keep your results, play inside Discord.",
    }),
    onSignIn &&
      el(
        "div",
        { class: "btnrow" },
        el("button", { class: "btn btn--primary", text: "Sign in with Discord", on: { click: onSignIn } }),
      ),
  );
}
