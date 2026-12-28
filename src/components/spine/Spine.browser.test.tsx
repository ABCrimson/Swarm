// The record beside a thread, in Chromium and WebKit: where a thread opens;
// that the row of a selected event comes into sight without taking the reader's
// scroll; that a pointer finds a mark where it is drawn; and that what the
// slider says lies on no word and on no question.

import "#test/browser-styles";
import "@fontsource-variable/hanken-grotesk/index.css";
import "@fontsource/ibm-plex-mono/400.css";
import "#styles/shell.css";
import "#styles/spine.css";
import { createStore, Provider } from "jotai";
import { Activity } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, server, userEvent } from "vitest/browser";
import { ThreadTile } from "#components/thread/ThreadTile";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { bringTo, holdLine } from "#lib/thread/hold";
import { placesIn, rowIn } from "#lib/thread/places";
import { marksOf, type SpineMark } from "#lib/thread/spine";
import { NO_FACTS, type ThreadRow, threadsOf } from "#lib/thread/threads";
import { turnsOf } from "#lib/thread/turns";
import { type PanelFrame, readingPlacesAtom } from "#store/places";
import { type Selected, selectedEventAtom } from "#store/selection";
import { useThreadFacts } from "#store/thread-facts";
import { withFingers } from "#test/finger.browser";
import { NOW, THREADS, threadEvents, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  loadEarlier: vi.fn(),
  retry: vi.fn(),
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));

const { id } = THREADS["invoice-pdf"];
const turns = turnsOf(recording, id, null);
const marks = marksOf(turns);
const rows = threadsOf({
  recording,
  workers: new Map(
    Object.values(THREADS)
      .filter(({ alive }) => alive)
      .map(({ id }) => [id, { id, state: "running", startedAt: "2026-12-24T12:00:00Z" }]),
  ),
  listed: true,
  sessions: new Map(),
  sessionsListed: false,
  facts: new Map(),
  begun: new Map(),
  queued: new Map(),
  running: new Map(),
  streamedAt: new Map(),
  answered: new Map(),
  openInChats: new Set(),
  now: NOW,
});
const rowOf = (name: keyof typeof THREADS): ThreadRow => {
  const row = rows.get(THREADS[name].id);
  if (row === undefined) throw new Error(`No row for ${name}`);
  return row;
};
/** The thread, left when `seen` was its newest event. */
const left = (name: keyof typeof THREADS, seen: number): ThreadRow => ({
  ...rowOf(name),
  facts: { ...NO_FACTS, seenSeq: seen, seenAt: NOW - 60_000 },
});

/** The panel beside the thread. */
let panel: PanelFrame = { open: false, tab: "why" };
let host: HTMLElement;
let root: Root;
let store: ReturnType<typeof createStore>;

const frames = async (count: number, each: () => void = () => {}): Promise<void> => {
  for (let frame = 0; frame < count; frame += 1) {
    await new Promise(requestAnimationFrame);
    each();
  }
};
const tile = (): HTMLElement => {
  const main = page.getByRole("main").element();
  if (!(main instanceof HTMLElement)) throw new Error("No tile");
  return main;
};
const find = (selector: string): HTMLElement => {
  const found = tile().querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`Nothing is ${selector}`);
  return found;
};
const log = (): HTMLElement => find('[role="log"]');
/** How far below the upper edge of the transcript `element` begins. */
const below = (element: Element): number =>
  element.getBoundingClientRect().top - log().getBoundingClientRect().top;
const isInSight = (element: Element): boolean =>
  below(element) >= 0 && below(element) < log().clientHeight - 20;

/** The row that is read: looked for by its place, because to ask every row for its own lays out all of them. */
const read = (): HTMLElement => {
  const { left, top, width } = log().getBoundingClientRect();
  for (let y = top + 100; y < top + 400; y += 5) {
    const row = document.elementFromPoint(left + width / 2, y)?.closest("[data-seq]");
    if (row instanceof HTMLElement) return row;
  }
  throw new Error("No row is in sight");
};
/** Scrolls up `times` times by `by`, and each time the words have to go exactly that far. */
async function scrollUp(times: number, by: number): Promise<void> {
  for (let notch = 0; notch < times; notch += 1) {
    const row = read();
    const at = below(row);
    log().scrollTop -= by;
    await frames(3);
    expect(Math.abs(below(row) - at - by), `notch ${notch}`).toBeLessThan(1);
  }
}

/** Draws `thread` in the tile that is there. */
const draw = (thread: ThreadRow, mode: "visible" | "hidden" = "visible"): void =>
  flushSync(() =>
    root.render(
      <Provider store={store}>
        {/* As behind the classic view (App.tsx). */}
        <Activity mode={mode}>
          <div data-frame="threads" data-depth="thread" className="shell">
            <ThreadTile
              panel={panel}
              onPanel={() => {}}
              onGo={() => {}}
              {...{ thread, rows }}
              onBack={() => {}}
              onAct={() => {}}
              onGoOn={() => {}}
              onWorkers={() => {}}
            />
          </div>
        </Activity>
      </Provider>,
    ),
  );
/** Draws it, and waits until its rows have their heights. */
async function open(...what: Parameters<typeof draw>): Promise<void> {
  draw(...what);
  // Its first frame asks for the faces it is set in.
  await frames(2);
  await document.fonts.ready;
  await frames(8);
}
const select = (event: Selected): void => flushSync(() => store.set(selectedEventAtom, event));

beforeEach(async () => {
  await page.viewport(1440, 600);
  document.documentElement.setAttribute("data-theme", "dark");
  feed.state = {
    status: "ready",
    error: null,
    recording,
    earlier: null,
    loadingEarlier: false,
    earlierError: null,
  };
  useThreadFacts.setState({ status: "ready", facts: new Map() });
  store = createStore();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  panel = { open: false, tab: "why" };
  root.unmount();
  host.remove();
  document.documentElement.removeAttribute("data-theme");
  await page.viewport(1280, 800);
});

const [first, second, third] = turns;
if (first === undefined || second === undefined || third === undefined) {
  throw new Error("The thread has too few turns");
}
const deep = first.items.filter(({ kind }) => kind === "step").at(4)?.seq ?? 0;

