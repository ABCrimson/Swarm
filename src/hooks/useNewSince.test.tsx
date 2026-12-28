import { act, render, renderHook } from "@testing-library/react";
import { Activity } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNewSince } from "#hooks/useNewSince";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";

const row = (seen: number, last: number, id = "a"): ThreadRow => ({
  id,
  title: id,
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "idle", since: 0 },
  unheard: false,
  family: "idle",
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: null,
  inHome: false,
  branch: null,
  baseCommit: null,
  provider: null,
  model: null,
  tier: null,
  open: true,
  lastSeq: last,
  lastAt: 0,
  facts: { ...NO_FACTS, seenSeq: seen, seenAt: seen === 0 ? null : 1000 + seen },
});
const open = (first: ThreadRow, ready = true) =>
  renderHook(({ thread, is }) => useNewSince(thread, is, thread.lastSeq), {
    initialProps: { thread: first, is: ready },
  });
function Tile({ thread }: { readonly thread: ThreadRow }) {
  return JSON.stringify(useNewSince(thread, true, thread.lastSeq));
}
const show = (state: "visible" | "hidden") => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useNewSince", () => {
  it("knows nothing new in a thread that nobody has left yet", () => {
    expect(open(row(0, 9)).result.current).toBeNull();
  });

  it("waits until both the log and what was seen are read", () => {
    const { result, rerender } = open(row(0, 9), false);
    rerender({ thread: row(4, 9), is: true });
    expect(result.current).toEqual({ seen: 4, at: 1004, upTo: 9 });
  });

  it("does not move for what comes while the thread is open", () => {
    const { result, rerender } = open(row(4, 9));
    rerender({ thread: row(4, 30), is: true });
    rerender({ thread: row(30, 40), is: true });
    expect(result.current).toEqual({ seen: 4, at: 1004, upTo: 9 });
  });

  it("begins anew in another thread, and in the same one when it is opened again", () => {
    const { result, rerender } = open(row(4, 9));
    rerender({ thread: row(2, 5, "b"), is: true });
    expect(result.current).toEqual({ seen: 2, at: 1002, upTo: 5 });
    rerender({ thread: row(9, 9), is: true });
    expect(result.current).toEqual({ seen: 9, at: 1009, upTo: 9 });
  });

  it("asks again when the window comes back, and keeps its line when nothing came", () => {
    const { result, rerender } = open(row(4, 9));
    show("hidden");
    rerender({ thread: row(9, 9), is: true });
    show("visible");
    expect(result.current).toEqual({ seen: 4, at: 1004, upTo: 9 });
    show("hidden");
    rerender({ thread: row(9, 14), is: true });
    show("visible");
    expect(result.current).toEqual({ seen: 9, at: 1009, upTo: 14 });
  });

  it("counts what the log brings just after a window that slept is there, and nothing later", () => {
    vi.useFakeTimers();
    const { result, rerender } = open(row(4, 9));
    show("hidden");
    rerender({ thread: row(9, 9), is: true });
    show("visible");
    rerender({ thread: row(9, 14), is: true });
    expect(result.current).toEqual({ seen: 9, at: 1009, upTo: 14 });
    act(() => vi.advanceTimersByTime(5000));
    rerender({ thread: row(9, 20), is: true });
    expect(result.current).toEqual({ seen: 9, at: 1009, upTo: 14 });
  });

  it("asks again when the classic view gives the thread back, and not before it knows what was seen", () => {
    const frame = (mode: "visible" | "hidden", thread: ThreadRow) => (
      <Activity mode={mode}>
        <Tile thread={thread} />
      </Activity>
    );
    const { container, rerender } = render(frame("visible", row(9, 9)));
    const known = () => JSON.parse(container.textContent);
    // It went on under the reader's eyes, and then the classic view came.
    rerender(frame("visible", row(9, 30)));
    rerender(frame("hidden", row(9, 30)));
    rerender(frame("visible", row(9, 34)));
    expect(known()).toEqual({ seen: 9, at: 1009, upTo: 9 });
    rerender(frame("visible", row(30, 34)));
    expect(known()).toEqual({ seen: 30, at: 1030, upTo: 34 });
  });
});
