// ── WorkerDetail Tests ──────────────────────────────
//
// The detail panel's controls (Pause/Resume/Kill as shared Pills, Title
// Case names, state-dependent disabling), the IPC each one reaches, the
// optimistic state holding while that IPC is in flight, the worktree
// opener (desktop only), the escape-stripped output preview and the
// Related Workers lineage list (rows as buttons, Tab order, selection,
// paging, the failed count).

// Kill's question is a native modal dialog (see the shim's header).
import "#test/top-layer-shim";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore, useAtomValue } from "jotai";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkerDetail } from "#components/graph/WorkerDetail";
import { KillWorkerDialog } from "#components/worker/KillWorkerDialog";
import { useProvenanceStore } from "#store/provenance";
import type { Worker } from "#store/types";
import { detailPanelOpenAtom, selectedWorkerIdAtom } from "#store/ui";
import { OUTPUT_BUFFER_CHARS, useWorkerStore } from "#store/workers";

// The IPC wrappers useWorker calls, the worktree opener, and the
// transport check that gates it.
const tauri = vi.hoisted(() => ({
  pauseWorker: vi.fn(async (_id: string) => {}),
  resumeWorker: vi.fn(async (_id: string) => {}),
  killWorker: vi.fn(async (_id: string) => {}),
  openWorkerDirectory: vi.fn(async (_workerId: string) => {}),
  isTauri: vi.fn(() => true),
}));
vi.mock(import("#lib/tauri"), () => tauri);
const {
  pauseWorker: mockPauseWorker,
  resumeWorker: mockResumeWorker,
  killWorker: mockKillWorker,
} = tauri;

