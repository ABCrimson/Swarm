// The record beside a thread, in Chromium and WebKit: where a thread opens,
// and that the row of a selected event comes into sight without taking the
// reader's scroll.

import "#test/browser-styles";
import "#styles/shell.css";
import "#styles/spine.css";
import { createStore, Provider } from "jotai";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ThreadTile } from "#components/thread/ThreadTile";
import type { FeedState } from "#lib/recorder/feed";
import { bringTo } from "#lib/thread/hold";
import { NO_FACTS, type ThreadRow, threadsOf } from "#lib/thread/threads";
import { turnsOf } from "#lib/thread/turns";
import { readingPlacesAtom } from "#store/places";
import { type Selected, selectedEventAtom } from "#store/selection";
import { useThreadFacts } from "#store/thread-facts";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const feed = vi.hoisted(() => ({
  state: null as FeedState | null,
  loadEarlier: vi.fn(),
  retry: vi.fn(),
}));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));

const { id } = THREADS["invoice-pdf"];
const turns = turnsOf(recording, id, null);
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

/** Draws `thread` in the tile that is there, and waits until its rows have their heights. */
async function open(thread: ThreadRow): Promise<void> {
  flushSync(() =>
    root.render(
      <Provider store={store}>
        <div data-frame="threads" data-depth="thread" className="shell">
          <ThreadTile
            {...{ thread, rows }}
            onBack={() => {}}
            onAct={() => {}}
            onGoOn={() => {}}
            onWorkers={() => {}}
          />
        </div>
      </Provider>,
    ),
  );
  await frames(8);
}
const select = (event: Selected): void => flushSync(() => store.set(selectedEventAtom, event));

beforeEach(async () => {
  await page.viewport(1440, 600);
  document.documentElement.setAttribute("data-shell", "");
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
  await document.fonts.ready;
});
afterEach(async () => {
  root.unmount();
  host.remove();
  document.documentElement.removeAttribute("data-shell");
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
