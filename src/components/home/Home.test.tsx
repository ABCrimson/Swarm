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
};

describe("Home", () => {
  it("says how many threads need you, and opens one", async () => {
    const onOpen = vi.fn();
    render(<Home threads={threads} onOpen={onOpen} onClassic={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^\d Threads Need You$/);
    // The list has its name on screen.
    const count = screen.getAllByRole("listitem").length;
    expect(screen.getByRole("list", { name: `${count} Threads Need You` })).toBeVisible();
    const first = screen.getAllByRole("listitem")[0];
    expect(first).toHaveTextContent("Backfill");
    await userEvent.setup().click(screen.getAllByRole("button")[0] ?? document.body);
    expect(onOpen).toHaveBeenCalledWith(THREADS.backfill.id);
  });

  it("has no empty list when nobody needs you", () => {
    render(
      <Home
        threads={{ ...threads, order: railOrder(new Map(), []) }}
        onOpen={vi.fn()}
        onClassic={vi.fn()}
      />,
    );
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Nothing Is Open");
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText(/Not Known/)).toBeNull();
    expect(screen.queryByText(/Classic View/)).toBeNull();
  });

  it("says where a thread comes from while there is none, and leads there", async () => {
    const onClassic = vi.fn();
    render(
      <Home
        threads={{ ...threads, rows: new Map(), order: railOrder(new Map(), []) }}
        onOpen={vi.fn()}
        onClassic={onClassic}
      />,
    );
    expect(screen.getByText("A Thread Started In The Classic View Appears Here")).toBeVisible();
    await userEvent.setup().click(screen.getByRole("button", { name: "Open Classic View" }));
    expect(onClassic).toHaveBeenCalledOnce();
  });

  it.each(["loading", "failed"] as const)(
    "does not pass for a log that asks nothing while it is %s",
    (status) => {
      const none = { rows: new Map(), order: railOrder(new Map(), []) };
      render(
        <Home threads={{ ...threads, ...none, status }} onOpen={vi.fn()} onClassic={vi.fn()} />,
      );
      expect(screen.queryByText(/Classic View/)).toBeNull();
      expect(screen.getByText("Who Needs You Is Not Known Until The Log Is Read")).toBeVisible();
      // The rail beside it says why, and has the button.
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );
});
