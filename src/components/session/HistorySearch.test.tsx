import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HistorySearch } from "#components/session/HistorySearch";
import { useSessionStore } from "#store/sessions";
import type { Session } from "#store/types";

function addSession(name: string, updatedAt: string, metadata?: Session["metadata"]): Session {
  const session: Session = {
    id: crypto.randomUUID(),
    name,
    workerIds: [],
    createdAt: updatedAt,
    updatedAt,
    ...(metadata != null && { metadata }),
  };
  useSessionStore.getState().addSession(session);
  return session;
}

/** A local wall-clock time as the ISO instant string the session store holds. */
function localInstant(wallClock: string): string {
  return Temporal.PlainDateTime.from(wallClock)
    .toZonedDateTime(Temporal.Now.timeZoneId())
    .toInstant()
    .toString();
}

function resetStore(): void {
  for (const [id] of useSessionStore.getState().sessions) {
    useSessionStore.getState().removeSession(id);
  }
}

/** The hits, in order, by their visible name. */
function resultNames(): string[] {
  const results = screen.queryByRole("region", { name: "Search Results" });
  if (results == null) return [];
  return within(results)
    .queryAllByRole("listitem")
    .map((hit) => hit.querySelector(".line-title")?.textContent ?? "");
}

beforeEach(resetStore);
afterEach(() => {
  cleanup();
  resetStore();
});

