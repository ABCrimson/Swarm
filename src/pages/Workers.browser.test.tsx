// The Workers page's detail panel in real Chromium and WebKit
// (vitest.config.ts, project `browser`), with the app's styles: the panel has
// one box on Detail, AI Chat and Ship, so a tab switch neither moves the tabs
// nor resizes the graph, and at the smallest window (800 px,
// src-tauri/tauri.conf.json) it leaves the graph at least two fifths of the
// row and the AI Chat toolbar still names the model. The ELK layout runs in
// the test-only worker fake, and `#lib/tauri` is mocked in spy mode, as in
// WorkerGraph's suite.

import "#test/browser-styles";
import { getDefaultStore } from "jotai";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ensureTemporal } from "#lib/polyfills";
import { Workers } from "#pages/Workers";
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
  store.set(selectedWorkerIdAtom, null);
  store.set(detailPanelOpenAtom, false);
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  await page.viewport(1280, 800);
});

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
