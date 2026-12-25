import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { TopBar } from "#components/layout/TopBar";
import { DEFAULT_KEYBINDINGS } from "#lib/keybindings";
import { publishToolApprovals } from "#lib/tool-approvals";
import { Workers } from "#pages/Workers";
import { useAgentSessionStore } from "#store/agent-sessions";
import type { Worker } from "#store/types";
import {
  detailPanelOpenAtom,
  detailTabAtom,
  graphViewAtom,
  keybindingsAtom,
  selectedWorkerIdAtom,
} from "#store/ui";
import { useWorkerStore } from "#store/workers";

vi.mock(import("#components/graph/WorkerGraph"), () => ({
  WorkerGraph: () => <p>Graph View</p>,
}));
vi.mock(import("#components/graph/WorkerDetail"), () => ({
  WorkerDetail: ({ worker }: { worker: Worker }) => <p>Detail Of {worker.name}</p>,
}));
vi.mock(import("#components/ai/WorkerAIPanel"), async () => {
  const { useState } = await import("react");
  return {
    WorkerAIPanel: () => {
      const [draft, setDraft] = useState("");
      return (
        <input aria-label="Chat Draft" value={draft} onChange={(e) => setDraft(e.target.value)} />
      );
    },
  };
});
vi.mock(import("#components/ship/ShipPanel"), () => ({ ShipPanel: () => <p>Ship View</p> }));
vi.mock(import("#components/graph/CausalityPanel"), () => ({ CausalityPanel: () => <></> }));
vi.mock(import("#components/worker/SpawnWorkerDialog"), () => ({
  SpawnWorkerDialog: () => <p>Spawn Dialog Open</p>,
}));

const store = getDefaultStore();
const ID = "0f5b8f5e-7a41-4a8e-9a53-1c1f7e0d9a11";
const OTHER_ID = "5d0c2a7e-3b1f-4c9d-8e2a-6f4b1a9c0d22";

function addWorker(patch: Partial<Worker> = {}): Worker {
  const worker: Worker = {
    id: ID,
    state: "running",
    name: "Builder",
    startedAt: "2026-09-23T00:00:00Z",
    ...patch,
  };
  useWorkerStore.setState({ workers: new Map([[worker.id, worker]]) });
  return worker;
}

beforeEach(() => {
  useWorkerStore.setState({ workers: new Map() });
  store.set(graphViewAtom, "graph");
  store.set(detailPanelOpenAtom, false);
  store.set(detailTabAtom, "detail");
  store.set(selectedWorkerIdAtom, null);
  store.set(keybindingsAtom, DEFAULT_KEYBINDINGS);
});

