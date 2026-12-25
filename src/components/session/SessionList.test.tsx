import { act, cleanup, render, screen, within } from "@testing-library/react";
import { Activity } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionList } from "#components/session/SessionList";
import { useSessionStore } from "#store/sessions";
import type { Session } from "#store/types";

function addSession(name: string, updatedAt: string, tags?: string[]): Session {
  const session: Session = {
    id: crypto.randomUUID(),
    name,
    workerIds: [],
    createdAt: updatedAt,
    updatedAt,
    ...(tags != null && { metadata: { tags } }),
  };
  useSessionStore.getState().addSession(session);
  return session;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  const state = useSessionStore.getState();
  for (const [id] of state.sessions) state.removeSession(id);
  state.setActiveSession(null);
});

function renderList() {
  render(<SessionList onDelete={vi.fn()} onExport={vi.fn()} onCreateTemplate={vi.fn()} />);
}

describe("SessionList", () => {
  it("shows the empty state when there are no sessions", () => {
    renderList();
    expect(screen.getByText("No Sessions Yet")).toBeInTheDocument();
  });

  it("lists every session, most recently updated first, marking the active one", () => {
    addSession("Old", "2026-09-01T10:00:00.000Z");
    const newest = addSession("Newest", "2026-09-03T10:00:00.000Z");
    addSession("Middle", "2026-09-02T10:00:00.000Z");
    useSessionStore.getState().setActiveSession(newest.id);
    renderList();

    const rows = within(screen.getByRole("list", { name: "Sessions" })).getAllByRole("listitem");
    expect(rows.map((row) => row.querySelector("button")?.textContent)).toEqual([
      expect.stringContaining("Newest"),
      expect.stringContaining("Middle"),
      expect.stringContaining("Old"),
    ]);
    expect(within(rows[0] as HTMLElement).getByRole("button", { name: /^Newest/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
  });

  it("keeps the relative times current, at once when a hidden list is shown again", () => {
    vi.useFakeTimers({ now: Date.parse("2026-09-01T10:00:00.000Z") });
    addSession("Sprint", "2026-09-01T10:00:00.000Z");
    const list = (mode: "visible" | "hidden") => (
      <Activity mode={mode}>
        <SessionList onDelete={vi.fn()} onExport={vi.fn()} onCreateTemplate={vi.fn()} />
      </Activity>
    );
    const { rerender } = render(list("visible"));
    expect(screen.getByText("now")).toBeInTheDocument();

    act(() => vi.advanceTimersByTime(5 * 60_000));
    expect(screen.getByText("5 minutes ago")).toBeInTheDocument();

    rerender(list("hidden"));
    act(() => vi.advanceTimersByTime(55 * 60_000));
    rerender(list("visible"));
    expect(screen.getByText("1 hour ago")).toBeInTheDocument();
  });

  // Rows must stay in normal flow and size to their card. An absolutely
  // positioned row of fixed height would let a card with a wrapping tag
  // row overflow into the next card's clickable area.
  it("lays rows out in normal flow, sized by their content", () => {
    addSession("Tagged", "2026-09-01T10:00:00.000Z", ["one", "two", "three", "four", "five"]);
    addSession("Plain", "2026-09-02T10:00:00.000Z");
    renderList();

    for (const row of screen.getAllByRole("listitem")) {
      expect(row).not.toHaveAttribute("style");
      expect(row.className).not.toMatch(
        /(?:^|\s)(?:[^\s:]+:)*-?(?:absolute|fixed|sticky|top-\S+|translate-\S+|max-h-\S+|h-\S+|size-\S+|\[(?:height|max-height|position|top|transform):[^\]]*\])!?(?=\s|$)/,
      );
    }
  });
});
