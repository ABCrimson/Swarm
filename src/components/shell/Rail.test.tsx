import "#test/top-layer-shim";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Rail } from "#components/shell/Rail";
import type { Threads } from "#hooks/useThreads";
import { railOrder, threadsOf } from "#lib/thread/threads";
import type { Worker } from "#store/types";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

const workers = new Map<string, Worker>(
  Object.values(THREADS)
    .filter(({ alive }) => alive)
    .map(({ id }) => [id, { id, state: "running", startedAt: "2026-12-24T12:00:00Z" }]),
);
const input: Parameters<typeof threadsOf>[0] = {
  recording: threadRecording(),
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
};
const rows = threadsOf(input);
const ready: Threads = {
  status: "ready",
  error: null,
  retry: vi.fn(),
  rows,
  order: railOrder(rows, []),
  now: NOW,
  slots: null,
};

const onOpen = vi.fn();
const onNew = vi.fn();
const onHome = vi.fn();
const onClassic = vi.fn();
const show = (threads = ready, focused: string | null = null) =>
  render(<Rail {...{ threads, focused, onOpen, onNew, onHome, onClassic }} />);
const rail = () => screen.getByRole("navigation", { name: "Threads" });
const rowsShown = () =>
  within(rail())
    .getAllByRole("listitem")
    .map((item) => within(item).getByRole("button"));

describe("Rail", () => {
  it("shows a section for each state that has a thread, most urgent first", () => {
    show();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Needs You",
      "Working",
      "Finished",
      "Quiet",
    ]);
    expect(rowsShown()).toHaveLength(25);
    expect(rowsShown()[0]).toHaveAccessibleName(/^Needs You/);
  });

  it("spells a title that hides characters, and lets it run its own way", () => {
    const [id = "", row] = [...rows][0] ?? [];
    if (row === undefined) throw new Error("No rows");
    const sly = new Map(rows).set(id, { ...row, title: "safe\u202Etxt.exe" });
    show({ ...ready, rows: sly });
    expect(rail()).not.toHaveTextContent("\u202E");
    expect(rail().querySelectorAll('[dir="auto"]')).toHaveLength(25);
  });

  it("opens a row with a click and with Enter, and marks the open one", async () => {
    const user = userEvent.setup();
    const { rerender } = show();
    const [first, second] = rowsShown();
    if (first === undefined || second === undefined) throw new Error("No rows");
    await user.click(first);
    second.focus();
    await user.keyboard("{Enter}");
    expect(onOpen.mock.calls.map(([id]) => id)).toEqual([
      THREADS.backfill.id,
      THREADS["search-index"].id,
    ]);
    rerender(
      <Rail
        {...{ threads: ready, focused: THREADS.backfill.id, onOpen, onNew, onHome, onClassic }}
      />,
    );
    expect(rowsShown()[0]).toHaveAttribute("aria-current", "page");
    expect(rowsShown()[1]).not.toHaveAttribute("aria-current");
  });

  it("is one Tab stop, and the arrow keys, Home and End move in it", async () => {
    const user = userEvent.setup();
    show(ready, THREADS.tides.id);
    const all = rowsShown();
    expect(all.filter((row) => row.tabIndex === 0)).toHaveLength(1);
    all.find((row) => row.tabIndex === 0)?.focus();
    expect(document.activeElement).toHaveAttribute("aria-current", "page");
    await user.keyboard("{Home}{ArrowUp}");
    expect(all[0]).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(all[1]).toHaveFocus();
    await user.keyboard("{End}{ArrowDown}");
    expect(all.at(-1)).toHaveFocus();
    expect(all.at(-1)?.tabIndex).toBe(0);
  });

  it("leads home and back to the classic view", async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: "Swarm" }));
    expect(onHome).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Classic View" }));
    expect(onClassic).toHaveBeenCalledOnce();
  });

  it("says that the log is being read, is empty, or could not be read, each in its own words", async () => {
    const empty = { ...ready, rows: new Map(), order: railOrder(new Map(), []) };
    const { rerender } = show({ ...empty, status: "loading" });
    const say = (threads: Threads) =>
      rerender(<Rail {...{ threads, focused: null, onOpen, onNew, onHome, onClassic }} />);
    expect(rail()).toHaveTextContent("Reading The Log");
    say(empty);
    expect(rail()).toHaveTextContent("No Threads Yet");
    expect(screen.getAllByRole("button", { name: /Classic View/ })).toHaveLength(1);
    say({ ...empty, status: "failed", error: "disk" });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The Log Could Not Be Read. Your Threads Are Not Affected.",
    );
    expect(rail()).not.toHaveTextContent("No Threads Yet");
    await userEvent.setup().click(screen.getByRole("button", { name: "Read It Again" }));
    expect(ready.retry).toHaveBeenCalledOnce();
  });

  it("marks a parent by the child that asks, also when a part of the log after the parent is missing", () => {
    const { id } = THREADS.columnar;
    const row = rows.get(id);
    if (row === undefined) throw new Error("No parent");
    const cut = new Map(rows).set(id, { ...row, unheard: true });
    show({ ...ready, rows: cut, order: railOrder(cut, []) });
    const asking = screen.getByRole("region", { name: "Needs You" });
    const parent = within(asking).getByRole("button", { name: /Not Read$/ });
    // It asks nothing itself.
    const mark = within(parent).getByRole("img", { name: "A Thread It Started: Needs You" });
    expect(mark).toHaveAttribute("data-child");
    expect(within(asking).getAllByRole("img", { name: "Needs You" })[0]).not.toHaveAttribute(
      "data-child",
    );
  });

  it("does not say what a thread does when a part of the log after it could not be read", () => {
    const [id, row] = [...rows].find(([, { status }]) => status.kind === "working") ?? [];
    if (id === undefined || row === undefined) throw new Error("Nobody works");
    const cut = new Map(rows).set(id, { ...row, unheard: true });
    show({ ...ready, rows: cut, order: railOrder(cut, []) });
    const quiet = screen.getByRole("region", { name: "Quiet" });
    const shown = within(quiet).getByRole("button", { name: /Not Read$/ });
    expect(shown).toHaveAttribute("data-thread", id);
    expect(within(shown).queryByRole("img")).toBeNull();
  });

  it("says so above the threads the daemon still lists, and calls none of them new", async () => {
    const known = threadsOf({ ...input, recording: null });
    const listed = { ...ready, rows: known, order: railOrder(known, []) };
    const { rerender } = show({ ...listed, status: "failed", error: "disk" });
    expect(screen.getByRole("alert")).toBeVisible();
    expect(rowsShown()).toHaveLength(workers.size);
    for (const row of rowsShown()) expect(row).toHaveAccessibleName(/Not Read Yet$/);
    await userEvent.setup().click(screen.getByRole("button", { name: "Read It Again" }));
    expect(rowsShown()[0]).toHaveFocus();
    rerender(
      <Rail
        {...{
          threads: { ...listed, status: "loading" },
          focused: null,
          onOpen,
          onNew,
          onHome,
          onClassic,
        }}
      />,
    );
    expect(rail()).toHaveTextContent("Reading The Log");
    expect(rowsShown()).toHaveLength(workers.size);
  });
});
