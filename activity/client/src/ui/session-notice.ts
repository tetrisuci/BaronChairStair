/**
 * "Your sign-in has run out": a notice in the header that stays.
 *
 * A session lasts about a day and a tab can outlive it. From then on every
 * request is refused, and a two-second toast on one of them does not say that
 * nothing after it will be saved either. This does, for as long as it is true,
 * with the way out beside it. `role="alert"`, unlike the update chip it is
 * dressed as: this one is worth interrupting for.
 */

import { el } from "./dom";

export interface SessionNotice {
  readonly element: HTMLElement;
  show(): void;
  /** Signed in again, from another tab. */
  hide(): void;
}

/** @param signIn starts a new session, or null inside Discord, where only reopening the activity does. */
export function createSessionNotice(signIn: (() => void) | null): SessionNotice {
  const element = el(
    "div",
    { class: "update-chip session-notice", attrs: { role: "alert", hidden: true } },
    el("span", {
      class: "update-chip__text",
      text: signIn
        ? "Your sign-in has run out. Sign in again to save your results."
        : "Your sign-in has run out. Close the activity and open it again to save your results.",
    }),
    signIn &&
      el("button", { class: "btn btn--small btn--primary", text: "Sign in again", on: { click: signIn } }),
  );
  return {
    element,
    show() {
      element.hidden = false;
    },
    hide() {
      element.hidden = true;
    },
  };
}
