/**
 * The builder's Test, played with a finger — the whole `App`, from Build to the
 * filed submission.
 *
 * `builder.test.ts` proves the builder's side of a test and says outright that
 * it cannot reach app.ts's own wiring, and that wiring is what was missing: the
 * game's pointer play sat on the stage, the stage is not mounted in the
 * builder, and a touch on the grid did nothing. Submit needs a played solve, so
 * a phone author could draw a puzzle and never send it.
 *
 * The frames never arrive here (see `live-client.ts`), so what is played is
 * played by the flick, which commits on the lift with no rest to wait out.
 */

import { describe, expect, test } from "bun:test";
import type { Builder } from "../client/src/ui/builder";
import type { PuzzleRun } from "../client/src/game/runner";
import { COLUMNS } from "../shared/blueprint/playfield";
import { type Booted, boot, posts, reply, settle, usePage } from "./live-client";

usePage();

/** One cell's side, in the pretend layout. happy-dom does none of its own. */
const CELL = 20;
const ROWS = 20;

interface Inner {
  enterBuilder(): void;
  readonly builder: Builder | null;
  readonly builderRun: PuzzleRun | null;
}

async function open(route?: Parameters<typeof boot>[0]) {
  const booted: Booted = await boot(route);
  const inner = booted.app as unknown as Inner;
  inner.enterBuilder();
  const { root } = booted;

  const grid = root.querySelector<HTMLElement>(".build__grid")!;
  grid.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: COLUMNS * CELL, height: ROWS * CELL }) as DOMRect;

  const type = (selector: string, text: string): void => {
    const field = root.querySelector<HTMLInputElement>(selector)!;
    field.focus();
    field.value = text;
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
    field.dispatchEvent(new window.Event("change", { bubbles: true }));
  };
  const button = (label: string): HTMLButtonElement => {
    const found = [...root.querySelectorAll("button")].find((node) => node.textContent === label);
    if (!found) throw new Error(`no button says ${label}`);
    return found;
  };
  /** One contact event, at a square counted from the top left, at a moment of its own. */
  const point = (
    kind: string,
    across: number,
    down: number,
    at: number,
    { id = 1, pointerType = "touch" } = {},
  ): void => {
    const event = new window.PointerEvent(kind, {
      pointerId: id,
      pointerType,
      clientX: across * CELL,
      clientY: down * CELL,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "timeStamp", { value: at });
    grid.dispatchEvent(event);
  };
  /** The game's slam: straight down, fast, and off. */
  const flick = (across: number, at: number, pointerType = "touch"): void => {
    point("pointerdown", across, 5.5, at, { pointerType });
    point("pointermove", across, 7.5, at + 40, { pointerType });
    point("pointermove", across, 9.5, at + 80, { pointerType });
    point("pointerup", across, 9.5, at + 100, { pointerType });
  };
  const ghosts = (): number[] =>
    [...grid.querySelectorAll(".build__cell")].flatMap((node, index) =>
      node.className.includes("--ghost") ? [index % COLUMNS] : [],
    );
  return { ...booted, inner, grid, type, button, point, flick, ghosts };
}

