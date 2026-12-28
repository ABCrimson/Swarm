// The threads' frame in Chromium and WebKit: where the focus is after a press on
// what a notice says and in a thread's header, and whether both fit. An engine
// alone knows what a press does with the focus, and what is on the glass.

import "#test/browser-styles";
import { createStore, Provider } from "jotai";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { loadPanel } from "#components/panel/PanelPart";
import { ThreadShell } from "#components/shell/ThreadShell";
import { useLink } from "#store/link";
import { useNotices } from "#store/notices";
import { frameAtom, tilesAtom } from "#store/places";
import { useThreadFacts } from "#store/thread-facts";
import { useWorkerStore } from "#store/workers";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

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
vi.mock("#pages/Tools", () => ({
  Tools: function Tools(): never {
    throw new Error("The Tools Broke");
  },
}));

const { hebrew, backfill, harmonics } = THREADS;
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
const panelButton = () =>
  page.getByRole("main").getByRole("button", { name: "Panel", exact: true });
const choose = async (name: string): Promise<void> => {
  await userEvent.click(menu());
  await userEvent.click(page.getByRole("menuitem", { name }));
};
/** From the list, which is all that a phone shows. */
const openPage = async (name: string): Promise<void> => {
  flushSync(() => store.set(tilesAtom, { open: [{ kind: "home" }], focus: 0, sizes: [1] }));
  await userEvent.click(page.getByRole("button", { name: "Pages" }));
  await userEvent.click(page.getByRole("menuitem", { name }));
};
const isOnGlass = (element: Element): boolean => {
  const { left, right, top, bottom } = element.getBoundingClientRect();
  return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
};

beforeAll(loadPanel);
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

it("keeps the focus on a page over the list when a notice goes, and gives it to a row with Back", async () => {
  await show(390, null);
  await openPage("Sessions");
  const title = page.getByRole("heading", { level: 1, name: "Sessions" });
  await expect.element(title).toHaveFocus();
  flushSync(() => useNotices.getState().say("Pinned: Tides", () => {}));
  await userEvent.click(undo);
  await expect.element(undo).not.toBeInTheDocument();
  await expect.element(title).toHaveFocus();
  await userEvent.click(page.getByRole("button", { name: /^Back/ }));
  await expect.element(page.getByRole("button", { name: "Pages" })).toBeVisible();
  expect(document.activeElement?.closest(".rail")).not.toBeNull();
});

