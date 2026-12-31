/**
 * Daily solves the server has not answered for yet.
 *
 * A solve is worth one request, and the request can fail for longer than its
 * retries last: the connection is gone, the server is down, the sign-in has run
 * out, too many people behind one address handed in at once. The solve used to
 * go with it. So the exact request is kept here from the moment it is first
 * sent until the server has answered it for good — filed, or refused — and
 * `app.ts` sends it again when the player asks, when the connection comes back,
 * and when the game next starts, which includes coming back from signing in.
 *
 * Scoped per player, like `sittings.ts` and for its reason: one origin serves
 * every account that has played in this browser, and a solve must never be
 * filed for somebody else. Sending one twice is safe — the server files a tier
 * once per player and day, and answers a second hand-in with the first.
 *
 * The request names its own day, so one left from yesterday is refused rather
 * than replayed against today's puzzle, and that refusal is what clears it out.
 *
 * Two tabs share the storage, and signing in again on a phone opens a second.
 * What one has had answered is gone from under the other, which still does not
 * know the answer: so a page remembers every solve it has seen here until it has
 * had an answer of its own, and gets it by asking, like any other.
 */

import { DAILY_TIERS } from "@shared/daily";
import { type Api, ApiError, DAILY_STALE_STATUS } from "./api";
import type { ShareFields } from "./ui/share";

const VERSION = 1;

function storageKey(playerId: string): string {
  return `puzzle.unsent.v${VERSION}.${playerId}`;
}

/** What `POST /api/daily/run` is sent. */
export type DailyHandIn = Parameters<Api["submitRun"]>[0];

export interface UnsentSolve {
  readonly request: DailyHandIn;
  /** The result card's own numbers, so it can be drawn again after a reload. */
  readonly card: ShareFields;
}

export interface UnsentSolves {
  /** Keeps one, in place of any other for the same day and tier. */
  keep(solve: UnsentSolve): void;
  drop(request: DailyHandIn): void;
  all(): readonly UnsentSolve[];
  find(day: number, tier: string): UnsentSolve | null;
  /** Whether it would survive the page closing. */
  isStored(request: DailyHandIn): boolean;
  /** Whether another tab has had its answer, and this page has not. */
  isAnsweredElsewhere(request: DailyHandIn): boolean;
}

/** Whether both are the same tier of the same day. */
export function isSameHandIn(a: DailyHandIn, b: DailyHandIn): boolean {
  return a.day === b.day && a.tier === b.tier;
}

/**
 * Whether the server has judged this hand-in, so that sending it again could
 * only be told the same: the day is over (409), or the log is not one it will
 * take (400, 413). Everything else is about the moment and not about the solve.
 */
export function isFinalRefusal(error: unknown): boolean {
  return error instanceof ApiError && [400, DAILY_STALE_STATUS, 413].includes(error.status);
}

function isSolve(value: unknown): value is UnsentSolve {
  const { request, card } = (value ?? {}) as Partial<UnsentSolve>;
  return (
    typeof request?.day === "number" &&
    DAILY_TIERS.includes(request.tier) &&
    Array.isArray(card?.clears)
  );
}

function read(key: string): UnsentSolve[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(stored) ? stored.filter(isSolve) : [];
  } catch {
    return [];
  }
}

function write(key: string, solves: readonly UnsentSolve[]): boolean {
  try {
    if (solves.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(solves));
    return true;
  } catch {
    return false;
  }
}

/**
 * @param playerId null for a guest, whose solves are held for as long as the
 * page is open and no longer: every guest is one shared player, and none of
 * their results is ever saved.
 */
export function createUnsentSolves(playerId: string | null): UnsentSolves {
  const key = playerId === null ? null : storageKey(playerId);
  /** What could not be stored: a guest's, or anybody's where storage is blocked. */
  let held: readonly UnsentSolve[] = [];
  /** What has been in storage while this page was open, less what this page has had answered. */
  let seen: readonly UnsentSolve[] = [];

  const without = (solves: readonly UnsentSolve[], request: DailyHandIn): UnsentSolve[] =>
    solves.filter((solve) => !isSameHandIn(solve.request, request));
  const has = (solves: readonly UnsentSolve[], request: DailyHandIn): boolean =>
    solves.some((solve) => isSameHandIn(solve.request, request));
  // Read every time rather than cached: a second tab may have sent one since.
  const stored = (): UnsentSolve[] => {
    const solves = key === null ? [] : read(key);
    seen = [...solves, ...seen.filter(({ request }) => !has(solves, request))];
    return solves;
  };
  const all = (): readonly UnsentSolve[] => {
    stored();
    return [...seen, ...held];
  };

  return {
    all,
    keep(solve) {
      held = without(held, solve.request);
      const next = [...without(stored(), solve.request), solve];
      if (key === null || !write(key, next)) held = [...held, solve];
      else seen = [...without(seen, solve.request), solve];
    },
    drop(request) {
      held = without(held, request);
      const before = stored();
      seen = without(seen, request);
      const next = without(before, request);
      if (key !== null && next.length !== before.length) write(key, next);
    },
    find: (day, tier) =>
      all().find(({ request }) => request.day === day && request.tier === tier) ?? null,
    isStored: (request) => has(stored(), request),
    isAnsweredElsewhere: (request) => !has(stored(), request) && has(seen, request),
  };
}