describe("HistorySearch", () => {
  it("names its search field and marks it up as a search landmark", () => {
    render(<HistorySearch onResultSelect={vi.fn()} />);

    const field = screen.getByRole("searchbox", { name: "Search Sessions" });
    // <search> is the search landmark (role=search in browsers; the
    // testing-library role table predates the element, so check the tag).
    expect(field.closest("search")).not.toBeNull();
  });

  it("matches name, tag or description case-insensitively, newest first", async () => {
    const user = userEvent.setup();
    addSession("Alpha Refactor", "2026-09-01T10:00:00.000Z");
    addSession("Beta", "2026-09-03T10:00:00.000Z", { tags: ["refactoring"] });
    addSession("Gamma", "2026-09-02T10:00:00.000Z", { description: "A big REFACTOR pass" });
    addSession("Delta", "2026-09-04T10:00:00.000Z");
    render(<HistorySearch onResultSelect={vi.fn()} />);

    await user.type(screen.getByRole("searchbox"), "refactor");

    expect(await screen.findByRole("status")).toHaveTextContent("3 Results");
    expect(resultNames()).toEqual(["Beta", "Gamma", "Alpha Refactor"]);
  });

  it("highlights every occurrence and shows the tags that matched", async () => {
    const user = userEvent.setup();
    addSession("Log Log", "2026-09-01T10:00:00.000Z", { tags: ["logging", "ui"] });
    render(<HistorySearch onResultSelect={vi.fn()} />);

    await user.type(screen.getByRole("searchbox"), "LOG");

    const result = await screen.findByRole("button", { name: /Log Log/ });
    expect(
      within(result)
        .getAllByText((_, element) => element?.tagName === "MARK")
        .map((mark) => mark.textContent),
    ).toEqual(["Log", "Log", "log"]);
    expect(within(result).getByText("ging")).toBeInTheDocument();
    expect(within(result).queryByText("ui")).not.toBeInTheDocument();
  });

  it("treats regex metacharacters in the query literally", async () => {
    const user = userEvent.setup();
    addSession("C++ (Legacy)", "2026-09-01T10:00:00.000Z");
    render(<HistorySearch onResultSelect={vi.fn()} />);

    await user.type(screen.getByRole("searchbox"), "++ (");

    expect(await screen.findByRole("status")).toHaveTextContent("1 Result");
  });

  it("filters by an inclusive date range, including the whole 'to' day", async () => {
    const user = userEvent.setup();
    addSession("Before", localInstant("2026-08-31T23:00:00"));
    addSession("First Day", localInstant("2026-09-01T00:00:00"));
    addSession("Last Day Late", localInstant("2026-09-03T23:59:00"));
    addSession("After", localInstant("2026-09-04T00:00:00"));
    render(<HistorySearch onResultSelect={vi.fn()} />);

    await user.type(screen.getByLabelText("From"), "2026-09-01");
    await user.type(screen.getByLabelText("To"), "2026-09-03");

    expect(resultNames()).toEqual(["Last Day Late", "First Day"]);

    await user.click(screen.getByRole("button", { name: "Clear Dates" }));
    expect(screen.queryByRole("region", { name: "Search Results" })).not.toBeInTheDocument();
    // The button unmounts; focus moves to From instead of dropping to <body>.
    expect(screen.getByLabelText("From")).toHaveFocus();
  });

  it("ignores a bound Temporal cannot read, such as a five-digit year", () => {
    addSession("Kept", "2026-09-01T10:00:00.000Z");
    render(<HistorySearch onResultSelect={vi.fn()} />);

    // A native date input accepts this value; Temporal.PlainDate rejects it.
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "20261-01-01" } });

    expect(resultNames()).toEqual(["Kept"]);
  });

  it("puts the hits in the order that was asked for", async () => {
    const user = userEvent.setup();
    addSession("Beta Dock", "2026-09-01T10:00:00.000Z");
    addSession("alpha dock", "2026-09-02T10:00:00.000Z");
    addSession("Gamma Dock", "2026-09-03T10:00:00.000Z");
    render(<HistorySearch onResultSelect={vi.fn()} />);
    await user.type(screen.getByRole("searchbox"), "dock");
    const order = screen.getByRole("combobox", { name: "Sort By" });

    expect(order).toHaveDisplayValue("Newest First");
    expect(resultNames()).toEqual(["Gamma Dock", "alpha dock", "Beta Dock"]);
    await user.selectOptions(order, "Oldest First");
    expect(resultNames()).toEqual(["Beta Dock", "alpha dock", "Gamma Dock"]);
    await user.selectOptions(order, "Name");
    expect(resultNames()).toEqual(["alpha dock", "Beta Dock", "Gamma Dock"]);
  });

  it("says when a hit was last changed", async () => {
    addSession("Tides", localInstant("2025-09-01T10:05:00"));
    render(<HistorySearch onResultSelect={vi.fn()} />);
    await userEvent.setup().type(screen.getByRole("searchbox"), "tides");
    expect(screen.getByText("Sep 1, 2025, 10:05")).toBeInTheDocument();
  });

  it("reports the chosen result", async () => {
    const user = userEvent.setup();
    const onResultSelect = vi.fn();
    const session = addSession("Pick Me", "2026-09-01T10:00:00.000Z");
    render(<HistorySearch onResultSelect={onResultSelect} />);

    await user.type(screen.getByRole("searchbox"), "pick");
    await user.click(await screen.findByRole("button", { name: /Pick Me/ }));

    expect(onResultSelect).toHaveBeenCalledExactlyOnceWith(session.id);
  });

  it("says when nothing matches", async () => {
    const user = userEvent.setup();
    addSession("Alpha", "2026-09-01T10:00:00.000Z");
    render(<HistorySearch onResultSelect={vi.fn()} />);

    await user.type(screen.getByRole("searchbox"), "zzz");

    expect(await screen.findByText("No Matching Sessions Found.")).toBeInTheDocument();
  });
});

describe("HistorySearch — Trojan Source", () => {
  it("shows a session name with a bidi override as escaped data, still highlighting a match", async () => {
    addSession("a\u202Eb plan", "2026-09-01T12:00:00.000Z");
    render(<HistorySearch onResultSelect={vi.fn()} />);

    await userEvent.setup().type(screen.getByRole("searchbox"), "plan");

    const results = screen.getByRole("region", { name: "Search Results" });
    expect(results).toHaveTextContent(String.raw`a\u202Eb plan`);
    expect(results.textContent).not.toContain("\u202E");
    expect(within(results).getByText("plan").tagName).toBe("MARK");
  });
});

describe("HistorySearch — backslash names", () => {
  it("highlights a match in a name containing a backslash", async () => {
    addSession("C:\\plan", "2026-09-01T12:00:00.000Z");
    render(<HistorySearch onResultSelect={vi.fn()} />);

    await userEvent.setup().type(screen.getByRole("searchbox"), "c:\\p");

    const results = screen.getByRole("region", { name: "Search Results" });
    expect(results.querySelector("mark")).not.toBeNull();
  });
});
