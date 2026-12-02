// ShipPanel's failure notice in real Chromium and WebKit (vitest.config.ts,
// project `browser`), with the app's CSS (`#test/browser-styles`): what jsdom
// cannot lay out is measured here, in each engine. The real panel and the
// real useShip run against a mocked IPC: a preflight with a dozen files, so
// the preview sits above the notice and pushes it below the panel's fold,
// then a commit that fails with a typed ShipError. One case stubs useShip to
// change a shown failure's output in place.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ShipPanel } from "#components/ship/ShipPanel";
import { useShip } from "#hooks/useShip";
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

// The real hook throughout; one case stubs it to change the output in place.
vi.mock(import("#hooks/useShip"), { spy: true });

vi.mock(import("sonner"), { spy: true });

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

/** Forty lines of a hook's report: more than Git Output's 15rem shows. */
const LONG_OUTPUT = Array.from(
  { length: 40 },
  (_, i) => `src/lib/ship-flow.ts:${i + 1}:7\tnoUnusedVariables`,
).join("\n");

/** One 2000-character line: it wraps past 15rem at 420 px and fits at 1200 px. */
const WIDE_OUTPUT = "x".repeat(2000);

let root: Root | undefined;
let host: HTMLElement | undefined;
let outside: HTMLButtonElement | undefined;

/**
 * The panel in a 420 x 520 box below a button outside it, the way the Ship
 * tab sits in the workspace; `lineHeight`, when given, is the box's.
 */
