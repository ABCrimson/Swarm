// ── LogViewer — tail-follow, virtual window, filters, highlighting ─────
//
// jsdom has no layout, so the scroll container's geometry is stubbed per
// test: `scrollHeight` tracks the rendered track height (rows × 24px) the
// way a browser would, `clientHeight` is a fixed viewport, and
// `scrollTop` is jsdom's own writable property.

import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOG_OVERSCAN, LOG_ROW_HEIGHT, LogViewer } from "#components/logs/LogViewer";
import { MAX_MARKED_RUNS } from "#components/ui/CodeText";
import type { LogLevel } from "#store/logs";
import { useLogStore } from "#store/logs";
import { oneColumnAtom } from "#store/ui";

const VIEWPORT_PX = 240;

/** A backslash, built from its code point. */
const BS = String.fromCodePoint(0x5c);
/** U+202E built from its code point, so no line of this file holds it raw. */
const RLO = String.fromCodePoint(0x202e);
/** The six characters that spell U+202E. */
const SPELLED_RLO = `${BS}u202E`;

class MockResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function add(message: string, level: LogLevel = "info", source = "backend"): void {
  act(() => {
    useLogStore.getState().addEntry({ timestamp: 1_700_000_000_000, level, source, message });
  });
}

function logRegion(): HTMLElement {
  return screen.getByRole("log", { name: "Log Entries" });
}

