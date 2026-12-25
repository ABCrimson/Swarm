import "#test/top-layer-shim";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KillWorkerDialog } from "#components/worker/KillWorkerDialog";
import { useRequestKill } from "#hooks/useRequestKill";
import { useAgentSessionStore } from "#store/agent-sessions";
import type { Worker } from "#store/types";
import { killRequestAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";

const ID = "a0000000-0000-4000-8000-0000000000a1";

function addWorker(overrides: Partial<Worker> = {}): void {
  useWorkerStore.getState().addWorker({
    id: ID,
    name: "Lint Fixer",
    state: "running",
    startedAt: new Date(0).toISOString(),
    ...overrides,
  });
}

function startSession(): void {
  useAgentSessionStore.getState().setSession(ID, {
    workerId: ID,
    provider: "claude_code",
    sessionKey: "sess-1",
    model: "sonnet",
    cwd: "/repo",
    capabilities: {
      partialDeltas: true,
      resume: true,
      nativeCost: true,
      permissionModes: [],
      cancelGranularity: "graceful",
      interruptMidturn: false,
      worktreeAware: true,
      interactivePermissions: true,
    },
  });
}

/** A surface that asks to kill the worker. */
function Asker({ run }: { readonly run: () => void }): React.ReactElement {
  const requestKill = useRequestKill();
  return (
    <button type="button" onClick={() => requestKill(ID, run)}>
      Ask
    </button>
  );
}

/** Renders {@link Asker} next to the dialog and presses its button. */
async function askToKill() {
  const run = vi.fn<() => void>();
  render(
    <>
      <Asker run={run} />
      <KillWorkerDialog />
    </>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Ask" }));
  return { run, user };
}

beforeEach(() => {
  getDefaultStore().set(killRequestAtom, null);
  useWorkerStore.setState(useWorkerStore.getInitialState(), true);
  useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
});

describe("KillWorkerDialog", () => {
  it("names the worker and what ends, and runs the kill only once confirmed", async () => {
    addWorker();
    startSession();
    const { run, user } = await askToKill();

    const dialog = screen.getByRole("alertdialog", { name: "Kill Lint Fixer?" });
    expect(dialog).toHaveAccessibleDescription("Its Terminal And Agent Session End.");
    expect(run).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Kill Worker" }));

    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("says a worktree's uncommitted changes are kept", async () => {
    addWorker({ worktreePath: "/repo/.worktrees/w" });
    await askToKill();

    expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(
      "Its Terminal Ends. Uncommitted Changes In Its Worktree Are Kept.",
    );
  });

  it("kills nothing on Cancel", async () => {
    addWorker();
    const { run, user } = await askToKill();

    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(getDefaultStore().get(killRequestAtom)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("goes away with a worker that leaves by itself, and does not come back for a later one", async () => {
    addWorker();
    const { run } = await askToKill();

    act(() => useWorkerStore.getState().removeWorker(ID));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    act(() => addWorker());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(run).not.toHaveBeenCalled();
  });

  it("kills an errored worker without a session at once", async () => {
    addWorker({ state: "error" });
    const { run } = await askToKill();

    expect(run).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("still asks for an errored worker whose agent session is live", async () => {
    addWorker({ state: "error" });
    startSession();
    const { run } = await askToKill();

    expect(run).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog")).toBeVisible();
  });

  it("shows a bidi override in the worker's name as escaped data", async () => {
    addWorker({ name: "a\u202Eb" });
    await askToKill();

    expect(screen.getByRole("alertdialog", { name: String.raw`Kill a\u202Eb?` })).toBeVisible();
  });
});