function createWorker(overrides?: Partial<Worker>): Worker {
  return {
    id: crypto.randomUUID(),
    state: "running",
    name: "test-worker",
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

function resetStore(): void {
  act(() => {
    const state = useWorkerStore.getState();
    for (const [id] of state.workers) {
      state.removeWorker(id);
    }
    useProvenanceStore.getState().reset();
  });
}

function seedWorker(worker: Worker): void {
  act(() => {
    useWorkerStore.getState().addWorker(worker);
  });
}

describe("WorkerDetail", () => {
  beforeEach(resetStore);
  afterEach(() => {
    resetStore();
  });

  it('renders Kill as a real, interactive button with data-tone="danger"', () => {
    const worker = createWorker();
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    const killButton = screen.getByRole("button", { name: "Kill" });
    expect(killButton.tagName).toBe("BUTTON");
    expect(killButton).toHaveAttribute("data-tone", "danger");
    expect(killButton).toHaveAttribute("data-interactive", "true");
  });

  it("invokes the kill IPC handler once Kill is confirmed", async () => {
    const user = userEvent.setup();
    const worker = createWorker();
    seedWorker(worker);
    render(
      <>
        <WorkerDetail worker={worker} />
        <KillWorkerDialog />
      </>,
    );

    await user.click(screen.getByRole("button", { name: "Kill" }));
    expect(mockKillWorker).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Kill Worker" }));

    await vi.waitFor(() => expect(mockKillWorker).toHaveBeenCalledTimes(1));
    expect(mockKillWorker).toHaveBeenCalledWith(worker.id);
  });

  it("Kill stays enabled regardless of worker state (always available)", () => {
    const worker = createWorker({ state: "idle" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.getByRole("button", { name: "Kill" })).toBeEnabled();
  });

  it("renders Pause and Resume with neutral tone", () => {
    const worker = createWorker({ state: "running" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.getByRole("button", { name: "Pause" })).toHaveAttribute("data-tone", "neutral");
    expect(screen.getByRole("button", { name: "Resume" })).toHaveAttribute("data-tone", "neutral");
  });

  it("enables Pause and disables Resume when the worker is running", () => {
    const worker = createWorker({ state: "running" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Resume" })).toBeDisabled();
  });

  it("enables Resume and disables Pause when the worker is paused", () => {
    const worker = createWorker({ state: "paused" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.getByRole("button", { name: "Resume" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Pause" })).toBeDisabled();
  });

  it("disables both Pause and Resume when the worker is idle", () => {
    const worker = createWorker({ state: "idle" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.getByRole("button", { name: "Pause" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Resume" })).toBeDisabled();
  });

  it("invokes the pause IPC handler when Pause is clicked and enabled", async () => {
    const user = userEvent.setup();
    const worker = createWorker({ state: "running" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    await user.click(screen.getByRole("button", { name: "Pause" }));

    expect(mockPauseWorker).toHaveBeenCalledWith(worker.id);
  });

  it("invokes the resume IPC handler when Resume is clicked and enabled", async () => {
    const user = userEvent.setup();
    const worker = createWorker({ state: "paused" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    await user.click(screen.getByRole("button", { name: "Resume" }));

    expect(mockResumeWorker).toHaveBeenCalledWith(worker.id);
  });

  it("does not invoke the resume IPC handler when Resume is disabled", async () => {
    const user = userEvent.setup();
    const worker = createWorker({ state: "running" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    await user.click(screen.getByRole("button", { name: "Resume" }));

    expect(mockResumeWorker).not.toHaveBeenCalled();
  });

  it("keeps Title Case accessible names for Kill, Pause, and Resume", () => {
    const worker = createWorker({ state: "running" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.getByRole("button", { name: "Kill" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument();
  });

  it("holds the optimistic state while the pause IPC is in flight", async () => {
    const user = userEvent.setup();
    const { promise, resolve } = Promise.withResolvers<void>();
    mockPauseWorker.mockReturnValueOnce(promise);
    const worker = createWorker({ state: "running" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    await user.click(screen.getByRole("button", { name: "Pause" }));

    // Still in flight: the badge already reads Paused and Resume is live.
    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resume" })).toBeEnabled();
    await act(async () => resolve());
    expect(useWorkerStore.getState().workers.get(worker.id)?.state).toBe("paused");
  });

  it("strips terminal escape sequences from the output preview", () => {
    const worker = createWorker({ output: "\u001b[1;32mok\u001b[0m\r\ndone" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.getByRole("region", { name: "Output" })).toHaveTextContent(/^Outputok\s*done$/);
  });

  it("spells out bidi controls and zero-width characters in the output preview, keeping its lines", () => {
    // A right-to-left override that would reorder "evil.sh" and a zero-width space that would hide.
    const worker = createWorker({ output: "run \u202Ehs.live\u202C\nok\u200Bdone\n\tindented" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    const shown = screen.getByRole("region", { name: "Output" }).querySelector("pre")?.textContent;
    expect(shown).toBe(
      `${String.raw`run \u202Ehs.live\u202C`}\n${String.raw`ok\u200Bdone`}\n\tindented`,
    );
  });

  // A spelled character is marked, so it never reads the same as an agent
  // that printed the backslash sequence itself; a stripped terminal sequence
  // stays stripped, never spelled.
  it("marks each spelled character in the output preview, after the terminal sequences are stripped", () => {
    const esc = String.fromCodePoint(0x1b);
    const worker = createWorker({
      output: `ok ${esc}[31m${String.fromCodePoint(0x202e)}red${esc}[0m done`,
    });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    const pre = screen.getByRole("region", { name: "Output" }).querySelector("pre");
    const escapes = [...(pre?.querySelectorAll("[data-escape]") ?? [])];
    expect(escapes.map((span) => [span.textContent, span.getAttribute("title")])).toStrictEqual([
      [`${String.fromCodePoint(0x5c)}u202E`, "Invisible Character U+202E"],
    ]);
    expect(pre?.textContent).not.toContain(esc);
    expect(pre?.textContent).not.toContain("[31m");
    expect(pre?.textContent).not.toContain(`${String.fromCodePoint(0x5c)}u001b`);
  });

  it("shows no Output region for output that holds only terminal sequences", () => {
    const esc = String.fromCodePoint(0x1b);
    const worker = createWorker({ output: `${esc}[31m${esc}[0m` });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.queryByRole("region", { name: "Output" })).toBeNull();
  });

  it("spells out a progress line's lone carriage returns in the output preview", () => {
    const worker = createWorker({ output: "10%\r20%\r30%" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    const shown = screen.getByRole("region", { name: "Output" }).querySelector("pre")?.textContent;
    expect(shown).toBe(String.raw`10%\r20%\r30%`);
  });

  it("cuts the output preview on a code point before escaping it, so neither a surrogate pair nor an escape is split", () => {
    // 2000 code units from the end of these 2001 falls between the halves
    // of the emoji; the bidi control right after it must come out whole.
    const worker = createWorker({ output: `\u{1F600}\u202E${"x".repeat(1998)}` });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    const shown = screen.getByRole("region", { name: "Output" }).querySelector("pre")?.textContent;
    expect(shown).toBe(`${String.raw`\u202E`}${"x".repeat(1998)}`);
  });

  it("shows no half sequence at the top of the preview once the output buffer drops its head", () => {
    // A full-screen program's output: a link, a long title and no line
    // break. The buffer's plain cut falls inside the link's URL.
    const link = "\u001b]8;;https://example.com/a\u001b\\docs\u001b]8;;\u001b\\";
    const title = `\u001b]0;${"t".repeat(OUTPUT_BUFFER_CHARS - link.length)}\u0007`;
    const worker = createWorker();
    seedWorker(worker);
    act(() => {
      useWorkerStore.getState().appendOutput(worker.id, `${link}${title} done`);
    });
    const stored = useWorkerStore.getState().workers.get(worker.id);
    expect(stored?.output?.length).toBeLessThan(`${link}${title} done`.length);
    render(<WorkerDetail worker={stored ?? worker} />);

    const shown = screen.getByRole("region", { name: "Output" }).querySelector("pre")?.textContent;
    expect(shown).toBe("docs done");
  });

  // ── Worktree isolation rows ──────────────────────────────────────

  it("shows no Branch or Worktree row for a worker spawned without isolation", () => {
    const worker = createWorker();
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.queryByText("Branch")).not.toBeInTheDocument();
    expect(screen.queryByText("Worktree")).not.toBeInTheDocument();
  });

  it("shows Branch and Worktree rows for an isolated worker", () => {
    const worker = createWorker({
      branch: "swarm/research-agent-11112222",
      worktreePath: "/home/user/.swarm/worktrees/repo-abcd1234/w-11112222",
    });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.getByText("Branch")).toBeInTheDocument();
    expect(screen.getByText("swarm/research-agent-11112222")).toBeInTheDocument();
    expect(screen.getByText("Worktree")).toBeInTheDocument();
    expect(
      screen.getByText("/home/user/.swarm/worktrees/repo-abcd1234/w-11112222"),
    ).toBeInTheDocument();
  });

  it("shows a Windows worktree path single-backslashed in the row and its tooltip, with escapes still spelled", () => {
    const worker = createWorker({
      branch: String.raw`swarm\agent`,
      worktreePath: "C:\\Users\\me\\.swarm\\a\u202Eb\\new",
    });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    const shown = String.raw`C:\Users\me\.swarm\a<U+202E>b\new`;
    expect(screen.getByText(shown)).toHaveAttribute("title", shown);
    // A branch name is free text: the strict form keeps its backslash doubled.
    expect(screen.getByText(String.raw`swarm\\agent`)).toBeInTheDocument();
  });

  it("opens the worker's own worktree folder by worker id when clicked", async () => {
    const user = userEvent.setup();
    const worker = createWorker({
      branch: "swarm/agent-11112222",
      worktreePath: "/home/user/.swarm/worktrees/repo-abcd1234/w-11112222",
    });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    await user.click(screen.getByText("/home/user/.swarm/worktrees/repo-abcd1234/w-11112222"));

    expect(tauri.openWorkerDirectory).toHaveBeenCalledExactlyOnceWith(worker.id);
  });

  it("surfaces an opener rejection as a Title Case error toast", async () => {
    const user = userEvent.setup();
    tauri.openWorkerDirectory.mockRejectedValueOnce(
      new Error("Refusing To Open The Worktree: It Is Not A Directory.\u202E"),
    );
    const worker = createWorker({
      worktreePath: "/home/user/.swarm/worktrees/repo-abcd1234/w-33334444",
    });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    await user.click(screen.getByText("/home/user/.swarm/worktrees/repo-abcd1234/w-33334444"));

    expect(toast.error).toHaveBeenCalledWith(
      String.raw`Could Not Open Worktree: Refusing To Open The Worktree: It Is Not A Directory.\u202E`,
    );
  });

  it("shows the worktree as plain text outside the desktop app (no opener plugin)", () => {
    tauri.isTauri.mockReturnValue(false);
    const worker = createWorker({ worktreePath: "/srv/worktrees/w-1" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.getByText("/srv/worktrees/w-1").tagName).toBe("SPAN");
    expect(screen.queryByRole("button", { name: "/srv/worktrees/w-1" })).not.toBeInTheDocument();
    tauri.isTauri.mockReturnValue(true);
  });

  it("never sends the displayed path, so a traversal-shaped one opens nothing it names", async () => {
    const user = userEvent.setup();
    const worker = createWorker({
      worktreePath: "/home/user/.swarm/worktrees/../../etc",
    });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    await user.click(screen.getByText("/home/user/.swarm/worktrees/../../etc"));

    // Only the id crosses IPC; the shell opens the path its registry
    // recorded, never one the webview supplies.
    expect(tauri.openWorkerDirectory).toHaveBeenCalledExactlyOnceWith(worker.id);
  });

  describe("closing the panel", () => {
    // jsdom has no layout, so every element reports zero client rects;
    // `visible` marks the ones standing in for a rendered view.
    function stubLayout(...visible: HTMLElement[]): void {
      vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (this: Element) {
        return (visible.includes(this as HTMLElement) ? [new DOMRect()] : []) as never;
      });
    }

    function mountViews(workerId: string) {
      const node = document.createElement("div");
      node.className = "react-flow__node";
      node.setAttribute("data-id", workerId);
      node.tabIndex = 0;
      const row = document.createElement("button");
      row.setAttribute("aria-current", "true");
      const li = document.createElement("li");
      li.append(row);
      document.body.append(node, li);
      return {
        node,
        row,
        cleanup: () => {
          node.remove();
          li.remove();
        },
      };
    }

    it("returns focus to the worker's graph node when the graph is showing", async () => {
      const user = userEvent.setup();
      const worker = createWorker();
      seedWorker(worker);
      const { node, row, cleanup } = mountViews(worker.id);
      stubLayout(node);
      render(<WorkerDetail worker={worker} />);

      await user.click(screen.getByRole("button", { name: "Close Detail Panel" }));

      expect(node).toHaveFocus();
      expect(row).not.toHaveFocus();
      cleanup();
    });

    it("returns focus to the selected list row when the graph is hidden", async () => {
      const user = userEvent.setup();
      const worker = createWorker();
      seedWorker(worker);
      const { row, cleanup } = mountViews(worker.id);
      stubLayout(row);
      render(<WorkerDetail worker={worker} />);

      await user.click(screen.getByRole("button", { name: "Close Detail Panel" }));

      expect(row).toHaveFocus();
      cleanup();
    });
  });
});

describe("WorkerDetail — Trojan Source", () => {
  afterEach(() => {
    resetStore();
  });

  it("shows the name, branch and worktree path with bidi overrides as escaped data", () => {
    const worker = createWorker({
      name: "w\u202Eorker",
      branch: "swarm/a\u202Eb",
      worktreePath: "/wt/c\u202Ed",
    });
    seedWorker(worker);
    const { container } = render(<WorkerDetail worker={worker} />);

    expect(screen.getByText(String.raw`w\u202Eorker`)).toBeInTheDocument();
    expect(screen.getByText(String.raw`swarm/a\u202Eb`)).toBeInTheDocument();
    const path = screen.getByText(String.raw`/wt/c\u202Ed`);
    expect(path).toHaveAttribute("title", String.raw`/wt/c\u202Ed`);
    expect(container.textContent).not.toContain("\u202E");
  });

  it("escapes the worktree path outside the desktop app too", () => {
    tauri.isTauri.mockReturnValue(false);
    const worker = createWorker({ worktreePath: "/wt/c\u202Ed" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.getByText(String.raw`/wt/c\u202Ed`)).toHaveAttribute(
      "title",
      String.raw`/wt/c\u202Ed`,
    );
    tauri.isTauri.mockReturnValue(true);
  });

  it("opens by worker id, never by the escaped display text", async () => {
    const worker = createWorker({ worktreePath: "/wt/e\u202Ef" });
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    await userEvent.setup().click(screen.getByTitle(String.raw`/wt/e\u202Ef`));

    expect(tauri.openWorkerDirectory).toHaveBeenCalledExactlyOnceWith(worker.id);
  });
});

/** The panel as the Workers page mounts it: keyed by the selected worker, so a selection remounts it. */
function SelectedDetail(): React.ReactElement | null {
  const id = useAtomValue(selectedWorkerIdAtom);
  const selected = useWorkerStore((s) => (id === null ? undefined : s.workers.get(id)));
  return selected ? <WorkerDetail key={selected.id} worker={selected} /> : null;
}

describe("WorkerDetail — Related Workers", () => {
  let seq = 0;

  /** Feeds one stamped envelope through the provenance store; returns its seq. */
  function ingest(
    type: "agent_turn_started" | "worker_spawned" | "worker_input",
    originWorker: string,
    workerId: string,
    causeSeq?: number,
  ): number {
    seq += 1;
    const event = { seq, ts: seq * 1000, type, originWorker, causeSeq, payload: { workerId } };
    act(() => useProvenanceStore.getState().ingestEvent(event));
    return seq;
  }

  function lineageButtons(): HTMLElement[] {
    return within(screen.getByRole("list", { name: "Related Workers" })).getAllByRole("button");
  }

  beforeEach(() => {
    seq = 0;
    resetStore();
    act(() => getDefaultStore().set(selectedWorkerIdAtom, null));
  });
  afterEach(() => {
    resetStore();
  });

  it("shows no list for a worker with no measured relations", () => {
    const worker = createWorker();
    seedWorker(worker);
    render(<WorkerDetail worker={worker} />);

    expect(screen.queryByRole("list", { name: "Related Workers" })).not.toBeInTheDocument();
  });

  it("lists the parent, the children and the causes as buttons in Tab order, each with its status", async () => {
    const user = userEvent.setup();
    const parent = createWorker({ name: "Orchestrator" });
    const worker = createWorker({ name: "Planner" });
    const child = createWorker({ name: "Lint Fixer", state: "error" });
    const reviewer = createWorker({ name: "Reviewer", state: "idle" });
    for (const w of [parent, worker, child, reviewer]) seedWorker(w);
    const turn = ingest("agent_turn_started", parent.id, parent.id);
    const spawn = ingest("worker_spawned", parent.id, worker.id, turn);
    ingest("worker_spawned", worker.id, child.id, spawn);
    ingest("worker_input", reviewer.id, worker.id, spawn);
    render(<WorkerDetail worker={worker} />);

    const rows = await screen.findAllByRole("button", {
      name: /^(Spawned By|Spawned|Caused By): /,
    });
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Spawned By: Orchestrator, Status: Running",
      "Spawned: Lint Fixer, Status: Error",
      "Caused By: Reviewer, Status: Idle",
    ]);
    expect(lineageButtons()).toEqual(rows);
    // One list per relation, under its own label.
    for (const relation of ["Spawned By", "Spawned", "Caused By"]) {
      expect(
        within(screen.getByRole("list", { name: relation })).getAllByRole("button"),
      ).toHaveLength(1);
    }

    rows[0]?.focus();
    await user.tab();
    expect(rows[1]).toHaveFocus();
    await user.tab();
    expect(rows[2]).toHaveFocus();
  });

  it("selects the related worker when its row is activated", async () => {
    const user = userEvent.setup();
    const parent = createWorker({ name: "Orchestrator" });
    const worker = createWorker({ name: "Planner" });
    seedWorker(parent);
    seedWorker(worker);
    ingest("worker_spawned", parent.id, worker.id);
    render(<WorkerDetail worker={worker} />);

    screen.getByRole("button", { name: /^Spawned By: Orchestrator/ }).focus();
    await user.keyboard("{Enter}");

    expect(getDefaultStore().get(selectedWorkerIdAtom)).toBe(parent.id);
    expect(getDefaultStore().get(detailPanelOpenAtom)).toBe(true);
  });

  it("moves focus to the selected worker's panel heading when a row opens it", async () => {
    const user = userEvent.setup();
    const parent = createWorker({ name: "Orchestrator" });
    const worker = createWorker({ name: "Planner" });
    seedWorker(parent);
    seedWorker(worker);
    ingest("worker_spawned", parent.id, worker.id);
    act(() => getDefaultStore().set(selectedWorkerIdAtom, worker.id));
    render(<SelectedDetail />);

    await user.click(screen.getByRole("button", { name: /^Spawned By: Orchestrator/ }));

    expect(screen.getByText("Orchestrator")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Worker Detail" })).toHaveFocus();
  });

  it("shows the first 6 rows, then up to 12 more per Show More, and counts the workers in error", async () => {
    const user = userEvent.setup();
    const worker = createWorker({ name: "Planner" });
    seedWorker(worker);
    const children = Array.from({ length: 20 }, (_, i) =>
      createWorker({ name: `Child ${i}`, state: i % 5 === 0 ? "error" : "running" }),
    );
    for (const child of children) {
      seedWorker(child);
      ingest("worker_spawned", worker.id, child.id);
    }
    render(<WorkerDetail worker={worker} />);

    expect(screen.getByText("4 In Error")).toBeInTheDocument();
    expect(lineageButtons()).toHaveLength(6);
    // The counted rows lead the first page.
    expect(
      lineageButtons()
        .slice(0, 4)
        .map((row) => row.getAttribute("aria-label")),
    ).toEqual(Array.from({ length: 4 }, () => expect.stringMatching(/, Status: Error$/)));

    await user.click(screen.getByRole("button", { name: "Show 12 More Of 14" }));
    expect(lineageButtons()).toHaveLength(18);

    await user.click(screen.getByRole("button", { name: "Show 2 More" }));
    expect(lineageButtons()).toHaveLength(20);
    expect(screen.queryByRole("button", { name: /^Show \d+ More/ })).not.toBeInTheDocument();
  });

  it("shows no error count when no related worker is in error", () => {
    const parent = createWorker({ name: "Orchestrator" });
    const worker = createWorker({ name: "Planner" });
    seedWorker(parent);
    seedWorker(worker);
    ingest("worker_spawned", parent.id, worker.id);
    render(<WorkerDetail worker={worker} />);

    expect(screen.queryByText(/In Error$/)).not.toBeInTheDocument();
  });
});