describe("where a thread opens", () => {
  it("is the event it was opened for, also in a fold that was closed", async () => {
    store.set(selectedEventAtom, { thread: id, seq: deep });
    await open(left("invoice-pdf", first.turn.last));
    await frames(12);
    const picked = find("[data-picked]");
    expect(picked).toHaveAttribute("data-seq", `${deep}`);
    expect(isInSight(picked)).toBe(true);
    // The rows over it are drawn by now, and it is still there.
    const at = below(picked);
    await frames(10);
    expect(Math.abs(below(picked) - at)).toBeLessThan(1);
  });

  it("is where the unseen part begins, and that is at the end when it is in sight there", async () => {
    await page.viewport(1440, 480);
    await open(left("invoice-pdf", first.turn.endSeq ?? 0));
    await frames(12);
    const line = find(".new-since");
    expect(line.closest(".turn-row")).toBe(find(`[data-turn="${second.id}"]`).closest(".turn-row"));
    expect(Math.abs(below(line) - 20)).toBeLessThan(1.5);
    await page.viewport(1440, 1200);
    root.unmount();
    root = createRoot(host);
    await open(left("invoice-pdf", second.turn.endSeq ?? 0));
    expect(isInSight(find(".new-since"))).toBe(true);
    expect(Math.abs(log().scrollTop)).toBeLessThan(1);
  });

  it("is its end where it works or asks, whatever is new", async () => {
    for (const name of ["tides", "backfill"] as const) {
      await open(left(name, turnsOf(recording, THREADS[name].id, null)[0]?.turn.seq ?? 1));
      await frames(6);
      expect(log().scrollHeight).toBeGreaterThan(log().clientHeight);
      expect(Math.abs(log().scrollTop)).toBeLessThan(1);
    }
  });

  it("is where the reader was, and an event that was asked for goes before that", async () => {
    const thread = left("invoice-pdf", second.turn.endSeq ?? 0);
    await open(rowOf("invoice-pdf"));
    log().scrollTop = -300;
    await frames(4);
    const article = find(`[data-turn="${third.id}"]`);
    const was = below(article);
    await open(rowOf("harmonics"));
    expect(store.get(readingPlacesAtom).has(id)).toBe(true);
    await open(thread);
    expect(Math.abs(below(find(`[data-turn="${third.id}"]`)) - was)).toBeLessThan(1.5);
    await open(rowOf("harmonics"));
    store.set(selectedEventAtom, { thread: id, seq: deep });
    await open(thread);
    await frames(12);
    expect(isInSight(find("[data-picked]"))).toBe(true);
  });

  it("is where the reader was, and not where the unseen part begins", async () => {
    await page.viewport(1440, 400);
    await open(rowOf("invoice-pdf"));
    log().scrollTop = -20;
    await frames(12);
    const article = find(`[data-turn="${third.id}"]`);
    const was = below(article);
    await open(rowOf("harmonics"));
    await open(left("invoice-pdf", first.turn.endSeq ?? 0));
    await frames(12);
    expect(isInSight(find(".new-since"))).toBe(false);
    expect(Math.abs(below(find(`[data-turn="${third.id}"]`)) - was)).toBeLessThan(1.5);
  });

  it("is its end where it asks after a turn that is over, whatever is new", async () => {
    await page.viewport(1440, 480);
    const { status } = rowOf("backfill");
    await open({ ...left("invoice-pdf", first.turn.endSeq ?? 0), status });
    await frames(12);
    expect(isInSight(find(".new-since"))).toBe(false);
    expect(Math.abs(log().scrollTop)).toBeLessThan(1);
  });

  it("is decided once: the classic view gives the thread back as it was left", async () => {
    await page.viewport(1440, 480);
    const thread = left("invoice-pdf", first.turn.endSeq ?? 0);
    await open(thread);
    await frames(12);
    expect(isInSight(find(".new-since"))).toBe(true);
    log().scrollTop = 0;
    await frames(4);
    await open(thread, "hidden");
    await open(thread);
    await frames(12);
    expect(Math.abs(log().scrollTop)).toBeLessThan(1);
  });

  /** The log as it is while the events before `second` are still being read. */
  const readFromSecond = (): void => {
    const from = second.prompt?.seq ?? second.turn.seq;
    const recorded = threadEvents.filter(({ seq }) => seq >= from);
    feed.state = {
      ...feed.state,
      status: "ready",
      error: null,
      recording: { ...foldLog(recorded, NOW), earlier: true },
      earlier: { seq: from, at: second.turn.start },
      loadingEarlier: true,
      earlierError: null,
    };
  };
  const readAll = (): void => {
    if (feed.state === null) throw new Error("No log");
    feed.state = { ...feed.state, recording, earlier: null, loadingEarlier: false };
  };

  it.each(["the event it was opened for", "where the unseen part begins"])(
    "is %s, also when that is read after the end of the thread",
    async (what) => {
      await page.viewport(1440, 400);
      const isPicked = what.startsWith("the event");
      if (isPicked) store.set(selectedEventAtom, { thread: id, seq: deep });
      const thread = isPicked ? rowOf("invoice-pdf") : left("invoice-pdf", first.turn.endSeq ?? 0);
      readFromSecond();
      await open(thread);
      expect(document.querySelector(".new-since, [data-picked]")).toBeNull();
      expect(Math.abs(log().scrollTop)).toBeLessThan(1);
      readAll();
      await open({ ...thread });
      await frames(12);
      expect(isInSight(find(isPicked ? "[data-picked]" : ".new-since"))).toBe(true);
    },
  );

  it("is left to a reader who scrolls before that is read", async () => {
    await page.viewport(1440, 400);
    store.set(selectedEventAtom, { thread: id, seq: deep });
    readFromSecond();
    await open(rowOf("invoice-pdf"));
    log().scrollTop = -30;
    await frames(4);
    readAll();
    await open({ ...rowOf("invoice-pdf") });
    await frames(12);
    expect(Math.abs(log().scrollTop + 30)).toBeLessThan(1.5);
    expect(isInSight(find("[data-picked]"))).toBe(false);
  });

  it("is not the event that was looked at before the thread was left", async () => {
    await open(rowOf("invoice-pdf"));
    find("button.fold").click();
    await frames(20);
    find(`[data-seq="${deep}"] .step-line`).click();
    await frames(12);
    log().scrollTop = 0;
    await frames(4);
    await open(rowOf("harmonics"));
    await open(rowOf("invoice-pdf"));
    await frames(8);
    expect(find("[data-picked]")).toHaveAttribute("data-seq", `${deep}`);
    expect(Math.abs(log().scrollTop)).toBeLessThan(1);
  });
});

