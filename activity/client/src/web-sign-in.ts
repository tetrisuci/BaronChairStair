/**
 * Signing in to Discord from an ordinary browser tab.
 *
 * Inside Discord the SDK asks for the code and hands it over. Out here the page
 * leaves for Discord and comes back with the code in its own address, so two
 * things have to survive the trip: a secret only this tab knows, and
 * afterwards the session itself.
 *
 * The secret is `state`. Without it anybody could send a player a link carrying
 * *their own* code, and the player would be signed in as somebody else without
 * a word said — filing runs to a stranger's account. A return whose state this
 * tab did not make is refused.
 *
 * The session is kept in `localStorage`, unlike inside Discord, where each
 * launch signs in again. A reload is ordinary in a browser and must not send
 * the player back through Discord. It is the server's own signed token, good
 * for a day; Discord's access token never reaches this page.
 */

import type { PlayerProfile } from "./api";

const AUTHORIZE = "https://discord.com/oauth2/authorize";
const STATE_KEY = "puzzle.web-sign-in.state";
const SESSION_KEY = "puzzle.web-session.v1";

export interface WebSession {
  readonly token: string;
  readonly player: PlayerProfile;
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

/** Remembers a fresh state in this tab and returns the address to leave for. */
export function beginSignIn(clientId: string, redirectUri: string): string {
  const state = crypto.randomUUID();
  // Throws where storage is blocked, and has to: a sign-in that could not be
  // checked on the way back would only be refused there.
  sessionStorage.setItem(STATE_KEY, state);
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
    expected = sessionStorage.getItem(STATE_KEY);
    sessionStorage.removeItem(STATE_KEY);
  } catch {
    // Blocked storage reads as no sign-in begun here, and is refused below.
  }
  window.history.replaceState(null, "", window.location.pathname);

  if (expected === null || query.get("state") !== expected) {
    return { kind: "failed", message: "That sign-in was not started from this tab. Try again." };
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

export function readWebSession(): WebSession | null {
  try {
    const stored = JSON.parse(localStorage.getItem(SESSION_KEY) ?? "null") as Partial<WebSession> | null;
    if (typeof stored?.token !== "string" || typeof stored.player?.id !== "string") return null;
    return { token: stored.token, player: stored.player };
  } catch {
    return null;
  }
}

export function saveWebSession(session: WebSession): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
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