it("gives the focus to the way out of a page that broke and covers the list", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => void vi.restoreAllMocks());
  await show(390, null);
  await openPage("Tools");
  await expect
    .element(page.getByRole("main").getByRole("button", { name: "Back", exact: true }))
    .toHaveFocus();
});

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
  "has the title and both buttons whole in the header, %i px wide",
  async (width) => {
    await show(width, backfill.id);
    const title = page.getByRole("main").getByRole("heading", { level: 1 }).element();
    expect(title.getBoundingClientRect().width).toBeGreaterThanOrEqual(88);
    for (const button of [menu().element(), panelButton().element()]) {
      expect(isOnGlass(button)).toBe(true);
      const box = button.getBoundingClientRect();
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(width < 760 ? 44 : 24);
    }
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

/** The box that is painted of a control: a phone's has a clear border around it. */
const paintedBox = (part: Element) => {
  const { top, bottom, left, right } = part.getBoundingClientRect();
  const { backgroundClip, borderTopWidth, borderBottomWidth } = getComputedStyle(part);
  const isClipped = backgroundClip === "padding-box";
  return {
    left,
    right,
    top: top + (isClipped ? Number.parseFloat(borderTopWidth) : 0),
    bottom: bottom - (isClipped ? Number.parseFloat(borderBottomWidth) : 0),
  };
};

it.each([360, 390])(
  "says that the server is away on a phone in all three places, clear of what stands around it, at %i px",
  async (width) => {
    onTestFinished(() => useLink.setState(useLink.getInitialState()));
    onTestFinished(() => useNotices.getState().dismiss());
    const closed = { open: false, tab: "why" } as const;
    onTestFinished(() => store.set(frameAtom, (was) => ({ ...was, panel: closed })));
    for (const [id, open, around] of [
      [null, false, ".rail-head > button, .rail-list"],
      [backfill.id, false, ".tile-head > :is(.quiet, .button), .scroller"],
      [hebrew.id, true, ".panel .back, .panel [role=tab], .panel-body h3, .panel-body .said"],
    ] as const) {
      store.set(tilesAtom, {
        open: [id === null ? { kind: "home" } : { kind: "thread", id }],
        focus: 0,
        sizes: [1],
      });
      store.set(frameAtom, (was) => ({ ...was, panel: { ...closed, open } }));
      await show(width, null);
      if (open) await expect.element(page.getByRole("tab", { name: "Why" })).toBeInTheDocument();
      flushSync(() => useLink.setState({ link: { kind: "away", heardAt: 0, refused: false } }));
      flushSync(() =>
        useNotices.getState().say("Archived High Water Is Six Minutes Early", () => {}),
      );
      const line = host.querySelector<HTMLElement>(".server");
      if (line === null) throw new Error("No line about the server");
      const box = line.getBoundingClientRect();
      const parts = [...host.querySelectorAll(`${around}, .notice > p`)].filter((part) =>
        part.checkVisibility(),
      );
      expect(parts.length).toBeGreaterThan(2);
      expect(parts.some((part) => part.matches(".notice > p"))).toBe(true);
      for (const part of parts) {
        const { left, right, top, bottom } = paintedBox(part);
        const isBeside = right <= box.left || left >= box.right;
        const what = part.outerHTML.slice(0, 60);
        if (!isBeside) expect(bottom <= box.top || top >= box.bottom, what).toBe(true);
      }
      // Nothing is drawn over it, which only a line that takes the press can tell.
      line.style.pointerEvents = "auto";
      const words = line.querySelector("strong")?.getBoundingClientRect() ?? new DOMRect();
      const over = document.elementFromPoint(words.left + 4, (words.top + words.bottom) / 2);
      expect(over?.closest(".server")).toBe(line);
      line.style.pointerEvents = "";
    }
  },
);

const panel = () => page.getByRole("complementary", { name: "Panel", exact: true });
const rowOf = (id: string): HTMLElement => {
  const row = host.querySelector<HTMLElement>(`.rail [data-thread="${id}"]`);
  if (row === null) throw new Error(`No row for ${id}`);
  return row;
};
const focusedIn = (part: string): boolean => document.activeElement?.closest(part) != null;

it("closes with Escape what lies over the panel first, then the panel, and gives the focus back", async () => {
  await show(1280, hebrew.id);
  const log = page.getByRole("log").element() as HTMLElement;
  log.focus();
  await userEvent.keyboard("{Control>}.{/Control}");
  await expect.element(panel()).toBeVisible();
  expect(document.activeElement).toBe(log);
  await userEvent.click(menu());
  await userEvent.keyboard("{Escape}");
  expect(document.querySelector(":popover-open")).toBeNull();
  await expect.element(panel()).toBeVisible();
  // The slider's Escape leaves the slider.
  (page.getByRole("slider").element() as HTMLElement).focus();
  await userEvent.keyboard("{Escape}");
  await expect.element(panel()).toBeVisible();
  // Who writes a message leaves with it nothing.
  expect(focusedIn(".composer")).toBe(true);
  await userEvent.keyboard("{Escape}");
  await expect.element(panel()).toBeVisible();
  log.focus();
  await userEvent.keyboard("{F6}");
  expect(focusedIn(".panel")).toBe(true);
  await userEvent.keyboard("{Escape}");
  await expect.element(panel()).not.toBeInTheDocument();
  expect(document.activeElement).toBe(log);
});

it("asks on a phone why a thread is as it is, and leads back by one column at a time", async () => {
  store.set(tilesAtom, { open: [{ kind: "home" }], focus: 0, sizes: [1] });
  await show(390, null);
  rowOf(hebrew.id).focus();
  await userEvent.keyboard("w");
  await expect.element(page.getByRole("tab", { name: "Why", selected: true })).toHaveFocus();
  // What it covers is hidden, and has no role then.
  expect(host.querySelector('[role="log"]')?.checkVisibility({ visibilityProperty: true })).toBe(
    false,
  );
  await userEvent.click(page.getByRole("button", { name: "Back To The Thread" }));
  await expect.element(panel()).not.toBeInTheDocument();
  expect(focusedIn(".tile")).toBe(true);
  expect(document.activeElement?.checkVisibility({ visibilityProperty: true })).toBe(true);
  // What the state rests on is in sight.
  const picked = page.getByRole("log").element().querySelector("[data-picked]");
  expect(picked !== null && isOnGlass(picked)).toBe(true);
  await userEvent.click(page.getByRole("button", { name: /^Back To Threads/ }));
  expect(focusedIn(".rail")).toBe(true);
  expect(store.get(frameAtom).panel.open).toBe(false);
});

it("goes round what a phone shows with F6: the question of a thread and the panel over it", async () => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  onTestFinished(() => void vi.restoreAllMocks());
  await show(390, backfill.id);
  expect(focusedIn("[data-ask]")).toBe(true);
  await userEvent.keyboard("{Control>}.{/Control}");
  await expect.element(panel()).toBeVisible();
  expect(focusedIn("[data-ask]")).toBe(true);
  await userEvent.keyboard("{F6}");
  expect(focusedIn(".panel")).toBe(true);
  await userEvent.keyboard("{F6}");
  expect(focusedIn("[data-ask]")).toBe(true);
});

it("brings what the state of the open thread rests on into sight when its row is asked why", async () => {
  await show(1440, harmonics.id);
  const log = page.getByRole("log").element();
  log.scrollTop = -log.scrollHeight;
  rowOf(harmonics.id).focus();
  await userEvent.keyboard("w");
  await expect.element(panel()).toBeVisible();
  const isPickedSeen = () => {
    const picked = log.querySelector("[data-picked]");
    return picked !== null && isOnGlass(picked);
  };
  await expect.poll(isPickedSeen).toBe(true);
  // Asked again, nothing changes but where the thread is read. A reader's key ends what still brings it,
  // and what begins to only after that is ended by the next.
  const leave = async () => {
    log.dispatchEvent(new KeyboardEvent("keydown", { key: "Home" }));
    log.scrollTop = -log.scrollHeight;
    for (let frame = 0; frame < 20; frame++) await new Promise(requestAnimationFrame);
    return isPickedSeen();
  };
  await expect.poll(leave, { timeout: 5000 }).toBe(false);
  rowOf(harmonics.id).focus();
  await userEvent.keyboard("w");
  await expect.poll(isPickedSeen).toBe(true);
});
