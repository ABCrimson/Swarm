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
import { agentPermissionRespond } from "#lib/tauri";
import { NO_FACTS, railOrder, type ThreadRow, threadsOf } from "#lib/thread/threads";
import { useAnswers } from "#store/answers";
import { frameAtom } from "#store/places";
import type { Worker } from "#store/types";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

// What only an engine shows of the list: where a press goes, what closes a menu,
// what stands over what, and where the focus is when a row leaves.

const recording = threadRecording();
let log = recording;
vi.mock("#hooks/useRecorderFeed", () => ({
  useRecorderFeed: () => ({ state: { recording: log } }),
}));
vi.mock(import("#lib/tauri"), { spy: true });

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
  begun: new Map(),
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
const answers = () =>
  vi.mocked(agentPermissionRespond).mock.calls.map(([worker, , decision]) => [worker, decision]);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The first thread that asks; `ask` gives it, or one of the same kind, a command that the block shows whole. */
const asker = [...all.values()].find(({ status }) => status.kind === "needs_you");
function ask(id: string, more: Partial<ThreadRow> = {}): ThreadRow {
  if (asker?.status.kind !== "needs_you") throw new Error("Nobody asks");
  const { request } = asker.status;
  const seq = 900_000 + log.requests.size;
  const one = {
    ...request,
    seq,
    worker: id,
    tool: "Bash",
    reason: null,
    expires: null,
    input: { command: "pnpm test" },
  };
  log = { ...log, requests: new Map(log.requests).set(seq, one) };
  const status = { ...asker.status, request: one };
  return { ...asker, id, title: id, status, family: "needs_you", children: [], ...more };
}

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
  log = recording;
  vi.mocked(agentPermissionRespond).mockReset().mockResolvedValue({ applied: true });
  useAnswers.setState({ answers: new Map(), reasons: new Map() });
  localStorage.clear();
  await page.viewport(1000, 900);
  document.documentElement.setAttribute("data-theme", "dark");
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
  document.documentElement.removeAttribute("data-theme");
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
  "says that a sub-agent was put away beside its title, in the ink of what is put away, %i px wide",
  async (width) => {
    await page.viewport(width, 844);
    const parent = rowOf(THREADS.columnar.id).closest("li");
    parent?.querySelector<HTMLElement>(".rail-more")?.click();
    const { id } = THREADS.plans;
    await expect.poll(() => host.querySelector(`[data-thread="${id}"]`)).not.toBeNull();
    // It failed before that: also the mark, which else has its own colour, goes quiet.
    const failed = [...all.values()].find(({ status }) => status.kind === "failed");
    if (failed === undefined) throw new Error("None failed");
    const { status, family } = failed;
    change(id, { status, family, facts: { ...NO_FACTS, settledAt: NOW } });
    const word = () => rowOf(id).querySelector<HTMLElement>(".row-away");
    await expect.poll(() => word()?.textContent).toBe("Settled");
    // It stays where the button takes the place of the age.
    rowOf(id).focus();
    const [row, said] = [rowOf(id), word()];
    if (said === null) throw new Error("Nothing says it");
    expect(said.checkVisibility({ opacityProperty: true })).toBe(true);
    expect(said.scrollWidth).toBeLessThanOrEqual(said.offsetWidth);
    expect(row.scrollWidth).toBeLessThanOrEqual(row.offsetWidth);
    const quiet = getComputedStyle(host.querySelector(".rail-more") ?? host).color;
    const mark = row.querySelector('.mark[data-kind="failed"] path');
    if (mark === null) throw new Error("It has no mark");
    expect([row, said, mark].map((part) => getComputedStyle(part).color)).toEqual([
      quiet,
      quiet,
      quiet,
    ]);
  },
);