describe("a selected event", () => {
  it("is the step that was pressed, and nothing scrolls for it", async () => {
    await open(rowOf("invoice-pdf"));
    const folds = tile().querySelectorAll<HTMLElement>("button.fold");
    folds[folds.length - 1]?.click();
    await frames(20);
    const line = find(".body[data-open] .step:nth-of-type(3) .step-line");
    const at = below(line);
    line.click();
    await frames(12, () => expect(Math.abs(below(line) - at)).toBeLessThan(1.5));
    const { seq = "" } = line.parentElement?.dataset ?? {};
    expect(store.get(selectedEventAtom)).toEqual({ thread: id, seq: Number(seq) });
    expect(tile().querySelectorAll("[data-picked]")).toHaveLength(1);
  });

  it("is brought as far as the thread goes, and leaves the scroll to a reader who takes it", async () => {
    await open(rowOf("invoice-pdf"));
    const top = (): HTMLElement => find(`[data-turn="${first.id}"] > .prompt`);
    bringTo(top);
    await frames(12);
    expect(isInSight(top())).toBe(true);
    log().scrollTop = 0;
    await frames(2);
    bringTo(top);
    log().dispatchEvent(new WheelEvent("wheel", { deltaY: 1 }));
    log().scrollTop = -10;
    await frames(12);
    expect(log().scrollTop).toBe(-10);
  });

  it("stands on the row of its call, and on that of its question", async () => {
    await open(rowOf("invoice-pdf"));
    const step = first.items.find((item) => item.kind === "step" && item.call.endSeq !== null);
    if (step?.kind !== "step") throw new Error("No step");
    select({ thread: id, seq: step.call.endSeq ?? 0 });
    await frames(20);
    expect(find("[data-picked]")).toHaveAttribute("data-seq", `${step.seq}`);
  });
});

const slider = (): HTMLElement => find('[role="slider"]');
/** A pointer of this suite's own making: it moves, presses and lifts at a height of the tile. */
const point = (type: string, y: number): void => {
  const { left, top } = tile().getBoundingClientRect();
  const at = { clientX: left + 10, clientY: top + y, button: 0, isPrimary: true, bubbles: true };
  slider().dispatchEvent(new PointerEvent(type, at));
};
/** Points at `y`, as a hand does that came from beside it. */
const hover = async (y: number): Promise<void> => {
  point("pointermove", y - 1);
  point("pointermove", y);
  // React draws a move when it has the time, not in the event.
  await frames(2);
};
/** The place of a mark in the record, as the slider says it. */
const numberOf = (mark: SpineMark): string => `${marks.indexOf(mark) + 1}`;
/** The height of a row's own mark in the tile, as the browser lays it out. */
const markOf = (row: Element): number => {
  const { marginBlockStart, height } = getComputedStyle(row, "::before");
  const { paddingBlockStart } = getComputedStyle(row);
  const from = row.getBoundingClientRect().top + Number.parseFloat(paddingBlockStart);
  const middle = from + Number.parseFloat(marginBlockStart) + Number.parseFloat(height) / 2;
  return middle - tile().getBoundingClientRect().top;
};
/** Where the ring of a row that is pointed at begins, with its stroke. */
const ringOf = (row: Element): { readonly left: number; readonly top: number } => {
  const box = row.matches(".step") ? (row.querySelector(".step-line") ?? row) : row;
  const { outlineOffset, outlineWidth } = getComputedStyle(box);
  const out = Number.parseFloat(outlineOffset) + Number.parseFloat(outlineWidth);
  const { left, top } = box.getBoundingClientRect();
  return { left: left - out, top: top - out };
};
/** Every painted line of words in the tile, but for those of the slider. */
function wordsOf(within: Element): readonly DOMRect[] {
  const range = document.createRange();
  const texts = document.createTreeWalker(within, NodeFilter.SHOW_TEXT);
  const lines: DOMRect[] = [];
  while (texts.nextNode()) {
    const { currentNode: text } = texts;
    // The time of a message gives its place to the exact one.
    if (text.parentElement?.closest(".sr-only, .spine-tip, .loupe, .at")) continue;
    range.selectNodeContents(text);
    lines.push(...range.getClientRects());
  }
  return lines;
}
const crosses = (a: DOMRect, b: DOMRect): boolean =>
  a.left < b.right - 0.5 &&
  b.left < a.right - 0.5 &&
  a.top < b.bottom - 0.5 &&
  b.top < a.bottom - 0.5;

