// What hands the focus on, on a page: whoever pressed a control that leaves
// goes on at the next one. The page catches the focus first, so each part asks
// `isNowhere` and not for <body>. Every part that asks it has its case here,
// with the page's own hook, in Chromium and WebKit.

import "#test/browser-styles";
import { open } from "@tauri-apps/plugin-dialog";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ToolApprovalPrompt } from "#components/ai/ToolApprovalPrompt";
import { PageHeader } from "#components/layout/PageHeader";
import { Sidebar } from "#components/layout/Sidebar";
import { Recorder } from "#components/recorder/Recorder";
import { SessionActions } from "#components/session/SessionActions";
import { FullView } from "#components/shell/FullView";
import { ShipPanel } from "#components/ship/ShipPanel";
import { WorkspacePanel } from "#components/workspace/WorkspacePanel";
import { usePageKeys } from "#hooks/usePageKeys";
import { HeadContext, type ViewDoors, ViewDoorsContext } from "#hooks/useViewDoors";
import type { LogSource } from "#lib/recorder/feed";
import { createAndActivateSession, deleteSession } from "#lib/session-lifecycle";
import { gitShipPreflight, gitStageCommit, ShipCommandError, shipContext } from "#lib/tauri";
import { publishToolApprovals } from "#lib/tool-approvals";
import { Sessions } from "#pages/Sessions";
import { Tools } from "#pages/Tools";
import { useCustomToolsStore } from "#store/custom-tools";
import { useSessionStore } from "#store/sessions";
import type { CommitOutcome, ShipPreflight } from "#store/types";
import { recordedNight } from "#test/recorded-night";

vi.mock(import("#lib/tauri"), { spy: true });
vi.mock(import("#lib/session-lifecycle"), { spy: true });
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("#pages/Settings", () => ({
  Settings: function Settings() {
    const [broke, setBroke] = useState(false);
    if (broke) throw new Error("The Settings Broke");
    return (
      <>
        <PageHeader title="Settings" />
        <button type="button" onClick={() => setTimeout(() => setBroke(true), 200)}>
          Break
        </button>
      </>
    );
  },
}));

const doors: ViewDoors = {
  back: () => {},
  openThread: () => {},
  openStep: () => {},
  newThread: () => {},
};

function Keys(): null {
  usePageKeys();
  return null;
}

let host: HTMLElement;
let root: Root;
/** Draws `parts` on a page of the classic frame, with blank ground under them. */
function show(parts: React.ReactNode): void {
  frame(
    <main id="main-content" tabIndex={-1}>
      {parts}
      <div data-testid="ground" style={{ height: 40 }} />
    </main>,
  );
}
function frame(children: React.ReactNode): void {
  flushSync(() =>
    root.render(
      <>
        <Keys />
        {children}
      </>,
    ),
  );
}

const at = () => document.activeElement;
const main = page.getByRole("main");
const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
const rest = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A press on nothing while something is on its way: the page has the focus. */
async function pressGround(): Promise<void> {
  await page.getByTestId("ground").click();
  expect(at()).toBe(main.element());
}

beforeEach(async () => {
  await page.viewport(1200, 900);
  vi.spyOn(console, "error").mockImplementation(() => {});
  host = document.createElement("div");
  host.style.height = "860px";
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  root.unmount();
  host.remove();
  vi.resetAllMocks();
});

const PREFLIGHT: ShipPreflight = {
  workerId: "w",
  branch: "swarm/w",
  baseBranch: "main",
  remote: "https://github.com/example/repo.git",
  host: "github.com",
  hostSupportsCompare: true,
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [],
  unstaged: ["src/tides.ts"],
  untracked: [],
  skipped: [],
  diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
  canShip: true,
  blockers: [],
};

/** The recorded night, which is read only when `answer` says so: whole, or not at all. */
function slowLog() {
  const { events } = recordedNight();
  let next = Promise.withResolvers<void>();
  const source: LogSource = {
    read: async (afterSeq, limit) => {
      await next.promise;
      const after = events.filter(({ seq }) => seq > afterSeq);
      const rows = after.slice(0, limit);
      return { events: rows, through: after.length > limit ? (rows.at(-1)?.seq ?? null) : null };
    },
    subscribe: () => () => {},
    head: () => events.at(-1)?.seq ?? 0,
  };
  const answer = (isRead: boolean): void => {
    if (isRead) next.resolve();
    else {
      next.reject(new Error("Locked"));
      next = Promise.withResolvers();
    }
  };
  /** Draws the recorder, with what runs now. */
  const draw = (...live: readonly string[]): void =>
    show(
      <Recorder source={source} live={new Set(live)} onOpenWorker={() => {}} onSpawn={() => {}} />,
    );
  draw();
  return { answer, draw };
}

