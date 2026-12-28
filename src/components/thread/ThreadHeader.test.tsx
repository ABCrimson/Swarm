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
        thread={row}
        rows={new Map()}
        onBack={onBack}
        onAct={vi.fn()}
      />,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Back To Threads" }));
    expect(onBack).toHaveBeenCalledOnce();
  });
});