describe("the record as a slider", () => {
  it.each([
    [1440, 900],
    [390, 844],
  ])(
    "finds every mark within 1.5 px of where its row draws it, at %i px",
    async (width, height) => {
      await page.viewport(width, height);
      await open(rowOf("invoice-pdf"));
      find(".turn-row[data-last] button.fold").click();
      await frames(20);
      const { places } = placesIn(tile(), marks);
      const own = places.filter(({ row }) => row?.matches("[data-mark]"));
      expect(own.length).toBeGreaterThan(5);
      for (const { row, y, mark } of own) {
        if (row === null) continue;
        expect(Math.abs(markOf(row) - y), `event ${mark.seq}`).toBeLessThanOrEqual(1.5);
        await hover(y);
        await expect.element(slider()).toHaveAttribute("aria-valuenow", numberOf(mark));
        expect(find("[data-lined]")).toBe(row);
      }
      // And those of a closed fold, each on its line.
      const folds = [...tile().querySelectorAll<HTMLElement>(".fold:has(> .packed)")];
      const packed = folds.filter((fold) => places.some(({ row }) => row === fold));
      expect(packed.length).toBeGreaterThan(0);
      const { top } = tile().getBoundingClientRect();
      for (const fold of packed) {
        const heights = places.filter(({ row }) => row === fold).map(({ y }) => y);
        const lines = [...new Set(heights)].sort((a, b) => a - b);
        const drawn = [...fold.querySelectorAll<HTMLElement>(".packed > i")].map((line) => {
          const { marginBlockStart, height: thick } = getComputedStyle(line, "::before");
          const from = line.parentElement?.getBoundingClientRect().top ?? 0;
          const y = from + Number.parseFloat(marginBlockStart) + Number.parseFloat(thick) / 2 - top;
          const { mark: kind = "" } = line.dataset;
          return { kind, y };
        });
        drawn.sort((a, b) => a.y - b.y);
        expect(drawn).toHaveLength(lines.length);
        for (const [index, y] of lines.entries()) {
          expect(Math.abs((drawn[index]?.y ?? 0) - y)).toBeLessThanOrEqual(1.5);
        }
        // The pointer on a line means the event that gave the line its look.
        for (const { kind, y } of drawn) {
          await hover(y);
          await expect
            .poll(() => marks[Number(slider().getAttribute("aria-valuenow")) - 1]?.kind)
            .toBe(kind);
        }
      }
    },
  );

  it.each([
    [1440, 900],
    [900, 700],
    [390, 844],
    [320, 568],
  ])("says the moment beside a row on none of its words, at %i px", async (width, height) => {
    await page.viewport(width, height);
    await open(rowOf("invoice-pdf"));
    const { places } = placesIn(tile(), marks);
    const seen = places.filter(({ row }) => row !== null);
    expect(seen.length).toBeGreaterThan(3);
    const kinds = new Set<string>();
    for (const { row, y } of seen) {
      if (row === null) continue;
      await hover(y);
      // The marks of a fold share lines, on which the first is meant or the last.
      const same = seen
        .filter((one) => one.row === row && one.y === y)
        .map((one) => numberOf(one.mark));
      await expect
        .poll(() => same.includes(slider().getAttribute("aria-valuenow") ?? ""))
        .toBe(true);
      const tip = find(".spine-tip");
      const box = tip.getBoundingClientRect();
      kinds.add(row.className);
      expect(box.right).toBeLessThanOrEqual(width);
      // A line's box is higher than its letters.
      const letters = new DOMRect(box.x, box.y + 4, box.width, box.height - 8);
      for (const line of wordsOf(log())) {
        const words = new DOMRect(line.x, line.y + 4, line.width, line.height - 8);
        expect(crosses(letters, words), `${tip.textContent} at ${y}`).toBe(false);
      }
    }
    expect(kinds.size).toBeGreaterThan(2);
  });

  it.each([
    [1440, 900],
    [900, 700],
  ])(
    "says the moment between its own ring and that of the row, at %i px",
    async (width, height) => {
      await page.viewport(width, height);
      await open(rowOf("invoice-pdf"));
      find(".turn-row[data-last] button.fold").click();
      await frames(20);
      await userEvent.keyboard("{Shift}");
      slider().focus();
      const ring = getComputedStyle(slider(), "::after");
      const inner = slider().getBoundingClientRect().left + Number.parseFloat(ring.width);
      expect(ring.outlineStyle).toBe("solid");
      // Another face is wider, and the gutter is made for this one.
      expect(document.fonts.check('11px "Hanken Grotesk Variable"', "0")).toBe(true);
      const { places } = placesIn(tile(), marks);
      const kinds = new Set<string>();
      for (const { row, y } of places) {
        if (row === null) continue;
        await hover(y);
        await expect.poll(() => tile().querySelector("[data-lined]")).toBe(row);
        const tip = find(".spine-tip");
        if (tip.matches("[data-words]")) continue;
        const { left, right } = tip.getBoundingClientRect();
        kinds.add(row.className);
        expect(left, row.className).toBeGreaterThanOrEqual(inner);
        expect(ringOf(row).left - right, row.className).toBeGreaterThanOrEqual(4);
      }
      expect([...kinds]).toEqual(expect.arrayContaining(["fold", "md", "prompt", "step"]));
    },
  );

  it("says of the red and the amber lines of a closed fold what they are, and leads there", async () => {
    const asked = first.items.find(({ kind }) => kind === "ask")?.seq;
    for (const [width, words] of [
      [1920, /^\d\d:\d\d:\d\d Asked You: \S/],
      // The free part of the line is under 264 px there.
      [660, /^\d\d:\d\d:\d\d Asked You$/],
    ] as const) {
      await page.viewport(width, 900);
      await open(rowOf("invoice-pdf"));
      const amber = find('.packed > [data-mark="wait"]');
      const { top } = tile().getBoundingClientRect();
      const { y } = amber.getBoundingClientRect();
      const level = Number.parseFloat(getComputedStyle(amber, "::before").marginBlockStart);
      await hover(y - top + level + 1);
      await expect.poll(() => tile().querySelector(".spine-tip")?.textContent).toMatch(words);
      const { scrollWidth, clientWidth } = find(".spine-tip");
      if (width === 660) expect(scrollWidth).toBe(clientWidth);
      point("pointerdown", y - top + level + 1);
      point("pointerup", y - top + level + 1);
      expect(store.get(selectedEventAtom)?.seq).toBe(asked);
      await frames(20);
      // The next width finds the fold closed.
      find(`[data-turn="${first.id}"] > button.fold`).click();
      await frames(20);
    }
  });

  it("says it on the ring of the row where a thread has no gutter", async () => {
    await page.viewport(390, 844);
    await open(rowOf("invoice-pdf"));
    find(".turn-row[data-last] button.fold").click();
    await frames(20);
    const { places } = placesIn(tile(), marks);
    const kinds = new Set<string>();
    for (const { row, y } of places) {
      if (row === null || row.getBoundingClientRect().top < log().getBoundingClientRect().top)
        continue;
      await hover(y);
      await expect.poll(() => tile().querySelector("[data-lined]")).toBe(row);
      const tip = find(".spine-tip");
      if (tip.matches("[data-words]")) continue;
      const { top, height } = tip.getBoundingClientRect();
      kinds.add(row.className);
      expect(Math.abs(top + height / 2 - ringOf(row).top - 0.5), row.className).toBeLessThan(0.75);
    }
    expect(kinds.size).toBeGreaterThan(2);
  });

  it("draws the mark of an answer as a square, also on a phone", async () => {
    for (const width of [1440, 390]) {
      await page.viewport(width, 844);
      await open(rowOf("invoice-pdf"));
      const { width: across, height } = getComputedStyle(
        find('.answer > [data-mark="answer"]'),
        "::before",
      );
      expect([across, height]).toEqual(["3px", "3px"]);
    }
  });

  it("rings the first and the last row of a turn whole", async () => {
    await open(rowOf("harmonics"));
    // A turn that is not drawn has an estimated box, and its rows no place.
    const drawn = [...tile().querySelectorAll<HTMLElement>(".turn-row")].filter((turn) =>
      crosses(turn.getBoundingClientRect(), log().getBoundingClientRect()),
    );
    expect(drawn.length).toBeGreaterThan(0);
    for (const turn of drawn) {
      const box = turn.getBoundingClientRect();
      const [prompt] = turn.querySelectorAll(".prompt");
      const last = [...turn.querySelectorAll(".answer > .md")].at(-1);
      expect((prompt?.getBoundingClientRect().top ?? 0) - box.top).toBeGreaterThanOrEqual(3);
      expect(box.bottom - (last?.getBoundingClientRect().bottom ?? 0)).toBeGreaterThanOrEqual(3);
    }
  });

  it.each([
    [1440, 900],
    [1000, 640],
    [390, 844],
    [390, 600],
  ])("ends above an open question, whatever is pointed at, at %i x %i", async (width, height) => {
    await page.viewport(width, height);
    await open(rowOf("backfill"));
    const ask = find("[data-ask]").getBoundingClientRect();
    let lists = 0;
    for (let y = 2; y < tile().clientHeight; y += 23) {
      await hover(y);
      const said = tile().querySelector(".loupe, .spine-tip");
      if (said === null) continue;
      const { top, bottom, right } = said.getBoundingClientRect();
      if (said.matches(".loupe")) lists += 1;
      expect(top).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThanOrEqual(width);
      expect(bottom).toBeLessThanOrEqual(ask.top - (said.matches(".loupe") ? 8 : 0));
    }
    expect(lists).toBeGreaterThan(0);
  });

  it("is one stop between the transcript and the question, and Escape leads to the message box", async () => {
    await open(rowOf("backfill"));
    slider().focus();
    await userEvent.keyboard("{ArrowUp}");
    expect(tile().querySelector(".loupe, .spine-tip")).not.toBeNull();
    await userEvent.tab();
    expect(document.activeElement?.closest("[data-ask]")).not.toBeNull();
    expect(tile().querySelector(".loupe, .spine-tip")).toBeNull();
    slider().focus();
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(page.getByRole("textbox", { name: "Message" }).element());
  });

  it("leaves a reader where they are when the focus only passes through it", async () => {
    await open(rowOf("invoice-pdf"));
    log().scrollTop = -200;
    await frames(4);
    const at = log().scrollTop;
    await userEvent.keyboard("{Shift}");
    slider().focus();
    await frames(6);
    expect(log().scrollTop).toBe(at);
  });

  it("brings a row that was never drawn into view, and leaves it there", async () => {
    await page.viewport(1440, 480);
    await open(rowOf("invoice-pdf"));
    slider().focus();
    await userEvent.keyboard("{Home}{Enter}");
    await frames(30);
    const picked = find("[data-picked]");
    expect(picked).toHaveClass("prompt");
    expect(isInSight(picked)).toBe(true);
    // The step after it is in a closed fold, which opens for it.
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await frames(30);
    expect(find("[data-picked]").closest(".body")).toHaveAttribute("data-open");
    expect(isInSight(find("[data-picked]"))).toBe(true);
  });

  it("moves the thread as a thumb would when it is pulled, and by the wheel, whatever held it", async () => {
    await page.viewport(1440, 480);
    await open(rowOf("invoice-pdf"));
    const scroller = log();
    const room = scroller.scrollHeight - scroller.clientHeight;
    expect(room).toBeGreaterThan(200);
    point("pointerdown", 300);
    point("pointermove", 280);
    const by = (20 * scroller.scrollHeight) / scroller.clientHeight;
    expect(Math.abs(scroller.scrollTop + by)).toBeLessThan(2);
    point("pointerup", 280);
    expect(store.get(selectedEventAtom)).toBeNull();
    // Every turn is drawn once, so that none gets another height under the wheel, and the range with it.
    scroller.scrollTop = -10_000;
    await frames(12);
    scroller.scrollTop = 0;
    await frames(12);
    bringTo(() => find(`[data-turn="${first.id}"] > .prompt`));
    const { scrollTop } = scroller;
    slider().dispatchEvent(new WheelEvent("wheel", { deltaY: 60, bubbles: true }));
    expect(Math.abs(scroller.scrollTop - scrollTop - 60)).toBeLessThan(1);
    await frames(8);
    expect(Math.abs(scroller.scrollTop - scrollTop - 60)).toBeLessThan(1);
  });

  it.each([40, 80, 120])(
    "goes 40 px with a slow hand in a short thread, up and back, also in %s moves",
    async (moves) => {
      await page.viewport(390, 844);
      await open(rowOf("invoice-pdf"));
      const scroller = log();
      // Every turn is drawn once, so that none gets another height under the hand.
      scroller.scrollTop = -10_000;
      await frames(12);
      scroller.scrollTop = -20;
      await frames(12);
      const ratio = scroller.scrollHeight / scroller.clientHeight;
      expect(ratio).toBeLessThan(2);
      expect(scroller.scrollHeight - scroller.clientHeight).toBeGreaterThan(40 * ratio + 20);
      const was = scroller.scrollTop;
      point("pointerdown", 500);
      for (let i = 1; i <= moves; i += 1) point("pointermove", 500 - (40 * i) / moves);
      expect(Math.abs(was - scroller.scrollTop - 40 * ratio)).toBeLessThanOrEqual(1);
      for (let i = moves; i >= 0; i -= 1) point("pointermove", 500 - (40 * i) / moves);
      expect(Math.abs(scroller.scrollTop - was)).toBeLessThanOrEqual(1);
      point("pointerup", 500);
    },
  );

  it("goes on with the hand past an answer that comes in the middle of a pull", async () => {
    await page.viewport(1440, 480);
    const thread = rowOf("tides");
    await open(thread);
    point("pointerdown", 300);
    point("pointermove", 280);
    await frames(4);
    // A message that waits stands after the turn that works.
    const own = turnsOf(recording, thread.id, null);
    const turn = own.findLast(({ unstarted }) => unstarted === null)?.turn;
    const newest = threadEvents.at(-1);
    if (turn === undefined || newest === undefined || feed.state === null)
      throw new Error("No turn");
    const text = "The table is read from the cache.\n\n".repeat(20);
    const answer = {
      ...newest,
      seq: newest.seq + 1,
      type: "agent_block",
      payload: {
        workerId: thread.id,
        turnId: turn.id,
        blockIndex: 90,
        kind: "text",
        content: { type: "text", text },
      },
    };
    const { scrollHeight } = log();
    feed.state = { ...feed.state, recording: threadRecording([answer]) };
    await open({ ...thread });
    expect(log().scrollHeight).toBeGreaterThan(scrollHeight + 400);
    const prompts = [...tile().querySelectorAll(".prompt")];
    const read = prompts.find((row) => isInSight(row)) ?? find(".late .step");
    const was = below(read);
    point("pointermove", 279);
    const by = log().scrollHeight / log().clientHeight;
    expect(Math.abs(below(read) - was - by)).toBeLessThan(2);
    point("pointerup", 279);
  });

  it("leaves what it brought into view to a hand that pulls", async () => {
    await page.viewport(1440, 480);
    await open(rowOf("invoice-pdf"));
    // Every turn is drawn once, so that none gets another height under the hand.
    log().scrollTop = -10_000;
    await frames(12);
    log().scrollTop = 0;
    await frames(12);
    bringTo(() => find(`[data-turn="${first.id}"] > .prompt`));
    point("pointerdown", 300);
    point("pointermove", 310);
    const at = log().scrollTop;
    await frames(8);
    expect(Math.abs(log().scrollTop - at)).toBeLessThan(1);
    point("pointerup", 310);
  });

  it("selects no words when a hand pulls across them", async () => {
    await open(rowOf("invoice-pdf"));
    await userEvent.dragAndDrop(slider(), find(".turn-row[data-last] .prompt"));
    expect(getSelection()?.toString()).toBe("");
    expect(document.activeElement).toBe(slider());
  });

  it("says anew what is under a pointer that rests while the thread scrolls", async () => {
    await open(rowOf("invoice-pdf"));
    await hover(200);
    const was = slider().getAttribute("aria-valuenow");
    log().scrollTop = -250;
    await expect.poll(() => slider().getAttribute("aria-valuenow")).not.toBe(was);
  });

  it("keeps the whole thread on the edge: every mark has a height inside the tile, in its order", async () => {
    await open(rowOf("invoice-pdf"));
    log().scrollTop = -200;
    await frames(4);
    const { places, height } = placesIn(tile(), marks);
    expect(places).toHaveLength(marks.length);
    const heights = places.map(({ y }) => y);
    for (const y of heights) {
      expect(y).toBeGreaterThanOrEqual(24);
      expect(y).toBeLessThanOrEqual(height);
    }
    expect(heights).toEqual(heights.toSorted((a, b) => a - b));
  });

  /** The colours drawn over the transcript, by how many pixels have each. */
  const above = (): string => {
    const canvas = tile().querySelector("canvas");
    const pen = canvas?.getContext("2d");
    if (!canvas || !pen) throw new Error("No canvas");
    const edge = (log().offsetTop * canvas.height) / tile().clientHeight;
    const { data } = pen.getImageData(0, 0, canvas.width, Math.floor(edge));
    const found = new Map<string, number>();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] !== 255) continue;
      const colour = data.slice(i, i + 3).join(" ");
      found.set(colour, (found.get(colour) ?? 0) + 1);
    }
    return JSON.stringify([...found]);
  };

  it("draws the way to a message out of sight as soon as its event is selected, though nothing moves", async () => {
    panel = { open: true, tab: "why" };
    await page.viewport(1440, 480);
    await open(rowOf("tides"));
    await frames(12);
    const before = above();
    const { scrollTop } = log();
    const rowsHere = [...tile().querySelectorAll<HTMLElement>(".turn-row .step[data-seq]")];
    const row = rowsHere.findLast(isInSight);
    const prompt = row?.closest(".turn")?.querySelector(".prompt");
    if (!row || !prompt) throw new Error("No step is in sight");
    expect(isInSight(prompt)).toBe(false);
    select({ thread: rowOf("tides").id, seq: Number(row.dataset["seq"]) });
    await expect.poll(above).not.toBe(before);
    expect(log().scrollTop).toBe(scrollTop);
  });

  it("draws what is out of sight, and draws it again after a scroll and in another theme", async () => {
    await page.viewport(1440, 480);
    await open(rowOf("invoice-pdf"));
    const atEnd = above();
    // The line and its marks are faint, and one was a wait that nobody has seen.
    expect(JSON.parse(atEnd).length).toBeGreaterThan(1);
    document.documentElement.setAttribute("data-theme", "light");
    await expect.poll(above).not.toBe(atEnd);
    document.documentElement.setAttribute("data-theme", "dark");
    await expect.poll(above).toBe(atEnd);
    log().scrollTop = -10_000;
    await expect.poll(above).toBe("[]");
  });

  it.runIf(server.browser === "chromium")(
    "selects by a finger's tap, says it to one that stays, and never scrolls the page for it",
    async () => {
      await withFingers(async (down) => {
        await page.viewport(390, 844);
        await open(rowOf("harmonics"));
        const lift = await down(slider());
        expect(tile().querySelector(".loupe, .spine-tip")).toBeNull();
        await expect.poll(() => tile().querySelector(".loupe, .spine-tip")).not.toBeNull();
        await lift();
        expect(tile().querySelector(".loupe, .spine-tip")).toBeNull();
        expect(store.get(selectedEventAtom)?.thread).toBe(THREADS.harmonics.id);
        expect(tile().querySelectorAll("[data-picked]")).toHaveLength(1);
      });
    },
  );
});

