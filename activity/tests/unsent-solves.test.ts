/**
 * A daily solve the server has not answered for is kept, and sent again.
 *
 * It used to be worth one toast: offline, a server down for longer than the
 * retries, a sign-in that had run out in an open tab or too many people behind
 * one address, and the solve was gone — under a card that looked exactly like a
 * filed one, whose "Play again" was refused and threw the puzzle's clock away
 * on the way. So the request is kept until it is judged, the card says it is not
 * saved, and it goes again when asked, when the connection is back and when the
 * game next starts. What must never happen is that it is filed for somebody
 * else, or lost by being thought sent.
 *
 * The harness is `live-client.ts`. A second `boot` in one test is the next
 * start-up: a new app on the same browser's storage.
 */

import { describe, expect, test } from "bun:test";
import {
  boot,
  type Booted,
  DAY,
  dailyBody,
  filedBody,
  finishEasy,
  internals,
  PLAYER,
  posts,
  PROMPTS,
  proxyDown,
  reply,
  type Route,
  settle,
  tierPuzzle,
  usePage,
} from "./live-client";
import type { Connection } from "../client/src/discord";
import { createUnsentSolves } from "../client/src/unsent";

usePage();

/** The filing route answers `answer`; everything else is the harness's. */
const filing = (answer: Route): Route => (request) =>
  request.path === "/api/daily/run" ? answer(request) : reply(404, {});

const down = filing(() => proxyDown(503));
const up = filing(() => reply(200, filedBody()));

function button({ root }: Booted, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll("button")].find((each) => each.textContent === text) as HTMLButtonElement | undefined;
}

const card = ({ root }: Booted): string => root.querySelector(".rail--left, .deck")?.textContent ?? "";
const waiting = (playerId = PLAYER.id) => createUnsentSolves(playerId).all();
const easyRun = ({ app }: Booted) => internals(app).daily?.puzzles.find((entry) => entry.tier === "easy")?.run ?? null;

describe("a daily solve that could not be sent", () => {
  test("says it is not saved, and offers to send it rather than to play again", async () => {
    const booted = await boot(down);
    await finishEasy(booted);

    expect(card(booted)).toContain("Not saved yet");
    expect(button(booted, "Send again")).toBeDefined();
    expect(button(booted, "Play again")).toBeUndefined();
    expect(waiting()).toHaveLength(1);
  });

  test("sent again, it is the same request, and is then filed and forgotten", async () => {
    let isUp = false;
    const booted = await boot(filing(() => (isUp ? reply(200, filedBody()) : proxyDown(503))));
    await finishEasy(booted);
    isUp = true;
    button(booted, "Send again")!.click();
    await settle();

    const bodies = posts(booted.sent, "/api/daily/run").map((request) => request.body);
    expect(bodies.at(-1)).toEqual(bodies[0]!);
    expect(easyRun(booted)).not.toBeNull();
    expect(card(booted)).not.toContain("Not saved yet");
    expect(button(booted, "Play again")).toBeDefined();
    expect(waiting()).toEqual([]);

    window.dispatchEvent(new window.Event("online"));
    await settle();
    expect(posts(booted.sent, "/api/daily/run")).toHaveLength(bodies.length);
  });

  test("goes again by itself when the connection is back", async () => {
    let isUp = false;
    const booted = await boot(filing(() => (isUp ? reply(200, filedBody()) : proxyDown(503))));
    await finishEasy(booted);
    isUp = true;
    window.dispatchEvent(new window.Event("online"));
    await settle();

    expect(easyRun(booted)).not.toBeNull();
    expect(card(booted)).not.toContain("Not saved yet");
  });

  test("goes again when the game next starts, and Home says it is filed", async () => {
    const before = await boot(down);
    await finishEasy(before);
    const kept = posts(before.sent, "/api/daily/run")[0]!.body;

    const after = await boot(up);
    await settle();
    expect(posts(after.sent, "/api/daily/run").map((request) => request.body)).toEqual([kept]);
    expect(after.root.querySelector(".home__today")?.textContent).toContain("Solved 0:12.0");
    expect(after.toasts).toContain("Filed your easy puzzle");
    expect(waiting()).toEqual([]);
  });

  test("is kept from the moment it is sent, for a page closed before the answer", async () => {
    const booted = await boot(filing(() => new Promise<Response>(() => {})));
    void finishEasy(booted);
    await settle();
    expect(waiting()).toHaveLength(1);
  });

  test("is never sent for another player who opens the game in this browser", async () => {
    const before = await boot(down);
    await finishEasy(before);

    const other = await boot(up, { connection: { player: { id: "player-2", username: "Other", avatarUrl: null } } });
    await settle();
    expect(posts(other.sent, "/api/daily/run")).toEqual([]);
    expect(waiting()).toHaveLength(1);
  });

  test("opened again from Home, it is the card and not a fresh board", async () => {
    const booted = await boot(down);
    await finishEasy(booted);
    internals(booted.app).showHome();
    expect(booted.root.querySelector(".home__today")?.textContent).toContain("not sent yet");

    internals(booted.app).showDailyTier("easy");
    expect(internals(booted.app).run).toBeNull();
    expect(button(booted, "Send again")).toBeDefined();
  });

  test("whose day has ended by the time it goes is let go, and the player is told", async () => {
    const before = await boot(down);
    await finishEasy(before);

    const after = await boot((request) => {
      if (request.path === "/api/daily") return reply(200, dailyBody(DAY + 1));
      return request.path === "/api/daily/run" ? reply(409, { error: "That day is over" }) : reply(404, {});
    });
    await settle();
    expect(after.toasts).toContain("That day is over, so your easy solve can no longer be sent");
    expect(waiting()).toEqual([]);
  });

  test("a log the server will not take is not kept, and the sheet can be tried again", async () => {
    const booted = await boot(filing(() => reply(400, { error: "That log is not one" })));
    await finishEasy(booted);
    expect(waiting()).toEqual([]);
    expect(card(booted)).toContain("did not accept");
    expect(button(booted, "Try again")).toBeDefined();
  });

  test("and one refused for being one too many is kept as well", async () => {
    const busy = () =>
      new Response(JSON.stringify({ error: "Slow down a moment." }), { status: 429, headers: { "Retry-After": "60" } });
    const booted = await boot(filing(busy));
    await finishEasy(booted);
    expect(booted.toasts).toContain("Busy right now — sending again in a moment…");
    expect(waiting()).toHaveLength(1);
    expect(button(booted, "Send again")).toBeDefined();
  });
});