function mount(lineHeight?: string): void {
  outside = document.createElement("button");
  outside.type = "button";
  outside.textContent = "Outside";
  document.body.append(outside);
  host = document.createElement("div");
  host.style.width = "420px";
  host.style.height = "520px";
  if (lineHeight !== undefined) host.style.lineHeight = lineHeight;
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

/** Renders the panel again, so a stubbed useShip's new return value reaches the mounted notice. */
function rerender(): void {
  const mounted = root;
  if (mounted === undefined) throw new Error("the panel is not mounted");
  flushSync(() => {
    mounted.render(<ShipPanel workerId={WORKER} />);
  });
}

/** The mounted Git Output block's `tabindex` attribute (`null` when it is not a tab stop). */
function gitOutputTabIndex(): string | null {
  return page.getByRole("region", { name: "Git Output" }).element().getAttribute("tabindex");
}

/** Whether `notice` lies wholly inside the panel's box (half a pixel of rounding either way). */
function insidePanel(notice: HTMLElement): boolean {
  const box = notice.getBoundingClientRect();
  const frame = panel().getBoundingClientRect();
  return box.top >= frame.top - 0.5 && box.bottom <= frame.bottom + 0.5;
}

beforeEach(async () => {
  // Git Output's geometry is JetBrains Mono's: 2ch is 13.2 px at 11 px, or
  // 14 px in Chromium on Linux, which sets each 6.6 px advance on a whole 7 px.
  await document.fonts.load('11px "JetBrains Mono Variable"', "Probe");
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

describe("ShipPanel Git Output (real browser)", () => {
  // S2a: the block is a tab stop only while it scrolls.
  it("skips a short Git Output on Tab: the first Tab from the notice reaches Refresh Preflight", async () => {
    const notice = await failCommit(hookFailed("pre-commit: lint failed"));
    await expect.element(notice).toHaveFocus();
    await settle();

    await userEvent.keyboard("{Tab}");

    await expect
      .element(page.getByRole("button", { name: "Refresh Preflight", exact: true }))
      .toHaveFocus();
  });

  it("stops on an overflowing Git Output, and drops the stop once the output fits", async () => {
    const actual = await vi.importActual<typeof import("#hooks/useShip")>("#hooks/useShip");
    let shown = hookFailed(LONG_OUTPUT);
    using _ = vi.mocked(useShip).mockImplementation((workerId) => ({
      ...actual.useShip(workerId),
      state: "failed",
      preflight: null,
      error: shown,
    }));
    mount();
    const notice = page.getByRole("alert");
    const region = page.getByRole("region", { name: "Git Output" });
    await expect.element(notice).toHaveFocus();
    await expect.poll(gitOutputTabIndex).toBe("0");

    await userEvent.keyboard("{Tab}");

    await expect.element(region).toHaveFocus();

    // The output shrinks in place: the same block, now short.
    shown = hookFailed("pre-commit: lint failed");
    rerender();
    await expect.poll(gitOutputTabIndex).toBeNull();

    // One long line wraps past 15rem in the 420 px panel, and fits at 1200 px.
    shown = hookFailed(WIDE_OUTPUT);
    rerender();
    await expect.poll(gitOutputTabIndex).toBe("0");
    if (host !== undefined) host.style.width = "1200px";
    await expect.poll(gitOutputTabIndex).toBeNull();
  });

  // The block itself does not resize when text that already reaches its cap
  // grows past it (Chromium's headless scrollbar takes no width), so only the
  // observer on the `<pre>` sees the change. A 16.3 px line height on the host
  // makes fourteen lines end just past the cap without overflowing it.
  it("stops on Git Output when new text overflows a block already at its 15rem cap", async () => {
    const actual = await vi.importActual<typeof import("#hooks/useShip")>("#hooks/useShip");
    const lines = (count: number): ShipError =>
      hookFailed(Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n"));
    let shown = lines(14);
    using _ = vi.mocked(useShip).mockImplementation((workerId) => ({
      ...actual.useShip(workerId),
      state: "failed",
      preflight: null,
      error: shown,
    }));
    mount("16.3px");
    const region = page.getByRole("region", { name: "Git Output" }).element();
    await settle();
    expect(region.getBoundingClientRect().height).toBe(240);
    expect(region.scrollHeight).toBe(region.clientHeight);
    expect(gitOutputTabIndex()).toBeNull();

    shown = lines(15);
    rerender();

    await expect.poll(gitOutputTabIndex).toBe("0");
    expect(region.getBoundingClientRect().height).toBe(240);
  });

  // S2b: the name swaps with the visible label; the hidden one is not part of it.
  it("copies the output byte for byte and is named Copied after the click", async () => {
    const rlo = String.fromCodePoint(0x202e);
    const output = `C:\\Users\\dev\\acme\tline 1\r\n${rlo}txt.exe -> done`;
    await failCommit(hookFailed(output));
    // Stubbed: the headless engines on a developer's machine reach the shared
    // OS clipboard, which a test must neither overwrite nor read back.
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const copy = page.getByRole("button", { name: "Copy Git Output", exact: true });
    await expect.element(copy).toBeVisible();

    await userEvent.click(copy);

    await expect.element(page.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
    expect(page.getByRole("button", { name: "Copy Git Output", exact: true }).query()).toBeNull();
    expect(write).toHaveBeenCalledExactlyOnceWith(output);
  });

  // A live region speaks when a node is added to it: a second copy inside the
  // 2 s window adds a new one, so it is announced again.
  it("announces a second copy inside the 2 s window again", async () => {
    const notice = await failCommit(hookFailed("pre-commit: lint failed"));
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const status = notice.nextElementSibling;
    if (!(status instanceof HTMLElement)) throw new Error("no status region after the notice");
    expect(status).toHaveAttribute("role", "status");

    await userEvent.click(page.getByRole("button", { name: "Copy Git Output", exact: true }));
    await expect.element(status).toHaveTextContent("Git Output Copied.");
    const added: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) added.push(...record.addedNodes);
    });
    observer.observe(status, { childList: true, subtree: true });
    await userEvent.click(page.getByRole("button", { name: "Copied", exact: true }));

    await expect.poll(() => added.length).toBeGreaterThan(0);
    observer.disconnect();
    expect(status.textContent).toBe("Git Output Copied.");
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("raises an error toast when the clipboard refuses the write", async () => {
    await failCommit(hookFailed("pre-commit: lint failed"));
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(
      new DOMException("Write permission denied.", "NotAllowedError"),
    );

    await userEvent.click(page.getByRole("button", { name: "Copy Git Output", exact: true }));

    await expect
      .poll(() => vi.mocked(toast.error).mock.calls)
      .toEqual([["Could Not Copy The Git Output — Select It In The Notice And Copy It."]]);
    await expect
      .element(page.getByRole("button", { name: "Copy Git Output", exact: true }))
      .toBeVisible();
  });

  // S2c: a long line wraps; its continuations step in 2ch, measured from the
  // drawn line boxes, because the drawn step is what the direction specifies
  // (the computed text-indent string is never compared), and the block never
  // scrolls sideways. The step is held to the engine's own 2ch in the
  // output's style, read from a probe box: 13.2 px at 11 px where advances
  // are fractional (Windows, WebKit), 14 px in Chromium on Linux, whose
  // JetBrains Mono advance there is a whole 7 px, so 2ch is still two
  // columns of the text it indents.
  it("wraps a 226-character line with a 2ch hanging indent and no sideways scroll", async () => {
    const line =
      "remote: error: GH006: Protected branch update failed for refs/heads/swarm/agent-7f3c2a91 — required status check ci / CI OK is expected; see https://github.com/acme/orchestrator/settings/branch_protection_rules/41 for details.";
    expect(line).toHaveLength(226);
    const notice = await failCommit(hookFailed(line));
    const region = page.getByRole("region", { name: "Git Output" }).element();
    const pre = notice.querySelector("pre");
    if (pre === null) throw new Error("no Git Output text");
    await settle();

    expect(region.scrollWidth).toBe(region.clientWidth);
    // Each line box's left edge: an engine may add a zero-width rect at a
    // wrap, so those are skipped, the rest are grouped by line and each line
    // takes its leftmost.
    const range = document.createRange();
    range.selectNodeContents(pre);
    const starts = new Map<number, number>();
    for (const rect of range.getClientRects()) {
      if (rect.width === 0) continue;
      const top = Math.round(rect.top);
      starts.set(top, Math.min(starts.get(top) ?? rect.left, rect.left));
    }
    const lefts = [...starts.entries()].sort(([a], [b]) => a - b).map(([, left]) => left);
    expect(lefts.length).toBeGreaterThan(1);
    const left = pre.getBoundingClientRect().left;
    expect(Math.abs((lefts[0] ?? Number.NaN) - left)).toBeLessThanOrEqual(0.5);
    const probe = document.createElement("span");
    probe.className = pre.className;
    probe.style.display = "block";
    probe.style.width = "2ch";
    pre.after(probe);
    const twoCh = probe.getBoundingClientRect().width;
    probe.remove();
    expect(twoCh).toBeGreaterThan(0);
    for (const continuation of lefts.slice(1)) {
      expect(Math.abs(continuation - left - twoCh)).toBeLessThanOrEqual(0.5);
    }
  });
});
