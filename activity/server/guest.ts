/**
 * What a guest on the open web may do.
 *
 * Guest play has two strengths, and `config.guestPlay` says which. `full` is a
 * local checkout's stand-in player, who may do everything because nobody else
 * is there. `practice` is a stranger at the activity's public address, and
 * every one of them shares a single identity — so anything a guest wrote would
 * be everybody's, and the first to solve a daily would have solved it for all.
 *
 * So a practice guest may play everything a single player can, today's puzzles
 * included, and is told how each run went, but writes nothing, and reads nothing with a player in it.
 * The second half is the less obvious one: the boards and profiles carry
 * Discord ids and the names of players who chose "Hide me on
 * db.tetrisatuci.org". They were only ever readable by somebody signed in.
 *
 * A list of what is allowed rather than of what is not, so a route added later
 * is closed to guests until somebody decides otherwise.
 */

import type { MiddlewareHandler } from "hono";
import { AuthError, readSession, type Session } from "./auth";
import { config } from "./config";
import { bearerToken, GUEST_ID, type Variables } from "./http";

/** Shown wherever a guest reaches something that needs an account. */
export const GUEST_REFUSAL = "Sign in with Discord to do that";

const ALLOWED: readonly RegExp[] = [
  /^GET \/api\/(config|health|daily|archive|rush|prefs)$/,
  /^GET \/api\/archive\/\d+$/,
  /^POST \/api\/daily\/run$/,
  /^POST \/api\/puzzles\/\d+\/clear$/,
  /^POST \/api\/rush\/(start|run)$/,
  /^POST \/api\/session$/,
];

/**
 * Whether this session is a guest whose play is not kept.
 *
 * Asked as "not full" rather than "is practice", so a guest token minted
 * before guest play was switched off does not come back with more than it had.
 */
export function isPracticeGuest(session: Session): boolean {
  return session.player.id === GUEST_ID && config.guestPlay !== "full";
}

/** Turns a practice guest away from every route not on the list above. */
export const guestGate: MiddlewareHandler<{ Variables: Variables }> = async (c, next) => {
  const token = bearerToken(c);
  if (token) {
    let session: Session | null = null;
    try {
      session = await readSession(token);
    } catch (error) {
      // Not this gate's to answer: a reviewer's token is not a session, and a
      // bad one is refused by the route's own guard with its own message.
      if (!(error instanceof AuthError)) throw error;
    }
    if (session && isPracticeGuest(session) && !ALLOWED.some((rule) => rule.test(`${c.req.method} ${c.req.path}`))) {
      return c.json({ error: GUEST_REFUSAL }, 403);
    }
  }
  await next();
};
