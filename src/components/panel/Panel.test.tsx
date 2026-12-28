import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Panel } from "#components/panel/Panel";
import type { Changes } from "#hooks/useChanges";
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
const file = {
  path: "fit.py",
  previousPath: null,
  status: "modified",
  insertions: 1,
  deletions: 1,
  binary: false,
  untracked: false,
  withheld: null,
} as const;
const changes: Changes = {
  list: {
    baseCommit: "0",
    headCommit: "1",
    files: [file],
    notCompared: [],
    truncated: false,
    whyTruncated: null,
  },
  seal: null,
  preflight: null,
  preflightError: null,
  isCurrent: true,
  isAfterShip: true,
  mode: "all",
  setMode: () => {},
  open: new Map([
    [
      "fit.py",
      { patch: { text: "@@ -1 +1 @@\n-a\n+b\n", truncated: false }, error: null, seal: null },
    ],
  ]),
  toggle: () => {},
  reading: false,
  error: null,
  offered: true,
  read: async () => {},
};
function Open({ in: One = Panel }: { readonly in?: typeof Panel }) {
  const [tab, setTab] = useState<PanelTab>("why");
  const [wide, setWide] = useState(false);
  return (
    <One
      {...{ thread, tab, log, changes, wide, onClose }}
      stand={{ kind: "none" }}
      lack={null}
      onReadLog={() => {}}
      busy={null}
      onDraft={() => {}}
      toShip={false}
      onShip={() => {}}
      toFile={null}
      onFile={() => {}}
      onOpenFile={() => {}}
      onWide={setWide}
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
    expect(tabs.map(({ textContent }) => textContent)).toEqual([
      "Why",
      "Changes",
      "Files",
      "Commands",
      "Family",
    ]);
    expect(tabs.map(({ tabIndex }) => tabIndex)).toEqual([0, -1, -1, -1, -1]);
    expect(screen.getByRole("tabpanel", { name: "Why" })).toHaveTextContent("Nothing Selected.");
  });

  it("goes round the tabs with the arrows, and down into what is shown", async () => {
    const user = userEvent.setup();
    render(<Open />);
    screen.getByRole("tab", { name: "Why" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Changes", selected: true })).toHaveFocus();
    for (const name of ["Files", "Commands", "Family"]) {
      await user.keyboard("{ArrowRight}");
      expect(screen.getByRole("tab", { name, selected: true })).toHaveFocus();
      expect(screen.getByRole("tabpanel", { name })).toBeVisible();
    }
    expect(screen.getByRole("tabpanel", { name: "Family" })).toBeVisible();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Why", selected: true })).toHaveFocus();
    await user.keyboard("{End}{ArrowDown}");
    expect(screen.getByRole("tabpanel", { name: "Family" })).toHaveFocus();
  });

  it("shows what was touched and what ran, and says when the log is not here", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Open />);
    await user.click(screen.getByRole("tab", { name: "Files" }));
    expect(await screen.findByText("No Files Were Touched")).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Commands" }));
    expect(await screen.findByText("No Commands Were Run")).toBeVisible();
    rerender(<Open in={(props) => <Panel {...props} recording={null} />} />);
    await user.click(screen.getByRole("tab", { name: "Commands" }));
    expect(screen.getByText("Reading The Log")).toBeVisible();
  });

  it("leads from a touched file to its lines, and nowhere without a worktree", async () => {
    const user = userEvent.setup();
    const write = { seq: 1, at: 0, worker: "a", path: "fit.py", file: "/r/w/fit.py", distinct: 1 };
    const recording = { ...foldLog([], 0), files: [write] };
    for (const worktreePath of ["/r/w", null]) {
      const of = { ...thread, worktreePath };
      const { unmount } = render(
        <Open in={(props) => <Panel {...props} {...{ recording }} thread={of} />} />,
      );
      await user.click(screen.getByRole("tab", { name: "Files" }));
      expect(await screen.findByRole("button", { name: /^fit\.py/ })).toBeVisible();
      const way = screen.queryByRole("button", { name: "Changes Of fit.py" });
      expect(way === null).toBe(worktreePath === null);
      unmount();
    }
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

  it("brings the chosen tab into sight in a row that is too narrow for all", async () => {
    const seen: string[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      seen.push(this.textContent ?? "");
    });
    render(<Open />);
    await userEvent.setup().click(screen.getByRole("tab", { name: "Family" }));
    expect(seen).toEqual(["Why", "Family"]);
  });

  it("a tab whose chunk does not come says so, and the others stay", async () => {
    vi.resetModules();
    vi.doMock("#components/panel/Changes", () => {
      throw new Error("Gone");
    });
    const { Panel: Broken } = await import("#components/panel/Panel");
    const user = userEvent.setup();
    render(<Open in={Broken} />);
    await user.click(screen.getByRole("tab", { name: "Changes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This Tab Could Not Be Loaded.");
    await user.click(screen.getByRole("tab", { name: "Why" }));
    expect(screen.getByRole("tabpanel", { name: "Why" })).toHaveTextContent("Nothing Selected.");
    vi.doUnmock("#components/panel/Changes");
  });

  it("Changes stays mounted and keeps its open files while another tab is shown", async () => {
    const user = userEvent.setup();
    render(<Open />);
    await user.click(screen.getByRole("tab", { name: "Changes" }));
    const lines = await screen.findByRole("region", { name: "Changes Of fit.py" });
    await user.click(screen.getByRole("tab", { name: "Family" }));
    expect(lines).toBeInTheDocument();
    expect(lines).not.toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Changes" }));
    expect(screen.getByRole("region", { name: "Changes Of fit.py" })).toBe(lines);
    expect(lines).toBeVisible();
  });

  it("Wider lays the panel over the thread and Narrower brings it back, with the focus on that button", async () => {
    const user = userEvent.setup();
    render(<Open />);
    const panel = screen.getByRole("complementary", { name: "Panel" });
    expect(panel).toHaveAttribute("data-wide", "false");
    await user.click(screen.getByRole("button", { name: "Wider" }));
    expect(panel).toHaveAttribute("data-wide", "true");
    expect(screen.getByRole("button", { name: "Narrower" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(panel).toHaveAttribute("data-wide", "false");
    expect(screen.getByRole("button", { name: "Wider" })).toHaveFocus();
  });

  it("closes by its button", async () => {
    render(<Open />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Close The Panel" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
