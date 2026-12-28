// SpawnWorkerDialog: a native modal <dialog>; provider switching reveals
// the agent fields, an unavailable or failed probe disables its provider
// with the reason, a failed project-root read still lets you spawn, and
// submit calls the right IPC wrapper with the right shape per provider.

import "#test/top-layer-shim";
import { open as openFolderPicker } from "@tauri-apps/plugin-dialog";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProbeReport } from "#lib/agent-events";

const getPersistedRepoRootMock = vi.fn<() => Promise<string | null>>();

vi.mock(import("#lib/project-root"), () => ({
  DEFAULT_REPO_ROOT_KEY: "default_repo_root" as const,
  getPersistedRepoRoot: () => getPersistedRepoRootMock(),
}));

const web = vi.hoisted(() => ({ on: false }));

vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  hasCapability: () => !web.on,
  agentProbe: vi.fn(),
  agentSpawn: vi.fn(),
  spawnWorker: vi.fn(),
  validateRepoRoot: vi.fn(),
  writeConfig: vi.fn(),
}));

import { SpawnWorkerDialog } from "#components/worker/SpawnWorkerDialog";
import {
  AgentSpawnCommandError,
  agentProbe,
  agentSpawn,
  spawnWorker,
  validateRepoRoot,
} from "#lib/tauri";
import { RpcTimeoutError } from "#lib/transport";
import { useWorkerStore } from "#store/workers";

const AVAILABLE: ProbeReport = { available: true, version: "1.0.0", detail: null };

/** Renders inside an awaited act(), so the rows that read the saved root through `use()` reveal and settled probes land. */
async function renderDialog(ui: React.ReactElement) {
  return act(async () => render(ui));
}

/**
 * Waits until the saved project root has been read: `Loading…` is that
 * row's placeholder. It says nothing about the probes, so a test that needs
 * a probe's answer waits for the radio or the Unavailable note.
 */
async function waitForSavedRoot(): Promise<void> {
  await waitFor(() => {
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
  });
}

