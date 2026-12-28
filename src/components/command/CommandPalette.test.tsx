// CommandPalette: the open shortcut is live before the first paint, Spawn
// Worker and Kill <worker> go to the real backend wrappers (no phantom
// store-only workers, no reused names, kill only after confirmation),
// the graph/list shortcut is left to the Workers page, and selections
// feed modern-cmdk's frecency engine through the persisted frecency atom.

import "#test/top-layer-shim";
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { Profiler, useLayoutEffect } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CommandPalette } from "#components/command/CommandPalette";
import { KillWorkerDialog } from "#components/worker/KillWorkerDialog";
import { useThemeCommands } from "#hooks/useThemeCommands";
import { killWorker } from "#lib/tauri";
import { VIEWS } from "#lib/thread/views";
import { RpcConnectionLostError } from "#lib/transport";
import { spawnWorkerFromSpec } from "#lib/worker-spawn";
import { colorThemeAtom } from "#store/color-theme";
import { frecencyAtom } from "#store/frecency";
import {
  commandPaletteOpenAtom,
  currentPageAtom,
  detailPanelOpenAtom,
  frameCommandsAtom,
  graphViewAtom,
  narrowWindowAtom,
  selectedWorkerIdAtom,
  shellCommandsAtom,
} from "#store/ui";
import { useWorkerStore } from "#store/workers";

vi.mock(import("#lib/worker-spawn"), () => ({ spawnWorkerFromSpec: vi.fn() }));
/** `true` makes the active transport report no capabilities (the `build:web` page). */
const web = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri")>()),
  killWorker: vi.fn(),
  hasCapability: () => !web.on,
}));

const store = getDefaultStore();

beforeEach(() => {
  web.on = false;
  store.set(commandPaletteOpenAtom, false);
  store.set(currentPageAtom, "dashboard");
  store.set(frameCommandsAtom, []);
  store.set(graphViewAtom, "graph");
  store.set(selectedWorkerIdAtom, null);
  store.set(detailPanelOpenAtom, false);
  store.set(narrowWindowAtom, false);
  store.set(frecencyAtom, new Map());
  useWorkerStore.setState(useWorkerStore.getInitialState(), true);
  vi.mocked(spawnWorkerFromSpec).mockReset().mockResolvedValue("new-id");
  vi.mocked(killWorker).mockReset().mockResolvedValue(undefined);
});

function palette() {
  return screen.findByRole("dialog", { name: "Swarm Command Palette" });
}

function addWorker(id: string, name: string): void {
  useWorkerStore.getState().addWorker({
    id,
    name,
    state: "running",
    startedAt: Temporal.Now.instant().toString(),
  });
}

/** Presses Ctrl+K from a layout effect: after the palette's commit, before any passive effect (and before paint). */
function CtrlKBeforePaint(): null {
  useLayoutEffect(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }),
    );
  }, []);
  return null;
}

/** Selects "Kill <name>" and confirms it in the dialog the palette opens. */
async function killFromPalette(name: string): Promise<void> {
  const user = userEvent.setup();
  render(
    <>
      <CommandPalette />
      <KillWorkerDialog />
    </>,
  );
  act(() => store.set(commandPaletteOpenAtom, true));
  await user.click(await screen.findByRole("option", { name: `Kill ${name}` }));

  expect(await screen.findByRole("alertdialog", { name: `Kill ${name}?` })).toBeVisible();
  expect(store.get(commandPaletteOpenAtom)).toBe(false);
  expect(killWorker).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Kill Worker" }));
}

describe("CommandPalette — snapshots", () => {
  it("lists Snapshot Session when the transport offers local stores", async () => {
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));

    expect(await screen.findByRole("option", { name: "Snapshot Session" })).toBeInTheDocument();
  });

  it("omits Snapshot Session in the browser build (snapshots are local store files)", async () => {
    web.on = true;
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));

    await screen.findByRole("option", { name: "Switch To List View" });
    expect(screen.queryByRole("option", { name: "Snapshot Session" })).not.toBeInTheDocument();
  });
});

