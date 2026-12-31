/**
 * A page left open: across the end of the day, in a hidden tab, and through the
 * browser's Back button. A Discord panel is closed long before any of these; a
 * browser tab is not.
 *
 * - The day is read again once it has ended, so Home stops offering yesterday's
 *   puzzles and nobody spends ten minutes on one that is refused. A board being
 *   played is never taken away.
 * - A rush is handed in at the buzzer though a hidden tab is given no frames.
 *   The harness never sends one, which is that tab exactly.
 * - A page the browser keeps for Back still works when it is shown again.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  boot,
  type Booted,
  DAY,
  dailyBody,
  filedBody,
  gate,
  internals,
  posts,
  PROMPTS,
  reply,
  type Route,
  RUSH_TICKET,
  rushFiled,
  settle,
  startRush,
  usePage,
} from "./live-client";

usePage();

const HOUR = 3_600_000;
afterEach(() => void setSystemTime());

/** A server that deals the next day once `turn` is called, with this page's clock past the old one. */
function overnight(): { route: Route; turn(): void; reads(): number } {
  let day = DAY;
  let reads = 0;
  return {
    route: (request) => {
      if (request.path !== "/api/daily") return reply(404, {});
      reads += 1;
      return reply(200, dailyBody(day));
    },
    turn: () => {
      day += 1;
      setSystemTime(Date.now() + 9 * HOUR);
    },
    reads: () => reads,
  };
}

const dayShown = ({ root }: Booted) => root.querySelector(".home__day-number")?.textContent;
const firstSheet = ({ root }: Booted) => root.querySelector<HTMLButtonElement>(".home__today button")!;

describe("the end of the day", () => {
  test("Home turns over to the new day by itself, and asks once", async () => {
    const server = overnight();
    const booted = await boot(server.route);
    expect(dayShown(booted)).toBe(`#${DAY}`);
    server.turn();
    for (let tick = 0; tick < 5; tick += 1) internals(booted.app).tickChrome();
    await settle();
    expect(dayShown(booted)).toBe(`#${DAY + 1}`);
    expect(server.reads()).toBe(2);
  });

  test("a tab looked at again reads the new day", async () => {
    const server = overnight();
    const booted = await boot(server.route);
    server.turn();
    document.dispatchEvent(new window.Event("visibilitychange"));
    await settle();
    expect(internals(booted.app).daily?.day).toBe(DAY + 1);
  });

  test("a sheet pressed before that is not dealt from the old day", async () => {
    const server = overnight();
    const booted = await boot(server.route);
    server.turn();
    firstSheet(booted).click();
    await settle();
    expect(internals(booted.app).run).toBeNull();
    expect(dayShown(booted)).toBe(`#${DAY + 1}`);
    firstSheet(booted).click();
    expect(internals(booted.app).run).not.toBeNull();
  });

  test("a puzzle being played stays on the board, and the player is told", async () => {
    const server = overnight();
    const booted = await boot(server.route);
    const inner = internals(booted.app);
    inner.showDailyTier("easy");
    const run = inner.run;
    server.turn();
    document.dispatchEvent(new window.Event("visibilitychange"));
    await settle();
    expect(inner.run).toBe(run);
    expect(booted.root.querySelector(".home")).toBeNull();
    expect(booted.toasts).toEqual(["That day has ended — today's puzzles are on Home"]);
  });

  test("a clock ahead of the server's does not keep a player from the day, nor ask for ever", async () => {
    let reads = 0;
    const booted = await boot((request) => {
      if (request.path !== "/api/daily") return reply(404, {});
      reads += 1;
      return reply(200, { ...dailyBody(DAY), resetsAt: Date.now() - 1 });
    });
    for (let tick = 0; tick < 5; tick += 1) internals(booted.app).tickChrome();
    await settle();
    firstSheet(booted).click();
    await settle();
    expect(internals(booted.app).run).not.toBeNull();
    expect(reads).toBe(2);
  });
});

describe("a rush in a hidden tab", () => {
  test("is handed in at the buzzer, once", async () => {
    const booted = await boot((request) => {
      if (request.path === "/api/rush/start") {
        return reply(200, { ticket: RUSH_TICKET, ranked: true, day: DAY, durationMs: 40, skips: 2, puzzles: PROMPTS.slice(0, 3) });
      }
      return request.path === "/api/rush/run" ? reply(200, rushFiled()) : reply(404, {});
    });
    const { rush } = await startRush(booted);
    await Bun.sleep(80);
    expect(posts(booted.sent, "/api/rush/run")).toHaveLength(1);
    // The first frame when the tab is shown again, which finds the time up too.
    rush!.giveUp();
    await settle();
    expect(posts(booted.sent, "/api/rush/run")).toHaveLength(1);
  });

  test("a rush that was left files nothing when its time would have been up", async () => {
    const booted = await boot((request) =>
      request.path === "/api/rush/start"
        ? reply(200, { ticket: RUSH_TICKET, ranked: true, day: DAY, durationMs: 40, skips: 2, puzzles: PROMPTS.slice(0, 3) })
        : reply(404, {}),
    );
    const inner = await startRush(booted);
    inner.showHome();
    await Bun.sleep(80);
    expect(posts(booted.sent, "/api/rush/run")).toEqual([]);
  });
});

describe("leaving the page", () => {
  const leave = (persisted: boolean) =>
    window.dispatchEvent(Object.assign(new window.Event("pagehide"), { persisted }));
  const alive = ({ app }: Booted) => (app as unknown as { countdownTimer: unknown }).countdownTimer !== null;

  test("puts nothing away while the browser keeps the page for Back", async () => {
    const booted = await boot();
    const inner = internals(booted.app);
    inner.showDailyTier("easy");
    const run = inner.run;
    window.dispatchEvent(new window.Event("beforeunload"));
    leave(true);
    expect(inner.run).toBe(run);
    expect(alive(booted)).toBe(true);
  });

  test("puts the app away when the page is really going", async () => {
    const booted = await boot();
    leave(false);
    expect(alive(booted)).toBe(false);
  });
});

test("a day read while a filing is out does not take the filed run with it", async () => {
  // Handed in just before midnight and answered just after: the run is
  // yesterday's, and must not mark today's sheet of the same tier.
  const answer = gate();
  const server = overnight();
  const booted = await boot(async (request) => {
    if (request.path !== "/api/daily/run") return server.route(request);
    await answer.opened;
    return reply(200, filedBody());
  });
  const inner = internals(booted.app);
  inner.showDailyTier("easy");
  const filing = inner.finishRun({ ...inner.run!.snapshot(), phase: "solved" }, []);
  server.turn();
  document.dispatchEvent(new window.Event("visibilitychange"));
  await settle();
  answer.open();
  await filing;
  expect(inner.daily?.day).toBe(DAY + 1);
  expect(inner.daily?.puzzles.every((entry) => entry.run === null)).toBe(true);
});
