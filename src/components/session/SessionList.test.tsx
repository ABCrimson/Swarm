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

/** The list with nobody listening. */
function List(): React.ReactElement {
  return (
    <SessionList
      onSnapshot={vi.fn()}
      onExportMarkdown={vi.fn()}
      onExportJson={vi.fn()}
      onCreateTemplate={vi.fn()}
      onDelete={vi.fn()}
    />
  );
}

function renderList() {
  render(<List />);
}

describe("SessionList", () => {
  it("shows the empty state when there are no sessions", () => {
    renderList();
    expect(screen.getByText("No Sessions Yet")).toBeInTheDocument();
    expect(screen.getByText("A Session Keeps Threads Together Under A Name")).toBeInTheDocument();
  });

  it("lists every session, most recently updated first, marking the active one", () => {
    addSession("Old", "2026-09-01T10:00:00.000Z");
    const newest = addSession("Newest", "2026-09-03T10:00:00.000Z");
    addSession("Middle", "2026-09-02T10:00:00.000Z");
    useSessionStore.getState().setActiveSession(newest.id);
    renderList();

    const days = screen.getAllByRole("list");
    expect(
      days.map((day) =>
        within(day)
          .getAllByRole("listitem")
          .map((row) => row.querySelector("button")?.textContent),
      ),
    ).toEqual([
      [expect.stringContaining("Newest")],
      [expect.stringContaining("Middle")],
      [expect.stringContaining("Old")],
    ]);
    const first = within(days[0] as HTMLElement).getByRole("button", { name: /\d\d:\d\d ?Newest/ });
    expect(first).toHaveAttribute("aria-current", "true");
    expect(first).toHaveTextContent(/In Use$/);
    expect(screen.getAllByText("In Use")).toHaveLength(1);
  });

  it("says each day once, over the sessions that were last changed on it", () => {
    // Local noon, so no time zone moves a session into another day.
    vi.useFakeTimers({ now: new Date(2026, 11, 26, 15) });
    const noon = (day: number) => new Date(2026, 11, day, 12).toISOString();
    addSession("Dock", noon(26));
    addSession("Harbor", noon(26));
    addSession("Tides", noon(25));
    addSession("Buoys", noon(18));
    renderList();
    const days = screen.getAllByRole("heading", { level: 2 }).map((day) => day.textContent);
    expect(days).toEqual(["Today", "Yesterday", "Dec 18"]);
    expect(
      within(screen.getByRole("list", { name: "Today" })).getAllByRole("listitem"),
    ).toHaveLength(2);
  });

  it("says the year of a day that is not of this one", () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 26, 15) });
    addSession("Buoys", new Date(2025, 11, 18, 12).toISOString());
    renderList();
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Dec 18, 2025");
  });

  it("moves the days at midnight, at once when a hidden list is shown again", () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 26, 23, 50) });
    addSession("Sprint", new Date(2026, 11, 26, 23, 50).toISOString());
    const list = (mode: "visible" | "hidden") => (
      <Activity mode={mode}>
        <List />
      </Activity>
    );
    const { rerender } = render(list("visible"));
    const day = () => screen.getByRole("heading", { level: 2 }).textContent;
    expect(day()).toBe("Today");
    expect(screen.getByText("23:50")).toBeInTheDocument();

    act(() => vi.advanceTimersByTime(11 * 60_000));
    expect(day()).toBe("Yesterday");

    rerender(list("hidden"));
    act(() => vi.advanceTimersByTime(24 * 60 * 60_000));
    rerender(list("visible"));
    expect(day()).toBe("Dec 26");
  });

  // Rows must stay in normal flow and size to their line. An absolutely
  // positioned row of fixed height would let a line that wraps lie over the
  // next one's clickable area.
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