describe("SpawnWorkerDialog", () => {
  beforeEach(() => {
    web.on = false;
    useWorkerStore.setState(useWorkerStore.getInitialState(), true);
    getPersistedRepoRootMock.mockReset().mockResolvedValue(null);
    vi.mocked(agentProbe).mockReset().mockResolvedValue(AVAILABLE);
    vi.mocked(agentSpawn).mockReset().mockResolvedValue("11111111-2222-3333-8444-555555555555");
    vi.mocked(spawnWorker).mockReset().mockResolvedValue("22222222-3333-4444-8555-666666666666");
  });

  it("opens as a modal dialog labelled by its title", async () => {
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    const dialog = screen.getByRole("dialog", { name: "Spawn Worker" });
    expect(dialog.tagName).toBe("DIALOG");
    expect(dialog).toHaveAttribute("open");
  });

  it("disables a provider whose probe rejects, instead of leaving it enabled as if still probing", async () => {
    vi.mocked(agentProbe).mockImplementation((provider) =>
      provider === "claude_code"
        ? Promise.reject(new Error("ipc down"))
        : Promise.resolve(AVAILABLE),
    );
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByRole("radio", { name: "Claude Code" })).toBeDisabled());
    expect(screen.getByText(/Claude Code Unavailable/)).toHaveTextContent(
      "Claude Code Unavailable — Probe Failed: ipc down",
    );
    expect(screen.getByRole("radio", { name: "Codex" })).toBeEnabled();
  });

  it("stops loading and allows spawning when reading the saved project root fails", async () => {
    getPersistedRepoRootMock.mockRejectedValue(new Error("config unreadable"));
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);

    expect(
      await screen.findByText("No Project Root — Spawns Without Worktree Isolation"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Spawn Worker" })).toBeEnabled();
    // In-dialog, not a toast: a modal dialog hides the page-level toaster.
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could Not Read The Saved Project Root: config unreadable",
    );
  });

  it("names the real cause when validating the saved project root fails", async () => {
    getPersistedRepoRootMock.mockResolvedValue("/repo/root");
    vi.mocked(validateRepoRoot).mockRejectedValue(new Error("git not found"));
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could Not Validate The Saved Project Root /repo/root: git not found",
    );
  });

  it("shows a failed folder pick inside the dialog and clears it once a root is accepted", async () => {
    const user = userEvent.setup();
    vi.mocked(openFolderPicker).mockResolvedValue("/not/a/repo");
    vi.mocked(validateRepoRoot).mockRejectedValueOnce("not inside a repository");
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("button", { name: "Choose…" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could Not Use /not/a/repo As The Project Root: not inside a repository",
    );

    vi.mocked(openFolderPicker).mockResolvedValue("/repo/root");
    vi.mocked(validateRepoRoot).mockResolvedValueOnce("/repo/root");
    await user.click(screen.getByRole("button", { name: "Choose…" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText("/repo/root")).toBeInTheDocument();
  });

  it("shows a rejected folder picker inside the dialog", async () => {
    const user = userEvent.setup();
    vi.mocked(openFolderPicker).mockRejectedValueOnce(new Error("dialog unavailable"));
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("button", { name: "Choose…" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could Not Open The Folder Picker: dialog unavailable",
    );
    expect(validateRepoRoot).not.toHaveBeenCalled();
  });

  it("hides the Claude Code fields until that provider is selected, then hides them again on switch-back", async () => {
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    expect(screen.queryByLabelText("Model Alias")).not.toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: "Claude Code" }));

    expect(screen.getByLabelText("Model Alias")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Restricted" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Standard" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Write-Enabled" })).toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: "Webview Anthropic" }));

    expect(screen.queryByLabelText("Model Alias")).not.toBeInTheDocument();
  });

  it("says which commands Write-Enabled runs unasked, and calls no spelling always blocked", async () => {
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);

    await user.click(screen.getByRole("radio", { name: "Claude Code" }));

    expect(screen.getByRole("radio", { name: "Write-Enabled" })).toHaveAccessibleDescription(
      /rm, rmdir, cp And sed Run In The Working Directory Without Asking, And So Do mv Before Claude Code 2\.1\.340 And PowerShell's Set-Content, Add-Content, Clear-Content And Remove-Item/,
    );
    expect(screen.queryByText(/Always Blocked/)).not.toBeInTheDocument();
  });

  it("disables the Claude Code option and shows the Title Case reason when agentProbe reports it unavailable", async () => {
    vi.mocked(agentProbe).mockResolvedValue({
      available: false,
      version: null,
      detail: "Claude Code CLI Not Found On PATH",
    });

    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    const claudeRadio = await screen.findByRole("radio", { name: "Claude Code" });
    await waitFor(() => expect(claudeRadio).toBeDisabled());
    // Both CLIs report the same reason, so they share one grouped note.
    expect(screen.getByText(/Unavailable —/)).toHaveTextContent(
      "Claude Code And Codex Unavailable — Claude Code CLI Not Found On PATH",
    );
  });

  it("keeps the Claude Code option enabled while the probe is still in flight", async () => {
    const probe = Promise.withResolvers<ProbeReport>();
    vi.mocked(agentProbe).mockImplementation(() => probe.promise);

    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);

    // Project root has already resolved (mocked to null), but the probe
    // is deliberately left pending — the option must not be disabled
    // just because a probe hasn't answered yet.
    await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
    expect(screen.getByRole("radio", { name: "Claude Code" })).not.toBeDisabled();

    probe.resolve(AVAILABLE);
  });

  it("submits via spawnWorker (not agentSpawn) for the default Webview Anthropic provider", async () => {
    const user = userEvent.setup();
    const onSpawned = vi.fn();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} onSpawned={onSpawned} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    await waitFor(() => expect(spawnWorker).toHaveBeenCalledTimes(1));
    expect(spawnWorker).toHaveBeenCalledWith({ name: "Worker 1" });
    expect(agentSpawn).not.toHaveBeenCalled();
    expect(onSpawned).toHaveBeenCalledWith("22222222-3333-4444-8555-666666666666");
  });

  it("spawns under the typed name, trimmed, for a webview worker and for an agent", async () => {
    const user = userEvent.setup();
    const { unmount } = await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "  Lint Fixer ");
    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));
    await waitFor(() => expect(spawnWorker).toHaveBeenCalledWith({ name: "Lint Fixer" }));
    unmount();

    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await user.click(screen.getByRole("radio", { name: "Claude Code" }));
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), " API Refactor");
    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));
    await waitFor(() =>
      expect(agentSpawn).toHaveBeenCalledWith(
        { name: "API Refactor" },
        "claude_code",
        "sonnet",
        "standard",
      ),
    );
  });

  it("suggests the first free Worker N and falls back to it when the name is blank", async () => {
    useWorkerStore.getState().addWorker({
      id: "w-1",
      name: "Worker 1",
      state: "running",
      startedAt: new Date(0).toISOString(),
    });
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    const name = screen.getByLabelText("Name");
    expect(name).toHaveValue("Worker 2");

    await user.clear(name);
    await user.type(name, "   ");
    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    await waitFor(() => expect(spawnWorker).toHaveBeenCalledWith({ name: "Worker 2" }));
  });

  it("keeps the typed name after a failed spawn", async () => {
    vi.mocked(spawnWorker).mockRejectedValue(new Error("boom"));
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Lint Fixer");

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    await screen.findByRole("alert");
    expect(screen.getByLabelText("Name")).toHaveValue("Lint Fixer");
  });

  it("submits via agentSpawn with the provider/model/trust-tier shape when Claude Code is selected", async () => {
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("radio", { name: "Claude Code" }));

    const modelInput = screen.getByLabelText("Model Alias");
    await user.clear(modelInput);
    await user.type(modelInput, "opus");
    await user.click(screen.getByRole("radio", { name: "Write-Enabled" }));

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    await waitFor(() => expect(agentSpawn).toHaveBeenCalledTimes(1));
    expect(agentSpawn).toHaveBeenCalledWith(
      { name: "Worker 1" },
      "claude_code",
      "opus",
      "write_enabled",
    );
    expect(spawnWorker).not.toHaveBeenCalled();
  });

  it('submits via agentSpawn with provider "codex" when Codex is selected', async () => {
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("radio", { name: "Codex" }));

    const modelInput = screen.getByLabelText("Model Alias");
    await user.clear(modelInput);
    await user.type(modelInput, "gpt-5-codex");

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    await waitFor(() => expect(agentSpawn).toHaveBeenCalledTimes(1));
    expect(agentSpawn).toHaveBeenCalledWith(
      { name: "Worker 1" },
      "codex",
      "gpt-5-codex",
      "standard",
    );
    expect(spawnWorker).not.toHaveBeenCalled();
  });

  it("leaves the Codex model blank by default so Codex runs its own configured default", async () => {
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("radio", { name: "Codex" }));
    expect(screen.getByLabelText("Model Alias")).toHaveValue("");
    await user.click(screen.getByRole("radio", { name: /^Write-Enabled/ }));
    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    await waitFor(() =>
      expect(agentSpawn).toHaveBeenCalledWith(
        { name: "Worker 1" },
        "codex",
        undefined,
        "write_enabled",
      ),
    );
  });

  it("closes itself (firing onClose once) after a successful spawn", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={onClose} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("dialog", { hidden: true })).not.toHaveAttribute("open");
  });

  it("probes Claude Code and Codex independently — one unavailable does not disable the other", async () => {
    vi.mocked(agentProbe).mockImplementation((provider) =>
      Promise.resolve(
        provider === "codex"
          ? { available: false, version: null, detail: "Codex CLI Not Found On PATH" }
          : AVAILABLE,
      ),
    );

    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    const codexRadio = await screen.findByRole("radio", { name: "Codex" });
    await waitFor(() => expect(codexRadio).toBeDisabled());
    expect(screen.getByRole("radio", { name: "Claude Code" })).not.toBeDisabled();
    expect(screen.getByText(/Codex Unavailable/)).toHaveTextContent(
      "Codex Unavailable — Codex CLI Not Found On PATH",
    );
  });

  it("probes each provider and reads the saved root once, even when Strict Mode mounts it twice", async () => {
    await renderDialog(
      <StrictMode>
        <SpawnWorkerDialog onClose={vi.fn()} />
      </StrictMode>,
    );
    await waitForSavedRoot();

    expect(vi.mocked(agentProbe).mock.calls).toStrictEqual([["claude_code"], ["codex"]]);
    expect(getPersistedRepoRootMock).toHaveBeenCalledTimes(1);
  });

  it("probes and reads the saved root afresh each time the dialog opens", async () => {
    vi.mocked(agentProbe).mockResolvedValue({
      available: false,
      version: null,
      detail: "Not Signed In",
    });
    const { unmount } = await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    expect(screen.getByRole("radio", { name: "Claude Code" })).toBeDisabled();
    unmount();

    vi.mocked(agentProbe).mockResolvedValue(AVAILABLE);
    getPersistedRepoRootMock.mockResolvedValue("/repo/root");
    vi.mocked(validateRepoRoot).mockResolvedValue("/repo/root");
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);

    expect(agentProbe).toHaveBeenCalledTimes(4);
    expect(getPersistedRepoRootMock).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("radio", { name: "Claude Code" })).toBeEnabled();
    expect(screen.getByText("/repo/root")).toBeInTheDocument();
  });

  it("fills in each provider as its own probe answers", async () => {
    const claude = Promise.withResolvers<ProbeReport>();
    const codex = Promise.withResolvers<ProbeReport>();
    vi.mocked(agentProbe).mockImplementation((provider) =>
      provider === "claude_code" ? claude.promise : codex.promise,
    );
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);

    await act(async () =>
      codex.resolve({ available: false, version: null, detail: "Not Signed In" }),
    );
    await waitFor(() => expect(screen.getByRole("radio", { name: "Codex" })).toBeDisabled());
    expect(screen.getByText(/Unavailable —/)).toHaveTextContent(
      "Codex Unavailable — Not Signed In",
    );
    // Claude Code's probe is still in flight, so it stays enabled.
    expect(screen.getByRole("radio", { name: "Claude Code" })).toBeEnabled();

    await act(async () =>
      claude.resolve({ available: false, version: null, detail: "Not Signed In" }),
    );
    await waitFor(() => expect(screen.getByRole("radio", { name: "Claude Code" })).toBeDisabled());
    expect(screen.getByText(/Unavailable —/)).toHaveTextContent(
      "Claude Code And Codex Unavailable — Not Signed In",
    );
  });

  it("keeps focus on the Spawn Worker button when a probe answers", async () => {
    const claude = Promise.withResolvers<ProbeReport>();
    vi.mocked(agentProbe).mockImplementation((provider) =>
      provider === "claude_code" ? claude.promise : Promise.resolve(AVAILABLE),
    );
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    const spawnButton = screen.getByRole("button", { name: "Spawn Worker" });
    await act(async () => spawnButton.focus());
    expect(spawnButton).toHaveFocus();

    await act(async () =>
      claude.resolve({ available: false, version: null, detail: "Not Signed In" }),
    );
    await waitFor(() => expect(screen.getByRole("radio", { name: "Claude Code" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Spawn Worker" })).toBe(spawnButton);
    expect(document.activeElement).toBe(spawnButton);
  });

  it("keeps focus on a provider radio, the same node, through every probe answer", async () => {
    const claude = Promise.withResolvers<ProbeReport>();
    const codex = Promise.withResolvers<ProbeReport>();
    vi.mocked(agentProbe).mockImplementation((provider) =>
      provider === "claude_code" ? claude.promise : codex.promise,
    );
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    const radio = screen.getByRole("radio", { name: "Webview Anthropic" });
    act(() => radio.focus());

    await act(async () => codex.resolve(AVAILABLE));
    expect(radio).toHaveFocus();
    expect(screen.getByRole("radio", { name: "Webview Anthropic" })).toBe(radio);

    await act(async () => claude.resolve(AVAILABLE));
    expect(radio).toHaveFocus();
    expect(screen.getByRole("radio", { name: "Webview Anthropic" })).toBe(radio);
  });

  it("includes repoRoot in the spawn options once a project root has loaded", async () => {
    getPersistedRepoRootMock.mockResolvedValue("/repo/root");
    vi.mocked(validateRepoRoot).mockResolvedValue("/repo/root");

    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("/repo/root")).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    await waitFor(() => expect(spawnWorker).toHaveBeenCalledTimes(1));
    expect(spawnWorker).toHaveBeenCalledWith({ name: "Worker 1", repoRoot: "/repo/root" });
  });

  it("shows a spawn failure inline rather than guessing a cause, and does not close the dialog", async () => {
    vi.mocked(spawnWorker).mockRejectedValue(new Error("boom"));
    const onClose = vi.fn();
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={onClose} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Spawn Failed: boom");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not claim that a spawn without a reply failed", async () => {
    vi.mocked(spawnWorker).mockRejectedValue(new RpcTimeoutError("spawn_worker", 9000));
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();
    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      'No Reply To Spawn: RPC "spawn_worker" Timed Out After 9000ms.',
    );
  });

  it("keeps the chosen provider and trust tier checked after a failed spawn", async () => {
    vi.mocked(agentSpawn).mockRejectedValue(new Error("boom"));
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await user.click(screen.getByRole("radio", { name: "Claude Code" }));
    await user.click(screen.getByRole("radio", { name: "Write-Enabled" }));

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    await screen.findByRole("alert");
    expect(screen.getByRole("radio", { name: "Claude Code" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Write-Enabled" })).toBeChecked();
  });

  it("reports a spawn without a transport inline instead of closing silently", async () => {
    vi.mocked(spawnWorker).mockResolvedValue(null);
    const onClose = vi.fn();
    const onSpawned = vi.fn();
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={onClose} onSpawned={onSpawned} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Spawn Failed: No Backend Transport Available.",
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(onSpawned).not.toHaveBeenCalled();
  });

  it("tells that the server refuses Write-Enabled in the home folder, and stays open", async () => {
    const refusal =
      "Permission Denied: Write-Enabled Changes Files Without Asking, So It Is Refused In The Home Folder. Choose Another Folder, Or The Standard Or Restricted Tier.";
    vi.mocked(agentSpawn).mockRejectedValue(new AgentSpawnCommandError(null, refusal));
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<SpawnWorkerDialog onClose={onClose} />);
    await user.click(await screen.findByRole("radio", { name: "Codex" }));
    await user.click(screen.getByRole("radio", { name: "Write-Enabled" }));
    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(refusal);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("radio", { name: "Write-Enabled" })).toBeChecked();
  });

  it("hands over the surviving PTY worker when only the agent session failed to attach", async () => {
    vi.mocked(agentProbe).mockResolvedValue(AVAILABLE);
    vi.mocked(agentSpawn).mockRejectedValue(
      new AgentSpawnCommandError("w-survivor", "Not Signed In"),
    );
    const onClose = vi.fn();
    const onSpawned = vi.fn();
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={onClose} onSpawned={onSpawned} />);
    await waitForSavedRoot();
    await user.click(screen.getByRole("radio", { name: "Claude Code" }));

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    await waitFor(() => expect(onSpawned).toHaveBeenCalledWith("w-survivor"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("escapes a provider's probe report and a rejected probe in the Unavailable note", async () => {
    vi.mocked(agentProbe).mockImplementation((provider) =>
      provider === "claude_code"
        ? Promise.resolve({ available: false, version: null, detail: "Not\u202E Signed In" })
        : Promise.reject(new Error("ipc\u2066 down")),
    );

    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    await waitFor(() => expect(screen.getByRole("radio", { name: "Codex" })).toBeDisabled());
    const notes = screen.getAllByText(/Unavailable —/).map((note) => note.textContent);
    expect(notes).toContain(String.raw`Claude Code Unavailable — Not\u202E Signed In`);
    expect(notes).toContain(String.raw`Codex Unavailable — Probe Failed: ipc\u2066 down`);
  });

  it("escapes the adapter's spawn failure in the alert and the toast", async () => {
    vi.mocked(spawnWorker).mockRejectedValue(new Error("exit 1:\u202E\nfake"));
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    const expected = String.raw`Spawn Failed: exit 1:\u202E\nfake`;
    expect((await screen.findByRole("alert")).textContent).toBe(expected);
    expect(toast.error).toHaveBeenCalledWith(expected);
  });

  it("escapes the agent session's failure in the toast for a surviving PTY worker", async () => {
    vi.mocked(agentProbe).mockResolvedValue(AVAILABLE);
    vi.mocked(agentSpawn).mockRejectedValue(
      new AgentSpawnCommandError("w-survivor", "Not\u202E Signed In"),
    );
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} onSpawned={vi.fn()} />);
    await waitForSavedRoot();
    await user.click(screen.getByRole("radio", { name: "Claude Code" }));

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        String.raw`Worker Spawned Without An Agent Session: Not\u202E Signed In`,
      ),
    );
  });

  it("closes on a backdrop click, where `closedby` is missing", async () => {
    const onClose = vi.fn();
    await renderDialog(<SpawnWorkerDialog onClose={onClose} />);
    await waitForSavedRoot();
    const dialog = screen.getByRole("dialog", { name: "Spawn Worker" });

    // A backdrop click is pressed and released on the dialog at a point
    // outside its box.
    act(() => {
      dialog.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: -1, clientY: -1 }),
      );
      dialog.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: -1, clientY: -1 }));
    });

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("stays open when a press inside the dialog is released on the backdrop", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={onClose} />);
    await waitForSavedRoot();
    await user.click(screen.getByRole("radio", { name: "Claude Code" }));
    const dialog = screen.getByRole("dialog", { name: "Spawn Worker" });

    // A drag-select from the Model Alias input that ends outside the dialog.
    act(() => {
      screen
        .getByLabelText("Model Alias")
        .dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, clientX: 10, clientY: 10 }),
        );
      dialog.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: -1, clientY: -1 }));
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(dialog).toHaveAttribute("open");
  });

  it("calls onClose without spawning when Cancel is clicked", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={onClose} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(spawnWorker).not.toHaveBeenCalled();
    expect(agentSpawn).not.toHaveBeenCalled();
  });

  it("refuses every dismissal while a spawn is in flight, then closes when it succeeds", async () => {
    const pending = Promise.withResolvers<string | null>();
    vi.mocked(spawnWorker).mockImplementation(() => pending.promise);
    const onClose = vi.fn();
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={onClose} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));

    const closeButton = screen.getByRole("button", { name: "Close Spawn Worker Dialog" });
    await waitFor(() => expect(closeButton).toBeDisabled());
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await user.click(closeButton);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    act(() => {
      const dialog = screen.getByRole("dialog", { name: "Spawn Worker" });
      dialog.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: -1, clientY: -1 }),
      );
      dialog.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: -1, clientY: -1 }));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Spawn Worker" })).toHaveAttribute("open");

    await act(async () => pending.resolve("22222222-3333-4444-8555-666666666666"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("closes from the header close button when no spawn is in flight", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={onClose} />);
    await waitForSavedRoot();

    await user.click(screen.getByRole("button", { name: "Close Spawn Worker Dialog" }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("in web mode disables Webview Anthropic with the desktop-only reason and defaults to Claude Code", async () => {
    web.on = true;
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    const webview = screen.getByRole("radio", { name: "Webview Anthropic" });
    expect(webview).toBeDisabled();
    expect(webview).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "Claude Code" })).toBeChecked();
    expect(screen.getByText(/Webview Anthropic Unavailable/)).toHaveTextContent(
      "Webview Anthropic Unavailable — Available In The Desktop App Only",
    );

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));
    await waitFor(() => expect(agentSpawn).toHaveBeenCalledTimes(1));
    expect(spawnWorker).not.toHaveBeenCalled();
  });

  it("in web mode refuses a webview spawn when the default is unusable too", async () => {
    web.on = true;
    vi.mocked(agentProbe).mockResolvedValue({ available: false, version: null, detail: "Missing" });
    const user = userEvent.setup();
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();
    await waitFor(() => expect(screen.getByRole("radio", { name: "Claude Code" })).toBeDisabled());

    await user.click(screen.getByRole("button", { name: "Spawn Worker" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Claude Code Unavailable: Missing");
    expect(spawnWorker).not.toHaveBeenCalled();
    expect(agentSpawn).not.toHaveBeenCalled();
  });

  it("in web mode disables the folder picker with the desktop-only reason but still shows the saved root", async () => {
    web.on = true;
    getPersistedRepoRootMock.mockResolvedValue("/repo/root");
    vi.mocked(validateRepoRoot).mockResolvedValue("/repo/root");
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);

    expect(await screen.findByText("/repo/root")).toBeInTheDocument();
    const choose = screen.getByRole("button", { name: "Choose…" });
    expect(choose).toBeDisabled();
    expect(choose).toHaveAccessibleDescription("Available In The Desktop App Only");
    expect(choose).not.toHaveAttribute("title");
    expect(screen.getByText("Available In The Desktop App Only")).toBeVisible();
  });

  it("on desktop keeps Webview Anthropic selected by default and the folder picker enabled", async () => {
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);
    await waitForSavedRoot();

    expect(screen.getByRole("radio", { name: "Webview Anthropic" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Choose…" })).toBeEnabled();
  });

  it("closes on Escape", async () => {
    const onClose = vi.fn();
    await renderDialog(<SpawnWorkerDialog onClose={onClose} />);
    await waitForSavedRoot();

    await act(async () => {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
      document.dispatchEvent(event);
    });

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

describe("SpawnWorkerDialog — Trojan Source", () => {
  beforeEach(() => {
    web.on = false;
    getPersistedRepoRootMock.mockReset();
    vi.mocked(agentProbe).mockReset().mockResolvedValue(AVAILABLE);
  });

  it("shows a Windows project root single-backslashed in the row, its tooltip and the notices", async () => {
    const user = userEvent.setup();
    getPersistedRepoRootMock.mockResolvedValue(String.raw`C:\Users\me\Swarm`);
    vi.mocked(validateRepoRoot).mockResolvedValue(String.raw`C:\Users\me\Swarm`);
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);

    const root = await screen.findByText(String.raw`C:\Users\me\Swarm`);
    expect(root).toHaveAttribute("title", String.raw`C:\Users\me\Swarm`);

    vi.mocked(openFolderPicker).mockResolvedValue(String.raw`D:\work\src`);
    vi.mocked(validateRepoRoot).mockRejectedValueOnce(new Error(String.raw`D:\work\src is bad`));
    await user.click(screen.getByRole("button", { name: "Choose…" }));
    // The path is escaped as a path; the error message is free text, so strict.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      String.raw`Could Not Use D:\work\src As The Project Root: D:\\work\\src is bad`,
    );
  });

  it("shows the project root with a bidi override as escaped data, and in its notice", async () => {
    const user = userEvent.setup();
    getPersistedRepoRootMock.mockResolvedValue("/repo/a\u202Eb");
    vi.mocked(validateRepoRoot).mockResolvedValue("/repo/a\u202Eb");
    await renderDialog(<SpawnWorkerDialog onClose={vi.fn()} />);

    const root = await screen.findByText(String.raw`/repo/a\u202Eb`);
    expect(root).toHaveAttribute("title", String.raw`/repo/a\u202Eb`);

    vi.mocked(openFolderPicker).mockResolvedValue("/not/c\u202Ed");
    vi.mocked(validateRepoRoot).mockRejectedValueOnce(
      new Error("/not/c\u202Ed is not inside a git repository"),
    );
    await user.click(screen.getByRole("button", { name: "Choose…" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      String.raw`Could Not Use /not/c\u202Ed As The Project Root: /not/c\u202Ed is not inside a git repository`,
    );
    expect(alert.textContent).not.toContain(String.fromCharCode(0x202e));
  });
});
