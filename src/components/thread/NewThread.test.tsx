import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { FOLDER_WAIT_MS, NewThread } from "#components/thread/NewThread";
import type { Threads } from "#hooks/useThreads";
import { PAGE_ID } from "#lib/page-lock";
import {
  AgentSpawnCommandError,
  agentProbe,
  agentSendTurn,
  agentSpawn,
  hasCapability,
  readConfig,
  validateRepoRoot,
} from "#lib/tauri";
import { railOrder, threadsOf } from "#lib/thread/threads";
import { RpcTimeoutError } from "#lib/transport";
import { useCompose } from "#store/compose";
import { useNotices } from "#store/notices";
import type { Place } from "#store/places";
import { recallStarts, useStarts } from "#store/starts";
import { NOW, THREADS, threadRecording } from "#test/threads-fixture";

vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentProbe: vi.fn(),
  agentSpawn: vi.fn(),
  agentSendTurn: vi.fn(),
  hasCapability: vi.fn(),
  readConfig: vi.fn(),
  validateRepoRoot: vi.fn(),
}));

/** Who hears that the server is there. */
const attached = vi.hoisted(() => [] as (() => void)[]);
vi.mock("#lib/event-bus", async (original) => ({
  ...(await original<typeof import("#lib/event-bus")>()),
  onAttached: (handler: () => void) => {
    attached.push(handler);
    return () => attached.splice(attached.indexOf(handler), 1);
  },
}));

const rows = threadsOf({
  recording: threadRecording(),
  workers: new Map(),
  listed: true,
  sessions: new Map(),
  sessionsListed: false,
  facts: new Map(),
  begun: new Map(),
  queued: new Map(),
  running: new Map(),
  streamedAt: new Map(),
  answered: new Map(),
  openInChats: new Set(),
  now: NOW,
});
const none: Threads = {
  status: "ready",
  error: null,
  retry: vi.fn(),
  rows: new Map(),
  order: railOrder(new Map(), []),
  now: NOW,
  slots: null,
};
const some: Threads = { ...none, rows, order: railOrder(rows, []) };
const onStarted = vi.fn();
const PLACE = { kind: "new", project: null, from: null } as const;
const page = (threads = none, place: Extract<Place, { kind: "new" }> = PLACE) => (
  <NewThread threads={threads} place={place} onStarted={onStarted} onBack={vi.fn()} />
);
/** The page once everything it asks for has come. */
async function show(...props: Parameters<typeof page>) {
  const shown = render(page(...props));
  await act(async () => {});
  await act(async () => {});
  return shown;
}
const box = () => screen.getByRole("textbox", { name: "What Should Be Done?" });
const startButton = () => screen.getByRole("button", { name: /^Start(ing)?$/ });
const spawned = () => vi.mocked(agentSpawn).mock.calls;

beforeEach(() => {
  localStorage.clear();
  useCompose.setState({ drafts: new Map(), refusals: new Map(), queues: new Map() });
  useStarts.setState({ starts: new Map() });
  useNotices.getState().dismiss();
  vi.mocked(agentProbe).mockReset().mockResolvedValue({ available: true, version: "2.1.400" });
  vi.mocked(agentSpawn).mockReset().mockResolvedValue("new-id");
  vi.mocked(agentSendTurn).mockReset().mockResolvedValue(null);
  vi.mocked(hasCapability).mockReset().mockReturnValue(false);
  vi.mocked(readConfig).mockReset().mockResolvedValue(null);
  vi.mocked(validateRepoRoot)
    .mockReset()
    .mockImplementation(async (path) => path);
});

