import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Rail } from "#components/shell/Rail";
import type { Threads } from "#hooks/useThreads";
import { DEFAULT_KEYBINDINGS } from "#lib/keybindings";
import { fields } from "#lib/recorder/payload";
import { agentPermissionRespond } from "#lib/tauri";
import { NO_FACTS, railOrder, type ThreadRow, threadsOf } from "#lib/thread/threads";
import { useNotices } from "#store/notices";
import { frameAtom } from "#store/places";
import { useThreadFacts } from "#store/thread-facts";
import type { Worker } from "#store/types";
import { commandPaletteOpenAtom, keybindingsAtom } from "#store/ui";
import { installIntersectionObserver } from "#test/intersection-observer";
import "#test/top-layer-shim";
import { loseServer, serverIsBack } from "#test/server-link";
import { NOW, THREADS, threadEvents, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
/** What the rows read of the log. */
const feed = { recording };
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => ({ state: feed }) }));
vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentPermissionRespond: vi.fn(async () => ({ applied: true })),
}));

const workers = new Map<string, Worker>(
  Object.values(THREADS)
    .filter(({ alive }) => alive)
    .map(({ id }) => [id, { id, state: "running", startedAt: "2026-12-24T12:00:00Z" }]),
);
const input: Parameters<typeof threadsOf>[0] = {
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
const onAsk = vi.fn();
const onAct = vi.fn();
const onNew = vi.fn();
const onHome = vi.fn();
const onClassic = vi.fn();
const heldRef = { current: false };
const onView = vi.fn();
const ways = { heldRef, onOpen, onAsk, onAct, onNew, onHome, onClassic, onView };
const view = (threads = ready, focused: string | null = null, numbered = false) => (
  <Provider store={store}>
    <Rail {...{ threads, focused, numbered, ...ways }} />
  </Provider>
);
const show = (...props: Parameters<typeof view>) => render(view(...props));
const rail = () => screen.getByRole("navigation", { name: "Threads" });
const rowsShown = () => [...rail().querySelectorAll<HTMLElement>("[data-thread]")];
const rowOf = (id: string) => {
  const row = rail().querySelector<HTMLElement>(`[data-thread="${id}"]`);
  if (row === null) throw new Error(`No row for ${id}`);
  return row;
};
/** The rows with `change` made to some of them, in the order they stood in. */
const changed = (changes: Readonly<Record<string, Partial<ThreadRow>>>): Threads => {
  const next = new Map(rows);
  for (const [id, change] of Object.entries(changes)) {
    const row = rows.get(id);
    if (row !== undefined) next.set(id, { ...row, ...change });
  }
  return { ...ready, rows: next, order: railOrder(next, [...ready.order.values()].flat()) };
};

const idle = { status: { kind: "idle" as const, since: NOW }, family: "idle" as const };
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

let store: ReturnType<typeof createStore>;
beforeEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  feed.recording = recording;
  heldRef.current = false;
  store = createStore();
  installIntersectionObserver({ intersecting: false });
  useThreadFacts.setState({ status: "ready", facts: new Map() });
  useNotices.getState().dismiss();
});

