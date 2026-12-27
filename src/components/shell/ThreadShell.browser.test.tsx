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

it.each([320, 390, 760, 1440])(
  "moves nothing when it says that the server is away or back, and lies on no word, at %i px",
  async (width) => {
    onTestFinished(() => useLink.setState(useLink.getInitialState()));
    // A day before this one makes the longest words.
    const heardAt = new Date(2025, 8, 30, 23, 59).getTime();
    const links = [
      [{ kind: "away", heardAt, refused: false }, /Last Heard Sep 30, 23:59\./],
      [{ kind: "away", heardAt: 0, refused: false }, /Trying Again/],
      [{ kind: "away", heardAt, refused: true }, /Open The Link That swarmd Printed/],
      [{ kind: "back" }, /The Server Is Back/],
      [{ kind: "here" }, null],
    ] as const;
    for (const place of [
      { kind: "home" },
      { kind: "thread", id: backfill.id },
      { kind: "new", project: null, from: null },
    ] as const) {
      store.set(tilesAtom, { open: [place], focus: 0, sizes: [1] });
      await show(width, null);
      // New Thread says a moment later what became of the agent's program and of the folder.
      await expect.element(page.getByText(/^Looking For|^Reading$/)).not.toBeInTheDocument();
      const drawn = [...host.querySelectorAll(".shell :is(button, a, input, h1, h2, textarea)")];
      const places = () => drawn.map((part) => JSON.stringify(part.getBoundingClientRect()));
      const before = places();
      const shown = [
        ...host.querySelectorAll(
          ".rail-head *, .tile-line > *, .back *, .new-head h1, .rail-list h2",
        ),
      ]
        .filter((part) => {
          // A fact that has no room in the header stands in a second line, which is cut.
          const { bottom } = part.closest(".tile-line")?.getBoundingClientRect() ?? { bottom: 844 };
          const { top } = part.getBoundingClientRect();
          return part.children.length === 0 && part.checkVisibility() && top < bottom;
        })
        .map((part) => {
          const words = document.createRange();
          words.selectNodeContents(part);
          return words.getBoundingClientRect();
        });
      for (const [link, words] of links) {
        flushSync(() => useLink.setState({ link }));
        expect(places()).toEqual(before);
        if (words === null) continue;
        const line = host.querySelector(".server")?.getBoundingClientRect() ?? new DOMRect();
        const read = [...host.querySelectorAll(".server :is(strong, span)")]
          .filter((part) => {
            const { top, right, bottom } = part.getBoundingClientRect();
            return top >= line.top && bottom <= line.bottom && right <= line.right;
          })
          .map((part) => part.textContent);
        expect(read.join(" ")).toMatch(words);
        expect(line.right).toBeLessThanOrEqual(width);
        for (const { left, right, top, bottom } of shown) {
          const apart =
            right <= line.left || left >= line.right || bottom <= line.top || top >= line.bottom;
          // A line of words is higher than its letters.
          if (!apart) expect(line.top - top).toBeGreaterThanOrEqual(12);
        }
      }
    }
  },
);
