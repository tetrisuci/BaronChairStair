/**
 * The play column on a small screen, pinned.
 *
 * While a run is up, a phone has to show the whole board, the goal and the next
 * two pieces without scrolling: a drag on the board never scrolls, so anything
 * below the fold is something a player has to go looking for with a clock
 * running. That was measured in real browsers, and there is no layout engine
 * here to measure it again. What is here is the cascade, so these tests hold the
 * declarations the measurement rests on, each of which was once written the
 * other way or is easy to lose to a rule that loads later.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { createCredits, createMasthead } from "../client/src/ui/chrome";
import { createDuelPanel } from "../client/src/ui/duel";
import { createHud, type Hud } from "../client/src/ui/hud";
import { createRushPanel } from "../client/src/ui/rush";

let window: Window;
const saved = {
  document: globalThis.document,
  getComputedStyle: globalThis.getComputedStyle,
};

beforeAll(() => {
  window = new Window({ url: "https://local.test/" });
  globalThis.document = window.document as unknown as Document;
  globalThis.getComputedStyle = window.getComputedStyle.bind(window) as unknown as
    typeof getComputedStyle;
  // main.ts's order: narrow.css wins its ties by coming last.
  for (const sheet of ["tokens", "sheet", "panels", "home", "overlays", "narrow"]) {
    const style = document.createElement("style");
    style.textContent = readFileSync(`client/src/styles/${sheet}.css`, "utf8");
    document.head.append(style);
  }
});

afterEach(() => {
  document.body.replaceChildren();
});

afterAll(async () => {
  globalThis.document = saved.document;
  globalThis.getComputedStyle = saved.getComputedStyle;
  await window.happyDOM.close();
});

const PHONE = [375, 553] as const;
const TALL_PHONE = [412, 915] as const;
const SIDEWAYS = [667, 375] as const;
const DESKTOP = [1280, 800] as const;

const node = (className: string, ...children: HTMLElement[]): HTMLElement => {
  const made = document.createElement("div");
  made.className = className;
  made.append(...children);
  return made;
};

/**
 * A rush panel whose buttons go nowhere. Given a callback for every button it
 * might have: how many there are is not this file's business.
 */
const rushPanel = (): HTMLElement =>
  (createRushPanel as (...on: (() => void)[]) => ReturnType<typeof createRushPanel>)(
    () => {},
    () => {},
  ).element;

/** The page as app.ts mounts it for a run, with the panel that run puts first. */
function mount(
  size: readonly [number, number],
  first?: HTMLElement,
  pieces = 3,
): { deck: HTMLElement; hud: Hud; masthead: HTMLElement; credits: HTMLElement } {
  window.happyDOM.setViewport({ width: size[0], height: size[1] });
  const hud = createHud({ onUndo: () => {}, onRedo: () => {} });
  if (first) hud.left.replaceChildren(first, hud.panels.hold);
  const queue = hud.panels.queue.querySelector(".queue")!;
  for (let i = 0; i < pieces; i++) queue.append(node("queue__row"));
  const deck = node("deck deck--play", hud.left, node("stage"), hud.right);
  const masthead = createMasthead().element;
  const credits = createCredits().element;
  document.body.append(node("sheet", masthead, deck, credits));
  return { deck, hud, masthead, credits };
}

const style = (element: Element | null): CSSStyleDeclaration => getComputedStyle(element!);

describe("the play column on a phone", () => {
  test("the board is as tall as the deck, whatever the column holds", () => {
    // A floor under the second row is added to the first, and a rush panel plus
    // 230px is taller than a small phone: the deck grew past the screen and took
    // the board's bottom rows with it.
    for (const size of [PHONE, TALL_PHONE]) {
      const { deck } = mount(size, rushPanel());
      expect(style(deck).gridTemplateRows).toBe("auto minmax(0, 1fr)");
      document.body.replaceChildren();
    }
  });

  test("a phone on its side keeps the floor, and scrolls", () => {
    const { deck } = mount(SIDEWAYS);
    expect(style(deck).gridTemplateRows).toBe("auto minmax(230px, 1fr)");
    expect(style(deck).overflowY).toBe("auto");
  });

  test("the queue is never squeezed below its next two pieces", () => {
    const { hud } = mount(PHONE);
    // Two 28px rows, the 3px between them, and the panel's own furniture.
    expect(parseFloat(style(hud.panels.queue).minHeight)).toBeGreaterThanOrEqual(28 * 2 + 3 + 34);
  });

  test("a queue with one piece left is not padded out to two", () => {
    const { hud } = mount(PHONE, undefined, 1);
    expect(parseFloat(style(hud.panels.queue).minHeight)).toBe(0);
  });

  test("the rush and 1v1 clocks share their caption's line", () => {
    for (const first of [rushPanel(), createDuelPanel().element]) {
      mount(PHONE, first);
      expect(style(first).display).toBe("grid");
      expect(style(first.querySelector(".rush__clock")).fontSize).toBe("22px");
      document.body.replaceChildren();
    }
  });

  test("arming Hand it in does not push the goal and the queue down", () => {
    const rush = rushPanel();
    mount(PHONE, rush);
    // By its label: it is not the only button in the row, nor always the first.
    const handIn = [...rush.querySelectorAll("button")].find((b) => b.textContent === "Hand it in")!;
    handIn.click();
    const hint = rush.querySelector(".rush__hint");
    expect(hint!.textContent).not.toBe("");
    expect(style(hint).position).toBe("absolute");
    expect(style(rush.querySelector(".btnrow")).flexWrap).toBe("nowrap");
    expect(style(rush.querySelector(".btnrow")).display).not.toBe("none");
  });
});

describe("the page around a run on a short screen", () => {
  test("the header and the strip are one line each", () => {
    const { masthead, credits } = mount(PHONE);
    expect(style(masthead).flexWrap).toBe("nowrap");
    expect(style(credits).flexWrap).toBe("nowrap");
    // One line because it slides, not because anything was taken out of it.
    expect(style(masthead.querySelector(".masthead__meta")).overflowX).toBe("auto");
    // Both are grid items; without this the line is the page's new width.
    expect(style(masthead).minWidth).toMatch(/^0(px)?$/);
    expect(style(credits).minWidth).toMatch(/^0(px)?$/);
  });

  test("all of it comes back when the run ends", () => {
    const { deck, masthead, credits } = mount(PHONE);
    deck.classList.remove("deck--play");
    expect(style(masthead).flexWrap).toBe("wrap");
    expect(style(masthead.querySelector(".masthead__mark")).display).not.toBe("none");
    expect(style(credits.querySelector(".credits__countdown")).display).not.toBe("none");
  });

  test("and a screen with height to spare never gives it up", () => {
    for (const size of [TALL_PHONE, DESKTOP]) {
      const { masthead, credits } = mount(size);
      expect(style(masthead).flexWrap).toBe("wrap");
      expect(style(credits.querySelector(".credits__countdown")).display).not.toBe("none");
      document.body.replaceChildren();
    }
  });
});
