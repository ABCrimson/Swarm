import "#test/browser-styles";
import "@fontsource-variable/hanken-grotesk/index.css";
import "@fontsource/ibm-plex-mono/400.css";
import "#styles/shell.css";
import "#styles/rail.css";
import { createStore, Provider } from "jotai";
import { useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Rail } from "#components/shell/Rail";
import type { Threads } from "#hooks/useThreads";
import { NO_FACTS, railOrder, type ThreadRow, threadsOf } from "#lib/thread/threads";
import { frameAtom } from "#store/places";
import type { Worker } from "#store/types";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

// What only an engine shows of the list: where a press goes, what closes a menu,
// what stands over what, and where the focus is when a row leaves.

const recording = threadRecording();
vi.mock("#hooks/useRecorderFeed", () => ({
  useRecorderFeed: () => ({ state: { recording } }),
}));

const workers = new Map<string, Worker>(
  Object.values(THREADS)
    .filter(({ alive }) => alive)
    .map(({ id }) => [id, { id, state: "running", startedAt: "2026-12-24T12:00:00Z" }]),
);
const all = threadsOf({
  recording,
  workers,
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
const { hebrew, tides } = THREADS;

let host: HTMLElement;
let root: Root;
let rowsHeld: ReadonlyMap<string, ThreadRow>;
let setRows: (rows: ReadonlyMap<string, ThreadRow>) => void;
const change = (id: string, to: Partial<ThreadRow>): void => {
  const row = rowsHeld.get(id);
  if (row !== undefined) setRows(new Map(rowsHeld).set(id, { ...row, ...to }));
};
const onOpen = vi.fn();

/** The list in the frame's own way: what is settled leaves, and whoever has the focus is known. */
function Frame({ rows }: { readonly rows: ReadonlyMap<string, ThreadRow> }) {
  const heldRef = useRef(false);
  const threads: Threads = {
    status: "ready",
    error: null,
    retry: () => {},
    rows,
    order: railOrder(rows, []),
    now: NOW,
    slots: null,
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: as in `ThreadShell`
    <div
      className="shell"
      data-frame="threads"
      onFocus={() => {
        heldRef.current = true;
      }}
      onBlur={({ target }) => {
        heldRef.current = document.activeElement === target;
      }}
    >
      <Rail
        threads={threads}
        focused={null}
        numbered={false}
        heldRef={heldRef}
        onOpen={onOpen}
        onAsk={() => {}}
        onAct={({ id }, act) => {
          if (act === "settle") change(id, { facts: { ...NO_FACTS, settledAt: NOW } });
        }}
        onNew={() => {}}
        onHome={() => {}}
        onClassic={() => {}}
      />
    </div>
  );
}

let store: ReturnType<typeof createStore>;
const rowOf = (id: string): HTMLElement => {
  const row = host.querySelector<HTMLElement>(`[data-thread="${id}"]`);
  if (row === null) throw new Error(`No row for ${id}`);
  return row;
};
const menuOf = (id: string): HTMLElement => {
  const button = rowOf(id).parentElement?.querySelector<HTMLElement>(".row-menu");
  if (!button) throw new Error(`No menu for ${id}`);
  return button;
};
const order = () =>
  [...host.querySelectorAll("[data-thread]")].map((row) => row.getAttribute("data-thread"));
const menus = () => document.querySelectorAll(":popover-open").length;

beforeEach(async () => {
  localStorage.clear();
  await page.viewport(1000, 900);
  document.documentElement.setAttribute("data-shell", "");
  host = document.createElement("div");
  document.body.append(host);
  store = createStore();
  root = createRoot(host);
  setRows = (rows) => {
    rowsHeld = rows;
    root.render(
      <Provider store={store}>
        <Frame rows={rows} />
      </Provider>,
    );
  };
  flushSync(() => setRows(all));
  await document.fonts.ready;
});
afterEach(() => {
  root.unmount();
  host.remove();
  document.documentElement.removeAttribute("data-shell");
});

it("closes a row's menu by the press on its button that opened it", async () => {
  const button = menuOf(hebrew.id);
  button.scrollIntoView({ block: "center" });
  await userEvent.click(button);
  await expect.poll(menus).toBe(1);
  await userEvent.click(button);
  await expect.poll(menus).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(menus()).toBe(0);
  expect(button).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(button);
  await expect.poll(menus).toBe(1);
});

it("leaves the focus on the next row, and never on nothing, when a menu puts its thread away", async () => {
  const at = order().indexOf(hebrew.id);
  const below = order()[at + 1] ?? "";
  menuOf(hebrew.id).scrollIntoView({ block: "center" });
  await userEvent.click(menuOf(hebrew.id));
  await userEvent.click(page.getByRole("menuitem", { name: "Settle" }));
  await expect.poll(() => order().includes(hebrew.id)).toBe(false);
  expect(document.activeElement).toBe(rowOf(below));
});

it("shows a row's menu button over its age, under the pointer and to the focus alone", async () => {
  const button = menuOf(tides.id);
  const shown = () => getComputedStyle(button).opacity;
  button.scrollIntoView({ block: "center" });
  expect(shown()).toBe("0");
  await userEvent.hover(rowOf(tides.id));
  expect(shown()).toBe("1");
  await userEvent.unhover(rowOf(tides.id));
  rowOf(tides.id).focus();
  expect(shown()).toBe("1");
  // It stands in the age's place, and half an age beside it would be another one.
  const age = rowOf(tides.id).querySelector(".row-age");
  if (age === null) throw new Error("No age");
  expect(button.getBoundingClientRect().right).toBeGreaterThanOrEqual(
    age.getBoundingClientRect().right,
  );
  expect(getComputedStyle(age).opacity).toBe("0");
});

it("stands still under a pointer that moves in it, and follows once it has left", async () => {
  const before = order();
  await userEvent.hover(rowOf(tides.id));
  change(hebrew.id, { status: { kind: "idle", since: NOW }, family: "idle" });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(order()).toEqual(before);
  await userEvent.unhover(rowOf(tides.id));
  await userEvent.hover(document.body, { position: { x: 900, y: 600 } });
  await expect.poll(order).not.toEqual(before);
});

it.each([1000, 390])(
  "fits a second line into a row of the same height, %i px wide",
  async (width) => {
    await page.viewport(width, 844);
    store.set(frameAtom, { dense: true, byProject: false });
    await expect.poll(() => host.querySelector(".row-note")).not.toBeNull();
    const rows = [...host.querySelectorAll<HTMLElement>(".row")];
    expect(new Set(rows.map(({ offsetHeight }) => offsetHeight)).size).toBe(1);
    for (const row of rows) {
      expect(row.scrollHeight).toBeLessThanOrEqual(row.offsetHeight);
      expect(row.scrollWidth).toBeLessThanOrEqual(row.offsetWidth);
      // In one column its button stands beside it, and on the screen.
      const { right } = (row.nextElementSibling ?? row).getBoundingClientRect();
      expect(right).toBeLessThanOrEqual(width);
    }
    // Two letters of a branch name none: it has as much of the line as what was done.
    for (const line of host.querySelectorAll(".row-note")) {
      const [did, branch] = [...line.children].filter((part) => !part.matches(".row-cost"));
      if (!(did instanceof HTMLElement && branch instanceof HTMLElement)) continue;
      expect(Math.abs(did.offsetWidth - branch.offsetWidth)).toBeLessThanOrEqual(1);
    }
    // The field of a title takes a row's place, and nothing under it moves.
    for (const dense of [true, false]) {
      store.set(frameAtom, { dense, byProject: false });
      await expect.poll(() => host.querySelector(".row-note") !== null).toBe(dense);
      const row = rowOf(hebrew.id);
      const { offsetHeight } = row;
      row.focus();
      await userEvent.keyboard("{F2}");
      const field = page.getByRole("textbox", { name: "Title" });
      expect(field.element()).toHaveProperty("offsetHeight", offsetHeight);
      await userEvent.keyboard("{Escape}");
      await expect.element(field).not.toBeInTheDocument();
    }
  },
);
