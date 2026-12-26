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
};

describe("Home", () => {
  it("says that nothing is open, and opens who needs you", async () => {
    const onOpen = vi.fn();
    render(<Home threads={threads} onOpen={onOpen} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Nothing Is Open");
    const first = screen.getAllByRole("listitem")[0];
    expect(first).toHaveTextContent("Backfill");
    await userEvent.setup().click(screen.getAllByRole("button")[0] ?? document.body);
    expect(onOpen).toHaveBeenCalledWith(THREADS.backfill.id);
  });

  it("has no empty list when nobody needs you", () => {
    render(<Home threads={{ ...threads, order: railOrder(new Map(), []) }} onOpen={vi.fn()} />);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText(/Not Known/)).toBeNull();
  });

  it.each(["loading", "failed"] as const)(
    "does not pass for a log that asks nothing while it is %s",
    (status) => {
      render(
        <Home threads={{ ...threads, status, order: railOrder(new Map(), []) }} onOpen={vi.fn()} />,
      );
      expect(screen.getByText("Who Needs You Is Not Known Until The Log Is Read")).toBeVisible();
      // The rail beside it says why, and has the button.
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );
});
