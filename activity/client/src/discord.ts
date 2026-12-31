/**
 * Connecting to Discord, or standing in for it.
 *
 * Inside Discord the activity runs in an iframe that hands us an instance id
 * and expects an OAuth handshake. In a browser tab the player signs in on
 * Discord's own page and comes back (`web-sign-in.ts`), or plays as a guest. On
 * a local checkout with neither set up, the server hands out a guest identity
 * straight away. Everything downstream sees the same shape each time.
 *
 * That includes leaving: `openLink` is how anything in the game opens a page
 * outside it. Inside Discord the iframe may not navigate away or open a window
 * of its own, so it asks the SDK, which shows Discord's "you are leaving"
 * prompt; in a browser a new tab does the same job. It is decided
 * here because this is the one place that knows which of the two it is talking
 * to — whether the player is a guest says nothing about it, since Discord can
 * hand out a guest session too.
 */

import { DiscordSDK } from "@discord/embedded-app-sdk";
import { Api, ApiError, type PlayerProfile } from "./api";
import { type OpenLink, externalLinkOpener } from "./ui/site-link";
import { showWelcome, showWelcomeBusy } from "./ui/welcome";
import {
  beginSignIn,
  forgetWebSession,
  readWebSession,
  saveWebSession,
  sessionGuild,
  takeSignInReturn,
} from "./web-sign-in";

/** Discord serves the activity from its own origin and proxies through here. */
const PROXY_PREFIX = "/.proxy";

export interface Connection {
  readonly api: Api;
  readonly player: PlayerProfile;
  readonly guildId: string | null;
  readonly inDiscord: boolean;
  readonly guest: boolean;
  /**
   * A guest on the open web, who may play the day's puzzles, the archive and
   * practice rush, with no result kept. The server is what enforces it (`server/guest.ts`); this is
   * so the page can say so first. A local checkout's guest is not one.
   */
  readonly practiceOnly: boolean;
  /** Leaves for Discord's sign-in. Null when there is nothing to sign in to, or no need. */
  readonly signIn: (() => void) | null;
  /**
   * Starts a new session once this one has run out. Null inside Discord, where
   * only opening the activity again does. A guest's renews by itself.
   */
  readonly signInAgain: (() => void) | null;
  /**
   * Signed in from a browser by somebody the server has no Discord server for,
   * so their results are on no club's board. Discord does not say which server
   * a browser came from; the server goes by where they last played.
   */
  readonly noServer: boolean;
  /** Forgets this browser's session. Null where the browser holds none. */
  readonly signOut: (() => void) | null;
  /** Opens an absolute URL outside the activity, the way this host allows. */
  readonly openLink: OpenLink;
}

/**
 * Names the stage a failure happened in.
 *
 * The handshake is four round trips to two different services, and every one of
 * them fails with a message that means nothing on its own — "Unexpected error",
 * "invalid_grant". Which step it came from is most of the diagnosis.
 */
async function step<T>(stage: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    const detail =
      cause instanceof Error
        ? cause.message
        : typeof (cause as { message?: unknown })?.message === "string"
          ? String((cause as { message: string }).message)
          : String(cause);
    throw new Error(`Failed while ${stage}: ${detail}`, { cause });
  }
}

/**
 * Discord always launches the activity with a `frame_id` query parameter, so
 * its presence is a reliable signal without probing the RPC channel first.
 */
function looksLikeDiscord(): boolean {
  return new URLSearchParams(window.location.search).has("frame_id");
}

async function connectToDiscord(api: Api, clientId: string): Promise<Connection> {
  if (!clientId) {
    throw new Error(
      "The server has no DISCORD_CLIENT_ID configured, so the activity cannot sign in.",
    );
  }

  const sdk = new DiscordSDK(clientId);
  await step("connecting to Discord", () => sdk.ready());

  const { code } = await step("authorising", () => sdk.commands.authorize({
    client_id: clientId,
    response_type: "code",
    // Reuse Discord's existing approval on returning launches. Still perform
    // the fresh code exchange/authenticate handshake; do not persist identity
    // or access tokens across accounts or activity instances.
    prompt: "none",
    // `identify` names the player on the leaderboard; `guilds` lets the server
    // confirm they are really in the server whose leaderboard they are writing
    // to. Neither is used for anything else.
    scope: ["identify", "guilds"],
  }));

  const session = await step("signing in", () => api.session({ code, guildId: sdk.guildId }));
  api.setToken(session.token);

  if (session.accessToken) {
    await step("handing the token back to Discord", () =>
      sdk.commands.authenticate({ access_token: session.accessToken! }),
    );
  }

  return {
    api,
    player: session.player,
    guildId: sdk.guildId,
    inDiscord: true,
    guest: session.guest,
    practiceOnly: false,
    signIn: null,
    signInAgain: null,
    noServer: false,
    signOut: null,
    openLink: externalLinkOpener(sdk.commands),
  };
}

