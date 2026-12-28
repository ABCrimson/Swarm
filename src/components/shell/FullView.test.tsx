import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { PageHeader } from "#components/layout/PageHeader";
import { FullView } from "#components/shell/FullView";
import type { Threads } from "#hooks/useThreads";
import type { ViewDoors } from "#hooks/useViewDoors";
import type { ViewId } from "#store/places";

vi.mock("#pages/Settings", () => ({
  Settings: function Settings() {
    const [text, setText] = useState("");
    return (
      <>
        <PageHeader title="Settings" />
        <input aria-label="Draft" value={text} onChange={(e) => setText(e.target.value)} />
      </>
    );
  },
}));
vi.mock("#pages/Tools", () => ({
  Tools: function Tools(): never {
    throw new Error("The Tools Broke");
  },
}));
const drawn = vi.fn();
vi.mock("#pages/Swarm", () => ({
  Swarm: function Swarm({ threads: { now } }: { readonly threads: Threads }) {
    drawn(now);
    return <PageHeader title="Swarm" />;
  },
}));

const pages = vi.hoisted(() => ({ sessions: Promise.withResolvers<void>() }));
vi.mock("#pages/Sessions", async () => {
  await pages.sessions.promise;
  return {
    Sessions: function Sessions() {
      return <PageHeader title="Sessions" />;
    },
  };
});

const doors: ViewDoors = {
  back: vi.fn(),
  openThread: vi.fn(),
  openStep: vi.fn(),
  newThread: vi.fn(),
};
const threads: Threads = {
  status: "ready",
  error: null,
  retry: vi.fn(),
  rows: new Map(),
  order: new Map(),
  now: 0,
  slots: null,
};
const at = (view: ViewId | null) => (
  <FullView view={view} doors={doors} threads={threads} waiting={0} onAct={vi.fn()} />
);

describe("FullView", () => {
  it("loads a page only when it is asked for, and gives its title the focus", async () => {
    const { rerender } = render(at(null));
    expect(screen.queryByRole("main")).toBeNull();
    await act(async () => rerender(at("settings")));
    const title = await screen.findByRole("heading", { level: 1, name: "Settings" });
    await waitFor(() => expect(title).toHaveFocus());
  });

  it("leaves the focus where a person took it while a page was on its way", async () => {
    const shell = (view: ViewId | null) => (
      <>
        <button type="button">Pages</button>
        <input aria-label="Command" />
        {at(view)}
      </>
    );
    const { rerender } = render(shell(null));
    screen.getByRole("button", { name: "Pages" }).focus();
    await act(async () => rerender(shell("sessions")));
    expect(screen.getByText("Opening Sessions")).toBeInTheDocument();
    await act(() => new Promise((done) => setTimeout(done)));
    const field = screen.getByRole("textbox", { name: "Command" });
    field.focus();
    await act(async () => pages.sessions.resolve());
    const title = await screen.findByRole("heading", { level: 1, name: "Sessions" });
    expect(field).toHaveFocus();
    // It is there now, and whoever comes back to it is led to its title.
    await act(async () => rerender(shell(null)));
    await act(async () => rerender(shell("sessions")));
    expect(title).toHaveFocus();
  });

  it("keeps what was typed behind a thread and behind another view", async () => {
    const user = userEvent.setup();
    const { rerender } = render(at("settings"));
    await user.type(await screen.findByRole("textbox", { name: "Draft" }), "Half A Word");
    await act(async () => rerender(at(null)));
    expect(screen.queryByRole("main")).toBeNull();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => rerender(at("tools")));
    await act(async () => rerender(at("settings")));
    expect(screen.getByRole("textbox", { name: "Draft" })).toHaveValue("Half A Word");
  });

  it("draws the graph for a thread that changes only while it is on screen", async () => {
    const onAct = vi.fn();
    const moved = (view: ViewId | null, now: number) => (
      <FullView view={view} doors={doors} threads={{ ...threads, now }} waiting={0} onAct={onAct} />
    );
    const { rerender } = render(moved("swarm", 1));
    await screen.findByRole("heading", { level: 1, name: "Swarm" });
    await act(async () => rerender(moved("swarm", 2)));
    expect(drawn).toHaveBeenLastCalledWith(2);
    await act(async () => rerender(moved(null, 3)));
    await act(async () => rerender(moved(null, 4)));
    expect(drawn).not.toHaveBeenCalledWith(3);
    expect(drawn).not.toHaveBeenCalledWith(4);
    await act(async () => rerender(moved("swarm", 5)));
    expect(drawn).toHaveBeenLastCalledWith(5);
  });

  it("lets one page break alone", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { rerender } = render(at("settings"));
    await screen.findByRole("textbox", { name: "Draft" });
    await act(async () => rerender(at("tools")));
    expect(within(screen.getByRole("main")).getByRole("alert")).toBeInTheDocument();
    await act(async () => rerender(at("settings")));
    expect(screen.getByRole("textbox", { name: "Draft" })).toBeVisible();
  });
});
