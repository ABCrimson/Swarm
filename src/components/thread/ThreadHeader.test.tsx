// The popover of the menu.
import "#test/top-layer-shim";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ThreadHeader } from "#components/thread/ThreadHeader";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";

const row: ThreadRow = {
  id: "11111111-2222-4333-8444-555555555555",
  title: "Tides\u202E",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "idle", since: 0 },
  unheard: false,
  family: "idle",
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: null,
  branch: "swarm/tides",
  inHome: false,
  baseCommit: null,
  provider: "claude_code",
  model: "claude-opus-5-6",
  tier: null,
  open: true,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
};

describe("ThreadHeader", () => {
  it("names the thread, what runs it and its branch, spelled", () => {
    render(
      <ThreadHeader
        panelOpen={false}
        onPanel={() => {}}
        onChanges={() => {}}
        thread={row}
        rows={new Map()}
        onBack={vi.fn()}
        onAct={vi.fn()}
      />,
    );
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Tides\\u202E");
    const header = screen.getByRole("banner");
    expect(header).toHaveTextContent("Claude Code Opus 5.6");
    expect(screen.getByTitle("claude-opus-5-6")).toBeVisible();
    expect(header).toHaveTextContent("swarm/tides");
  });

  it("claims nothing that was not recorded", () => {
    render(
      <ThreadHeader
        panelOpen={false}
        onPanel={() => {}}
        onChanges={() => {}}
        thread={{ ...row, provider: null, model: null, branch: null }}
        rows={new Map()}
        onBack={vi.fn()}
        onAct={vi.fn()}
      />,
    );
    expect(screen.getByRole("banner")).not.toHaveTextContent(/null|undefined|Unknown/);
    expect(document.querySelector("code")).toBeNull();
  });

  it("leads back to the list where one column is all there is", async () => {
    const onBack = vi.fn();
    render(
      <ThreadHeader
        panelOpen={false}
        onPanel={() => {}}
        onChanges={() => {}}
        thread={row}
        rows={new Map()}
        onBack={onBack}
        onAct={vi.fn()}
      />,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Back To Threads" }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  type Props = React.ComponentProps<typeof ThreadHeader>;
  const onChanges = vi.fn();
  const onPanel = vi.fn();
  const header = (over: Partial<Props>) =>
    render(
      <ThreadHeader
        panelOpen={false}
        onPanel={onPanel}
        onChanges={onChanges}
        thread={{ ...row, worktreePath: "/r/w" }}
        rows={new Map()}
        onBack={vi.fn()}
        onAct={vi.fn()}
        {...over}
      />,
    );
  const COUNTS = { added: 70, removed: 15, files: 3, partly: false, ship: null } as const;

  it.each([
    [
      { added: 70, removed: 15, files: 3 },
      "+70 \u221215",
      "Changes: 3 Files, 70 Added, 15 Removed",
    ],
    [
      { added: 70, removed: 15, files: 3, partly: true },
      "+70 \u221215",
      "Changes: 3 Files, At Least 70 Added, 15 Removed",
    ],
    [
      { added: null, removed: null, files: 2, partly: true },
      "2 Files",
      "Changes: 2 Files, Lines Not Counted",
    ],
    [{ added: 1200, removed: 0, files: 1 }, "+1,200", "Changes: 1 File, 1,200 Added"],
    [{ added: 0, removed: 0, files: 1 }, "1 File", "Changes: 1 File"],
  ])("says %o in letters and in words", (counts, shown, name) => {
    header({ changes: { partly: false, ship: null, ...counts } });
    expect(screen.getByRole("button", { name }).textContent).toBe(shown);
  });

  it("claims nothing about a thread whose changes were not read", () => {
    header({});
    expect(screen.queryByRole("button", { name: /Changes/ })).toBeNull();
    expect(document.body).not.toHaveTextContent(/No Changes|\+0/);
  });

  it("claims nothing where nothing changed", () => {
    header({ changes: { ...COUNTS, added: null, removed: null, files: 0 } });
    expect(screen.queryByRole("button", { name: /Changes/ })).toBeNull();
    expect(screen.getByRole("banner")).not.toHaveTextContent(/\b0\b|File/);
  });

  it("opens Changes by its counts, and closes them by the same press", async () => {
    const user = userEvent.setup();
    const { unmount } = header({ changes: COUNTS });
    const counts = () => screen.getByRole("button", { name: /^Changes:/ });
    expect(counts()).toHaveAttribute("aria-expanded", "false");
    await user.click(counts());
    expect(onChanges).toHaveBeenCalledExactlyOnceWith(false);
    unmount();
    header({ changes: COUNTS, panelOpen: true, changesOpen: true });
    expect(counts()).toHaveAttribute("aria-expanded", "true");
    await user.click(counts());
    expect(onPanel).toHaveBeenCalledOnce();
    expect(onChanges).toHaveBeenCalledOnce();
  });

  it.each([
    ["offer", "Ship"],
    ["rejected", "Push Rejected"],
    ["failed", "Not Shipped"],
    ["committed", "Committed, Not Pushed"],
  ] as const)("leads from %s to the foot", async (ship, name) => {
    header({ changes: { ...COUNTS, ship } });
    await userEvent.setup().click(screen.getByRole("button", { name }));
    expect(onChanges).toHaveBeenCalledExactlyOnceWith(true);
  });

  it.each([
    ["shipped", "Shipped"],
    ["shipping", "Shipping"],
    ["awaiting", "Awaiting Confirmation"],
  ] as const)("says %s and offers nothing", (ship, words) => {
    header({ changes: { ...COUNTS, ship } });
    expect(screen.getByText(words)).toBeVisible();
    expect(screen.queryByRole("button", { name: words })).toBeNull();
  });

  it("holds the ship in its menu where its head has no room for it", async () => {
    const user = userEvent.setup();
    const { unmount } = header({ changes: { ...COUNTS, ship: "offer" } });
    const drawn = vi.fn(() => true);
    Object.assign(screen.getByRole("button", { name: "Ship" }), { checkVisibility: drawn });
    await user.click(screen.getByRole("button", { name: "Thread Menu" }));
    expect(screen.queryByRole("menuitem", { name: "Ship" })).toBeNull();
    await user.keyboard("{Escape}");
    unmount();
    header({ changes: { ...COUNTS, ship: "offer" } });
    Object.assign(screen.getByRole("button", { name: "Ship" }), { checkVisibility: () => false });
    await user.click(screen.getByRole("button", { name: "Thread Menu" }));
    const names = screen.getAllByRole("menuitem").map(({ textContent }) => textContent);
    expect(names.slice(4, 6)).toEqual(["Ship", "Changes, +70 \u221215"]);
    await user.click(screen.getByRole("menuitem", { name: "Ship" }));
    expect(onChanges).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("holds the changes in its menu too, with the same figures", async () => {
    const user = userEvent.setup();
    const { unmount } = header({ changes: COUNTS });
    await user.click(screen.getByRole("button", { name: "Thread Menu" }));
    const names = screen.getAllByRole("menuitem").map(({ textContent }) => textContent);
    expect(names.slice(4, 6)).toEqual(["Changes, +70 \u221215", "Thread Details"]);
    await user.click(screen.getByRole("menuitem", { name: /^Changes/ }));
    expect(onChanges).toHaveBeenCalledExactlyOnceWith(false);
    unmount();
    const { unmount: gone } = header({});
    await user.click(screen.getByRole("button", { name: "Thread Menu" }));
    expect(screen.getByRole("menuitem", { name: "Changes" })).toBeVisible();
    gone();
    header({ thread: row });
    await user.click(screen.getByRole("button", { name: "Thread Menu" }));
    expect(screen.queryByRole("menuitem", { name: /^Changes/ })).toBeNull();
  });
});
