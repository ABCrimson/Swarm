import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Panel } from "#components/panel/Panel";
import type { FeedState } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import type { PanelTab } from "#store/places";

const thread: ThreadRow = {
  id: "a",
  title: "Tides",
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
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
};
const onClose = vi.fn();
const state: FeedState = {
  status: "ready",
  error: null,
  recording: foldLog([], 0),
  earlier: null,
  loadingEarlier: false,
  earlierError: null,
};
const read = { loadEarlier: vi.fn(), retry: vi.fn() };
const log = {
  ...read,
  earlier: false,
  loadingEarlier: false,
  earlierError: null,
  loading: false,
  error: null,
  unread: false,
  torn: false,
  closing: false,
};
function Open() {
  const [tab, setTab] = useState<PanelTab>("why");
  return (
    <Panel
      {...{ thread, tab, log, onClose }}
      swarm={{ state, ...read }}
      rows={new Map([["a", thread]])}
      recording={foldLog([], 0)}
      turns={[]}
      selected={null}
      onTab={setTab}
      onGo={() => {}}
    />
  );
}

beforeEach(() => {
  onClose.mockReset();
});

describe("Panel", () => {
  it("lists only the tabs there are, of which one is a stop", () => {
    render(<Open />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map(({ textContent }) => textContent)).toEqual(["Why", "Family"]);
    expect(tabs.map(({ tabIndex }) => tabIndex)).toEqual([0, -1]);
    expect(screen.getByRole("tabpanel", { name: "Why" })).toHaveTextContent("Nothing Selected.");
  });

  it("goes round the tabs with the arrows, and down into what is shown", async () => {
    const user = userEvent.setup();
    render(<Open />);
    screen.getByRole("tab", { name: "Why" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Family", selected: true })).toHaveFocus();
    expect(screen.getByRole("tabpanel", { name: "Family" })).toBeVisible();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Why", selected: true })).toHaveFocus();
    await user.keyboard("{End}{ArrowDown}");
    expect(screen.getByRole("tabpanel", { name: "Family" })).toHaveFocus();
  });

  it("draws a tab once it was visited, and keeps it", async () => {
    const user = userEvent.setup();
    const { container } = render(<Open />);
    const bodies = () => container.querySelectorAll(".panel-body");
    expect(bodies()).toHaveLength(1);
    await user.click(screen.getByRole("tab", { name: "Family" }));
    const [why] = bodies();
    expect(bodies()).toHaveLength(2);
    expect(why).not.toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Why" }));
    expect(bodies()[0]).toBe(why);
    expect(why).toBeVisible();
  });

  it("closes by its button", async () => {
    render(<Open />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Close The Panel" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