describe("LogViewer", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    useLogStore.setState(useLogStore.getInitialState(), true);
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return (this as HTMLElement).getAttribute("role") === "log"
          ? useLogStore.getState().entries.length * LOG_ROW_HEIGHT
          : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return (this as HTMLElement).getAttribute("role") === "log" ? VIEWPORT_PX : 0;
      },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
    Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  });

  it("follows new entries to the bottom while auto-scroll is on", () => {
    for (let i = 0; i < 30; i++) add(`boot ${i}`);
    render(<LogViewer />);
    const region = logRegion();
    expect(region.scrollTop).toBe(30 * LOG_ROW_HEIGHT);

    add("late arrival");

    expect(region.scrollTop).toBe(31 * LOG_ROW_HEIGHT);
  });

  it("keeps following at the retention cap, where the length stops changing", () => {
    act(() => useLogStore.getState().setMaxEntries(20));
    for (let i = 0; i < 20; i++) add(`m${i}`);
    render(<LogViewer />);
    const region = logRegion();
    act(() => {
      region.scrollTop = 0; // pretend the browser clamped the scroll position
    });

    add("m20");

    expect(region.scrollTop).toBe(20 * LOG_ROW_HEIGHT);
    expect(useLogStore.getState().entries).toHaveLength(20);
  });

  it("pauses on scroll-up and resumes from the Resume Auto-Scroll button", async () => {
    const user = userEvent.setup();
    for (let i = 0; i < 30; i++) add(`m${i}`);
    render(<LogViewer />);
    const region = logRegion();

    act(() => {
      region.scrollTop = 0;
      region.dispatchEvent(new Event("scroll"));
    });
    add("while scrolled up");

    expect(region.scrollTop).toBe(0);
    await user.click(screen.getByRole("button", { name: "Resume Auto-Scroll" }));
    expect(region.scrollTop).toBe(31 * LOG_ROW_HEIGHT);
    expect(screen.queryByRole("button", { name: "Resume Auto-Scroll" })).not.toBeInTheDocument();
  });

  it("renders only the overscanned window of rows, not the whole log", () => {
    for (let i = 0; i < 500; i++) add(`row ${i}`);
    render(<LogViewer />);
    const region = logRegion();

    act(() => {
      region.scrollTop = 200 * LOG_ROW_HEIGHT;
      region.dispatchEvent(new Event("scroll"));
    });

    // containerHeight is 0 under the no-op ResizeObserver, so the window is
    // the overscan on each side of the first visible row plus the one row a
    // partly scrolled-in sub-row remainder can expose.
    expect(within(region).queryByText("row 189")).not.toBeInTheDocument();
    expect(within(region).getByText("row 190")).toBeInTheDocument();
    expect(within(region).getByText(`row ${200 + LOG_OVERSCAN}`)).toBeInTheDocument();
    expect(within(region).queryByText(`row ${201 + LOG_OVERSCAN}`)).not.toBeInTheDocument();
  });

  it("filters by level toggle, exposing the toggle state via aria-pressed", async () => {
    const user = userEvent.setup();
    add("an info line", "info");
    add("a warning line", "warn");
    render(<LogViewer />);

    const infoToggle = screen.getByRole("button", { name: "Info" });
    expect(infoToggle).toHaveAttribute("aria-pressed", "true");
    await user.click(infoToggle);

    expect(infoToggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText("an info line")).not.toBeInTheDocument();
    expect(screen.getByText("a warning line")).toBeInTheDocument();
  });

  it("filters by source", async () => {
    const user = userEvent.setup();
    add("from the backend", "info", "backend");
    add("from the ai", "info", "ai");
    render(<LogViewer />);

    await user.selectOptions(screen.getByRole("combobox", { name: "Filter By Source" }), "ai");

    expect(screen.queryByText("from the backend")).not.toBeInTheDocument();
    expect(screen.getByText("from the ai")).toBeInTheDocument();
  });

  it("searches case-insensitively and highlights the match", async () => {
    const user = userEvent.setup();
    add("Git Unavailable On This Host");
    add("worker spawned");
    render(<LogViewer />);

    await user.type(screen.getByRole("searchbox", { name: "Search Log Messages" }), "unavail");

    expect(screen.queryByText("worker spawned")).not.toBeInTheDocument();
    const mark = await screen.findByText("Unavail");
    expect(mark.tagName).toBe("MARK");
  });

  it("marks the match itself after a character whose lower case is longer (U+0130)", async () => {
    const user = userEvent.setup();
    add("İİİ error here");
    render(<LogViewer />);

    await user.type(screen.getByRole("searchbox", { name: "Search Log Messages" }), "ERROR");

    const mark = logRegion().querySelector("mark");
    expect(mark?.textContent).toBe("error");
    expect(mark?.parentElement?.textContent).toBe("İİİ error here");
  });

  it("shows a message's invisible characters escaped, in the text and the tooltip, and highlights within the escaped text", async () => {
    const user = userEvent.setup();
    add("git exited: fatal\u202E\nnope");
    render(<LogViewer />);

    const message = logRegion().querySelector(".log-row__message");
    expect(message?.textContent).toBe(String.raw`git exited: fatal\u202E\nnope`);
    expect(message).toHaveAttribute("title", String.raw`git exited: fatal\u202E\nnope`);

    await user.type(screen.getByRole("searchbox", { name: "Search Log Messages" }), "fatal");

    const mark = await screen.findByText("fatal");
    expect(mark.tagName).toBe("MARK");
    expect(mark.parentElement?.textContent).toBe(String.raw`git exited: fatal\u202E\nnope`);
  });

  // A row spells an invisible character and marks the run, so its backslashes
  // need no doubling: a Windows path reads as it is written.
  it("shows a message's backslashes single, in the text and the tooltip, with nothing marked", () => {
    add(`open C:${BS}Users${BS}me${BS}repo`);
    render(<LogViewer />);

    const message = logRegion().querySelector(".log-row__message");
    expect(message?.textContent).toBe(`open C:${BS}Users${BS}me${BS}repo`);
    expect(message).toHaveAttribute("title", `open C:${BS}Users${BS}me${BS}repo`);
    expect(message?.querySelectorAll("[data-escape]")).toHaveLength(0);
  });

  it("marks each spelled character in a row, titled with the character it stands for", () => {
    add(`fatal${RLO}${String.fromCodePoint(0x0a)}nope`);
    render(<LogViewer />);

    const escapes = [...(logRegion().querySelectorAll(".log-row__message [data-escape]") ?? [])];
    expect(escapes.map((span) => [span.textContent, span.getAttribute("title")])).toStrictEqual([
      [SPELLED_RLO, "Invisible Character U+202E"],
      [`${BS}n`, "Line Feed U+000A"],
    ]);
    expect(escapes[0]).toHaveClass("whitespace-nowrap");
  });

  it("finds a message by its text as shown: a single backslash, or an escape typed as it reads", async () => {
    const user = userEvent.setup();
    add(`open C:${BS}Users${BS}me${BS}repo`);
    add("fatal\nnope");
    add("worker spawned");
    render(<LogViewer />);
    const search = screen.getByRole("searchbox", { name: "Search Log Messages" });

    await user.type(search, `C:${BS}Users`);
    const path = await screen.findByText(`C:${BS}Users`);
    expect(path.tagName).toBe("MARK");
    expect(path.parentElement?.textContent).toBe(`open C:${BS}Users${BS}me${BS}repo`);
    expect(screen.queryByText(/nope/)).not.toBeInTheDocument();

    await user.clear(search);
    await user.type(search, `l${BS}nn`);
    const mark = logRegion().querySelector("mark");
    expect(mark?.textContent).toBe(`l${BS}nn`);
    expect(mark?.parentElement?.textContent).toBe(`fatal${BS}nnope`);
    expect(screen.queryByText(/open C:/)).not.toBeInTheDocument();
  });

  it("also finds a message by the real characters a query holds, and marks them as shown", async () => {
    const user = userEvent.setup();
    add(`fatal${RLO}x`);
    add("worker spawned");
    render(<LogViewer />);

    await user.click(screen.getByRole("searchbox", { name: "Search Log Messages" }));
    await user.paste(RLO);

    const mark = logRegion().querySelector("mark");
    expect(mark?.textContent).toBe(SPELLED_RLO);
    expect(mark?.querySelector("[data-escape]")?.textContent).toBe(SPELLED_RLO);
    expect(screen.queryByText("worker spawned")).not.toBeInTheDocument();
  });

  // The search cuts a row at the match's bounds and at every run's: each piece
  // of a run stays marked, and the pieces inside the match sit in the <mark>.
  it.for([
    ["inside a run", "u202", ["u202"], [BS, "E"]],
    ["across a run's start", `l${BS}u20`, [`${BS}u20`], ["2E"]],
    ["across a run's end", "2Ex", ["2E"], [`${BS}u20`]],
    ["touching a run", "fatal", [], [SPELLED_RLO]],
  ] as const)(
    "marks a search match %s with the run's pieces inside and outside it",
    async ([, query, inside, outside]) => {
      const user = userEvent.setup();
      add(`fatal${RLO}x`);
      render(<LogViewer />);

      await user.type(screen.getByRole("searchbox", { name: "Search Log Messages" }), query);

      const message = logRegion().querySelector(".log-row__message");
      const mark = message?.querySelector("mark");
      const pieces = (escapes: readonly Element[]) =>
        escapes.map((span) => [span.textContent, span.getAttribute("title")]);
      const titled = (texts: readonly string[]) =>
        texts.map((text) => [text, "Invisible Character U+202E"]);

      expect(message?.textContent).toBe(`fatal${SPELLED_RLO}x`);
      expect(mark?.textContent).toBe(query);
      expect(pieces([...(mark?.querySelectorAll("[data-escape]") ?? [])])).toStrictEqual(
        titled(inside),
      );
      expect(
        pieces([...(message?.children ?? [])].filter((child) => child.hasAttribute("data-escape"))),
      ).toStrictEqual(titled(outside));
    },
  );

  // A row is one line: the pieces a search cuts it into share one budget of
  // MAX_MARKED_RUNS, the first runs of the row, instead of each marking its own.
  it.for([
    ["a match between the runs", "needle"],
    ["a match on the first run", `${BS}u0001`],
  ] as const)("marks at most MAX_MARKED_RUNS runs in a row cut by %s", async ([, query]) => {
    const user = userEvent.setup();
    const SOH = String.fromCodePoint(0x01);
    add(`${SOH.repeat(3000)}needle${SOH.repeat(3000)}`);
    render(<LogViewer />);
    const message = logRegion().querySelector(".log-row__message");
    expect(message?.querySelectorAll("[data-escape]")).toHaveLength(MAX_MARKED_RUNS);

    await user.type(screen.getByRole("searchbox", { name: "Search Log Messages" }), query);

    expect(message?.querySelector("mark")).not.toBeNull();
    expect(message?.querySelectorAll("[data-escape]")).toHaveLength(MAX_MARKED_RUNS);
    expect(message?.textContent).toBe(
      `${`${BS}u0001`.repeat(3000)}needle${`${BS}u0001`.repeat(3000)}`,
    );
  });

  it("distinguishes an empty log from an over-filtered one", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<LogViewer />);
    expect(screen.getByText("No Log Entries Yet")).toBeInTheDocument();
    unmount();

    add("something");
    render(<LogViewer />);
    await user.type(screen.getByRole("searchbox", { name: "Search Log Messages" }), "zzz");
    expect(await screen.findByText("No Entries Match Current Filters")).toBeInTheDocument();
    expect(
      screen.getByText("Turn On More Levels, Choose All Sources Or Clear The Search To See More"),
    ).toBeInTheDocument();
  });

  it("clears the source filter with the log", async () => {
    const user = userEvent.setup();
    add("b1", "info", "backend");
    add("a1", "info", "ai");
    render(<LogViewer />);
    const source = screen.getByRole("combobox", { name: "Filter By Source" });
    await user.selectOptions(source, "ai");

    await user.click(screen.getByRole("button", { name: "Clear 2 Entries" }));
    add("b2", "info", "backend");

    expect(source).toHaveDisplayValue("All Sources");
    expect(screen.getByText("b2")).toBeInTheDocument();
  });

  it("says how many entries it clears, and puts them back", async () => {
    const user = userEvent.setup();
    render(<LogViewer />);
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled();
    act(() =>
      useLogStore.setState({
        entries: Array.from({ length: 1204 }, (_, i) => ({
          id: `n${i}`,
          timestamp: 0,
          level: "info" as const,
          source: "backend",
          message: `m${i}`,
        })),
      }),
    );

    await user.click(screen.getByRole("button", { name: "Clear 1,204 Entries" }));
    expect(useLogStore.getState().entries).toHaveLength(0);
    // The button is at rest now: what it emptied has the focus.
    expect(logRegion()).toHaveFocus();
    const [words, options] = vi.mocked(toast).mock.lastCall ?? [];
    expect(words).toBe("1,204 Entries Cleared");
    const undo = options?.action as { readonly label: string; readonly onClick: () => void };
    expect(undo.label).toBe("Undo");
    logRegion().blur();
    act(() => undo.onClick());
    expect(useLogStore.getState().entries).toHaveLength(1204);
    // The toast went with its button.
    expect(logRegion()).toHaveFocus();

    act(() => useLogStore.setState(({ entries }) => ({ entries: entries.slice(-1) })));
    const clear = screen.getByRole("button", { name: "Clear 1 Entry" });
    expect(clear).toBeEnabled();
    expect(clear).toHaveAttribute("data-variant", "secondary");
  });

  it("tells a warning from an error by a word", () => {
    add("low on room", "warn");
    add("out of room", "error");
    render(<LogViewer />);
    const rows = [...logRegion().querySelectorAll(".log-row")];
    expect(rows.map((row) => row.querySelector(".log-row__level")?.textContent)).toEqual([
      "Warn",
      "Error",
    ]);
  });

  it("gives each row room for two lines in one column", () => {
    const store = getDefaultStore();
    for (let i = 0; i < 30; i++) add(`m${i}`);
    render(<LogViewer />);
    act(() => store.set(oneColumnAtom, true));
    const track = logRegion().querySelector<HTMLElement>(".log-viewer__track");
    expect(track?.style.getPropertyValue("--log-track-height")).toBe(`${30 * 44}px`);
    act(() => store.set(oneColumnAtom, false));
    expect(track?.style.getPropertyValue("--log-track-height")).toBe(`${30 * LOG_ROW_HEIGHT}px`);
  });
});