describe("a draft tested with a pointer", () => {
  for (const pointerType of ["touch", "mouse"]) {
    test(`a flick on the grid places the piece (${pointerType})`, async () => {
      const ui = await open();
      ui.type(".build__pieces", "OO");
      ui.button("Test").click();
      expect(ui.inner.builderRun!.snapshot().piecesPlaced).toBe(0);

      ui.flick(4.5, 1_000, pointerType);

      expect(ui.inner.builderRun!.snapshot().piecesPlaced).toBe(1);
    });
  }

  test("a drag carries the piece across the grid's own squares, and up is up", async () => {
    const ui = await open();
    ui.type(".build__pieces", "OO");
    ui.button("Test").click();
    const start = Math.min(...ui.inner.builderRun!.view().active.map(([x]) => x));

    // Two finger squares right is three carried, at the touch's own amplification.
    ui.point("pointerdown", 2.5, 10.5, 1_000);
    ui.point("pointermove", 3.5, 10.5, 1_050);
    ui.point("pointermove", 4.5, 10.5, 1_100);
    expect(Math.min(...ui.ghosts())).toBe(start + 3);
    const level = Math.min(...ui.inner.builderRun!.view().aim!.cells.map(([, y]) => y));

    expect(level).toBe(0); // the drag starts from the piece's shadow, on the floor

    // Up the screen is a higher seat: the grid is drawn from the top row down
    // and the board is counted from the floor up.
    ui.point("pointermove", 4.5, 6.5, 2_000);
    expect(Math.min(...ui.inner.builderRun!.view().aim!.cells.map(([, y]) => y))).toBe(6);
  });

  test("a tap turns the piece, and does not paint the draft", async () => {
    const ui = await open();
    ui.type(".build__pieces", "TT");
    ui.button("Test").click();
    const run = ui.inner.builderRun!;
    const before = JSON.stringify(run.view().active);

    ui.point("pointerdown", 4.5, 5.5, 1_000);
    ui.point("pointerup", 4.5, 5.5, 1_060);

    expect(JSON.stringify(run.view().active)).not.toBe(before);
    ui.button("Back to editing").click();
    expect(ui.grid.querySelectorAll(".build__cell--on")).toHaveLength(0);
  });

  test("a phone author can solve a draft and send it", async () => {
    const ui = await open((request) =>
      request.path === "/api/submissions"
        ? reply(200, { ok: true, verified: { attack: 0, clears: [], piecesPlaced: 1 } })
        : reply(404, {}),
    );
    ui.type(".build__pieces", "O");
    ui.type('input[aria-label="Title"]', "Thumbs");
    ui.type('input[aria-label="Goal"]', "Place it");
    const submit = ui.root.querySelector<HTMLButtonElement>(".build__submit")!;
    expect(submit.disabled).toBe(true);

    ui.button("Test").click();
    ui.flick(4.5, 1_000);
    ui.button("Back to editing").click();

    expect(submit.disabled).toBe(false);
    submit.click();
    await settle();
    const [filed] = posts(ui.sent, "/api/submissions");
    expect((filed!.body!.events as unknown[]).length).toBeGreaterThan(0);
  });

  test("the grid goes back to the brush when the test is put away", async () => {
    // Attached for the run and not for the builder: left on, a paint stroke
    // would also be a gesture, and one Test after another would play every
    // touch twice.
    const ui = await open();
    ui.type(".build__pieces", "OOOO");
    ui.button("Test").click();
    ui.button("Play again").click();
    ui.flick(4.5, 1_000);
    expect(ui.inner.builderRun!.snapshot().piecesPlaced).toBe(1);

    ui.button("Back to editing").click();
    const touch = new window.Event("touchstart", { bubbles: true, cancelable: true });
    ui.grid.dispatchEvent(touch);
    expect(touch.defaultPrevented).toBe(false);
    ui.point("pointerdown", 0.5, 19.5, 5_000);
    ui.point("pointerup", 0.5, 19.5, 5_050);
    expect(ui.grid.querySelectorAll(".build__cell--on")).toHaveLength(1);
  });

  test("a test left mid-drag cancels the drag and keeps nothing of it", async () => {
    const ui = await open();
    ui.type(".build__pieces", "OO");
    ui.button("Test").click();
    const run = ui.inner.builderRun!;
    ui.point("pointerdown", 2.5, 10.5, 1_000);
    ui.point("pointermove", 4.5, 10.5, 1_050);
    expect(run.view().aim).not.toBeNull();

    ui.button("Play again").click();
    expect(run.view().aim).toBeNull();
    // The finger is still down on the new run, and is nobody's until it lifts.
    ui.point("pointermove", 6.5, 10.5, 1_100);
    ui.point("pointerup", 6.5, 10.5, 1_150);
    expect(ui.inner.builderRun!.view().aim).toBeNull();
    expect(ui.inner.builderRun!.snapshot().phase).toBe("ready");
  });

  test("says the board can be touched, rather than asking for a key", async () => {
    const ui = await open();
    ui.type(".build__pieces", "O");
    ui.button("Test").click();
    const status = [...ui.root.querySelectorAll('[role="status"]')].map((node) => node.textContent);
    expect(status).toContain("Tap the board or press a key to start.");
  });
});