it.each([1000, 390])(
  "fits a second line into a row of the same height, %i px wide",
  async (width) => {
    await page.viewport(width, 844);
    store.set(frameAtom, (was) => ({ ...was, dense: true, byProject: false }));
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
      store.set(frameAtom, (was) => ({ ...was, dense, byProject: false }));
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

const working = {
  status: { kind: "working", since: NOW, sinceKnown: true, turn: null, call: null },
  family: "working",
} as const;
/** Four that ask under one parent: one that stops to ask folds away, because three stand there. */
async function showFour(): Promise<readonly string[]> {
  const ids = ["one", "two", "three", "four"];
  const parent = all.get(tides.id);
  if (parent === undefined) throw new Error("No parent");
  const rows = ids.map((id) => ask(id, { parent: tides.id }));
  flushSync(() =>
    setRows(
      new Map([
        [tides.id, { ...parent, children: ids, family: "needs_you" }],
        ...rows.map((row) => [row.id, row] as const),
      ]),
    ),
  );
  for (const allow of page.getByRole("button", { name: "Allow Once" }).elements()) {
    await expect.element(allow).toHaveAttribute("aria-disabled", "false");
  }
  return order()
    .filter((id) => id !== tides.id)
    .map((id) => id ?? "");
}

it("answers one question for two presses, although the focus goes on to the next by itself", async () => {
  const [, , above = "", last = ""] = await showFour();
  vi.mocked(agentPermissionRespond).mockImplementation(async (worker) => {
    change(worker, working);
    return { applied: true };
  });
  rowOf(last).focus();
  await userEvent.keyboard("a");
  // What stands above it does not move when it goes, and so stays live.
  await expect.poll(() => document.activeElement).toBe(rowOf(above));
  await userEvent.keyboard("a");
  // Each press that comes too early begins the wait again.
  await pause(350);
  await userEvent.keyboard("d");
  await pause(350);
  await userEvent.keyboard("a");
  expect(answers()).toEqual([[last, "allow"]]);
  await pause(600);
  await userEvent.keyboard("a");
  expect(answers()).toEqual([
    [last, "allow"],
    [above, "allow"],
  ]);
});

it("answers nothing for a press that was meant for a question which ended just before it", async () => {
  const [, second = "", above = "", last = ""] = await showFour();
  rowOf(last).focus();
  flushSync(() => change(last, working));
  expect(document.activeElement).toBe(rowOf(above));
  await userEvent.keyboard("d");
  expect(answers()).toEqual([]);
  // Whoever goes to a row by a key is there on purpose.
  await userEvent.keyboard("{ArrowUp}d");
  expect(answers()).toEqual([[second, "deny"]]);
});

it("denies no question that is out of sight, and brings it into sight instead", async () => {
  flushSync(() => setRows(new Map([ask("one"), ...all.values()].map((row) => [row.id, row]))));
  const list = host.querySelector<HTMLElement>(".rail-list");
  const block = host.querySelector('[data-rail-ask="one"]');
  if (list === null || block === null) throw new Error("No question");
  await expect
    .poll(() => block.querySelector('[data-answer="deny"]')?.getAttribute("aria-disabled"))
    .toBe("false");
  const { bottom } = rowOf("one").getBoundingClientRect();
  list.style.cssText = `flex: none; block-size: ${bottom - list.getBoundingClientRect().top + 24}px`;
  rowOf("one").focus({ preventScroll: true });
  await pause(700);
  await userEvent.keyboard("d");
  expect(answers()).toEqual([]);
  const [seen, around] = [block.getBoundingClientRect(), list.getBoundingClientRect()];
  expect(seen.bottom).toBeLessThanOrEqual(around.bottom);
  await pause(700);
  await userEvent.keyboard("d");
  expect(answers()).toEqual([["one", "deny"]]);
});

it("keeps every row in its place while a menu lies over the questions above it", async () => {
  const others = [...all.values()].filter(({ family }) => family !== "needs_you");
  const asks = ["one", "two", "three", "four"].map((id) => ask(id));
  flushSync(() => setRows(new Map([...asks, ...others].map((row) => [row.id, row]))));
  const moved: string[] = [];
  // How much of which question lies under it depends on the row that the menu hangs on.
  for (const id of order().slice(2, 5)) {
    const row = rowOf(id ?? "");
    await page.viewport(1000, 900);
    // The menu has no room under the row, and opens over what stands above it.
    await page.viewport(1000, Math.ceil(row.getBoundingClientRect().bottom) + 60);
    await pause(1100);
    menuOf(id ?? "").click();
    await expect.poll(menus).toBe(1);
    const places = new Set<string>();
    for (let frame = 0; frame < 40; frame++) {
      await new Promise(requestAnimationFrame);
      const menu = document.querySelector(":popover-open")?.getBoundingClientRect();
      const at = row.getBoundingClientRect().top;
      if (frame === 0) expect(menu?.bottom).toBeLessThanOrEqual(at + 40);
      places.add(`${menu?.top} ${at}`);
    }
    if (places.size > 1) moved.push(`${id}: ${[...places].join(", ")}`);
    await userEvent.keyboard("{Escape}");
    await expect.poll(menus).toBe(0);
  }
  expect(moved).toEqual([]);
});
