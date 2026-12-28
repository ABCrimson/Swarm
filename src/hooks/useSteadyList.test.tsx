import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSteadyList } from "#hooks/useSteadyList";
import type { RailGroup } from "#lib/thread/rail";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";

const rowOf = (id: string): ThreadRow => ({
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
  branch: null,
  inHome: false,
  baseCommit: null,
  provider: null,
  model: null,
  tier: null,
  open: true,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
});
const listOf = (ids: string): readonly RailGroup[] => [
  {
    key: "quiet",
    name: "Quiet",
    folds: false,
    families: ids.split("").map((id) => ({ id, under: [], more: [], asks: [] })),
  },
];

function List({
  ids,
  there = ids,
  hold,
}: {
  readonly ids: string;
  readonly there?: string;
  readonly hold?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const rows = new Map(there.split("").map((id) => [id, rowOf(id)]));
  const { groups, letGo } = useSteadyList(listOf(ids), rows, ref, hold);
  return (
    <div ref={ref} data-testid="list">
      <output>{groups.flatMap(({ families }) => families.map(({ id }) => id)).join("")}</output>
      <button type="button" onClick={letGo}>
        Let Go
      </button>
    </div>
  );
}
const drawn = () => screen.getByRole("status").textContent;
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.useFakeTimers();
});

describe("useSteadyList", () => {
  it("follows at once while nobody points at it", () => {
    const { rerender } = render(<List ids="abc" />);
    rerender(<List ids="cab" />);
    expect(drawn()).toBe("cab");
  });

  it("stands still under a pointer that moves, and follows when it rests or leaves", () => {
    const { rerender } = render(<List ids="abc" />);
    const list = screen.getByTestId("list");
    fireEvent.pointerMove(list);
    rerender(<List ids="cabd" />);
    expect(drawn()).toBe("abc");
    wait(1499);
    expect(drawn()).toBe("abc");
    wait(1);
    expect(drawn()).toBe("cabd");
    fireEvent.pointerMove(list);
    rerender(<List ids="abcd" />);
    fireEvent.pointerLeave(list);
    wait(0);
    expect(drawn()).toBe("abcd");
  });

  it("stands still for as long as a button is down, and for the second press of a double one", () => {
    const { rerender } = render(<List ids="abc" />);
    fireEvent.pointerDown(screen.getByTestId("list"));
    rerender(<List ids="cab" />);
    wait(60_000);
    expect(drawn()).toBe("abc");
    fireEvent.pointerUp(window);
    wait(499);
    expect(drawn()).toBe("abc");
    wait(1);
    expect(drawn()).toBe("cab");
  });

  it("holds after a tap as after a click, though the finger that lifts leaves the list", () => {
    const { rerender } = render(<List ids="abc" />);
    const list = screen.getByTestId("list");
    fireEvent.pointerDown(list, { pointerType: "touch" });
    fireEvent.pointerUp(window, { pointerType: "touch" });
    fireEvent.pointerLeave(list, { pointerType: "touch" });
    rerender(<List ids="cab" />);
    wait(499);
    expect(drawn()).toBe("abc");
    wait(1);
    expect(drawn()).toBe("cab");
  });

  it("stands still for as long as it is told to", () => {
    const { rerender } = render(<List ids="abc" />);
    rerender(<List ids="cab" hold />);
    wait(60_000);
    expect(drawn()).toBe("abc");
    rerender(<List ids="cab" />);
    expect(drawn()).toBe("cab");
  });

  it("drops a thread that is gone, and takes what a person did at once", () => {
    const { rerender } = render(<List ids="abc" />);
    fireEvent.pointerMove(screen.getByTestId("list"));
    rerender(<List ids="cb" there="cb" />);
    expect(drawn()).toBe("bc");
    fireEvent.click(screen.getByRole("button", { name: "Let Go" }));
    expect(drawn()).toBe("cb");
  });
});
