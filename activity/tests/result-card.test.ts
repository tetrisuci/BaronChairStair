/**
 * What the buttons on a daily's result card open.
 *
 * - Leaderboard shows this puzzle's own board: after a miss, on a tier filed
 *   before the page was loaded, and never the rows of another tier filed since.
 * - Solutions is offered on the solve that earns it, and a line opened before
 *   Explore ever was is not refused to somebody who has solved the puzzle.
 *
 * The harness is `live-client.ts`.
 */

import { describe, expect, test } from "bun:test";
import {
  boot,
  type Booted,
  DAY,
  dailyBody,
  filedBody,
  finishEasy,
  finishTier,
  internals,
  reply,
  type Route,
  settle,
  tierPuzzle,
  usePage,
} from "./live-client";
import type { DailyTier } from "../shared/daily";

usePage();

function button({ root }: Booted, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll("button")].find((each) => each.textContent === text && !each.closest(".masthead")) as
    | HTMLButtonElement
    | undefined;
}

const named = (tier: DailyTier) => [{ ...filedBody(true, tier).run, player: { id: `on-${tier}`, username: `ON-${tier}`, avatarUrl: null } }];

/** Boards with one name each, so a row says which tier it came from. */
const boards =
  (filed: readonly DailyTier[] = []): Route =>
  (request) => {
    if (request.path === "/api/daily") {
      const body = dailyBody(DAY);
      return reply(200, {
        ...body,
        puzzles: body.puzzles.map((entry) => (filed.includes(entry.tier) ? { ...entry, run: filedBody(true, entry.tier).run } : entry)),
      });
    }
    if (request.path === "/api/daily/run") {
      const tier = request.body?.tier as DailyTier;
      return reply(200, { ...filedBody(true, tier), leaderboard: named(tier) });
    }
    const tier = /^\/api\/daily\/leaderboard\?tier=(\w+)$/.exec(request.path)?.[1] as DailyTier | undefined;
    if (tier) return reply(200, { day: DAY, board: [], rush: [], tierBoard: named(tier) });
    return reply(404, {});
  };

async function openBoard(booted: Booted): Promise<string> {
  button(booted, "Leaderboard")!.click();
  await settle();
  const panel = [...booted.root.querySelectorAll<HTMLElement>(".rail .panel")].find(
    (each) => each.querySelector(".panel__caption")?.textContent === "Leaderboard",
  )!;
  expect(panel.hidden).toBe(false);
  return panel.querySelector(".board-list")!.textContent ?? "";
}

describe("Leaderboard on a daily's result", () => {
  test("after a miss, shows that puzzle's board", async () => {
    const booted = await boot(boards());
    await finishEasy(booted, "failed");
    expect(await openBoard(booted)).toContain("ON-easy");
  });

  test("on a tier filed before the page was loaded, shows that tier's", async () => {
    const booted = await boot(boards(["medium"]));
    internals(booted.app).showDailyTier("medium");
    expect(await openBoard(booted)).toContain("ON-medium");
  });

  test("on a tier reopened after another was filed, does not show the other's", async () => {
    const booted = await boot(boards(["medium"]));
    await finishEasy(booted);
    internals(booted.app).showHome();
    internals(booted.app).showDailyTier("medium");
    const shown = await openBoard(booted);
    expect(shown).toContain("ON-medium");
    expect(shown).not.toContain("ON-easy");
  });

  test("says so when the board cannot be read", async () => {
    const booted = await boot((request) =>
      request.path.startsWith("/api/daily/leaderboard") ? reply(500, { error: "no" }) : reply(404, {}),
    );
    await finishTier(booted, "hard", "failed");
    expect(await openBoard(booted)).toContain("Could not read");
  });
});

describe("Solutions", () => {
  test("is offered on the solve that earns it", async () => {
    const booted = await boot(boards());
    await finishEasy(booted);
    expect(button(booted, "Solutions")).toBeDefined();
  });

  test("is offered on a tier solved before the page was loaded", async () => {
    const booted = await boot(boards(["medium"]));
    internals(booted.app).showDailyTier("medium");
    expect(button(booted, "Solutions")).toBeDefined();
  });

  test("opens a solved puzzle's lines though Explore was never opened", async () => {
    const id = 9_001;
    const booted = await boot((request) => {
      switch (request.path) {
        case "/api/archive":
          return reply(200, { puzzles: [], today: DAY, cleared: [id] });
        case `/api/archive/${id}`:
          return reply(200, { puzzle: { ...tierPuzzle("easy"), id }, solution: null });
        case `/api/puzzles/${id}/solutions`:
          return reply(200, { solutions: [] });
        case `/api/puzzles/${id}/history`:
          return reply(200, { versions: [] });
        default:
          return reply(404, {});
      }
    });
    await internals(booted.app).openSolutions(id);
    expect(booted.toasts).toEqual([]);
    expect(booted.root.querySelector(".solutions-menu, [class*=solutions]")).not.toBeNull();
  });
});
