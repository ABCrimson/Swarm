import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { loadPanel } from "#components/panel/PanelPart";
import { ThreadShell } from "#components/shell/ThreadShell";
import type { CausalityWalkResult } from "#lib/causality-walk";
import type { FeedState } from "#lib/recorder/feed";
import { fields } from "#lib/recorder/payload";
import { foldLog } from "#lib/recorder/recording";
import { marksOf } from "#lib/thread/spine";
import { NO_FACTS } from "#lib/thread/threads";
import { turnsOf } from "#lib/thread/turns";
import { useAnswers } from "#store/answers";
import { keepLeavers, noteName } from "#store/beginnings";
import { useNotices } from "#store/notices";
import { frameAtom, readingPlacesAtom, tilesAtom } from "#store/places";
import { selectedEventAtom } from "#store/selection";
import { useThreadFacts } from "#store/thread-facts";
import { shellCommandsAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";
import { installIntersectionObserver } from "#test/intersection-observer";
import { NOW, THREADS, threadEvents, threadRecording } from "#test/threads-fixture";
import "#test/top-layer-shim";

const recording = threadRecording();
const feed = vi.hoisted(() => ({ state: null as FeedState | null }));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
// What it reads and sends has suites of its own.
vi.mock("#lib/thread/start", () => ({ startThreads: vi.fn() }));

const walked = vi.hoisted(() => ({ result: null as CausalityWalkResult | null }));
vi.mock("#hooks/useCauses", () => ({ useCauses: () => walked.result }));

const { backfill, harmonics, loader, tides } = THREADS;
const limiter = THREADS["rate-limiter"];
let store: ReturnType<typeof createStore>;
const tree = () => (
  <Provider store={store}>
    <ThreadShell />
  </Provider>
);
const show = () => render(tree());
const open = (id: string) =>
  act(() => store.set(tilesAtom, { open: [{ kind: "thread", id }], focus: 0, sizes: [1] }));
const panel = () => screen.queryByRole("complementary", { name: "Panel" });
const rowOf = (id: string) => {
  const row = document.querySelector<HTMLElement>(`.rail [data-thread="${id}"]`);
  if (row === null) throw new Error(`No row for ${id}`);
  return row;
};
const narrow = (is: boolean) =>
  vi.spyOn(window, "matchMedia").mockImplementation(
    (media) =>
      ({
        matches: is && media.includes("width < 760px"),
        media,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );

// It is a chunk of its own, which is read while the page is idle.
beforeAll(loadPanel);
beforeEach(() => {
  localStorage.clear();
  walked.result = null;
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  installIntersectionObserver({ intersecting: false });
  feed.state = {
    status: "ready",
    error: null,
    recording,
    earlier: null,
    loadingEarlier: false,
    earlierError: null,
  };
  store = createStore();
  useAnswers.setState({ answers: new Map() });
  useThreadFacts.setState({ status: "ready", facts: new Map() });
  const running = [backfill, harmonics, loader, tides].map(({ id }) => ({
    id,
    state: "running" as const,
    startedAt: "2026-12-24T12:00:00Z",
  }));
  useWorkerStore.setState({ listed: true, workers: new Map(running.map((one) => [one.id, one])) });
});

describe("the panel in the frame", () => {
  it("opens and closes with Ctrl+., and does nothing where no thread is open", async () => {
    const user = userEvent.setup();
    show();
    await user.keyboard("{Control>}.{/Control}");
    expect(store.get(frameAtom).panel.open).toBe(false);
    open(tides.id);
    await user.keyboard("{Control>}.{/Control}");
    expect(panel()).not.toBeNull();
    await user.keyboard("{Control>}.{/Control}");
    expect(panel()).toBeNull();
  });

  it("closes with Escape, but not for one who writes a message", async () => {
    const user = userEvent.setup();
    show();
    open(tides.id);
    await user.keyboard("{Control>}.{/Control}");
    screen.getByRole("textbox").focus();
    await user.keyboard("{Escape}");
    expect(panel()).not.toBeNull();
    screen.getByRole("log").focus();
    await user.keyboard("{Escape}");
    expect(panel()).toBeNull();
  });

  it("goes round the parts that are there with F6, and back with Shift", async () => {
    const user = userEvent.setup();
    show();
    open(tides.id);
    const at = () => {
      const now = document.activeElement;
      return ["panel", "rail", "tile"].find((part) => now?.closest(`.${part}`) != null);
    };
    rowOf(tides.id).focus();
    await user.keyboard("{F6}");
    expect(at()).toBe("tile");
    await user.keyboard("{F6}");
    expect(at()).toBe("rail");
    await user.keyboard("{Control>}.{/Control}{Shift>}{F6}{/Shift}");
    expect(at()).toBe("panel");
    await user.keyboard("{Shift>}{F6}{/Shift}");
    expect(at()).toBe("tile");
  });

  it("asks why a thread is as it is with W on its row, and answers no question by it", async () => {
    show();
    rowOf(backfill.id).focus();
    await userEvent.setup().keyboard("w");
    expect(store.get(selectedEventAtom)?.thread).toBe(backfill.id);
    expect(panel()).not.toBeNull();
    expect(within(panel() ?? document.body).getByRole("tab", { selected: true })).toHaveTextContent(
      "Why",
    );
    expect(useAnswers.getState().answers.size).toBe(0);
    expect(screen.getByRole("region", { name: "Waiting For Your Answer" })).toBeVisible();
  });

  it("has one row and one mark for what the state of a thread rests on", async () => {
    const user = userEvent.setup();
    show();
    // One that works while a message waits, one that finished, and one whose process ended.
    for (const { id } of [tides, harmonics, loader]) {
      rowOf(id).focus();
      await user.keyboard("w");
      const picked = document.querySelectorAll<HTMLElement>("[data-picked]");
      expect(picked).toHaveLength(1);
      const { seq } = picked[0]?.dataset ?? {};
      const place = Number(screen.getByRole("slider").getAttribute("aria-valuenow"));
      expect(seq).toBe(`${marksOf(turnsOf(recording, id, null))[place - 1]?.seq}`);
    }
    rowOf(tides.id).focus();
    await user.keyboard("w");
    const why = within(panel() ?? document.body);
    expect(why.getAllByRole("button", { name: /^Request/ })).toHaveLength(1);
  });

  it("tells who stopped a thread, where its last turn ended, and never of its bookkeeping", async () => {
    const user = userEvent.setup();
    // One that another thread stopped in its turn, and one whose process ended and that was seen since.
    const seen = { ...NO_FACTS, seenSeq: recording.log.seqAt(NOW), seenAt: NOW };
    useThreadFacts.setState({ facts: new Map([[loader.id, seen]]) });
    show();
    for (const [{ id }, words] of [
      [limiter, /Night Desk, Request.*Killed By Night Desk.*Turn End/],
      [loader, /Request.*Turn End.*The Agent's Process Ended/],
    ] as const) {
      open(id);
      rowOf(id).focus();
      await user.keyboard("w");
      const why = panel();
      expect(why).toHaveTextContent(words);
      expect(why).not.toHaveTextContent(/Cause Not Recorded\.|Recorded agent_session/);
      const { seq } = document.querySelector<HTMLElement>("[data-picked]")?.dataset ?? {};
      expect(Number(seq)).toBe(recording.lanes.get(id)?.turns.at(-1)?.endSeq);
      const slider = screen.getByRole("slider");
      expect(slider).toHaveAttribute("aria-valuenow", slider.getAttribute("aria-valuemax"));
    }
  });

  it("keeps the record, the panel, the selection and New Since of a thread whose server was started again without it", () => {
    onTestFinished(keepLeavers());
    const { id } = harmonics;
    const turns = turnsOf(recording, id, null);
    const step = turns.flatMap(({ items }) => items).find(({ kind }) => kind === "step");
    if (step === undefined) throw new Error("It did nothing");
    const seen = { ...NO_FACTS, seenSeq: step.seq, seenAt: step.at };
    useThreadFacts.setState({ facts: new Map([[id, seen]]) });
    const { container, rerender } = show();
    open(id);
    act(() => {
      store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "why" } }));
      store.set(selectedEventAtom, { thread: id, seq: step.seq });
    });
    const read = () => ({
      tile: container.querySelector("[data-tile]"),
      picked: container.querySelector("[data-picked]")?.getAttribute("data-seq"),
      since: container.querySelector(".new-since")?.textContent,
      marks: screen.getByRole("slider").getAttribute("aria-valuemax"),
      at: screen.getByRole("slider").getAttribute("aria-valuenow"),
      why: within(panel() ?? document.body).getByRole("button", { current: true }).textContent,
    });
    const before = read();
    expect(before.picked).toBe(`${step.seq}`);
    expect(before.since).toMatch(/^New Since/);
    // The log is read anew, and what of it is loaded then begins after the thread.
    const known = feed.state;
    if (known === null) throw new Error("No log");
    const later = foldLog(
      threadEvents.filter(({ payload }) => fields(payload).workerId !== id),
      NOW,
    );
    for (const next of [
      { ...known, status: "loading" as const, recording: null },
      { ...known, recording: { ...later, earlier: true }, earlier: { seq: 1, at: 1 } },
    ]) {
      feed.state = next;
      act(() => useWorkerStore.getState().removeWorker(id));
      rerender(tree());
      expect(read()).toEqual(before);
    }
    act(() => store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "family" } })));
    expect(panel()).toHaveTextContent(/Family Not Known/);
    // It has ended, and the list says so without a time that nobody knows.
    expect(rowOf(id).closest("li")?.querySelector(".row-age")).toBeEmptyDOMElement();
  });

  it("asks a thread why that began before the loaded log, and calls it by its name once that is read", async () => {
    const user = userEvent.setup();
    const old = "00000000-0000-4000-8000-0000000000aa";
    const end = recording.log.seqAt(NOW) + 1;
    const killed = {
      seq: end,
      ts: NOW,
      type: "worker_killed",
      payload: { workerId: old, state: "completed" },
    };
    const known = feed.state;
    if (known === null) throw new Error("No log");
    const part = { ...threadRecording([killed]), earlier: true };
    feed.state = { ...known, recording: part, earlier: { seq: 1, at: 1 } };
    show();
    open(old);
    rowOf(old).focus();
    await user.keyboard("w");
    expect(store.get(selectedEventAtom)).toEqual({ thread: old, seq: end });
    const tile = document.querySelector("[data-tile]");
    const why = panel();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Older Thread");
    act(() => noteName(old, "Name The Buoys"));
    expect(document.querySelector("[data-tile]")).toBe(tile);
    expect(panel()).toBe(why);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Name The Buoys");
    expect(rowOf(old)).toHaveTextContent("Name The Buoys");
    expect(store.get(selectedEventAtom)).toEqual({ thread: old, seq: end });
    const head = document.querySelector<HTMLElement>(".tile-head") ?? document.body;
    await user.click(within(head).getByRole("button", { name: "Thread Menu" }));
    await user.click(screen.getByRole("menuitem", { name: "Thread Details" }));
    expect(screen.getByRole("dialog", { name: "Name The Buoys" })).toBeVisible();
  });

  it("finds the event again from which Why led to another thread", async () => {
    const user = userEvent.setup();
    const spawn = recording.lanes.get(backfill.id)?.spawn;
    if (spawn == null) throw new Error("Nobody started it");
    show();
    open(backfill.id);
    act(() => {
      store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "why" } }));
      store.set(selectedEventAtom, { thread: backfill.id, seq: spawn });
    });
    const [cause] = within(panel() ?? document.body).getAllByRole("button", { name: /, Step/ });
    if (cause === undefined) throw new Error("No cause is another thread's");
    await user.click(cause);
    expect(store.get(tilesAtom).open).not.toEqual([{ kind: "thread", id: backfill.id }]);
    expect(store.get(selectedEventAtom)?.thread).not.toBe(backfill.id);
    await user.click(rowOf(backfill.id));
    expect(store.get(selectedEventAtom)).toEqual({ thread: backfill.id, seq: spawn });
  });

  it("asks a thread by W for its state, wherever Why led away from it and its reader left it", async () => {
    const user = userEvent.setup();
    const spawn = recording.lanes.get(backfill.id)?.spawn;
    if (spawn == null) throw new Error("Nobody started it");
    show();
    open(backfill.id);
    act(() => {
      store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "why" } }));
      store.set(selectedEventAtom, { thread: backfill.id, seq: spawn });
    });
    const [cause] = within(panel() ?? document.body).getAllByRole("button", { name: /, Step/ });
    if (cause === undefined) throw new Error("No cause is another thread's");
    await user.click(cause);
    const places = store.get(readingPlacesAtom);
    places.set(backfill.id, { turn: "left", top: 0 });
    const found = vi.spyOn(places, "get");
    rowOf(backfill.id).focus();
    await user.keyboard("w");
    const picked = store.get(selectedEventAtom);
    expect(picked?.thread).toBe(backfill.id);
    expect(picked?.seq).toBeGreaterThan(spawn);
    // The transcript looks for where it was left, and finds nothing.
    expect(found).toHaveBeenCalledWith(backfill.id);
    expect(found).not.toHaveReturnedWith({ turn: "left", top: 0 });
  });

  it("closes without taking the focus from the list", async () => {
    const user = userEvent.setup();
    show();
    open(tides.id);
    await user.keyboard("{Control>}.{/Control}");
    rowOf(tides.id).focus();
    await user.keyboard("{Control>}.{/Control}");
    expect(panel()).toBeNull();
    expect(rowOf(tides.id)).toHaveFocus();
  });

  it("stays open on a phone when a key leads to the thread that is open already", () => {
    narrow(true);
    show();
    const [first] = document.querySelectorAll<HTMLElement>("[data-thread]");
    const id = first?.getAttribute("data-thread");
    if (id == null) throw new Error("No thread");
    open(id);
    act(() => store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "family" } })));
    fireEvent.keyDown(document.body, { key: "1", code: "Digit1", altKey: true });
    expect(store.get(tilesAtom).open).toEqual([{ kind: "thread", id }]);
    expect(panel()).not.toBeNull();
    fireEvent.keyDown(document.body, { key: "2", code: "Digit2", altKey: true });
    expect(store.get(tilesAtom).open).not.toEqual([{ kind: "thread", id }]);
    expect(panel()).toBeNull();
  });

  it("goes with its tab from thread to thread, and on a phone stays behind", () => {
    narrow(false);
    show();
    open(tides.id);
    act(() => store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "family" } })));
    fireEvent.click(rowOf(backfill.id));
    expect(store.get(frameAtom).panel).toEqual({ open: true, tab: "family" });
    narrow(true);
    fireEvent.click(rowOf(tides.id));
    expect(store.get(frameAtom).panel).toEqual({ open: false, tab: "family" });
  });

  it("takes Escape for nothing where no thread is open, and keeps what the next one opens with", async () => {
    const user = userEvent.setup();
    show();
    act(() => store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "family" } })));
    const key = { key: "Escape", code: "Escape" };
    expect(fireEvent.keyDown(rowOf(tides.id), key)).toBe(true);
    await user.keyboard("{F6}");
    expect(store.get(frameAtom).panel).toEqual({ open: true, tab: "family" });
    open(tides.id);
    expect(panel()).not.toBeNull();
    screen.getByRole("log").focus();
    expect(fireEvent.keyDown(screen.getByRole("log"), key)).toBe(false);
    expect(panel()).toBeNull();
    // Nothing is left to close: the key is the browser's again.
    expect(fireEvent.keyDown(screen.getByRole("log"), key)).toBe(true);
  });

  it("gives the focus back to what had it, when a key closes the panel that has it", async () => {
    const user = userEvent.setup();
    show();
    open(tides.id);
    await user.keyboard("{Control>}.{/Control}");
    for (const from of [screen.getByRole("textbox", { name: "Message" }), rowOf(tides.id)]) {
      from.focus();
      act(() =>
        within(panel() ?? document.body)
          .getByRole("tab", { selected: true })
          .focus(),
      );
      await user.keyboard("{ArrowDown}{Escape}");
      expect(panel()).toBeNull();
      expect(from).toHaveFocus();
      await user.keyboard("{Control>}.{/Control}");
      // Beside the thread it takes no focus when it opens.
      expect(from).toHaveFocus();
    }
  });

  it("asks a thread that is open already why, also when its Why is open", async () => {
    const user = userEvent.setup();
    show();
    open(tides.id);
    act(() => {
      store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "family" } }));
      store.set(selectedEventAtom, { thread: tides.id, seq: 1 });
    });
    rowOf(tides.id).focus();
    await user.keyboard("w");
    expect(store.get(frameAtom).panel).toEqual({ open: true, tab: "why" });
    expect(store.get(selectedEventAtom)?.seq).toBeGreaterThan(1);
  });

  it("opens a thread on a phone with its Why over it, which has the focus", async () => {
    const user = userEvent.setup();
    narrow(true);
    show();
    rowOf(harmonics.id).focus();
    await user.keyboard("w");
    expect(within(panel() ?? document.body).getByRole("tab", { selected: true })).toHaveFocus();
    expect(store.get(tilesAtom).open).toEqual([{ kind: "thread", id: harmonics.id }]);
  });

  it("leaves the focus with the question of the thread that W opens on a phone", async () => {
    const user = userEvent.setup();
    narrow(true);
    show();
    rowOf(backfill.id).focus();
    await user.keyboard("w");
    expect(panel()).not.toBeNull();
    expect(document.activeElement?.closest("[data-ask]")).not.toBeNull();
    // Both are on screen, and nothing else is.
    await user.keyboard("{F6}");
    expect(document.activeElement?.closest(".panel")).not.toBeNull();
    await user.keyboard("{F6}");
    expect(document.activeElement?.closest("[data-ask]")).not.toBeNull();
  });

  it("has no other part to go to with F6 where one is all there is", () => {
    narrow(true);
    show();
    expect(fireEvent.keyDown(rowOf(tides.id), { key: "F6", code: "F6" })).toBe(true);
    open(tides.id);
    act(() => store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "why" } })));
    const at = document.activeElement;
    expect(fireEvent.keyDown(document.body, { key: "F6", code: "F6" })).toBe(true);
    expect(document.activeElement).toBe(at);
  });

  it("leads to the first part from outside of all, and with Shift to the last", async () => {
    const user = userEvent.setup();
    show();
    open(tides.id);
    act(() => store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "why" } })));
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await user.keyboard("{Shift>}{F6}{/Shift}");
    expect(document.activeElement?.closest(".panel")).not.toBeNull();
    await user.keyboard("{F6}");
    expect(document.activeElement?.closest(".rail")).not.toBeNull();
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await user.keyboard("{F6}");
    expect(document.activeElement?.closest(".rail")).not.toBeNull();
  });

  it("goes to a thread of the family, and shows the family there", async () => {
    const user = userEvent.setup();
    show();
    open(backfill.id);
    act(() => store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "family" } })));
    const family = within(panel() ?? document.body);
    const kin = family.getAllByRole("button").filter((one) => one.matches(".kin"));
    const other = kin.find((one) => !one.hasAttribute("aria-current"));
    if (other === undefined) throw new Error("It has no family");
    await user.click(other);
    expect(store.get(tilesAtom).open).not.toEqual([{ kind: "thread", id: backfill.id }]);
    expect(store.get(frameAtom).panel).toEqual({ open: true, tab: "family" });
  });

  it("has a command for each of its ways, and one for the way it is not", async () => {
    show();
    const names = () => (store.get(shellCommandsAtom)?.read() ?? []).map(({ label }) => label);
    const run = (name: string) =>
      act(async () => {
        const commands = store.get(shellCommandsAtom)?.read() ?? [];
        commands.find(({ label }) => label === name)?.action();
        // It runs when the palette is gone.
        await new Promise((resolve) => setTimeout(resolve));
      });
    expect(names()).not.toContain("Show The Panel");
    open(tides.id);
    expect(names()).not.toContain("Hide The Panel");
    await run("Open Family");
    expect(store.get(frameAtom).panel).toEqual({ open: true, tab: "family" });
    expect(names()).not.toContain("Show The Panel");
    // Of a thread in which nothing is selected it tells what its state rests on.
    await run("Open Why");
    expect(store.get(frameAtom).panel).toEqual({ open: true, tab: "why" });
    const selected = store.get(selectedEventAtom);
    expect(selected?.thread).toBe(tides.id);
    await run("Hide The Panel");
    expect(panel()).toBeNull();
    await run("Show The Panel");
    expect(store.get(frameAtom).panel).toEqual({ open: true, tab: "why" });
    // What is selected stays selected.
    const other = { thread: tides.id, seq: recording.lanes.get(tides.id)?.spawn ?? 1 };
    act(() => store.set(selectedEventAtom, other));
    await run("Open Why");
    expect(store.get(selectedEventAtom)).toEqual(other);
  });

  it("says so, and stays, when Why leads to a thread that the list does not have", async () => {
    const say = vi.spyOn(useNotices.getState(), "say");
    walked.result = {
      rows: [
        {
          seq: 1,
          ts: NOW - 1000,
          type: "agent_tool_call",
          payload: { workerId: "gone" },
          depth: 1,
        },
      ],
      truncated: false,
      incomplete: false,
      failure: null,
    } as unknown as CausalityWalkResult;
    const id = "00000000-0000-4000-8000-0000000000cc";
    const events = [
      {
        seq: 50,
        ts: NOW - 900,
        type: "worker_spawned",
        causeSeq: 1,
        payload: { workerId: id, name: "Orphan" },
      },
    ];
    if (feed.state)
      feed.state = { ...feed.state, recording: { ...foldLog(events, NOW), earlier: true } };
    show();
    open(id);
    act(() => {
      store.set(frameAtom, (was) => ({ ...was, panel: { open: true, tab: "why" } }));
      store.set(selectedEventAtom, { thread: id, seq: 50 });
    });
    await userEvent.setup().click(screen.getByRole("button", { name: "Go To Its Cause" }));
    expect(say).toHaveBeenCalledWith("That Thread Is Not In The List");
    expect(store.get(tilesAtom).open).toEqual([{ kind: "thread", id }]);
    expect(store.get(selectedEventAtom)).toEqual({ thread: id, seq: 50 });
  });
});
