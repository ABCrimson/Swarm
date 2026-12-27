// The threads' frame in Chromium and WebKit: where the focus is after a press on
// what a notice says and in a thread's header, and whether both fit. An engine
// alone knows what a press does with the focus, and what is on the glass.

import "#test/browser-styles";
import { createStore, Provider } from "jotai";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ThreadShell } from "#components/shell/ThreadShell";
import { useLink } from "#store/link";
import { useNotices } from "#store/notices";
import { tilesAtom } from "#store/places";
import { useThreadFacts } from "#store/thread-facts";
import { useWorkerStore } from "#store/workers";
import { THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
vi.mock("#hooks/useRecorderFeed", () => ({
  useRecorderFeed: () => ({
    state: {
      status: "ready",
      error: null,
      recording,
      earlier: null,
      loadingEarlier: false,
      earlierError: null,
    },
  }),
}));
vi.mock("#lib/thread/start", () => ({ startThreads: vi.fn() }));

const { hebrew, backfill } = THREADS;
let host: HTMLElement;
let root: Root;
let store: ReturnType<typeof createStore>;

const show = async (width: number, id: string | null): Promise<void> => {
  await page.viewport(width, 844);
  if (id !== null) {
    store.set(tilesAtom, { open: [{ kind: "thread", id }], focus: 0, sizes: [1] });
  }
  flushSync(() =>
    root.render(
      <Provider store={store}>
        <ThreadShell />
      </Provider>,
    ),
  );
  await document.fonts.ready;
};
const undo = page.getByRole("button", { name: "Undo" });
/** The menu in the header of the open thread. */
const menu = () => page.getByRole("main").getByRole("button", { name: "Thread Menu" });
const choose = async (name: string): Promise<void> => {
  await userEvent.click(menu());
  await userEvent.click(page.getByRole("menuitem", { name }));
};
const isOnGlass = (element: Element): boolean => {
  const { left, right, top, bottom } = element.getBoundingClientRect();
  return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
};

beforeEach(() => {
  localStorage.clear();
  store = createStore();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  useNotices.getState().dismiss();
  useThreadFacts.setState({ facts: new Map() });
  useWorkerStore.setState({
    listed: true,
    workers: new Map(
      [hebrew.id, backfill.id].map((id) => [
        id,
        { id, state: "running", startedAt: "2026-12-24T12:00:00Z" },
      ]),
    ),
  });
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

it.each([1280, 390])(
  "keeps the focus in the frame when a notice goes by its own button, %i px wide",
  async (width) => {
    await show(width, hebrew.id);
    await choose("Pin");
    await expect.element(undo).toBeVisible();
    expect(isOnGlass(undo.element())).toBe(true);
    await userEvent.click(undo);
    await expect.element(undo).not.toBeInTheDocument();
    expect(host.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.getClientRects().length).toBeGreaterThan(0);
    // One column hides the list, and what is hidden takes no key.
    expect(document.activeElement?.closest(width < 760 ? ".tile" : ".rail")).not.toBeNull();
  },
);

it("takes no focus with a press on the words of a notice", async () => {
  await show(1280, hebrew.id);
  await choose("Pin");
  menu().element().focus();
  await userEvent.click(page.getByText(/^Pinned: /));
  expect(document.activeElement).toBe(menu().element());
});

it.each([1280, 390])(
  "changes a title in the header, where it stood, and its Enter opens nothing, %i px wide",
  async (width) => {
    await show(width, hebrew.id);
    const heading = page.getByRole("main").getByRole("heading", { level: 1 });
    const { height } = heading.element().getBoundingClientRect();
    await choose("Rename");
    const field = page.getByRole("textbox", { name: "Title" });
    await expect.element(field).toHaveFocus();
    const box = field.element().getBoundingClientRect();
    expect(box.height).toBe(height);
    expect(box.width).toBeGreaterThan(150);
    expect(box.right).toBeLessThan(menu().element().getBoundingClientRect().left);
    await userEvent.keyboard("Tides{Enter}");
    await expect.poll(() => heading.element().textContent).toBe("Tides");
    expect(document.activeElement).toBe(menu().element());
    expect(document.querySelector(":popover-open")).toBeNull();
  },
);

it.each([320, 390, 759, 800, 1024, 1440, 1920])(
  "has the title and the whole menu button in the header, %i px wide",
  async (width) => {
    await show(width, backfill.id);
    const button = menu().element();
    expect(isOnGlass(button)).toBe(true);
    const title = page.getByRole("main").getByRole("heading", { level: 1 }).element();
    expect(title.getBoundingClientRect().width).toBeGreaterThanOrEqual(88);
    const box = button.getBoundingClientRect();
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(width < 760 ? 44 : 24);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  },
);

it.each([1280, 390, 320])(
  "shows a thread's particulars whole, %i px wide, and leaves the focus in the thread",
  async (width) => {
    await show(width, hebrew.id);
    await choose("Thread Details");
    const dialog = page.getByRole("dialog").element();
    expect(isOnGlass(dialog)).toBe(true);
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    // Chromium gives it back to the menu's button. WebKit gave that none when it was pressed.
    expect(document.activeElement?.closest(".tile")).not.toBeNull();
  },
);

it.each([390, 1440])(
  "keeps a place of its own for what is said of the server, at %i px",
  async (width) => {
    onTestFinished(() => useLink.setState(useLink.getInitialState()));
    // The most that it ever says.
    const heardAt = new Date(2025, 8, 30, 23, 59).getTime();
    flushSync(() => useLink.setState({ link: { kind: "away", heardAt, refused: true } }));
    for (const place of [
      { kind: "home" },
      { kind: "thread", id: backfill.id },
      { kind: "new", project: null, from: null },
    ] as const) {
      store.set(tilesAtom, { open: [place], focus: 0, sizes: [1] });
      await show(width, null);
      const line = host.querySelector(".server");
      const { top, bottom, left, right } = line?.getBoundingClientRect() ?? new DOMRect();
      expect([top, left, right]).toEqual([0, 0, width]);
      expect(line?.scrollWidth).toBe(width);
      expect(bottom).toBeGreaterThanOrEqual(32);
      const below = [...host.querySelectorAll(".rail, .tile")]
        .map((part) => part.getBoundingClientRect())
        .filter((part) => part.width > 0);
      expect(below.length).toBe(width === 390 ? 1 : 2);
      for (const part of below) expect([part.top, part.bottom]).toEqual([bottom, 844]);
      expect(below.at(-1)?.right).toBe(width);
      const over = document.elementFromPoint(24, (top + bottom) / 2);
      expect(line).toContainElement(over as HTMLElement);
    }
  },
);
