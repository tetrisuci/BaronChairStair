/**
 * Signing in to Discord from an ordinary browser tab.
 *
 * Inside Discord the SDK asks for the code and hands it over. Out here the page
 * leaves for Discord and comes back with the code in its own address, so two
 * things have to survive the trip: a secret only this browser knows, and
 * afterwards the session itself.
 *
 * The secret is `state`. Without it anybody could send a player a link carrying
 * *their own* code, and the player would be signed in as somebody else without
 * a word said — filing runs to a stranger's account. A return whose state this
 * browser did not make, or made too long ago, is refused. The browser and not
 * the tab: on a phone the link can open the Discord app, which comes back in a
 * tab of its own, where `sessionStorage` is empty.
 *
 * The session is kept in `localStorage`, unlike inside Discord, where each
 * launch signs in again. A reload is ordinary in a browser and must not send
 * the player back through Discord. It is the server's own signed token, good
 * for a day; Discord's access token never reaches this page. One near its end is
 * not picked up again, or it would soon run out under a puzzle. In a tab left
 * open it still can: the solve is then kept (`unsent.ts`) and the page asks for
 * a new sign-in. That may happen in another tab, as above, so a page whose
 * session has run out looks here for a newer one of the same player's.
 */

import type { PlayerProfile } from "./api";

const AUTHORIZE = "https://discord.com/oauth2/authorize";
const STATE_KEY = "puzzle.web-sign-in.state";
const SESSION_KEY = "puzzle.web-session.v1";
/** Long enough to type a password and a two-factor code. */
const STATE_TTL_MS = 10 * 60_000;
/** How much of a session's life may be gone when a page load picks it up. */
const RESUME_WITHIN = 0.75;

export interface WebSession {
  readonly token: string;
  readonly player: PlayerProfile;
  /**
   * How long the server said the token lasts, from when it was handed over. A
   * length and not a moment, so a wrong clock on this side does not matter.
   */
  readonly expiresInMs: number;
}

/** How a page load ended up here, as far as signing in goes. */
export type SignInReturn =
  | { readonly kind: "none" }
  | { readonly kind: "code"; readonly code: string }
  | { readonly kind: "failed"; readonly message: string };

/** Discord's sign-in page, asking for what the activity itself asks for. */
export function authorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const query = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    // The same two the activity asks for, so a player who has approved it once
    // is not asked again.
    scope: "identify guilds",
    state,
    prompt: "none",
  });
  return `${AUTHORIZE}?${query}`;
}

/** Remembers a fresh state in this browser and returns the address to leave for. */
export function beginSignIn(clientId: string, redirectUri: string): string {
  const state = crypto.randomUUID();
  // Throws where storage is blocked, and has to: a sign-in that could not be
  // checked on the way back would only be refused there.
  localStorage.setItem(STATE_KEY, JSON.stringify({ state, at: Date.now() }));
  return authorizeUrl(clientId, redirectUri, state);
}

/**
 * Reads what Discord sent back, and takes it out of the address bar.
 *
 * Taken out whatever it says: a code left there would be spent a second time by
 * a reload, refused, and shown to the player as a failure to sign in. The state
 * is forgotten too, so one sign-in is good for one return.
 */
export function takeSignInReturn(): SignInReturn {
  const query = new URLSearchParams(window.location.search);
  const code = query.get("code");
  const refused = query.get("error");
  if (code === null && refused === null) return { kind: "none" };

  let expected: string | null = null;
  try {
    const begun = JSON.parse(localStorage.getItem(STATE_KEY) ?? "null") as { state?: unknown; at?: unknown } | null;
    localStorage.removeItem(STATE_KEY);
    if (typeof begun?.state === "string" && within(begun.at, STATE_TTL_MS)) expected = begun.state;
  } catch {
    // Blocked storage reads as no sign-in begun here, and is refused below.
  }
  window.history.replaceState(null, "", window.location.pathname);

  if (expected === null || query.get("state") !== expected) {
    return { kind: "failed", message: "That sign-in has run out, or was not started in this browser. Try again." };
  }
  if (code) return { kind: "code", code };
  return {
    kind: "failed",
    message:
      refused === "access_denied"
        ? "Sign-in was cancelled."
        : "Discord could not sign you in. Try again.",
  };
}

/** Whether `at` is a moment no more than `ms` ago, and not in the future. */
function within(at: unknown, ms: number): boolean {
  const age = typeof at === "number" ? Date.now() - at : Number.NaN;
  return age >= 0 && age <= ms;
}

/** The session this browser kept, unless too little of it is left to play on. */
export function readWebSession(): WebSession | null {
  try {
    const stored = JSON.parse(localStorage.getItem(SESSION_KEY) ?? "null") as
      | (Partial<WebSession> & { savedAt?: unknown })
      | null;
    if (typeof stored?.token !== "string" || typeof stored.player?.id !== "string") return null;
    const { token, player, expiresInMs = 0, savedAt } = stored;
    return within(savedAt, expiresInMs * RESUME_WITHIN) ? { token, player, expiresInMs } : null;
  } catch {
    return null;
  }
}

/**
 * The server a session's results count for: null for none, undefined when the
 * token does not say. Its payload is the server's, signed but not secret; read
 * here only to tell the player, and the server never takes this page's word.
 */
export function sessionGuild(token: string): string | null | undefined {
  try {
    const payload = token.split(".")[0]!.replace(/-/g, "+").replace(/_/g, "/");
    const { guildId } = JSON.parse(atob(payload)) as { guildId?: unknown };
    return guildId === null || typeof guildId === "string" ? guildId : undefined;
  } catch {
    return undefined;
  }
}

export function saveWebSession(session: WebSession): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ ...session, savedAt: Date.now() }));
  } catch {
    // Signed in for as long as the page is open, then.
  }
}

export function forgetWebSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // Nothing was kept, so there is nothing to forget.
  }
}
