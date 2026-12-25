// The Workers page's detail panel in real Chromium and WebKit
// (vitest.config.ts, project `browser`), with the app's styles: the panel has
// one box on Detail, AI Chat and Ship, so a tab switch neither moves the tabs
// nor resizes the graph, and at the smallest window (800 px,
// src-tauri/tauri.conf.json) it leaves the graph at least two fifths of the
// row and the AI Chat toolbar still names the model. A List row beside the
// panel keeps its name and state readable, and a long draft leaves the
// transcript in view. The ELK layout runs in
// the test-only worker fake, and `#lib/tauri` is mocked in spy mode, as in
// WorkerGraph's suite.

import "#test/browser-styles";
import { getDefaultStore } from "jotai";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ensureTemporal } from "#lib/polyfills";
import { publishToolApprovals } from "#lib/tool-approvals";
import { Workers } from "#pages/Workers";
import { useAgentSessionStore } from "#store/agent-sessions";
import { detailPanelOpenAtom, selectedWorkerIdAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";
import { MockElkWorker } from "#test/elk-worker-fake";

vi.mock(import("#lib/tauri"), { spy: true });

/** The app sidebar's width, which the page's row does not get. */
const SIDEBAR = 220;

const store = getDefaultStore();
let root: Root | undefined;
let host: HTMLElement | undefined;

beforeAll(ensureTemporal);

beforeEach(() => {
  MockElkWorker.reset(true);
  vi.stubGlobal("Worker", MockElkWorker);
  useWorkerStore.getState().addWorker({
    id: "w-a",
    name: "Alpha",
    state: "running",
    startedAt: new Date().toISOString(),
    worktreePath: "/repo/.worktrees/alpha",
    branch: "swarm/alpha",
  });
  store.set(selectedWorkerIdAtom, "w-a");
  store.set(detailPanelOpenAtom, true);
});

afterEach(async () => {
  root?.unmount();
  host?.remove();
  root = undefined;
  host = undefined;
  useWorkerStore.getState().removeWorker("w-a");
  useAgentSessionStore.getState().removeSession("w-a");
  publishToolApprovals([]);
  store.set(selectedWorkerIdAtom, null);
  store.set(detailPanelOpenAtom, false);
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  await page.viewport(1280, 800);
});

function startSession(): void {
  useAgentSessionStore.getState().setSession("w-a", {
    workerId: "w-a",
    provider: "claude_code",
    sessionKey: "sess-1",
    model: "claude-fable-5-2",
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

/** Mounts the page beside a sidebar-wide gap and returns the panel's box on each tab. */
async function panelBoxes(viewportWidth: number): Promise<{ left: number; width: number }[]> {
  await page.viewport(viewportWidth, 600);
  host = document.createElement("div");
  host.style.cssText = `position: fixed; inset: 0 0 0 ${SIDEBAR}px`;
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(<Workers />));

  const boxes: { left: number; width: number }[] = [];
  for (const name of ["Detail", "AI Chat", "Ship"]) {
    const tab = page.getByRole("tab", { name });
    await tab.click();
    await expect.element(tab).toHaveAttribute("aria-selected", "true");
    const panel = page.getByRole("complementary", { name: "Worker Details" }).element();
    const { left, width } = panel.getBoundingClientRect();
    boxes.push({ left, width });
  }
  return boxes;
}

it("keeps the detail panel's box on every tab", async () => {
  const [detail, chat, ship] = await panelBoxes(1440);

  expect(detail?.width).toBe(480);
  expect(chat).toEqual(detail);
  expect(ship).toEqual(detail);
});

it("leaves the graph two fifths of the row at the smallest window", async () => {
  const [detail, chat, ship] = await panelBoxes(800);

  expect(detail?.width).toBeGreaterThanOrEqual(320);
  expect(detail?.width).toBeLessThanOrEqual((800 - SIDEBAR) * 0.6);
  expect(chat).toEqual(detail);
  expect(ship).toEqual(detail);
});

it("still names the chat's model at the smallest window", async () => {
  await panelBoxes(800);
  await page.getByRole("tab", { name: "AI Chat" }).click();

  const label = () =>
    page
      .getByRole("complementary", { name: "Worker Details" })
      .element()
      .querySelector('[aria-haspopup="listbox"] .truncate');
  await expect.poll(() => label()?.clientWidth).toBeGreaterThanOrEqual(60);
  await expect
    .element(page.getByRole("button", { name: "Inject Instruction", exact: true }))
    .toBeVisible();
});

it.each([
  { width: 1024, state: "Running" },
  { width: 800, state: "Running" },
  { width: 1024, state: "Needs Approval" },
  { width: 800, state: "Needs Approval" },
])("keeps a list row's name and $state readable at $width px", async ({ width, state: label }) => {
  startSession();
  if (label === "Needs Approval") {
    publishToolApprovals([
      { id: "a", tool: "run_command", input: {}, sessionAllowed: true, workerId: "w-a" },
    ]);
  }
  await panelBoxes(width);
  await page.getByRole("tab", { name: "List" }).click();

  const row = page.getByRole("button", { name: /^Alpha/ }).element();
  const [name, ...pills] = [...(row.firstElementChild?.children ?? [])];
  expect(row.lastElementChild?.textContent).toBe(label);
  expect(row.lastElementChild?.scrollWidth).toBe(row.lastElementChild?.clientWidth);
  const state = row.lastElementChild?.getBoundingClientRect();
  expect(name?.getBoundingClientRect().width).toBeGreaterThan(20);
  expect(pills).toHaveLength(2);
  for (const pill of pills)
    expect(pill.getBoundingClientRect().right).toBeLessThanOrEqual(state?.left ?? 0);
});

it("leaves the transcript in view under a long draft in a short window", async () => {
  startSession();
  await panelBoxes(800);
  await page.getByRole("tab", { name: "AI Chat" }).click();

  const box = page.getByRole("textbox", { name: "Message Claude Code" });
  await box.fill(Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join("\n"));

  const area = box.element();
  expect(area.scrollHeight).toBeGreaterThan(area.clientHeight);
  const log = page.getByRole("log").element();
  expect(log.clientHeight).toBeGreaterThanOrEqual(40);
});