const cases: Record<string, () => Promise<void>> = {
  "layout/PageHeader": async () => {
    // The page began to load while a row had the focus, and the row went.
    show(<button type="button">Row</button>);
    const row = button("Row").element() as HTMLElement;
    row.focus();
    show(null);
    await expect.poll(at).toBe(main.element());
    show(
      <ViewDoorsContext value={doors}>
        <HeadContext value={{ waiting: 0, ledRef: { current: row } }}>
          <PageHeader title="Tools" />
        </HeadContext>
      </ViewDoorsContext>,
    );
    await expect.element(page.getByRole("heading", { name: "Tools" })).toHaveFocus();
  },

  "shell/FullView": async () => {
    frame(
      <FullView
        view="settings"
        doors={doors}
        threads={{
          status: "ready",
          error: null,
          retry: () => {},
          rows: new Map(),
          order: new Map(),
          now: 0,
          slots: null,
        }}
        waiting={0}
        onAct={() => {}}
      />,
    );
    await button("Break").click();
    (main.element() as HTMLElement).focus();
    await expect.element(page.getByRole("alert")).toBeVisible();
    await expect.element(button("Back")).toHaveFocus();
  },

  "session/SessionActions": async () => {
    const made = Promise.withResolvers<Awaited<ReturnType<typeof createAndActivateSession>>>();
    vi.mocked(createAndActivateSession).mockReturnValue(made.promise);
    show(<SessionActions />);
    await button("New Session").click();
    await userEvent.keyboard("Tides{Enter}");
    await pressGround();
    const now = new Date().toISOString();
    made.resolve({ id: "s", name: "Tides", workerIds: [], createdAt: now, updatedAt: now });
    await expect.element(button("New Session")).toHaveFocus();
  },

  "workspace/WorkspacePanel": async () => {
    const chosen = Promise.withResolvers<string>();
    vi.mocked(open).mockReturnValue(chosen.promise as never);
    show(<WorkspacePanel />);
    await button("Open Project").click();
    await pressGround();
    chosen.resolve("D:\\code\\app");
    await expect.element(button("Change Project Directory")).toHaveFocus();
  },

  "ai/ToolApprovalPrompt": async () => {
    publishToolApprovals([
      { id: "r", tool: "get_metrics", input: {}, sessionAllowed: true, workerId: "w" },
    ]);
    show(
      <>
        <ToolApprovalPrompt
          workerId="w"
          onResolved={() => (page.getByRole("textbox").element() as HTMLElement).focus()}
        />
        <input aria-label="Message" />
      </>,
    );
    await expect.element(button("Deny")).toBeEnabled();
    await pressGround();
    // As assistive technology presses it: without a pointer, and so without the focus.
    (button("Deny").element() as HTMLElement).click();
    publishToolApprovals([]);
    await expect.element(page.getByRole("textbox")).toHaveFocus();
  },

  "pages/Sessions": async () => {
    const gone = Promise.withResolvers<void>();
    vi.mocked(deleteSession).mockImplementation(async (id) => {
      await gone.promise;
      useSessionStore.getState().removeSession(id);
    });
    const now = new Date().toISOString();
    for (const name of ["Harbor", "Tides", "Dock"]) {
      useSessionStore
        .getState()
        .addSession({ id: name, name, workerIds: [], createdAt: now, updatedAt: now });
    }
    show(<Sessions />);
    const names = () =>
      [...host.querySelectorAll("[data-session]")].map((line) => line.getAttribute("data-session"));
    const [first = "", second = ""] = names();
    await button(new RegExp(`^Actions For Session "${first}"`)).click();
    await page.getByRole("menuitem", { name: /^Delete/ }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete Session" }).click();
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    await pressGround();
    gone.resolve();
    await expect.poll(names).not.toContain(first);
    await expect.element(button(new RegExp(`^Actions For Session "${second}"`))).toHaveFocus();
  },

  "pages/Tools": async () => {
    const gone = Promise.withResolvers<boolean>();
    const { deleteTool } = useCustomToolsStore.getState();
    const customTools = ["tides", "dock"].map((name) => ({
      id: name,
      name,
      description: "",
      params: [],
      script: "",
    }));
    useCustomToolsStore.setState({ customTools, deleteTool: () => gone.promise });
    show(<Tools />);
    await button("Delete tides").click();
    await pressGround();
    useCustomToolsStore.setState({ customTools: customTools.slice(1), deleteTool });
    gone.resolve(true);
    await expect.element(button("Edit dock")).toHaveFocus();
  },

  "ship/ShipPanel": async () => {
    vi.mocked(gitShipPreflight).mockResolvedValue(PREFLIGHT);
    vi.mocked(shipContext).mockRejectedValue(new Error("No Context"));
    const commit = Promise.withResolvers<CommitOutcome>();
    vi.mocked(gitStageCommit).mockReturnValue(commit.promise);
    show(<ShipPanel workerId="w" />);
    await button("Commit Only").click();
    await expect.element(page.getByRole("region", { name: "Ship In Progress" })).toHaveFocus();
    await pressGround();
    commit.reject(
      new ShipCommandError({ kind: "hookFailed", message: "Rejected.", remedy: null, output: "" }),
    );
    await expect.element(page.getByRole("alert").filter({ hasText: "Rejected." })).toHaveFocus();
    // Another reading of the files is a step like the others, whatever had the focus before it.
    const again = Promise.withResolvers<typeof PREFLIGHT>();
    vi.mocked(gitShipPreflight).mockReturnValue(again.promise);
    await button("Refresh Preflight").click();
    await expect.element(page.getByRole("region", { name: "Ship Preflight" })).toBeVisible();
    await pressGround();
    again.resolve(PREFLIGHT);
    await expect.element(page.getByRole("region", { name: "Ship Preview" })).toHaveFocus();
  },

  "recorder/BlankStrip": async () => {
    const { answer } = slowLog();
    answer(false);
    await button("Read It Again").click();
    // The button went with what failed, and the page has the focus for as long as the log is read.
    await expect.element(page.getByText("Reading The Log")).toBeVisible();
    await expect.poll(at).toBe(main.element());
    answer(false);
    await expect.element(button("Read It Again")).toHaveFocus();
  },

  "recorder/Recorder": async () => {
    const { answer, draw } = slowLog();
    answer(false);
    await button("Read It Again").click();
    await expect.poll(at).toBe(main.element());
    answer(true);
    const grip = page.getByRole("slider", { name: "Playhead" });
    await expect.element(grip).toHaveFocus();
    // One of its own controls leaves without a press on it, and only later is the recorder drawn again.
    const control = document.createElement("button");
    control.style.position = "fixed";
    host.querySelector(".rec")?.append(control);
    // The strip that was just opened is drawn some times more, and any of them would hand it on at once.
    await rest(500);
    control.focus();
    control.remove();
    await rest(100);
    draw("w");
    await expect.element(grip).toHaveFocus();
  },
};

/** The source of every component, by its path. */
const SOURCES = import.meta.glob<string>(["/src/**/*.tsx", "!/src/**/*.test.tsx"], {
  query: "?raw",
  import: "default",
  eager: true,
});

describe("a part that hands the focus on", () => {
  it("has its case here", () => {
    const parts = Object.entries(SOURCES).flatMap(([path, source]) =>
      source.includes("isNowhere(") ? [path.replace(/^\/src\/(components\/)?|\.tsx$/g, "")] : [],
    );
    expect(Object.keys(cases).sort()).toEqual(parts.sort());
  });

  it.each(Object.entries(cases))("%s goes on from a page that caught it", (_part, run) => run());

  it("leaves the keys to the page that the pointer chose in the list, and to the list where a key did", async () => {
    frame(
      <>
        <Sidebar />
        <main id="main-content" tabIndex={-1} />
      </>,
    );
    await button("Tools").click();
    expect(at()).toBe(main.element());
    (button("Sessions").element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(button("Sessions")).toHaveFocus();
  });
});
