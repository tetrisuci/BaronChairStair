/**
 * The browser's half of signing in, and what the page shows a guest.
 *
 * The first part is the trip to Discord and back, where the rule that matters
 * is `state`: a code this tab did not ask for is somebody else's. The second
 * boots the whole app as a guest and presses the things a guest may not have.
 */

import { describe, expect, test } from "bun:test";
import { showWelcome } from "../client/src/ui/welcome";
import {
  authorizeUrl,
  beginSignIn,
  forgetWebSession,
  readWebSession,
  saveWebSession,
  takeSignInReturn,
} from "../client/src/web-sign-in";
import { boot, FakeSocket, internals, settle, usePage } from "./live-client";

usePage();

const REDIRECT = "https://local.test/";
const PLAYER = { id: "player-1", username: "Tester", avatarUrl: null };

/** The page, with `sessionStorage`, which `live-client` has no need of. */
function arriveAt(search: string): void {
  (globalThis as { sessionStorage: Storage }).sessionStorage = window.sessionStorage;
  window.history.replaceState(null, "", `/${search}`);
}

function stateOf(address: string): string {
  return new URL(address).searchParams.get("state")!;
}

function button(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll("button")].find((each) => each.textContent?.startsWith(text)) as HTMLButtonElement | undefined;
}

describe("the trip to Discord and back", () => {
  test("asks for what the activity asks for, and to come back here", () => {
    const query = new URL(authorizeUrl("client-1", REDIRECT, "s")).searchParams;
    expect(Object.fromEntries(query)).toMatchObject({
      client_id: "client-1",
      redirect_uri: REDIRECT,
      response_type: "code",
      scope: "identify guilds",
      state: "s",
    });
  });

  test("an ordinary visit is not a return", () => {
    arriveAt("");
    expect(takeSignInReturn()).toEqual({ kind: "none" });
  });

  test("a code with this tab's state is taken, once, and leaves the address bar", () => {
    arriveAt("");
    const state = stateOf(beginSignIn("client-1", REDIRECT));
    arriveAt(`?code=abc&state=${state}`);
    expect(takeSignInReturn()).toEqual({ kind: "code", code: "abc" });
    expect(window.location.search).toBe("");

    arriveAt(`?code=abc&state=${state}`);
    expect(takeSignInReturn().kind).toBe("failed");
  });

  test("a code this tab never asked for is refused", () => {
    arriveAt("?code=theirs&state=theirs");
    expect(takeSignInReturn().kind).toBe("failed");
    beginSignIn("client-1", REDIRECT);
    arriveAt("?code=theirs&state=theirs");
    expect(takeSignInReturn().kind).toBe("failed");
    beginSignIn("client-1", REDIRECT);
    arriveAt("?code=theirs");
    expect(takeSignInReturn().kind).toBe("failed");
    expect(window.location.search).toBe("");
  });

  test("pressing Cancel on Discord's page says so", () => {
    arriveAt("");
    const state = stateOf(beginSignIn("client-1", REDIRECT));
    arriveAt(`?error=access_denied&state=${state}`);
    expect(takeSignInReturn()).toEqual({ kind: "failed", message: "Sign-in was cancelled." });
  });

  test("a session is kept across a reload, and not after signing out", () => {
    saveWebSession({ token: "t", player: PLAYER });
    expect(readWebSession()).toEqual({ token: "t", player: PLAYER });
    forgetWebSession();
    expect(readWebSession()).toBeNull();
    localStorage.setItem("puzzle.web-session.v1", "{not json");
    expect(readWebSession()).toBeNull();
  });
});

describe("the welcome screen", () => {
  const shown = (options: Partial<Parameters<typeof showWelcome>[1]>) => {
    const root = document.createElement("div");
    showWelcome(root, { onSignIn: null, onGuest: null, problem: null, ...options });
    return root;
  };

  test("offers only what the server has on", () => {
    const both = shown({ onSignIn: () => {}, onGuest: () => {} });
    expect(button(both, "Sign in with Discord")).toBeDefined();
    expect(button(both, "Play as a guest")).toBeDefined();
    expect(shown({}).querySelectorAll("button")).toHaveLength(0);
    expect(shown({}).textContent).toContain("inside Discord");
  });

  test("says why the last attempt failed", () => {
    expect(shown({ onSignIn: () => {}, problem: "Sign-in was cancelled." }).querySelector("[role=alert]")?.textContent).toBe(
      "Sign-in was cancelled.",
    );
  });
});

describe("the app, for a guest", () => {
  const guest = (signIn: () => void = () => {}) =>
    boot(undefined, { connection: { guest: true, practiceOnly: true, signIn } });

  test("asks for no board, and offers sign-in where the boards would be", async () => {
    let pressed = 0;
    const { root, sent } = await guest(() => (pressed += 1));
    await settle();
    expect(sent.map((request) => request.path)).toEqual(["/api/prefs", "/api/daily"]);
    expect(button(root, "Leaderboards")).toBeUndefined();
    button(root, "Sign in with Discord")!.click();
    expect(pressed).toBe(1);
  });

  test("is told to sign in rather than put on a board it cannot file", async () => {
    const { app, root, toasts } = await guest();
    root.querySelector<HTMLButtonElement>(".home__today button")!.click();
    expect(toasts.at(-1)).toContain("Sign in with Discord");
    expect(internals(app).run).toBeNull();
  });

  test("and does not open a duel", async () => {
    const { root, toasts } = await guest();
    const before = FakeSocket.opened.length;
    button(root, "1v1")!.click();
    expect(FakeSocket.opened).toHaveLength(before);
    expect(toasts.at(-1)).toContain("Sign in with Discord");
  });

  test("rush offers practice alone, with nobody's results under it", async () => {
    const { app, root, sent } = await guest();
    internals(app).enterRush();
    await settle();
    expect(button(root, "Practice")).toBeDefined();
    expect(button(root, "Start today's rush")).toBeUndefined();
    expect(sent.some((request) => request.path.startsWith("/api/rush/records"))).toBe(false);
  });

  test("a signed-in browser has a way out, and the activity has none", async () => {
    expect(button((await boot()).root, "Sign out")).toBeUndefined();
    let out = 0;
    const { root } = await boot(undefined, { connection: { signOut: () => (out += 1) } });
    button(root, "Sign out")!.click();
    expect(out).toBe(1);
  });
});