describe("the rules of a tile", () => {
  /** Every selector of the page's sheets, each nested one behind what it is nested in. */
  function selectorsOf(rules: CSSRuleList, within = ""): readonly string[] {
    return [...rules].flatMap((rule) => {
      const own = rule instanceof CSSStyleRule ? `${within} ${rule.selectorText}`.trim() : within;
      const nested = "cssRules" in rule ? selectorsOf(rule.cssRules as CSSRuleList, own) : [];
      return rule instanceof CSSStyleRule ? [own, ...nested] : nested;
    });
  }
  const selectors = [...document.styleSheets].flatMap(({ cssRules }) => selectorsOf(cssRules));

  // For such a rule an engine matches everything under a parent anew when one child of it comes.
  it("name what they style after a sibling", () => {
    expect(selectors.length).toBeGreaterThan(500);
    expect(selectors.filter((one) => /[+~]\s*\*/.test(one))).toEqual([]);
  });

  // One that looks through all of a tile has every row matched anew when one row comes.
  it("look from what holds the transcript only for what stands at a known place in it", () => {
    const looks = selectors.flatMap((one) => [
      ...one.matchAll(
        /(?:\.(?:shell|tile|scroller|sheet|turn-row|turn)|\[data-depth[^\]]*\])(?:\[[^\]]*\]|:not\()*:has\(([^()]*)\)/g,
      ),
    ]);
    expect(looks.length).toBeGreaterThan(3);
    const wide = looks.filter(([, way = ""]) => !/^(?:\s*[>+~]\s*[^\s>+~]+)+\s*$/.test(way));
    expect(wide.map(([look]) => look)).toEqual([]);
  });

  /** How far the way back ends from the mark of what is selected. */
  const missOf = (): number => {
    const turn = find("[data-way]");
    const way = getComputedStyle(turn, "::after");
    const foot =
      turn.getBoundingClientRect().top + Number.parseFloat(way.top) + Number.parseFloat(way.height);
    return Math.abs(foot - markOf(find("[data-picked]")) - tile().getBoundingClientRect().top);
  };

  it("lead the way back to the question that waits", async () => {
    panel = { open: true, tab: "why" };
    const asks = rowOf("backfill");
    if (asks.status.kind !== "needs_you") throw new Error("Nobody asks");
    await open(asks);
    select({ thread: asks.id, seq: asks.status.request.seq });
    await frames(20);
    expect(find("[data-picked]")).toHaveClass("now");
    expect(missOf()).toBeLessThanOrEqual(1.5);
  });

  it("lead the way back from the message to the first line of what is selected", async () => {
    panel = { open: true, tab: "why" };
    await open(rowOf("invoice-pdf"));
    const end = first.turn.endSeq;
    const words = first.items.findLast(({ kind }) => kind === "say")?.seq;
    const said = first.items.find(({ kind }) => kind === "say")?.seq;
    for (const seq of [deep, said, words, end]) {
      if (seq === undefined || seq === null) throw new Error("The turn has not all kinds of rows");
      select({ thread: id, seq });
      await frames(20);
      expect(missOf(), `event ${seq}`).toBeLessThanOrEqual(1.5);
    }
  });
});