describe("a solve that another tab has sent", () => {
  /** A tab with an unsent solve's card up, and a second one that then opens and settles it. */
  async function twoTabs(first: Route, second: Route = up) {
    let isBack = false;
    const tab = await boot(filing((request) => (isBack ? first(request) : proxyDown(503))));
    await finishEasy(tab);
    await boot(second);
    await settle();
    expect(waiting()).toEqual([]);
    isBack = true;
    tab.sent.length = 0;
    tab.toasts.length = 0;
    return tab;
  }
  const filed = () => reply(200, filedBody(false));
  const dayOver = () => reply(409, { error: "That day is over" });
  const lookBack = async () => {
    document.dispatchEvent(new window.Event("visibilitychange"));
    await settle();
  };

  test("is asked about again on Send again, and the card and Home then say it is filed", async () => {
    const tab = await twoTabs(filed);
    button(tab, "Send again")!.click();
    await settle();
    expect(posts(tab.sent, "/api/daily/run")).toHaveLength(1);
    expect(card(tab)).not.toContain("Not saved yet");
    expect(button(tab, "Play again")).toBeDefined();
    internals(tab.app).showHome();
    expect(tab.root.querySelector(".home__today")?.textContent).toContain("Solved 0:12.0");
  });

  test("is settled by itself when the player comes back to the first tab", async () => {
    const tab = await twoTabs(filed);
    await lookBack();
    expect(easyRun(tab)).not.toBeNull();
    expect(card(tab)).not.toContain("Not saved yet");
    // Answered, so there is nothing to ask about the next time.
    await lookBack();
    expect(posts(tab.sent, "/api/daily/run")).toHaveLength(1);
  });

  test("is not dealt afresh from the first tab's Home before that", async () => {
    const tab = await twoTabs(filed);
    internals(tab.app).showHome();
    expect(tab.root.querySelector(".home__today")?.textContent).toContain("not sent yet");
    internals(tab.app).showDailyTier("easy");
    expect(internals(tab.app).run).toBeNull();
    expect(card(tab)).toContain("sent from another tab");
    expect(button(tab, "Send again")).toBeDefined();
  });

  test("is not called lost when its day has ended since", async () => {
    const tab = await twoTabs(dayOver);
    await lookBack();
    expect(card(tab)).toContain("sent from another tab, and its day is now over");
    expect(card(tab)).not.toContain("Not saved");
    expect(tab.toasts.join()).not.toContain("not saved");
  });
});