describe("CommandPalette", () => {
  it("offers Toggle Sidebar only where the window has room for more than its icons", async () => {
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));
    expect(await screen.findByRole("option", { name: "Toggle Sidebar" })).toBeInTheDocument();
    act(() => store.set(narrowWindowAtom, true));
    expect(screen.queryByRole("option", { name: "Toggle Sidebar" })).not.toBeInTheDocument();
  });

  it("handles a Ctrl+K pressed in the first commit's layout phase, before passive effects or paint", () => {
    // The probe is a later sibling, so its layout effect runs after the
    // palette's and before every passive effect of the commit: a
    // useEffect-registered listener would not exist yet and miss it.
    render(
      <>
        <CommandPalette />
        <CtrlKBeforePaint />
      </>,
    );
    expect(store.get(commandPaletteOpenAtom)).toBe(true);
  });

  it("toggles on a plain Ctrl+K once mounted", () => {
    render(<CommandPalette />);
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    expect(store.get(commandPaletteOpenAtom)).toBe(true);
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    expect(store.get(commandPaletteOpenAtom)).toBe(false);
  });

  it("does not open under a native modal dialog, but still closes", () => {
    render(
      <>
        <CommandPalette />
        <dialog open />
      </>,
    );
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    expect(store.get(commandPaletteOpenAtom)).toBe(false);

    act(() => store.set(commandPaletteOpenAtom, true));
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    expect(store.get(commandPaletteOpenAtom)).toBe(false);
  });

  it("leaves the graph/list shortcut to the Workers page (one press, one toggle)", () => {
    render(<CommandPalette />);
    fireEvent.keyDown(document, { key: "G", ctrlKey: true, shiftKey: true });
    expect(store.get(graphViewAtom)).toBe("graph");
  });

  it("Spawn Worker spawns through the backend, never a store-only worker", async () => {
    const user = userEvent.setup();
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));

    await user.click(await screen.findByRole("option", { name: "Spawn Worker" }));

    await vi.waitFor(() =>
      expect(spawnWorkerFromSpec).toHaveBeenCalledExactlyOnceWith({ name: "Worker 1" }),
    );
    expect(useWorkerStore.getState().workers.size).toBe(0);
    expect(store.get(commandPaletteOpenAtom)).toBe(false);
  });

  it("names a new worker with the first free Worker N, never a live worker's name", async () => {
    // Two workers after "Worker 2" was killed: a size-based name would reuse "Worker 3".
    addWorker("w-1", "Worker 1");
    addWorker("w-3", "Worker 3");
    const user = userEvent.setup();
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));

    await user.click(await screen.findByRole("option", { name: "Spawn Worker" }));

    await vi.waitFor(() =>
      expect(spawnWorkerFromSpec).toHaveBeenCalledExactlyOnceWith({ name: "Worker 2" }),
    );
  });

  it("Open <worker> shows the worker's detail panel on the Workers page", async () => {
    addWorker("w-1", "Builder");
    const user = userEvent.setup();
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));

    await user.click(await screen.findByRole("option", { name: "Open Builder" }));

    await vi.waitFor(() => expect(store.get(currentPageAtom)).toBe("workers"));
    expect(store.get(selectedWorkerIdAtom)).toBe("w-1");
    expect(store.get(detailPanelOpenAtom)).toBe(true);
    expect(store.get(commandPaletteOpenAtom)).toBe(false);
  });

  it("Go To Threads leaves the classic view for the threads", async () => {
    const user = userEvent.setup();
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));

    await user.click(await screen.findByRole("option", { name: "Go To Threads" }));

    await vi.waitFor(() => expect(store.get(currentPageAtom)).toBe("threads"));
    expect(store.get(commandPaletteOpenAtom)).toBe(false);
  });

  it("offers the pages beside the threads there, and nothing that leads out of their frame", async () => {
    addWorker("w-1", "Builder");
    const pages = Object.values(VIEWS).map(({ title }) => `Open ${title}`);
    const command = (label: string) => ({
      id: `threads:${label}`,
      label,
      group: "Pages",
      keywords: [],
      action: () => {},
    });
    store.set(shellCommandsAtom, { read: () => pages.map(command) });
    onTestFinished(() => store.set(shellCommandsAtom, null));
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));
    await palette();
    const labels = () => screen.getAllByRole("option").map((option) => option.textContent ?? "");
    expect(labels().filter((label) => label.startsWith("Open "))).toEqual(pages);
    expect(labels().filter((label) => /^(Go To|Switch To|Toggle|Spawn) /.test(label))).toEqual([]);
    expect(labels()).toContain("Kill Builder");
    expect(labels()).toContain("Snapshot Session");
    // Over the classic view it is the other way round.
    act(() => store.set(commandPaletteOpenAtom, false));
    act(() => store.set(shellCommandsAtom, null));
    act(() => store.set(commandPaletteOpenAtom, true));
    await palette();
    expect(labels()).toEqual(
      expect.arrayContaining([
        "Go To Metrics",
        "Go To Settings",
        "Toggle Sidebar",
        "Switch To List View",
        "Spawn Worker",
        "Open Builder",
        "Kill Builder",
      ]),
    );
    expect(labels()).not.toContain("Open Swarm");
  });

  it("offers no theme over the classic view, which has its own colours", async () => {
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));
    expect(await screen.findByRole("option", { name: "Go To Threads" })).toBeVisible();
    expect(screen.queryByRole("option", { name: /^Theme: / })).toBeNull();
  });

  it("Theme: Light sets the color theme of the threads", async () => {
    const user = userEvent.setup();
    const threads = renderHook(() => useThemeCommands());
    onTestFinished(() => store.set(colorThemeAtom, "system"));
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));

    await user.click(await screen.findByRole("option", { name: "Theme: Light" }));

    await vi.waitFor(() => expect(store.get(colorThemeAtom)).toBe("light"));
    expect(store.get(commandPaletteOpenAtom)).toBe(false);
    threads.unmount();
    expect(store.get(frameCommandsAtom)).toHaveLength(0);
  });

  it("Kill <worker> asks first, then kills the backend process before dropping the worker", async () => {
    addWorker("w-1", "Builder");

    await killFromPalette("Builder");

    await vi.waitFor(() => expect(killWorker).toHaveBeenCalledExactlyOnceWith("w-1"));
    await vi.waitFor(() => expect(useWorkerStore.getState().workers.has("w-1")).toBe(false));
  });

  it("does not claim that a kill without a reply failed", async () => {
    vi.mocked(killWorker).mockRejectedValueOnce(new RpcConnectionLostError("kill_worker"));
    addWorker("w-2", "Keeper");

    await killFromPalette("Keeper");

    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        "No Reply To Kill: WebSocket Connection Closed.",
      ),
    );
  });

  it("keeps the worker when the backend kill fails", async () => {
    vi.mocked(killWorker).mockRejectedValueOnce(new Error("no such\u202E worker"));
    addWorker("w-2", "Keeper");

    await killFromPalette("Keeper");

    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        String.raw`Kill Failed: no such\u202E worker`,
      ),
    );
    expect(killWorker).toHaveBeenCalledExactlyOnceWith("w-2");
    expect(useWorkerStore.getState().workers.has("w-2")).toBe(true);
  });

  it("records a selection in the persisted frecency atom when the palette closes", async () => {
    const user = userEvent.setup();
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));

    await user.click(await screen.findByRole("option", { name: "Go To Workers" }));

    await vi.waitFor(() => expect(store.get(currentPageAtom)).toBe("workers"));
    await vi.waitFor(() => expect(store.get(frecencyAtom).get("nav:workers")?.uses).toBe(1));

    act(() => store.set(commandPaletteOpenAtom, true));
    const reopened = await palette();
    const [first] = await within(reopened).findAllByRole("option");
    expect(first).toHaveTextContent(/^Go To Workers1$/);
    expect(first).toHaveAccessibleName("Go To Workers");
  });

  it("does not re-render per worker_output chunk while open", () => {
    addWorker("w-1", "Alpha");
    let commits = 0;
    render(
      <Profiler id="palette" onRender={() => commits++}>
        <CommandPalette />
      </Profiler>,
    );
    act(() => store.set(commandPaletteOpenAtom, true));
    commits = 0;

    act(() => useWorkerStore.getState().appendOutput("w-1", "chunk"));

    expect(commits).toBe(0);
  });

  it("still lists a Kill entry for a worker that appears while open", async () => {
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));
    await palette();

    act(() => addWorker("w-9", "Late"));

    expect(await screen.findByRole("option", { name: "Kill Late" })).toBeInTheDocument();
  });
});

describe("CommandPalette — Trojan Source", () => {
  it("shows a worker name with a bidi override as escaped data in its Kill command and confirmation", async () => {
    addWorker("w-rlo", "a\u202Eb");
    await killFromPalette(String.raw`a\u202Eb`);

    // The kill itself addresses the raw id, never the display form.
    expect(killWorker).toHaveBeenCalledExactlyOnceWith("w-rlo");
  });
});

describe("CommandPalette — browser build", () => {
  it("offers no Spawn Worker command (a webview worker is a desktop feature)", async () => {
    web.on = true;
    render(<CommandPalette />);
    act(() => store.set(commandPaletteOpenAtom, true));

    await screen.findByRole("option", { name: "Switch To List View" });
    expect(screen.queryByRole("option", { name: "Spawn Worker" })).not.toBeInTheDocument();
  });
});