type ServerConfig = Awaited<ReturnType<Api["config"]>>;

async function connectAsGuest(
  api: Api,
  practiceOnly: boolean,
  signIn: (() => void) | null,
): Promise<Connection> {
  const session = await api.session({});
  api.setToken(session.token);
  // Every guest is the same player, so a new session carries straight on.
  api.renewWith(async () => (await api.session({})).token);
  return {
    api,
    player: session.player,
    guildId: null,
    inDiscord: false,
    guest: true,
    practiceOnly,
    signIn,
    signInAgain: signIn ?? (() => window.location.reload()),
    noServer: false,
    signOut: null,
    openLink: externalLinkOpener(null),
  };
}

function signedInOnWeb(
  api: Api,
  { token, player }: { readonly token: string; readonly player: PlayerProfile },
  signIn: (() => void) | null,
): Connection {
  const guildId = sessionGuild(token);
  // Signing in again can end up in another tab, and this one then goes on with
  // the session made there. Only this player's: everything on this page, and
  // whatever it still has to send, is theirs.
  api.renewWith(async () => {
    const kept = readWebSession();
    return kept?.player.id === player.id ? kept.token : null;
  });
  return {
    api,
    player,
    guildId: guildId ?? null,
    inDiscord: false,
    guest: false,
    practiceOnly: false,
    signIn: null,
    // With browser sign-in since switched off, a reload says what is left.
    signInAgain: signIn ?? (() => window.location.reload()),
    noServer: guildId === null,
    signOut: () => {
      forgetWebSession();
      window.location.reload();
    },
    openLink: externalLinkOpener(null),
  };
}

/** The session this browser kept, if the server still honours it. */
async function resumeOnWeb(api: Api, signIn: (() => void) | null): Promise<Connection | null> {
  const kept = readWebSession();
  if (!kept) return null;
  api.setToken(kept.token);
  try {
    // Any signed-in read would do; this is the cheapest there is.
    await api.preferences();
    return signedInOnWeb(api, kept, signIn);
  } catch (error) {
    // Only a refusal signs anybody out. A server that is restarting says
    // nothing about the session, and is reported as what it is.
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    forgetWebSession();
    api.setToken(null);
    return null;
  }
}

async function connectOnWeb(api: Api, config: ServerConfig, root: HTMLElement): Promise<Connection> {
  const { clientId, guestPlay, webSignIn } = config;
  // Discord comes back to one address, and the state this browser remembers
  // is only readable there — so from any other address there is no sign-in to offer.
  const redirect =
    webSignIn !== null && new URL(webSignIn).origin === window.location.origin ? webSignIn : null;
  const signIn =
    redirect === null
      ? null
      : () => {
          try {
            window.location.assign(beginSignIn(clientId, redirect));
          } catch (error) {
            console.error("[puzzle] could not begin signing in", error);
            window.alert("Signing in needs this site's storage, which your browser is blocking.");
          }
        };

  let problem: string | null = null;
  const returned = takeSignInReturn();
  if (returned.kind === "failed") problem = returned.message;
  if (returned.kind === "code") {
    try {
      const { token, player, expiresInMs = 0 } = await api.session({ code: returned.code, web: true });
      api.setToken(token);
      saveWebSession({ token, player, expiresInMs });
      return signedInOnWeb(api, { token, player }, signIn);
    } catch (error) {
      console.error("[puzzle] could not finish signing in", error);
      problem = error instanceof ApiError ? error.message : "Could not sign you in. Try again.";
    }
  } else {
    const kept = await resumeOnWeb(api, signIn);
    if (kept) return kept;
  }

  // A checkout with no Discord application: straight to the board, as ever.
  if (redirect === null && guestPlay === "full") return connectAsGuest(api, false, null);

  return new Promise((connected) => {
    const show = (why: string | null): void =>
      showWelcome(root, {
        onSignIn: signIn,
        onGuest: guestPlay === "off" ? null : () => void playAsGuest(),
        problem: why,
      });
    const playAsGuest = async (): Promise<void> => {
      showWelcomeBusy(root);
      try {
        connected(await connectAsGuest(api, guestPlay === "practice", signIn));
      } catch (error) {
        show(error instanceof ApiError ? error.message : "Could not start. Try again.");
      }
    };
    show(problem);
  });
}

/** @param root where the welcome screen goes, when there is one to show. */
export async function connect(root: HTMLElement): Promise<Connection> {
  const inDiscord = looksLikeDiscord();
  const api = new Api(inDiscord ? PROXY_PREFIX : "");
  const config = await api.config();
  return inDiscord ? connectToDiscord(api, config.clientId) : connectOnWeb(api, config, root);
}
