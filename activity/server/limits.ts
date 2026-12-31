/**
 * Request limits.
 *
 * The activity is a small game for a single Discord server, so the useful
 * guards are the cheap ones: a cap on how much a client can send, and a cap on
 * how often. Both are per-process and in-memory, which is the right size for a
 * single Bun instance and honest about what it does not cover.
 */

import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";

import { AuthError, readSession } from "./auth";
import { config } from "./config";
import { bearerToken, GUEST_ID } from "./http";
import { callerKeyFor, rateLimit, type RateLimit } from "./rate-limit";

/**
 * Re-exported so nothing outside had to learn that the limiter moved. The
 * *setting* is still here — this file is what knows the game reads
 * `config.trustProxy` to decide who a caller is — and `server/rate-limit.ts` is
 * only the part the puzzle database can load without dragging the game's
 * configuration, and its secrets, in with it.
 */
export { rateLimit, type RateLimit } from "./rate-limit";

/** Generous for an input log of a seventy-piece puzzle, tiny for an attacker. */
export const MAX_BODY_BYTES = 512 * 1024;

/**
 * Rejects a request whose declared body is too large.
 *
 * Content-Length can lie, so this is a fast reject for the honest case; the
 * real bound is that Hono will not buffer a body larger than the runtime's own
 * limit, and every handler validates what it parses.
 */
export async function limitBodySize(c: Context, next: Next): Promise<void> {
  const declared = Number(c.req.header("Content-Length") ?? 0);
  if (declared > MAX_BODY_BYTES) {
    throw new HTTPException(413, { message: "Request body is too large" });
  }
  await next();
}

/**
 * Which address to count a request against.
 *
 * Deliberately never the `Authorization` header: it is whatever the caller
 * chose, so keying on it means a fresh bucket per request and no limit at all.
 * The peer address is the only identity a caller cannot mint at will — and
 * this used to say that while reading two headers, which are precisely
 * mintable. Anything that could reach the origin directly sent a fresh
 * `Cf-Connecting-Ip` per request and had no rate limit anywhere.
 *
 * So each header is read only when {@link config.trustProxy} says something in
 * front is writing it. Otherwise the socket's own peer address is used, which
 * no header can move.
 *
 * `X-Forwarded-For` is read from the *end*, not the start. A proxy appends the
 * address it saw, so the last entry is the one our own hop wrote; the leading
 * entries are whatever the client sent. `Cf-Connecting-Ip` is read only under
 * `TRUST_PROXY=cloudflare`, because nothing but Cloudflare overwrites it.
 *
 * The reading itself is `callerKeyFor` in `server/rate-limit.ts`, which the
 * puzzle database shares; this binds it to the game's own setting.
 */
export function callerKey(c: Context): string {
  return callerKeyFor(c, config.trustProxy);
}

/** Worked out once a request: several limiters ask, and each answer is a signature check. */
const players = new WeakMap<Context, Promise<string | null>>();

/**
 * The player a request is from, or null for a guest and for nobody at all.
 *
 * Not the `Authorization` header, which {@link callerKey} rightly refuses to
 * key on, but the id inside a session this server signed. A caller can write
 * any header it likes and still cannot mint one of those: each takes a Discord
 * account. A guest's proves nothing, because anybody may have one and they all
 * carry the same id, so a guest is counted by address like a stranger.
 */
function verifiedPlayer(c: Context): Promise<string | null> {
  let player = players.get(c);
  if (!player) {
    player = readPlayer(c);
    players.set(c, player);
  }
  return player;
}

async function readPlayer(c: Context): Promise<string | null> {
  const token = bearerToken(c);
  if (!token) return null;
  try {
    const { player } = await readSession(token);
    return player.id === GUEST_ID ? null : player.id;
  } catch (error) {
    // Refusing a bad session is the route's to do, with its own message.
    if (error instanceof AuthError) return null;
    throw error;
  }
}

/**
 * A limit on each signed-in player, wherever they are, and a separate one on
 * everybody at an address who is not signed in.
 *
 * Counted by address alone, a club meeting on one Wi-Fi network was one caller,
 * and so was everybody playing inside Discord if its proxy hands us one
 * address: the twenty-first solve of a minute was refused whoever it was from.
 *
 * Two sets of buckets, so a room's guests cannot spend a player's allowance.
 * Neither bounds what an address can do with many accounts. Where that
 * matters, put a `rateLimit` on {@link callerKey} *after* this one: a request
 * refused here never reaches it, so one caller stuck in a loop does not use up
 * what the rest of the room is sharing.
 */
export function rateLimitByPlayer(
  perPlayer: RateLimit,
  perAddress: RateLimit,
): (c: Context, next: Next) => Promise<void> {
  const signedIn = rateLimit(perPlayer, async (c) => `player:${await verifiedPlayer(c)}`);
  const everybodyElse = rateLimit(perAddress, callerKey);
  return async (c, next) =>
    (await verifiedPlayer(c)) === null ? everybodyElse(c, next) : signedIn(c, next);
}

/**
 * A request body as an object, or a 400.
 *
 * `c.req.json()` rejects on malformed JSON, which every caller already
 * handles — but `null`, `42`, `"hello"` and `true` are all *valid* JSON that
 * parse to something with no properties, so the rejection never fires and the
 * first field read throws a TypeError. That becomes a 500 with a stack in the
 * log, which is the opposite of what `onError` is trying to do a few lines
 * away when it maps a bad run to a 400 so "real faults stay visible in the log
 * instead of drowning in client bugs".
 *
 * Six routes read a body and every one of them was one `null` away from that,
 * so the check lives here rather than six times over.
 */
export async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
  // An empty body reads as `{}`, not as a refusal. Two routes take one where
  // every field is optional — `/api/session` mints a guest token from nothing,
  // and `/api/rush/start` defaults every setting — and both carried their own
  // `.catch(() => ({}))` before this helper replaced them, so a bodiless POST
  // worked and then quietly stopped. Nothing is loosened by it: a body that is
  // present and malformed is still a 400, and every validator downstream reads
  // an absent field exactly as it reads a missing one.
  const raw = (await c.req.text().catch(() => "")).trim();
  if (raw === "") return {};

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HTTPException(400, { message: "Request body is not valid JSON" });
  }
  // Arrays are objects, and a body of `[]` reads every field as undefined —
  // which is indistinguishable from `{}` to the validators downstream, so it
  // is refused here where the shape is still known.
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HTTPException(400, { message: "Request body must be a JSON object" });
  }
  return body as Record<string, unknown>;
}