describe("Workers — view tabs", () => {
  it("is a tablist whose tabs control their panels", async () => {
    const user = userEvent.setup();
    render(<Workers />);

    const tablist = screen.getByRole("tablist", { name: "Worker View" });
    const graphTab = within(tablist).getByRole("tab", { name: "Graph" });
    expect(graphTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel", { name: "Graph" })).toHaveTextContent("Graph View");

    await user.click(within(tablist).getByRole("tab", { name: "List" }));

    expect(store.get(graphViewAtom)).toBe("list");
    expect(screen.getByRole("tabpanel", { name: "List" })).toHaveTextContent("No Workers Running");
  });

  it("switches views with the remappable shortcut", async () => {
    const user = userEvent.setup();
    render(<Workers />);

    await user.keyboard("{Control>}{Shift>}g{/Shift}{/Control}");
    expect(store.get(graphViewAtom)).toBe("list");

    store.set(keybindingsAtom, { ...DEFAULT_KEYBINDINGS, graphToggle: "alt+v" });
    await user.keyboard("{Alt>}v{/Alt}");
    expect(store.get(graphViewAtom)).toBe("graph");
  });

  it("puts the one Spawn Worker button in the empty list, and it opens the dialog", async () => {
    const user = userEvent.setup();
    store.set(graphViewAtom, "list");
    render(<Workers />);

    // No workers: the header drops its button, so the empty state holds the only one.
    expect(screen.getAllByRole("button", { name: "Spawn Worker" })).toHaveLength(1);
    const list = screen.getByRole("tabpanel", { name: "List" });
    expect(list).toHaveTextContent("Spawn A Worker To See It Listed");
    await user.click(within(list).getByRole("button", { name: "Spawn Worker" }));
    expect(screen.getByText("Spawn Dialog Open")).toBeInTheDocument();
  });

  it("keeps a view mounted after the command palette switched to it", () => {
    render(<Workers />);
    // The palette sets the atom directly, bypassing the tab bar.
    act(() => store.set(graphViewAtom, "list"));
    act(() => store.set(graphViewAtom, "graph"));

    const listTab = screen.getByRole("tab", { name: "List" });
    const listPanel = document.getElementById(listTab.getAttribute("aria-controls") ?? "");
    expect(listPanel).toHaveTextContent("No Workers Running");
  });
});

describe("Workers — list and detail panel", () => {
  it("opens the detail panel for a clicked worker and marks it current", async () => {
    const user = userEvent.setup();
    addWorker();
    store.set(graphViewAtom, "list");
    render(<Workers />);

    const row = screen.getByRole("button", { name: /Builder/ });
    await user.click(row);

    expect(row).toHaveAttribute("aria-current", "true");
    const details = screen.getByRole("complementary", { name: "Worker Details" });
    expect(within(details).getByRole("tabpanel", { name: "Detail" })).toHaveTextContent(
      "Detail Of Builder",
    );
  });

  it("disables Ship without a worktree and keeps the chat draft across tab switches", async () => {
    const user = userEvent.setup();
    addWorker();
    store.set(selectedWorkerIdAtom, ID);
    store.set(detailPanelOpenAtom, true);
    render(<Workers />);

    const panels = screen.getByRole("tablist", { name: "Worker Panels" });
    const ship = within(panels).getByRole("tab", { name: "Ship" });
    expect(ship).toBeDisabled();
    expect(document.getElementById(ship.getAttribute("aria-controls") ?? "")).not.toBeNull();

    await user.click(within(panels).getByRole("tab", { name: "AI Chat" }));
    await user.type(screen.getByLabelText("Chat Draft"), "half a thought");
    await user.click(within(panels).getByRole("tab", { name: "Detail" }));
    await user.click(within(panels).getByRole("tab", { name: "AI Chat" }));

    expect(screen.getByLabelText("Chat Draft")).toHaveValue("half a thought");
  });

  it("does not carry one worker's chat draft over to another worker", async () => {
    const user = userEvent.setup();
    addWorker();
    useWorkerStore.setState(({ workers }) => ({
      workers: new Map(workers).set(OTHER_ID, {
        id: OTHER_ID,
        state: "idle",
        name: "Reviewer",
        startedAt: "2026-09-23T00:00:00Z",
      }),
    }));
    store.set(graphViewAtom, "list");
    render(<Workers />);

    await user.click(screen.getByRole("button", { name: /Builder/ }));
    await user.click(screen.getByRole("tab", { name: "AI Chat" }));
    await user.type(screen.getByLabelText("Chat Draft"), "for builder only");
    await user.click(screen.getByRole("tab", { name: "Detail" }));
    await user.click(screen.getByRole("button", { name: /Reviewer/ }));
    await user.click(screen.getByRole("tab", { name: "AI Chat" }));

    expect(screen.getByLabelText("Chat Draft")).toHaveValue("");
  });

  it("offers Ship for a worker with a worktree", async () => {
    const user = userEvent.setup();
    addWorker({ worktreePath: "/tmp/wt", branch: "swarm/builder-0f5b8f5e" });
    store.set(selectedWorkerIdAtom, ID);
    store.set(detailPanelOpenAtom, true);
    render(<Workers />);

    await user.click(screen.getByRole("tab", { name: "Ship" }));

    expect(screen.getByRole("tabpanel", { name: "Ship" })).toHaveTextContent("Ship View");
  });
});

describe("Workers — model badge", () => {
  it("names the model that answers on the list row", () => {
    const { setSession, changeModel, removeSession } = useAgentSessionStore.getState();
    setSession(ID, {
      workerId: ID,
      provider: "codex",
      sessionKey: "thread",
      model: "model-a",
      cwd: "/repo",
      capabilities: {
        partialDeltas: true,
        resume: true,
        nativeCost: false,
        permissionModes: [],
        cancelGranularity: "graceful",
        interruptMidturn: false,
        worktreeAware: true,
        interactivePermissions: true,
      },
    });
    onTestFinished(() => act(() => removeSession(ID)));
    addWorker();
    store.set(graphViewAtom, "list");
    render(<Workers />);
    expect(screen.getByTitle("Codex, model-a")).toBeInTheDocument();

    act(() =>
      changeModel({
        workerId: ID,
        turnId: "t1",
        from: "model-a",
        to: "model-b",
        scope: "turn",
        reason: "highRiskCyberActivity",
      }),
    );
    expect(screen.getByTitle("Codex, model-b")).toBeInTheDocument();
  });
});

describe("Workers — waiting approvals", () => {
  const call = { id: "r1", tool: "run_command", input: {}, sessionAllowed: true, workerId: ID };
  afterEach(() => act(() => publishToolApprovals([])));

  it("marks the waiting worker's row instead of its state, until the answer", () => {
    addWorker();
    store.set(graphViewAtom, "list");
    render(<Workers />);
    const row = screen.getByRole("button", { name: /Builder/ });
    expect(row).toHaveTextContent("Running");

    act(() => publishToolApprovals([call]));
    expect(row).toHaveTextContent("Needs Approval");
    expect(row).not.toHaveTextContent("Running");

    act(() => publishToolApprovals([]));
    expect(row).toHaveTextContent("Running");
  });

  it("opens the waiting worker on AI Chat from the top bar", async () => {
    const user = userEvent.setup();
    addWorker();
    publishToolApprovals([call]);
    render(
      <>
        <TopBar />
        <Workers />
      </>,
    );
    expect(screen.queryByRole("tab", { name: "AI Chat" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "1 Worker Needs Approval" }));

    expect(store.get(selectedWorkerIdAtom)).toBe(ID);
    expect(screen.getByRole("tab", { name: "AI Chat" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Chat Draft")).toBeVisible();
  });
});

describe("Workers — Trojan Source", () => {
  it("shows a list row's name and branch with bidi overrides as escaped data", async () => {
    addWorker({ name: "a\u202Eb", branch: "swarm/c\u202Ed" });
    store.set(graphViewAtom, "list");
    render(<Workers />);

    const panel = screen.getByRole("tabpanel", { name: "List" });
    expect(within(panel).getByText(String.raw`a\u202Eb`)).toBeInTheDocument();
    const branch = within(panel).getByText(String.raw`swarm/c\u202Ed`);
    expect(branch.closest("[title]")).toHaveAttribute("title", String.raw`swarm/c\u202Ed`);
    expect(panel.textContent).not.toContain("\u202E");
  });
});