describe("NewThread", () => {
  it("is the first page: Claude Code first, its version, and the home folder with nothing to branch", async () => {
    await show();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Start Your First Thread");
    expect(
      screen
        .getAllByRole("radio")
        .slice(0, 2)
        .map((one) => one.parentElement?.textContent),
    ).toEqual(["Claude Code", "Codex"]);
    expect(screen.getByRole("radio", { name: "Claude Code" })).toBeChecked();
    expect(screen.getByText("Claude Code 2.1.400")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Folder" })).toHaveDisplayValue("Home Folder");
    expect(screen.queryByRole("radio", { name: "New Worktree" })).toBeNull();
    expect(box()).toHaveFocus();
  });

  it("starts one thread for a double Enter, empties the box and opens it", async () => {
    const user = userEvent.setup();
    await show(none, { ...PLACE, project: "/dev/tern" });
    await user.type(box(), "Fix The Tides{Enter}{Enter}");
    fireEvent.keyDown(box(), { key: "Enter", repeat: true });
    await waitFor(() => expect(onStarted.mock.calls).toEqual([["new-id"]]));
    expect(spawned()).toEqual([
      [{ name: "Fix The Tides", repoRoot: "/dev/tern" }, "claude_code", "sonnet", "standard"],
    ]);
    expect(vi.mocked(agentSendTurn).mock.calls[0]?.slice(0, 2)).toEqual([
      "new-id",
      "Fix The Tides",
    ]);
    expect(box()).toHaveValue("");
  });

  it("starts one thread for two presses while the folder is still being looked at", async () => {
    let found = (_: string): void => {};
    vi.mocked(validateRepoRoot).mockReturnValue(new Promise((resolve) => (found = resolve)));
    const user = userEvent.setup();
    await show(none, { ...PLACE, project: "/dev/tern" });
    await user.type(box(), "Go{Enter}{Enter}");
    expect(spawned()).toEqual([]);
    await act(async () => found("/dev/tern"));
    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
    expect(spawned()).toHaveLength(1);
  });

  it.each([
    ["not a git repository", /^No Repository Was Found There, So The Agent Works In/],
    // There may be one, and nobody may read that there is none.
    [
      "dubious ownership",
      /^Whether A Repository Is There Could Not Be Read, So The Agent Works In/,
    ],
  ])("does not work in the folder itself before it has said why: %s", async (why, words) => {
    let refuse = (_: Error): void => {};
    vi.mocked(validateRepoRoot).mockReturnValue(new Promise((_, reject) => (refuse = reject)));
    const user = userEvent.setup();
    await show(none, { ...PLACE, project: "/tmp/notes" });
    await user.type(box(), "Go{Enter}");
    await act(async () => refuse(new Error(why)));
    expect(screen.getByText(words)).toHaveTextContent(why);
    expect(spawned()).toEqual([]);
    await user.type(box(), "{Enter}");
    await waitFor(() => expect(spawned()).toHaveLength(1));
  });

  it("reads a folder again that could not be read, and finds the repository", async () => {
    vi.mocked(validateRepoRoot).mockRejectedValueOnce(new RpcTimeoutError("validate_repo_root", 1));
    const user = userEvent.setup();
    await show(none, { ...PLACE, project: "/dev/tern" });
    expect(screen.queryByRole("radio", { name: "New Worktree" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Read It Again" }));
    expect(await screen.findByRole("radio", { name: "New Worktree" })).toBeChecked();
    expect(screen.getByRole("combobox", { name: "Folder" })).toHaveFocus();
  });

  it("reads what could not be read while the server was away, once it is back", async () => {
    const gone = new Error("WebSocket Connection Failed.");
    vi.mocked(validateRepoRoot).mockRejectedValueOnce(gone);
    vi.mocked(agentProbe).mockRejectedValueOnce(gone);
    await show(none, { ...PLACE, project: "/dev/tern" });
    expect(screen.getByText(/^Probe Failed/)).toBeVisible();
    expect(attached).toHaveLength(1);
    await act(async () => attached[0]?.());
    expect(screen.getByText("Claude Code 2.1.400")).toBeVisible();
    expect(screen.getByRole("radio", { name: "New Worktree" })).toBeChecked();
    // What is known is not asked for again.
    await act(async () => attached[0]?.());
    expect(agentProbe).toHaveBeenCalledTimes(2);
    expect(validateRepoRoot).toHaveBeenCalledTimes(2);
  });

  it("does not take the home folder for a saved folder that could not be read", async () => {
    vi.mocked(readConfig).mockRejectedValue(new Error("It Is Not A JSON Object\u202e"));
    const user = userEvent.setup();
    await show();
    await user.type(box(), "Go{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The Folder You Used Last Could Not Be Read, So Choose One. It Is Not A JSON Object\\u202E",
    );
    const folder = screen.getByRole("combobox", { name: "Folder" });
    expect(folder).toHaveDisplayValue("Not Chosen");
    expect(startButton()).toHaveAttribute("aria-disabled", "true");
    expect(startButton()).toHaveAccessibleDescription(/So Choose One/);
    expect(spawned()).toEqual([]);
    await user.selectOptions(folder, "Home Folder");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.type(box(), "{Enter}");
    await waitFor(() => expect(spawned()).toHaveLength(1));
    expect(spawned()[0]?.[0]).toEqual({ name: "Go" });
  });

  it("reads the saved folder again that could not be read, and takes it", async () => {
    vi.mocked(readConfig).mockRejectedValueOnce(new Error("Busy")).mockResolvedValue("/dev/tern");
    const user = userEvent.setup();
    await show();
    await user.click(screen.getByRole("button", { name: "Read It Again" }));
    expect(await screen.findByRole("radio", { name: "New Worktree" })).toBeChecked();
    expect(screen.queryByRole("alert")).toBeNull();
    const folder = screen.getByRole("combobox", { name: "Folder" });
    expect(folder).toHaveDisplayValue("tern");
    expect(folder).toHaveFocus();
  });

  it("does not take the home folder where the log that names the last folder could not be read", async () => {
    const retry = vi.fn();
    const user = userEvent.setup();
    const { rerender } = await show({ ...none, status: "failed", error: "Locked", retry });
    await user.type(box(), "Go{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent(/, So Choose One\. Locked$/);
    expect(spawned()).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Read It Again" }));
    expect(retry).toHaveBeenCalledOnce();
    rerender(page(some));
    expect(await screen.findByRole("radio", { name: "New Worktree" })).toBeChecked();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says nothing of the saved folder where a thread names one, nor before the log was read", async () => {
    vi.mocked(readConfig).mockRejectedValue(new Error("Busy"));
    const { rerender } = await show({ ...none, status: "loading" });
    const folder = screen.getByRole("combobox", { name: "Folder" });
    expect(folder).toHaveDisplayValue("Reading");
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(page(some));
    expect(await screen.findByRole("radio", { name: "New Worktree" })).toBeChecked();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  /** The threads "one" and so on, each in its folder; null is a thread that has not said it yet. */
  const working = (...folders: readonly (string | null)[]): Threads => {
    const [any] = rows.values();
    if (any === undefined) throw new Error("The fixture has no thread");
    const all = folders.map((repoRoot, at) => {
      const id = ["one", "two"][at] ?? "more";
      return [id, { ...any, id, repoRoot, worktreePath: null, lastSeq: at + 1 }] as const;
    });
    return { ...none, rows: new Map(all) };
  };
  const folder = () => screen.getByRole("combobox", { name: "Folder" });

  it.each([
    ["the home folder", null, "Home Folder"],
    ["the saved folder", "/dev/tern", "tern"],
  ])(
    "takes the folder of a thread that had just begun once it is known, in place of %s, and then stays with it",
    async (_, saved, before) => {
      vi.mocked(readConfig).mockResolvedValue(saved);
      const { rerender } = await show(working(null));
      expect(folder()).toHaveDisplayValue(before);
      // Another window's thread is not what this page waited for.
      rerender(page(working(null, "/dev/other")));
      expect(folder()).toHaveDisplayValue(before);
      rerender(page(working("/dev/atlas", "/dev/other")));
      expect(folder()).toHaveDisplayValue("atlas");
      rerender(page(working("/dev/other")));
      expect(folder()).toHaveDisplayValue("atlas");
    },
  );

  const TREE = "/home/ada/.swarm/worktrees/other-0a1b2c3d/w-4e5f6071";
  /** `threads`, of which the one `id` has a worktree and has not said yet of which repository. */
  const inTree = (threads: Threads, id: string): Threads => {
    const row = threads.rows.get(id);
    if (row === undefined) throw new Error("There is no such thread");
    return { ...threads, rows: new Map(threads.rows).set(id, { ...row, worktreePath: TREE }) };
  };

  it.each([
    ["the home folder", [null], ["/dev/other"], "Home Folder"],
    ["the project before it", ["/dev/atlas", null], ["/dev/atlas", "/dev/other"], "atlas"],
  ])(
    "never takes the worktree of a thread that had just begun: %s stands until it names its repository",
    async (_, begun, told, before) => {
      const id = begun.length === 1 ? "one" : "two";
      const { rerender } = await show(inTree(working(...begun), id));
      expect(folder()).toHaveDisplayValue(before);
      rerender(page(inTree(working(...told), id)));
      expect(folder()).toHaveDisplayValue("other");
      expect(folder().querySelector(`[value="${TREE}"]`)).toBeNull();
    },
  );

  it("does not open with a worktree that an earlier version took for a project", async () => {
    await show(working("/dev/atlas"), { ...PLACE, project: TREE });
    expect(folder()).toHaveDisplayValue("atlas");
  });

  /** The thread that was heard last stands in the home folder, and the one before it in a project. */
  const withHome = (): Threads => {
    const threads = working("/dev/atlas", null);
    const two = threads.rows.get("two");
    if (two === undefined) throw new Error("There are two threads");
    const home = { ...two, worktreePath: "/home/ada", inHome: true };
    return { ...threads, rows: new Map(threads.rows).set("two", home) };
  };

  it("does not take the home folder for a project because a thread stands in it", async () => {
    await show(withHome());
    expect(folder()).toHaveDisplayValue("atlas");
    expect([...folder().querySelectorAll("option")].map(({ text }) => text)).toEqual([
      "atlas",
      "Home Folder",
      "Another Folder…",
    ]);
  });

  it("goes on in the home folder from a thread that stood there", async () => {
    const user = userEvent.setup();
    await show(withHome(), { ...PLACE, from: "two" });
    expect(folder()).toHaveDisplayValue("Home Folder");
    await user.type(box(), "Go On{Enter}");
    await waitFor(() => expect(spawned()).toHaveLength(1));
    expect(spawned()[0]?.[0]).toEqual({ name: "Go On" });
  });

  it("keeps the folder that stands there when a thread begins elsewhere, whatever was typed", async () => {
    const { rerender } = await show();
    expect(folder()).toHaveDisplayValue("Home Folder");
    rerender(page(working(null)));
    rerender(page(working("/dev/atlas")));
    expect(folder()).toHaveDisplayValue("Home Folder");
  });

  it("keeps the folder that a person went on with, also when a thread that had just begun names its own", async () => {
    const user = userEvent.setup();
    const { rerender } = await show(working(null));
    await user.type(box(), "Tidy My Notes");
    rerender(page(working("/dev/atlas")));
    expect(folder()).toHaveDisplayValue("Home Folder");
    await user.type(box(), "{Enter}");
    await waitFor(() => expect(spawned()).toHaveLength(1));
    expect(spawned()[0]?.[0]).toEqual({ name: "Tidy My Notes" });
  });

  it("waits a few seconds for that name, and no longer", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const { rerender } = await show(working(null));
    act(() => vi.advanceTimersByTime(FOLDER_WAIT_MS));
    rerender(page(working("/dev/atlas")));
    expect(folder()).toHaveDisplayValue("Home Folder");
  });

  it("leaves the folder that a person chose, the home folder too", async () => {
    const user = userEvent.setup();
    vi.mocked(readConfig).mockResolvedValue("/dev/tern");
    const { rerender } = await show(working(null));
    await user.selectOptions(folder(), "Home Folder");
    rerender(page(working("/dev/atlas")));
    expect(folder()).toHaveDisplayValue("Home Folder");
  });

  it("knows the folder that is chosen, also when another one answers after it", async () => {
    let late = (_: string): void => {};
    vi.mocked(validateRepoRoot).mockImplementation((path) =>
      path === "/dev/slow" ? new Promise((resolve) => (late = resolve)) : Promise.resolve(path),
    );
    const user = userEvent.setup();
    await show(some, { ...PLACE, project: "/dev/slow" });
    await user.selectOptions(screen.getByRole("combobox", { name: "Folder" }), "Another Folder…");
    const path = screen.getByRole("textbox", { name: "A Folder On The Machine That Runs Swarm" });
    await user.type(path, "/dev/atlas{Enter}");
    expect(await screen.findByRole("radio", { name: "New Worktree" })).toBeVisible();
    await act(async () => late("/dev/slow"));
    expect(screen.getByRole("radio", { name: "New Worktree" })).toBeVisible();
  });

  it("says nothing of a start that still runs, for the second press of a page that was left", async () => {
    let found = (_: string): void => {};
    vi.mocked(validateRepoRoot).mockReturnValue(new Promise((resolve) => (found = resolve)));
    vi.mocked(agentSpawn).mockReturnValue(new Promise(() => {}));
    const user = userEvent.setup();
    const { unmount } = await show(none, { ...PLACE, project: "/dev/tern" });
    await user.type(box(), "Go{Enter}{Enter}");
    unmount();
    await act(async () => found("/dev/tern"));
    await waitFor(() => expect(spawned()).toHaveLength(1));
    expect(useNotices.getState().notice).toBeNull();
  });

  it("works in the folder itself where that is chosen, and where there is no repository", async () => {
    const user = userEvent.setup();
    const { unmount } = await show(none, { ...PLACE, project: "/dev/tern" });
    await user.click(screen.getByRole("radio", { name: "This Checkout" }));
    await user.type(box(), "One{Enter}");
    await waitFor(() => expect(spawned()).toHaveLength(1));
    unmount();
    vi.mocked(validateRepoRoot).mockRejectedValue(new Error("not a git repository"));
    await show(none, { ...PLACE, project: "/tmp/notes" });
    expect(screen.getByText(/^No Repository Was Found There/)).toHaveTextContent(
      "not a git repository",
    );
    await user.type(box(), "Two{Enter}");
    await waitFor(() => expect(spawned()).toHaveLength(2));
    expect(spawned().map(([options]) => options)).toEqual([
      { name: "One", cwd: "/dev/tern", isolation: "none" },
      { name: "Two", cwd: "/tmp/notes", isolation: "none" },
    ]);
  });

  it("holds Start while the agent's program is not there, says why, and looks again", async () => {
    vi.mocked(agentProbe).mockResolvedValue({ available: false, detail: "Not Signed In" });
    const user = userEvent.setup();
    await show();
    await user.type(box(), "Go{Enter}");
    expect(screen.getByText("Not Signed In")).toBeVisible();
    expect(startButton()).toHaveAttribute("aria-disabled", "true");
    expect(spawned()).toEqual([]);
    vi.mocked(agentProbe).mockResolvedValue({ available: true });
    await user.click(screen.getByRole("button", { name: "Look Again" }));
    await user.click(startButton());
    await waitFor(() => expect(spawned()).toHaveLength(1));
  });

  it("keeps the text when the thread was not started, and says what was left behind", async () => {
    vi.mocked(agentSpawn).mockRejectedValue(new AgentSpawnCommandError("w-1", "No Room."));
    const user = userEvent.setup();
    await show();
    await user.type(box(), "Go{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The Thread Was Not Started. No Room. A Terminal Without An Agent Is Left In Workers",
    );
    expect(box()).toHaveValue("Go");
    expect(onStarted).not.toHaveBeenCalled();
  });

  it("does not call a thread failed when no answer came", async () => {
    vi.mocked(agentSpawn).mockRejectedValue(new RpcTimeoutError("agent_spawn", 1));
    const user = userEvent.setup();
    await show();
    await user.type(box(), "Go{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /^No Answer Came\. The Thread May Still Start/,
    );
    expect(box()).toHaveValue("Go");
  });

  it("starts nothing twice when the page is left and opened again, and says how it ended", async () => {
    let answer = (_: string): void => {};
    vi.mocked(agentSpawn).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const user = userEvent.setup();
    const { unmount } = await show();
    await user.type(box(), "Go{Enter}");
    unmount();
    await show();
    expect(startButton()).toHaveTextContent("Starting");
    expect(box()).toHaveAttribute("readonly");
    await user.click(startButton());
    expect(spawned()).toHaveLength(1);
    await act(async () => answer("new-id"));
    expect(box()).toHaveValue("");
    expect(onStarted).not.toHaveBeenCalled();
    expect(useNotices.getState().notice?.text).toBe("Started: Go");
  });

  it("says after a reload that a start was under way, until its text is sent or gone", async () => {
    vi.mocked(agentSpawn).mockReturnValue(new Promise(() => {}));
    const user = userEvent.setup();
    const { unmount } = await show();
    await user.type(box(), "Go{Enter}");
    // The page that asked is gone, and with it all that it knew.
    const note = localStorage.getItem("swarm.start.new:");
    localStorage.setItem("swarm.start.new:", (note ?? "").replace(PAGE_ID, "gone"));
    unmount();
    useStarts.setState({ starts: new Map() });
    await recallStarts();
    await show();
    expect(screen.getByRole("alert")).toHaveTextContent(/^No Answer Came/);
    expect(box()).toHaveValue("Go");
    vi.mocked(agentSpawn).mockResolvedValue("new-id");
    await user.click(startButton());
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(localStorage.getItem("swarm.start.new:")).toBeNull();
    localStorage.setItem("swarm.start.new:", (note ?? "").replace(PAGE_ID, "gone"));
    await recallStarts();
    expect(useStarts.getState().starts.size).toBe(0);
    expect(localStorage.getItem("swarm.start.new:")).toBeNull();
  });

  it("goes on from an ended thread with its agent, and says what was not recorded", async () => {
    const [, first] = [...rows].find(([id]) => id === THREADS.tides.id) ?? [];
    if (first === undefined) throw new Error("The fixture has no such thread");
    const ended = {
      ...first,
      provider: "codex" as const,
      model: null,
      tier: "restricted" as const,
      branch: null,
    };
    await show({ ...some, rows: new Map([[ended.id, ended]]) }, { ...PLACE, from: ended.id });
    expect(screen.getByRole("radio", { name: "Codex" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Restricted" })).toBeChecked();
    expect(screen.getByText(/^Goes On From/)).toHaveTextContent(
      "Branch: Not Recorded. Model: Not Recorded, The Default Is Used",
    );
  });

  const trust = (name: string) => screen.getByRole("radio", { name });
  const OFF = "In The Home Folder Every Change Asks You First, So Write-Enabled Is Off";

  it("does not offer the tier that writes unasked in the home folder, and says why", async () => {
    const user = userEvent.setup();
    await show(some, { ...PLACE, project: "/dev/tern" });
    expect(trust("Write-Enabled")).toBeEnabled();
    expect(screen.queryByText(OFF)).toBeNull();

    await user.selectOptions(folder(), "Home Folder");
    expect(trust("Write-Enabled")).toBeDisabled();
    expect(trust("Write-Enabled")).toHaveAccessibleDescription(OFF);
    expect(screen.getByText(OFF)).toBeVisible();
    await user.click(trust("Write-Enabled"));
    expect(trust("Standard")).toBeChecked();
    await user.click(trust("Restricted"));
    expect(trust("Restricted")).toBeChecked();
  });

  it("falls to Standard in the home folder before Start, and gives the tier back in another", async () => {
    const user = userEvent.setup();
    await show(working("/dev/atlas"));
    await user.click(trust("Write-Enabled"));
    await user.selectOptions(folder(), "Home Folder");
    expect(trust("Standard")).toBeChecked();
    expect(screen.getByText(/^Reads Run; /)).toBeVisible();

    await user.selectOptions(folder(), "atlas");
    expect(trust("Write-Enabled")).toBeChecked();
    expect(screen.queryByText(OFF)).toBeNull();

    await user.selectOptions(folder(), "Home Folder");
    await user.type(box(), "Go{Enter}");
    await waitFor(() => expect(spawned()).toHaveLength(1));
    expect(spawned()[0]).toEqual([{ name: "Go" }, "claude_code", "sonnet", "standard"]);
  });

  it("keeps the tier that was pressed while it stood there as chosen", async () => {
    const user = userEvent.setup();
    await show(working("/dev/atlas"));
    await user.click(trust("Write-Enabled"));
    await user.selectOptions(folder(), "Home Folder");
    await user.click(trust("Standard"));
    await user.selectOptions(folder(), "atlas");
    expect(trust("Standard")).toBeChecked();
  });

  it("does not carry that tier into the home folder from the thread it goes on from", async () => {
    const threads = withHome();
    const two = threads.rows.get("two");
    if (two === undefined) throw new Error("There are two threads");
    const all = new Map(threads.rows).set("two", { ...two, tier: "write_enabled" });
    await show({ ...threads, rows: all }, { ...PLACE, from: "two" });
    expect(folder()).toHaveDisplayValue("Home Folder");
    expect(trust("Standard")).toBeChecked();
    expect(screen.getByText(OFF)).toBeVisible();
  });

  it("keeps the focus among the tiers when the home folder stands in while one is chosen", async () => {
    const saved = Promise.withResolvers<string | null>();
    vi.mocked(readConfig).mockReturnValue(saved.promise);
    const user = userEvent.setup();
    await show();
    await user.click(trust("Write-Enabled"));
    expect(trust("Write-Enabled")).toHaveFocus();
    await act(async () => saved.resolve(null));
    expect(folder()).toHaveDisplayValue("Home Folder");
    expect(trust("Standard")).toBeChecked();
    expect(trust("Standard")).toHaveFocus();
  });

  it("takes a typed path with Enter, and starts nothing by it", async () => {
    const user = userEvent.setup();
    await show(some);
    await user.type(box(), "Go");
    const folder = screen.getByRole("combobox", { name: "Folder" });
    await user.selectOptions(folder, "Another Folder…");
    const path = screen.getByRole("textbox", { name: "A Folder On The Machine That Runs Swarm" });
    await user.type(path, "/dev/atlas{Enter}");
    expect(folder).toHaveDisplayValue("atlas");
    expect(folder).toHaveFocus();
    expect(spawned()).toEqual([]);
  });

  it("asks a browser for a path, and takes no letter that is still being composed", async () => {
    const user = userEvent.setup();
    await show(some);
    await user.selectOptions(screen.getByRole("combobox", { name: "Folder" }), "Another Folder…");
    await user.type(
      screen.getByRole("textbox", { name: "A Folder On The Machine That Runs Swarm" }),
      "/dev/atlas",
    );
    await user.click(screen.getByRole("button", { name: "Use It" }));
    expect(screen.getByRole("combobox", { name: "Folder" })).toHaveDisplayValue("atlas");
    await user.type(box(), "Go");
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(box(), { key: "Enter", keyCode: 229 });
    expect(spawned()).toEqual([]);
  });
});