test("Play again on a sheet that is not filed leaves its clock alone", async () => {
  const booted = await boot(down);
  await finishEasy(booted);
  const clock = () => JSON.parse(localStorage.getItem(`puzzle.sittings.v1.${PLAYER.id}`)!).sittings;
  const before = clock();
  expect(before).toHaveProperty(String(tierPuzzle("easy").id));
  await (booted.app as unknown as { replaySheet(): Promise<void> }).replaySheet();
  expect(clock()).toEqual(before);
});

describe("a sign-in that runs out under an open page", () => {
  const expired = filing(() => reply(401, { error: "Session expired" }));
  const notice = ({ root }: Booted) => root.querySelector<HTMLElement>("[role=alert]")!;
  // `boot` builds its own connection, so the token is given to its client here.
  const signedIn = async (route: Route, connection: Partial<Connection> = {}) => {
    const booted = await boot(route, { connection });
    booted.api.setToken("spent");
    return booted;
  };

  test("keeps the solve, and a notice with a way to sign in stays up", async () => {
    let pressed = 0;
    const booted = await signedIn(expired, { signInAgain: () => (pressed += 1) });
    expect(notice(booted).hidden).toBe(true);
    await finishEasy(booted);

    expect(waiting()).toHaveLength(1);
    expect(notice(booted).hidden).toBe(false);
    notice(booted).querySelector("button")!.click();
    expect(pressed).toBe(1);

    const back = await boot(up);
    await settle();
    expect(easyRun(back)).not.toBeNull();
  });

  test("takes the notice down once a session made in another tab is in use", async () => {
    let isMade = false;
    let isInUse = false;
    const booted = await signedIn(filing(() => (isInUse ? reply(200, filedBody()) : reply(401, {}))));
    booted.api.renewWith(async () => {
      isInUse = isMade;
      return isMade ? "fresh" : null;
    });
    await finishEasy(booted);
    expect(notice(booted).hidden).toBe(false);

    isMade = true;
    document.dispatchEvent(new window.Event("visibilitychange"));
    await settle();
    expect(notice(booted).hidden).toBe(true);
    expect(easyRun(booted)).not.toBeNull();
  });

  test("is said for a practice solve too, which has no message of its own", async () => {
    const practice = PROMPTS[4]!;
    const booted = await signedIn(
      (request) => {
        if (request.path === `/api/archive/${practice.id}`) return reply(200, { puzzle: practice, solution: null });
        return request.path === `/api/puzzles/${practice.id}/clear` ? reply(401, {}) : reply(404, {});
      },
      { signInAgain: () => {} },
    );
    const inner = internals(booted.app);
    await inner.openArchivePuzzle(practice.id);
    await inner.finishRun({ ...inner.run!.snapshot(), phase: "solved" }, []);
    await settle();
    expect(notice(booted).hidden).toBe(false);
  });

  test("inside Discord asks for the activity to be opened again, with nothing to press", async () => {
    const booted = await signedIn(expired, { inDiscord: true });
    await finishEasy(booted);
    expect(notice(booted).textContent).toContain("open it again");
    expect(notice(booted).querySelector("button")).toBeNull();
  });
});

describe("a guest", () => {
  const guest = { guest: true, practiceOnly: true, signIn: () => {} };

  test("can send a solve again while the page is open, and leaves nothing behind", async () => {
    let isUp = false;
    const booted = await boot(filing(() => (isUp ? reply(200, filedBody()) : proxyDown(503))), { connection: guest });
    await finishEasy(booted);
    expect(card(booted)).toContain("Not checked yet");
    expect(Object.keys(localStorage).filter((key) => key.includes("unsent"))).toEqual([]);
    isUp = true;
    button(booted, "Send again")!.click();
    await settle();
    expect(easyRun(booted)).not.toBeNull();
    expect(booted.toasts.at(-1)).toContain("Not saved — sign in");
  });
});
