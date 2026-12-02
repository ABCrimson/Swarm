// ShipPanel's failure notice in real Chromium and WebKit (vitest.config.ts,
// project `browser`), with the app's CSS (`#test/browser-styles`): what jsdom
// cannot lay out is measured here, in each engine. The real panel and the
// real useShip run against a mocked IPC: a preflight with a dozen files, so
// the preview sits above the notice and pushes it below the panel's fold,
// then a commit that fails with a typed ShipError.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ShipPanel } from "#components/ship/ShipPanel";
import { ShipCommandError } from "#lib/tauri";
import type { CommitOutcome, ShipContext, ShipError, ShipPreflight } from "#store/types";

const ipc = vi.hoisted(() => ({
  preflight: vi.fn<(workerId: string) => Promise<ShipPreflight>>(),
  stageCommit: vi.fn<() => Promise<CommitOutcome>>(),
  context: vi.fn<(workerId: string) => Promise<ShipContext>>(),
}));

vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  gitShipPreflight: (workerId) => ipc.preflight(workerId),
  gitStageCommit: () => ipc.stageCommit(),
  shipContext: (workerId) => ipc.context(workerId),
}));

// No daemon: no ship_progress rows and no receipt ever arrive.
vi.mock(import("#lib/event-bus"), () => ({ onEvent: () => () => {} }));

const WORKER = "aaaaaaaa-1111-4222-8333-444444444444";

const PREFLIGHT: ShipPreflight = {
  workerId: WORKER,
  branch: "swarm/agent-abcd1234",
  baseBranch: "main",
  remote: "https://github.com/example/repo.git",
  host: "github.com",
  hostSupportsCompare: true,
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [],
  unstaged: Array.from({ length: 12 }, (_, i) => `src/module-${i}.ts`),
  untracked: [],
  skipped: [],
  diffStat: { filesChanged: 12, insertions: 120, deletions: 30 },
  canShip: true,
  blockers: [],
};

/** Row 21 of the lead table: a rejected commit whose hook printed `output`. */
function hookFailed(output: string): ShipError {
  return {
    kind: "hookFailed",
    message: "Git Rejected The Commit — Fix What It Reports Below, Then Ship Again.",
    remedy: null,
    output,
  };
}

let root: Root | undefined;
let host: HTMLElement | undefined;
let outside: HTMLButtonElement | undefined;

/** The panel in a 420 x 520 box below a button outside it, the way the Ship tab sits in the workspace. */
function mount(): void {
  outside = document.createElement("button");
  outside.type = "button";
  outside.textContent = "Outside";
  document.body.append(outside);
  host = document.createElement("div");
  host.style.width = "420px";
  host.style.height = "520px";
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => {
    mounted.render(<ShipPanel workerId={WORKER} />);
  });
}

/** The panel's own scroller (`CONTAINER_CLASS`). */
function panel(): HTMLElement {
  const el = host?.firstElementChild;
  if (!(el instanceof HTMLElement)) throw new Error("the panel is not mounted");
  return el;
}

/**
 * Mounts the panel, clicks Commit Only and fails the commit with `error`;
 * `during` runs while the ship is in progress. Resolves with the notice.
 */
async function failCommit(error: ShipError, during?: () => void): Promise<HTMLElement> {
  const commit = Promise.withResolvers<CommitOutcome>();
  ipc.stageCommit.mockReturnValue(commit.promise);
  mount();
  await userEvent.click(page.getByRole("button", { name: "Commit Only" }));
  await expect.element(page.getByRole("region", { name: "Ship In Progress" })).toBeVisible();
  during?.();
  commit.reject(new ShipCommandError(error));
  const alert = page.getByRole("alert");
  await expect.element(alert).toBeInTheDocument();
  const notice = alert.element();
  if (!(notice instanceof HTMLElement)) throw new Error("the notice is not an HTML element");
  return notice;
}

/** Two animation frames: layout and the ResizeObserver callbacks of the last change have run. */
async function settle(): Promise<void> {
  for (let frame = 0; frame < 2; frame++) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

/** Whether `notice` lies wholly inside the panel's box (half a pixel of rounding either way). */
function insidePanel(notice: HTMLElement): boolean {
  const box = notice.getBoundingClientRect();
  const frame = panel().getBoundingClientRect();
  return box.top >= frame.top - 0.5 && box.bottom <= frame.bottom + 0.5;
}

beforeEach(() => {
  ipc.preflight.mockResolvedValue(PREFLIGHT);
  ipc.context.mockImplementation(async (workerId) => ({
    workerId,
    seqFrom: 0,
    seqTo: 0,
    turns: [],
    commits: [],
    omittedTurnCount: 0,
    eventsTruncated: false,
    hasUncapturedWebviewActivity: false,
  }));
});

afterEach(() => {
  root?.unmount();
  host?.remove();
  outside?.remove();
  root = undefined;
  host = undefined;
  outside = undefined;
  vi.resetAllMocks();
});

describe("ShipPanel failure notice (real browser)", () => {
  // S6: the failure lands in view whatever holds focus, and only the panel scrolls.
  it("scrolls the notice into the panel and leaves focus on a control outside the panel, scrolling no ancestor", async () => {
    const notice = await failCommit(hookFailed("pre-commit: lint failed"), () => outside?.focus());
    await settle();

    expect(document.activeElement).toBe(outside);
    expect(insidePanel(notice)).toBe(true);
    // The preview pushed the notice below the fold: the panel itself scrolled.
    expect(panel().scrollTop).toBeGreaterThan(0);
    expect(document.scrollingElement?.scrollTop).toBe(0);
    expect(host?.scrollTop).toBe(0);
  });

  it("focuses the notice and shows it whole when focus was lost, scrolling no ancestor", async () => {
    const notice = await failCommit(hookFailed("pre-commit: lint failed"));
    await settle();

    expect(document.activeElement).toBe(notice);
    expect(insidePanel(notice)).toBe(true);
    expect(document.scrollingElement?.scrollTop).toBe(0);
    expect(host?.scrollTop).toBe(0);
  });
});