describe("the line under a part that is missing", () => {
  it("begins at the top of the first turn, and else at its message", async () => {
    const from = (): string => getComputedStyle(find(".turn-row[data-first]"), "::before").top;
    await open(rowOf("invoice-pdf"));
    expect(tile().querySelector(".missing")).toBeNull();
    expect(from()).toBe("17px");
    // Its beginning is on a page of the log that is not loaded.
    const loaded = threadEvents.filter(
      ({ type, payload }) => type !== "worker_spawned" || Object(payload).workerId !== id,
    );
    const earlier = { seq: 1, at: 1 };
    if (feed.state) feed.state = { ...feed.state, recording: foldLog(loaded, NOW), earlier };
    await open({ ...rowOf("invoice-pdf") });
    find(".missing");
    expect(from()).toBe("0px");
  });
});

describe("a reader who scrolls up", () => {
  it("goes as far as they scroll through turns that were never drawn", async () => {
    await page.viewport(1440, 500);
    await open(rowOf("invoice-pdf"));
    // The second one is 120 px lower than is guessed for it.
    await scrollUp(4, 40);
  });
});

describe("a turn of many steps, whose fold is open", () => {
  const { id: tides } = THREADS.tides;
  // A message that waits stands after the turn that works.
  const own = turnsOf(recording, tides, null);
  const turn = own.findLast(({ unstarted }) => unstarted === null)?.id ?? "";
  const newest = recording.log.seqAt(Number.POSITIVE_INFINITY);
  const seqOf = (step: number): number => newest + 1 + 2 * step;
  const SAID =
    "The rows before it were read twice, because the first pass had left out the leap day, and the second one shows the same sum. I look at the months after it next, and then write down which stations have no gauge at all. So the table can say so where a number would be a guess.";
  /** The log with `count` more steps of the turn that runs; with `wordy` every eighth one is a few lines that the agent says. */
  const grown = (count: number, wordy = false): void => {
    const more = Array.from({ length: count }, (_, step) => {
      const toolUseId = `step-${step}`;
      const at = { ts: NOW + step };
      if (wordy && step % 8 === 3) {
        return [0, 1].map((part) => {
          const content = { type: "text", text: `${step}.${part}. ${SAID}` };
          const blockIndex = 2 * step + part;
          const payload = { workerId: tides, turnId: turn, blockIndex, kind: "text", content };
          return { ...at, seq: seqOf(step) + part, type: "agent_block", payload };
        });
      }
      const payload = { workerId: tides, turnId: turn, toolUseId };
      const input = { command: `pnpm test ${step}` };
      return [
        {
          ...at,
          seq: seqOf(step),
          type: "agent_tool_call",
          payload: { ...payload, name: "Bash", input },
        },
        {
          ...at,
          seq: seqOf(step) + 1,
          type: "agent_tool_result",
          payload: { ...payload, isError: false, content: "ok" },
        },
      ];
    }).flat();
    const known = feed.state;
    if (known !== null) feed.state = { ...known, recording: threadRecording(more, NOW + count) };
  };
  const opened = async (count: number, wordy = false): Promise<void> => {
    grown(count, wordy);
    await open(rowOf("tides"));
    select({ thread: tides, seq: seqOf(count - 10) });
    await frames(12);
    const rows = tile().querySelectorAll(".steps [data-seq]");
    expect(rows.length).toBeGreaterThan(count - 10);
  };

  it("has its places read once a frame, after the layout, and of what is on the screen alone", async () => {
    const readsOf = async (count: number): Promise<number> => {
      await opened(count);
      const boxes = vi.spyOn(Element.prototype, "getBoundingClientRect");
      const styles = vi.spyOn(window, "getComputedStyle");
      const reads = (): number => boxes.mock.calls.length + styles.mock.calls.length;
      for (let more = 1; more <= 4; more += 1) {
        grown(count + more);
        draw(rowOf("tides"));
      }
      const early = reads();
      await frames(2);
      const all = reads();
      boxes.mockRestore();
      styles.mockRestore();
      expect(early).toBe(0);
      expect(all).toBeGreaterThan(0);
      return all;
    };
    const few = await readsOf(200);
    root.unmount();
    root = createRoot(host);
    // The pages of its fold are looked through by halves: the rows on the screen are as many.
    expect((await readsOf(1000)) - few).toBeLessThan(40);
  });

  it("lays out none of the pages that are off the screen, and leads to a step in one", async () => {
    await opened(600);
    const pages = [...tile().querySelectorAll<HTMLElement>(".steps")];
    expect(pages.length).toBeGreaterThan(14);
    expect(pages.reduce((sum, page) => sum + page.children.length, 0)).toBeGreaterThan(590);
    /** Which pages the browser has laid out: a row of any other answers that it is not drawn. */
    const laidOut = (): readonly number[] =>
      pages.flatMap((page, index) =>
        page.querySelector(".step")?.checkVisibility({ contentVisibilityAuto: true })
          ? [index]
          : [],
      );
    // A screen is less than a page, and one more on each side is drawn ahead.
    expect(laidOut()).toContain(pages.length - 1);
    expect(laidOut().length).toBeLessThanOrEqual(4);
    const height = (page: HTMLElement): number => page.getBoundingClientRect().height;
    // Its rows are of one line, as was guessed for them: nothing moves when it is laid out.
    const before = pages.map(height);
    const drawnIn = tile();
    bringTo(() => rowIn(drawnIn, { turn, seq: seqOf(120) }));
    const row = find(`[data-seq="${seqOf(120)}"]`);
    await expect.poll(() => isInSight(row)).toBe(true);
    await frames(12);
    expect(isInSight(row)).toBe(true);
    expect(laidOut()).toContain(pages.findIndex((page) => page.contains(row)));
    expect(laidOut().length).toBeLessThanOrEqual(5);
    expect(pages.slice(2, -2).map(height)).toEqual(before.slice(2, -2));
    const drawn = marksOf(turnsOf(feed.state?.recording ?? recording, tides, null));
    const place = placesIn(tile(), drawn).places.find(({ mark }) => mark.seq === seqOf(120));
    expect(place?.row).toBe(row);
    expect(Math.abs(markOf(row) - (place?.y ?? 0))).toBeLessThanOrEqual(1.5);
  });

  it("draws the marks of a page on the line of all others, and leaves the presses on its edge to the rows there", async () => {
    await opened(200);
    /** Where a mark begins, from the tile's edge. */
    const startOf = (row: Element): number => {
      const { left } = getComputedStyle(row, "::before");
      const around = row.closest(".steps, .turn")?.getBoundingClientRect().left ?? 0;
      return around + Number.parseFloat(left) - tile().getBoundingClientRect().left;
    };
    const inPage = find(".steps > .step[data-mark]");
    const prompt = inPage.closest(".turn")?.querySelector(".prompt");
    expect([startOf(inPage), prompt && startOf(prompt)]).toEqual([4, 4]);
    // Two pages lie over each other by what the ring of a row needs.
    const [before, after] = [...tile().querySelectorAll<HTMLElement>(".steps")].slice(-2);
    const [last, next] = [before?.lastElementChild, after?.firstElementChild];
    if (!(last instanceof HTMLElement) || !next) throw new Error("No two pages");
    bringTo(() => last);
    await frames(20);
    const { left, bottom } = last.getBoundingClientRect();
    expect(Math.abs(next.getBoundingClientRect().top - bottom)).toBeLessThan(1);
    const pressed = (y: number) => document.elementFromPoint(left + 40, y)?.closest("[data-seq]");
    expect(pressed(bottom - 2)).toBe(last);
    expect(pressed(bottom + 2)).toBe(next);
  });

  it("keeps the line that is read where it is while more steps come", async () => {
    await opened(400);
    log().scrollTop = -4000;
    await frames(12);
    const row = [...tile().querySelectorAll(".step")].find((one) => below(one) > 40);
    if (row === undefined) throw new Error("No step is in sight");
    const at = below(row);
    for (let more = 1; more <= 50; more += 7) {
      grown(400 + more);
      draw(rowOf("tides"));
      await frames(1);
      expect(Math.abs(below(row) - at)).toBeLessThan(1);
    }
  });

  it.each([1440, 700, 390])(
    "goes as far as its reader scrolls up through pages that were never drawn, %s px wide",
    async (width) => {
      await page.viewport(width, 800);
      await opened(400, true);
      const guessed = log().scrollHeight;
      await scrollUp(50, 60);
      // Pages came whose words are higher than was guessed for them.
      expect(log().scrollHeight - guessed).toBeGreaterThan(200);
    },
  );

  it("ends a hold, though a page that is no longer drawn never finishes what moved in it", async () => {
    await opened(600);
    log().scrollTop = -200;
    await frames(12);
    const [away] = tile().querySelectorAll<HTMLElement>(".steps");
    const row = away?.querySelector<HTMLElement>(".step");
    if (!away || !row) throw new Error("No page is there");
    away.style.contentVisibility = "visible";
    row.style.transition = "opacity 1ms 100ms";
    expect(getComputedStyle(row).opacity).toBe("1");
    row.style.opacity = "0.5";
    expect(row.getAnimations().length).toBe(1);
    away.style.removeProperty("content-visibility");
    await new Promise((done) => setTimeout(done, 200));
    holdLine(read());
    await frames(12);
    const at = log().scrollTop;
    log().scrollTop = at - 100;
    await frames(6);
    expect(log().scrollTop).toBeCloseTo(at - 100, 0);
  });
});