describe("Rail", () => {
  it("shows a section for each state that has a thread, most urgent first", () => {
    show();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Needs You",
      "Working",
      "Finished",
      "Quiet",
    ]);
    expect(rowsShown()).toHaveLength(24);
    expect(rowsShown()[0]).toHaveAccessibleName(/^Needs You/);
  });

  it("spells a title that hides characters, and lets it run its own way", () => {
    show(changed({ [THREADS.hebrew.id]: { title: "safe\u202Etxt.exe" } }));
    expect(rail()).not.toHaveTextContent("\u202E");
    expect(rail().querySelectorAll('.row-title[dir="auto"]')).toHaveLength(24);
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
      THREADS["search-index"].id,
      THREADS.columnar.id,
    ]);
    rerender(view(ready, THREADS.backfill.id));
    expect(rowOf(THREADS.backfill.id)).toHaveAttribute("aria-current", "page");
    expect(rowsShown()[0]).not.toHaveAttribute("aria-current");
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

  it("leads home, to the search and back to the classic view", async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(store.get(commandPaletteOpenAtom)).toBe(true);
    await user.click(screen.getByRole("button", { name: "Swarm" }));
    expect(onHome).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Classic View" }));
    expect(onClassic).toHaveBeenCalledOnce();
  });

  it("leads to a page from its foot, and says there which is open", async () => {
    const user = userEvent.setup();
    const { rerender } = show();
    const foot = screen.getByRole("button", { name: "Pages" });
    expect(foot).not.toHaveAttribute("aria-current");
    await user.click(foot);
    await user.click(screen.getByRole("menuitem", { name: "Tools" }));
    expect(onView).toHaveBeenCalledExactlyOnceWith("tools");
    rerender(
      <Provider store={store}>
        <Rail {...{ threads: ready, focused: null, numbered: false, view: "tools", ...ways }} />
      </Provider>,
    );
    expect(foot).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Swarm" })).not.toHaveAttribute("aria-current");
  });

  it("says that the log is being read, is empty, or could not be read, each in its own words", async () => {
    const empty = { ...ready, rows: new Map(), order: railOrder(new Map(), []) };
    const { rerender } = show({ ...empty, status: "loading" });
    const say = (threads: Threads) => rerender(view(threads));
    expect(rail()).toHaveTextContent("Reading The Log");
    say(empty);
    expect(rail()).toHaveTextContent("No Threads Yet");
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
    const shown = rowOf(id);
    expect(quiet).toContainElement(shown);
    expect(shown).toHaveAccessibleName(/Not Read$/);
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
    rerender(view({ ...listed, status: "loading" }));
    expect(rail()).toHaveTextContent("Reading The Log");
    expect(rowsShown()).toHaveLength(workers.size);
  });

  it("asks a thread's question under its row, but not that of the thread on screen", () => {
    const { rerender } = show();
    const asked = () => [...rail().querySelectorAll("[data-rail-ask]")];
    expect(asked().map((block) => block.getAttribute("data-rail-ask"))).toEqual([
      THREADS["search-index"].id,
      THREADS.backfill.id,
    ]);
    rerender(view(ready, THREADS.backfill.id));
    expect(asked()).toHaveLength(1);
    expect(within(rowOf(THREADS.backfill.id)).queryByRole("button")).toBeNull();
  });

  it("answers by the button of the question, so that a key passes the same gate", async () => {
    const user = userEvent.setup();
    const heard = vi.fn();
    show();
    for (const answer of ["allow", "deny"]) {
      rail()
        .querySelector(`[data-rail-ask="${THREADS.backfill.id}"] [data-answer="${answer}"]`)
        ?.addEventListener("click", (event) => heard(answer, event.isTrusted));
    }
    rowOf(THREADS.backfill.id).focus();
    await user.keyboard("a{Shift>}d{/Shift}d");
    fireEvent.keyDown(rowOf(THREADS.backfill.id), { key: "a", repeat: true });
    expect(heard.mock.calls.map(([answer]) => answer)).toEqual(["allow", "deny"]);
    // A thread that stands in the tile is asked there.
    cleanup();
    show(ready, THREADS.backfill.id);
    rowOf(THREADS.backfill.id).focus();
    await user.keyboard("a");
    expect(onAsk.mock.calls).toEqual([[THREADS.backfill.id]]);
  });

  it("answers nothing on a question that ended while the list stood still under the pointer", async () => {
    vi.useFakeTimers({ now: NOW });
    installIntersectionObserver({ intersecting: true });
    const { rerender } = show();
    const { id } = THREADS.backfill;
    const answer = (name: string) =>
      rail().querySelector<HTMLElement>(`[data-rail-ask="${id}"] [data-answer="${name}"]`);
    await wait(1500);
    expect(answer("deny")).toHaveAttribute("aria-disabled", "false");
    fireEvent.pointerMove(rail().querySelector(".rail-list") ?? rail());
    rerender(view(changed({ [id]: idle })));
    await wait(1000);
    for (const name of ["deny", "allow"]) {
      expect(answer(name)).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(answer(name) ?? rail(), { detail: 1 });
    }
    fireEvent.keyDown(rowOf(id), { key: "d" });
    expect(agentPermissionRespond).not.toHaveBeenCalled();
    expect(screen.getByText("This Request Is Over")).toBeVisible();
    await wait(500);
    expect(answer("deny")).toBeNull();
  });

  it("gives the focus of a row that leaves to the one below it, or to the thread's new row", async () => {
    vi.useFakeTimers({ now: NOW });
    heldRef.current = true;
    const { rerender } = show();
    const { id } = THREADS.hebrew;
    const below = rowsShown()[rowsShown().indexOf(rowOf(id)) + 1]?.getAttribute("data-thread");
    rowOf(id).focus();
    fireEvent.pointerMove(rail().querySelector(".rail-list") ?? rail());
    const old = rowOf(id);
    rerender(view(changed({ [id]: { ...idle, family: "working" } })));
    expect(old).toHaveFocus();
    await wait(1600);
    expect(old).not.toBeInTheDocument();
    expect(rowOf(id)).toHaveFocus();
    rerender(view());
    rerender(view(changed({ [id]: { facts: { ...NO_FACTS, settledAt: NOW } } })));
    expect(rowOf(below ?? "")).toHaveFocus();
  });

  it("clicks on nothing for an Enter that is still down", () => {
    show();
    const menu = within(rowOf(THREADS.hebrew.id).closest("li") ?? rail()).getByRole("button", {
      name: "Thread Menu",
    });
    expect(fireEvent.keyDown(menu, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(menu, { key: "Enter" })).toBe(true);
  });

  it("hands S, Z and P to the shell, and leaves a letter with a modifier alone", async () => {
    const user = userEvent.setup();
    show();
    rowOf(THREADS.hebrew.id).focus();
    await user.keyboard("szp{Control>}s{/Control}");
    expect(onAct.mock.calls.map(([{ id }, act]) => [id, act])).toEqual([
      [THREADS.hebrew.id, "settle"],
      [THREADS.hebrew.id, "snooze"],
      [THREADS.hebrew.id, "pin"],
    ]);
  });

  it("changes a title where it stands: Enter keeps it, Escape leaves it, and an unfinished word is not sent", async () => {
    const user = userEvent.setup();
    show();
    const { id } = THREADS.hebrew;
    const title = () => useThreadFacts.getState().facts.get(id)?.title ?? null;
    rowOf(id).focus();
    await user.keyboard("{F2}");
    const field = screen.getByRole("textbox", { name: "Title" });
    expect(field).toHaveFocus();
    await user.keyboard("Tide{Escape}");
    expect(title()).toBeNull();
    expect(rowOf(id)).toHaveFocus();
    await user.keyboard("{F2}Tide");
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", isComposing: true });
    expect(title()).toBeNull();
    await user.keyboard("s{Enter}");
    expect(title()).toBe("Tides");
    expect(onAct).not.toHaveBeenCalled();
    expect(rowOf(id)).toHaveFocus();
  });

  it("keeps the words of a title that is being changed when its thread would move", async () => {
    const user = userEvent.setup();
    const { rerender } = show();
    const { id } = THREADS.harmonics;
    rowOf(id).focus();
    await user.keyboard("{F2}Tide");
    rerender(view(changed({ [id]: { ...idle, family: "working" } })));
    const field = screen.getByRole("textbox", { name: "Title" });
    expect(field).toHaveValue("Tide");
    expect(field).toHaveFocus();
    await user.keyboard("s{Enter}");
    expect(useThreadFacts.getState().facts.get(id)?.title).toBe("Tides");
    expect(screen.getByRole("region", { name: "Working" })).toContainElement(rowOf(id));
  });

  it("leaves a key to the shortcut that a person gave it to", async () => {
    const user = userEvent.setup();
    store.set(keybindingsAtom, { ...store.get(keybindingsAtom), commandPalette: "f2" });
    show();
    rowOf(THREADS.hebrew.id).focus();
    await user.keyboard("{F2}");
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    store.set(keybindingsAtom, DEFAULT_KEYBINDINGS);
    await user.keyboard("{F2}");
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveFocus();
  });

  it("stands still while a menu is open and while the digits show, and follows after", async () => {
    const user = userEvent.setup();
    const moved = changed({ [THREADS.hebrew.id]: { ...idle, family: "working" } });
    const shown = () => rowsShown().map((row) => row.dataset["thread"]);
    const { rerender } = show();
    const before = shown();
    fireEvent.contextMenu(rowOf(THREADS.tides.id));
    await screen.findByRole("menu");
    rerender(view(moved));
    expect(shown()).toEqual(before);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(shown()).not.toEqual(before));
    rerender(view());
    expect(shown()).toEqual(before);
    rerender(view(ready, null, true));
    rerender(view(moved, null, true));
    expect(shown()).toEqual(before);
    rerender(view(moved));
    expect(shown()).not.toEqual(before);
  });

  it("lets a row go at once that a key put away, also under a pointer that just moved", () => {
    const { rerender } = show();
    const { id } = THREADS.hebrew;
    fireEvent.pointerMove(rail().querySelector(".rail-list") ?? rail());
    fireEvent.keyDown(rowOf(id), { key: "s" });
    rerender(view(changed({ [id]: { facts: { ...NO_FACTS, settledAt: NOW } } })));
    expect(rail().querySelector(`[data-thread="${id}"]`)).toBeNull();
  });

  it("numbers the first nine rows while Alt is held", () => {
    show(ready, null, true);
    const digits = rowsShown().map((row) => row.querySelector(".row-digit")?.textContent ?? "");
    expect(digits.slice(0, 10)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", ""]);
  });

  it("folds what was put away, and names a project only where there are several", async () => {
    const user = userEvent.setup();
    const facts = { ...NO_FACTS, settledAt: NOW };
    show(changed({ [THREADS.tabs.id]: { facts } }));
    const fold = screen.getByRole("button", { name: "Settled, 1" });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(rail().querySelector(`[data-thread="${THREADS.tabs.id}"]`)).toBeNull();
    await user.click(fold);
    expect(rowOf(THREADS.tabs.id)).toBeVisible();
    expect(rail().querySelector(".row-project")).not.toBeNull();
    cleanup();
    show(
      changed(Object.fromEntries([...rows.keys()].map((id) => [id, { repoRoot: "/dev/tern" }]))),
    );
    expect(rail().querySelector(".row-project")).toBeNull();
  });

  it("opens a thread's menu from its button and by the menu key, and closes it when the thread goes", async () => {
    const user = userEvent.setup();
    const { rerender } = show();
    const row = rowOf(THREADS.hebrew.id);
    fireEvent.contextMenu(row);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Settle" })).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(row).toHaveFocus();
    fireEvent.contextMenu(row);
    await screen.findByRole("menu");
    const left = new Map([...rows].filter(([id]) => id !== THREADS.hebrew.id));
    rerender(view({ ...ready, rows: left, order: railOrder(left, []) }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("groups by project and draws two lines as the frame says", () => {
    store.set(frameAtom, (was) => ({ ...was, dense: true, byProject: true }));
    show();
    expect(screen.queryByRole("region", { name: "Needs You" })).toBeNull();
    expect(rowsShown()).toHaveLength(24);
    expect(rail().querySelector("[data-dense]")).not.toBeNull();
  });

  it("says in the second line what a thread did last, its branch and its cost, each only where the log says it", () => {
    store.set(frameAtom, (was) => ({ ...was, dense: true, byProject: false }));
    show(changed({ [THREADS.tabs.id]: { branch: null } }));
    const note = (id: string) => [...(rowOf(id).querySelector(".row-note")?.children ?? [])];
    const [did, branch, cost] = note(THREADS.tides.id);
    expect(did).toHaveTextContent(/^Edit src\/tides/);
    // What each of them begins with tells none from another.
    expect(branch).toHaveTextContent(/^offline-ti/);
    expect(cost).toHaveTextContent(/^\$\d+\.\d\d$/);
    // Codex reports no price.
    expect(note(THREADS["search-index"].id)).toHaveLength(1);
    expect(rail()).not.toHaveTextContent("$0.00");
    // What it did last is what it asks for, and that stands under the row.
    expect(note(THREADS.backfill.id)[0]).toHaveTextContent(/^backfill-/);
  });

  it.each([
    [{ status: "ok", error: null }, "Answered"],
    [{ status: "error", error: "API Error: 500" }, "Turn Failed"],
    [{ status: "error", error: "You've hit your session limit · resets 3pm" }, "Limit Reached"],
    [{ status: "error", error: "Process Exited Without A Receipt (No Stderr Output)" }, "Cut Off"],
  ])("says in the second line what a turn that only spoke came to: %o", (end, words) => {
    store.set(frameAtom, (was) => ({ ...was, dense: true, byProject: false }));
    const { id } = THREADS.tides;
    const newest = threadEvents.at(-1);
    if (newest === undefined) throw new Error("No event");
    const of = { workerId: id, turnId: "only-spoke" };
    const said = { blockIndex: 0, content: { type: "text", text: "So Far" }, kind: "text" };
    feed.recording = threadRecording([
      { ...newest, seq: newest.seq + 1, type: "agent_block", payload: { ...of, ...said } },
      { ...newest, seq: newest.seq + 2, type: "agent_turn_settled", payload: { ...of, ...end } },
    ]);
    show();
    expect(rowOf(id).querySelector(".row-note")?.firstElementChild).toHaveTextContent(words);
  });

  it("says in the second line which line of a script runs something, and how many others there are", () => {
    store.set(frameAtom, (was) => ({ ...was, dense: true, byProject: false }));
    const { id } = THREADS.tides;
    const last = threadEvents.findLast(
      ({ type, payload }) => type === "agent_tool_call" && fields(payload).workerId === id,
    );
    if (last === undefined) throw new Error("No call");
    const script = { command: "set -euo pipefail\n\ncargo run\nrm -rf old" };
    const seq = (threadEvents.at(-1)?.seq ?? 0) + 1;
    const payload = { ...fields(last.payload), toolUseId: "script", name: "Bash", input: script };
    feed.recording = threadRecording([{ ...last, seq, payload }]);
    show();
    const did = rowOf(id).querySelector(".row-note")?.firstElementChild;
    const [command, drawn, heard] = [...(did?.children ?? [])];
    expect(command).toHaveTextContent(/^cargo run$/);
    expect(drawn).toHaveTextContent(/^\+3$/);
    expect(heard).toHaveTextContent(/^3 More Lines$/);
  });

  it("marks a thread that a person pinned, and no other", () => {
    show(changed({ [THREADS.tabs.id]: { facts: { ...NO_FACTS, pinned: true } } }));
    expect(within(rowOf(THREADS.tabs.id)).getByRole("img", { name: "Pinned" })).toBeVisible();
    expect(screen.getAllByRole("img", { name: "Pinned" })).toHaveLength(1);
  });

  it("opens the other sub-agents in place, and folds them again", async () => {
    const user = userEvent.setup();
    show();
    const under = within(rowOf(THREADS.columnar.id).closest("li") ?? rail());
    const more = under.getByRole("button", { name: "1 More" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    await user.click(more);
    expect(rowOf(THREADS.plans.id)).toBeVisible();
    const fewer = under.getByRole("button", { name: "Fewer" });
    expect(fewer).toHaveFocus();
    await user.click(fewer);
    expect(rowsShown()).toHaveLength(24);
  });

  it("says of a sub-agent in an open family that a person put it away, and lets its title go quiet", async () => {
    const user = userEvent.setup();
    const { rerender } = show();
    const under = () => within(rowOf(THREADS.columnar.id).closest("li") ?? rail());
    await user.click(under().getByRole("button", { name: "1 More" }));
    const { id } = THREADS.plans;
    const finished = { family: "finished" as const };
    rerender(view(changed({ [id]: finished })));
    expect(rowOf(id)).toHaveAttribute("data-tone", "bright");
    const settled = { ...finished, facts: { ...NO_FACTS, settledAt: NOW } };
    rerender(view(changed({ [id]: settled })));
    expect(rowOf(id)).toHaveAccessibleName(/Settled/);
    expect(rowOf(id)).not.toHaveAttribute("data-tone");
    rerender(view(changed({ [id]: finished })));
    expect(rowOf(id)).not.toHaveAccessibleName(/Settled/);
  });

  it("makes the row whose menu was opened the Tab stop, and says which keys open the search", async () => {
    const user = userEvent.setup();
    show();
    const { id } = THREADS.hebrew;
    const own = within(rowOf(id).closest("li") ?? rail());
    await user.click(own.getByRole("button", { name: "Thread Menu" }));
    expect(rowOf(id).tabIndex).toBe(0);
    expect(rowsShown().filter((row) => row.tabIndex === 0)).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Search" })).toHaveAttribute(
      "aria-keyshortcuts",
      "Control+K Meta+K",
    );
  });

  it("changes a title from the menu", async () => {
    const user = userEvent.setup();
    show();
    const { id } = THREADS["invoice-pdf"];
    fireEvent.contextMenu(rowOf(id));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const field = screen.getByRole("textbox", { name: "Title" });
    expect(field).toHaveFocus();
    // Left as it was, it changes nothing.
    await user.keyboard("{Enter}");
    expect(useThreadFacts.getState().facts.get(id)).toBeUndefined();
    expect(rowOf(id)).toHaveFocus();
  });

  it("says that messages wait only when every turn is in use and one waits", () => {
    const status = { kind: "queued" as const, since: NOW, count: 1 };
    const full = { limit: 3, running: 3, queued: 1 };
    const waiting = changed({ [THREADS.compactor.id]: { status, family: "queued" } });
    const { rerender } = show({ ...waiting, slots: { ...full, limit: 99 } });
    expect(rail()).not.toHaveTextContent("Turns In Use");
    rerender(view({ ...waiting, slots: full }));
    expect(rail()).toHaveTextContent("All 3 Turns In Use, 2 Wait For You");
    loseServer(NOW);
    expect(rail()).not.toHaveTextContent("Turns In Use");
  });

  it("claims of no thread that it works while the server is away, and moves none", () => {
    vi.useFakeTimers({ now: NOW });
    show();
    const work = screen.getByRole("region", { name: "Working" });
    const [first] = work.querySelectorAll<HTMLElement>("[data-thread]");
    const before = rowsShown().map(({ dataset: { thread } }) => thread);
    expect(within(work).getAllByRole("img", { name: "Working" }).length).toBeGreaterThan(0);
    loseServer(NOW - 60_000);
    const was = screen.getByRole("region", { name: "Was Working" });
    expect(was).toContainElement(first ?? null);
    expect(within(rail()).queryByRole("img", { name: /Working|Waiting/ })).toBeNull();
    expect(within(was).getAllByText(/^Since \d\d:\d\d$/).length).toBeGreaterThan(0);
    expect(rowsShown().map(({ dataset: { thread } }) => thread)).toEqual(before);
    // No clock runs on for what only the server knows.
    const ages = () => [...rail().querySelectorAll(".row-age")].map((age) => age.textContent);
    const [asks] = ages();
    expect(asks).toMatch(/^Since /);
    act(() => vi.advanceTimersByTime(120_000));
    expect(ages()[0]).toBe(asks);
    serverIsBack();
    expect(screen.getByRole("region", { name: "Working" })).toBeVisible();
  });

  it("does not say that what was put away is not saved when only the reply is missing", () => {
    useThreadFacts.setState({ status: "unknown" });
    show();
    expect(screen.getByRole("alert")).toHaveTextContent(
      /^No Answer Came. What You Named, Pinned Or Settled Last May Be Saved Already.$/,
    );
  });

  it("says when what was put away could not be read, and not that nothing was", () => {
    onTestFinished(() => useThreadFacts.setState({ status: "ready", keeps: true }));
    useThreadFacts.setState({ status: "failed" });
    show();
    const words = "Titles, Pins And What You Settled Could Not Be Read Or Saved.";
    expect(screen.getByRole("alert")).toHaveTextContent(
      `${words} What You Change Is Kept Here Until It Can Be Saved.`,
    );
    // The line about the server says why, and nothing is lost.
    loseServer(NOW);
    expect(screen.queryByRole("alert")).toBeNull();
    // Unless this window alone holds it.
    act(() => useThreadFacts.setState({ keeps: false }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      `${words} What You Change Lasts As Long As This Window.`,
    );
  });
});
