/**
 * Server configuration, read once at startup.
 *
 * Anything secret comes from the environment. Anything the client needs to know
 * is exposed through `/api/config`, so the built bundle stays deployment-neutral.
 */

import { resolve } from "node:path";
import { DEFAULT_TIME_ZONE } from "../shared/daily";
import { ENV } from "../shared/runtime-status";
import type { ProxyTrust } from "./rate-limit";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing ${name}. Copy .env.example to .env and fill it in — see README.md.`,
    );
  }
  return value;
}

function optionalNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number, got "${raw}"`);
  return parsed;
}

/**
 * Rejects a mistyped zone at startup rather than silently rolling the puzzle
 * over at the wrong hour for months.
 */
function validTimeZone(name: string | undefined): string {
  const zone = name?.trim() || DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    throw new Error(`DAILY_RESET_TIMEZONE "${zone}" is not a known IANA time zone`);
  }
  return zone;
}

const isProduction = process.env.NODE_ENV === "production";
const hasDiscordCredentials = Boolean(
  process.env.DISCORD_CLIENT_ID && process.env.DISCORD_CLIENT_SECRET,
);

/**
 * What somebody with no Discord account behind them may do.
 *
 * `full` is a local checkout's stand-in player, who can do everything. It must
 * never turn itself on for a real deployment, and `NODE_ENV` is too easy to
 * leave unset to be the only guard — so it is also switched off the moment
 * Discord credentials are configured, which is the one thing every real
 * deployment has and no local checkout does.
 *
 * `practice` is for the open web: the day's puzzles, the archive and practice
 * rush, with nothing saved and no player's name shown (`server/guest.ts`). It is the most that
 * `ALLOW_GUEST_PLAY` can turn on in production, and only when asked for.
 * `ALLOW_GUEST_PLAY=practice` gives the same thing anywhere, to try it locally.
 */
export type GuestPlay = "off" | "practice" | "full";

function readGuestPlay(setting: string | undefined): GuestPlay {
  if (setting === "practice") return "practice";
  if (isProduction) return setting === "true" ? "practice" : "off";
  return setting === "true" || (!hasDiscordCredentials && setting !== "false") ? "full" : "off";
}

/**
 * Where Discord sends a browser back to after signing in, or null while
 * sign-in outside Discord is off.
 *
 * It has to be the application's one registered redirect URI, character for
 * character (README, *Signing in from a browser*), and it has to be the page
 * itself: the client reads the code out of its own address. A path would be
 * answered with the game too, but its relative asset URLs would not resolve.
 */
function readWebSignInRedirect(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.href !== `${url.origin}/` || value !== url.href) {
    throw new Error(
      `WEB_SIGN_IN_REDIRECT must be this site's address and nothing after the slash, ` +
        `like https://puzzle.example/ — got "${value}"`,
    );
  }
  return value;
}

/**
 * What `TRUST_PROXY` says is in front. See `config.trustProxy`.
 *
 * `true` is the general answer and reads `X-Forwarded-For` alone, which is
 * right behind every proxy the guide names, Cloudflare included.
 */
function readProxyTrust(setting: string | undefined): ProxyTrust {
  if (!setting) return isProduction ? "none" : "cloudflare";
  if (setting === "cloudflare") return "cloudflare";
  return setting === "true" ? "forwarded" : "none";
}

const guestPlay = readGuestPlay(process.env.ALLOW_GUEST_PLAY?.trim());

/**
 * A signing key that only exists for this process. Sessions do not survive a
 * restart, which is a fine trade locally and impossible to mistake for a real
 * secret — unlike a hardcoded fallback, which anyone reading the source could
 * use to forge a session for any player.
 */
function ephemeralSecret(): string {
  console.warn(
    "[puzzle] SESSION_SECRET is not set — using a random key for this process. " +
      "Sessions will not survive a restart.",
  );
  return crypto.randomUUID() + crypto.randomUUID();
}

