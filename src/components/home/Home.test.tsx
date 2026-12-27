import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Home } from "#components/home/Home";
import type { Threads } from "#hooks/useThreads";
import { railOrder, threadsOf } from "#lib/thread/threads";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

const rows = threadsOf({
  recording: threadRecording(),
  workers: new Map([
    [
      THREADS.backfill.id,
      { id: THREADS.backfill.id, state: "running", startedAt: "2026-12-24T12:00:00Z" },
    ],
  ]),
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
const threads: Threads = {
  status: "ready",
  error: null,
  retry: vi.fn(),
  rows,
  order: railOrder(rows, []),
  now: NOW,
  slots: null,
};

describe("Home", () => {
  it("says how many threads need you, and opens one", async () => {
    const onOpen = vi.fn();
    render(<Home threads={threads} onOpen={onOpen} />);
    // The rail has a fourth there: a parent that only waits for one of these.
    expect(rows.get(THREADS.columnar.id)?.family).toBe("needs_you");
    expect(threads.order.get("needs_you")).toHaveLength(4);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("3 Threads Need You");
    // The list has its name on screen.
    expect(screen.getByRole("list", { name: "3 Threads Need You" })).toBeVisible();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /Columnar Segments For/ })).toBeNull();
    const first = screen.getAllByRole("listitem")[0];
    expect(first).toHaveTextContent("Backfill");
    // What the rail beside it does not say.
    expect(first).toHaveTextContent("Claude Code Asks To Run A Command: set -euo pipefail ");
    for (const why of [
      "Its Last Turn Ended With An Error",
      "A Provider's Limit Ended Its Last Turn",
    ]) {
      expect(screen.getByText(why)).toBeVisible();
    }
    await userEvent.setup().click(screen.getAllByRole("button")[0] ?? document.body);
    expect(onOpen).toHaveBeenCalledWith(THREADS.backfill.id);
  });

  it("has no empty list when nobody needs you", () => {
    render(<Home threads={{ ...threads, order: railOrder(new Map(), []) }} onOpen={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Nothing Is Open");
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText(/Not Known/)).toBeNull();
    expect(screen.queryByText(/Classic View/)).toBeNull();
  });

  it("says where a thread comes from while there is none, and leaves the way there to the rail", () => {
    render(
      <Home
        threads={{ ...threads, rows: new Map(), order: railOrder(new Map(), []) }}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.getByText("A Thread Started In The Classic View Appears Here")).toBeVisible();
    // Its foot has "Classic View" at every width.
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each(["loading", "failed"] as const)(
    "does not pass for a log that asks nothing while it is %s",
    (status) => {
      const none = { rows: new Map(), order: railOrder(new Map(), []) };
      render(<Home threads={{ ...threads, ...none, status }} onOpen={vi.fn()} />);
      expect(screen.queryByText(/Classic View/)).toBeNull();
      expect(screen.getByText("Who Needs You Is Not Known Until The Log Is Read")).toBeVisible();
      // The rail beside it says why, and has the button.
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );
});