export const config = {
  isProduction,
  guestPlay,
  webSignInRedirect: readWebSignInRedirect(process.env.WEB_SIGN_IN_REDIRECT),
  port: optionalNumber("PORT", 3001),
  discord: {
    clientId: process.env.DISCORD_CLIENT_ID ?? "",
    clientSecret: isProduction
      ? required("DISCORD_CLIENT_SECRET")
      : (process.env.DISCORD_CLIENT_SECRET ?? ""),
  },
  /** Signs session tokens. Rotating it logs everyone out, which is harmless. */
  sessionSecret: isProduction
    ? required("SESSION_SECRET")
    : (process.env.SESSION_SECRET || ephemeralSecret()),
  sessionTtlMs: optionalNumber("SESSION_TTL_HOURS", 24) * 3_600_000,
  /** The zone whose midnight starts a new puzzle. */
  timeZone: validTimeZone(process.env.DAILY_RESET_TIMEZONE),
  /**
   * Shared secret the Discord bot presents to read a server's standings.
   * Unset means the bot endpoints are switched off rather than left open.
   */
  botApiKey: process.env.BOT_API_KEY ?? "",
  /**
   * Signs the links that let an officer into the review queue.
   *
   * Its own secret, and emphatically not `SESSION_SECRET`. There is no
   * denylist, no `jti` and no used-token table anywhere in this repo, so the
   * only way to kill a leaked review link is to rotate the key that signed it
   * and restart. Signed with the session key, that one act would sign out every
   * player *and* invalidate every open rush ticket — and a rush ticket is the
   * only record that a rush is in progress, so rotating would destroy runs
   * mid-flight. With this, killing every review link is `unset REVIEW_SECRET`
   * and a restart, and no player notices.
   *
   * Unset switches the review routes off entirely — 404, the stance
   * `botApiKey` takes above — rather than leaving them open. Deliberately not
   * `required()` even in production: that throws at module import, so adding a
   * new required secret would stop an existing deployment booting the moment it
   * pulled this change.
   */
  reviewSecret: process.env.REVIEW_SECRET ?? "",
  /**
   * Which forwarding headers may name the caller for rate-limiting.
   *
   * `callerKey`'s whole premise is that the address is "the only identity a
   * caller cannot mint at will" — but a header is exactly that, mintable, and
   * it was trusted unconditionally. Anything directly reachable could send a
   * fresh `Cf-Connecting-Ip` per request and get a fresh bucket every time,
   * which is no limit at all on the routes that run the engine.
   *
   * Off by default **in production**, because the failure it prevents is silent
   * and the failure it causes is loud: with this unset behind a proxy every
   * player shares one bucket and starts seeing 429s, which somebody notices
   * within the hour. **Set it to `true` wherever cloudflared, nginx or Caddy
   * sits in front** — `server/index.ts` warns at start-up when it is not.
   *
   * `true` does not read `Cf-Connecting-Ip`. It used to, and nginx passes a
   * client's own one straight on, so the setting that turned the limits on
   * behind nginx was also the way round them. Only `cloudflare` reads it.
   *
   * On everywhere else, because there is no proxy to lie to and nobody to lie:
   * a dev server and the test suite reach Hono through `fetch` with no socket
   * behind it, so there is no peer address to key on and every caller would
   * share one bucket. The suite sets an address header deliberately to hold
   * two callers apart, which is the behaviour being tested, so both are read.
   *
   * An explicit setting always wins, in both directions.
   */
  /**
   * How strictly a solve is judged: `off`, `log` or `on`.
   *
   * See `server/solve-verdict.ts`. `log` is the default because the failure it
   * prevents is somebody losing a five-minute rush to a stale client, and the
   * failure it causes is a feature quietly not being enforced yet.
   */
  goalEnforcement: (["off", "log", "on"] as const).includes(
    process.env.GOAL_ENFORCEMENT?.trim() as "off" | "log" | "on",
  )
    ? (process.env.GOAL_ENFORCEMENT!.trim() as "off" | "log" | "on")
    : ("log" as const),
  trustProxy: readProxyTrust(process.env.TRUST_PROXY?.trim()),
  /**
   * Where this process reports its state to the deploy (`STATUS_FILE`), or null
   * for nowhere. See `shared/runtime-status.ts`.
   *
   * Read here, but only *written* by the process that is the entrypoint —
   * `server/index.ts` checks — because `bun test` loads `activity/.env` too,
   * and a test importing the server must never overwrite the status file of
   * the game actually running on the box.
   */
  statusFile: process.env[ENV.statusFile]?.trim() ? resolve(process.env[ENV.statusFile]!.trim()) : null,
  /**
   * `BUILD_ID`, the fallback for the build id when the client build carries
   * none of its own. See `server/build-id.ts`.
   */
  buildId: process.env[ENV.buildId]?.trim() || null,
  paths: {
    puzzles: resolve(import.meta.dir, "../data/puzzles.json"),
    database: process.env.DATABASE_PATH
      ? resolve(process.env.DATABASE_PATH)
      : resolve(import.meta.dir, "../data/daily.sqlite"),
    // The answers that ship with the repository. `data/solutions.json` is
    // untracked, so on a deploy box this is the only copy of them on disk.
    trackedArchive: resolve(import.meta.dir, "../data/archive/puzzles.sqlite"),
    clientBuild: resolve(import.meta.dir, "../dist"),
  },
} as const;
