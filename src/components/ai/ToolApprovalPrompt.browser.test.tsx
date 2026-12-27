// The tool approval prompt inside the real AIChat in Chromium and WebKit
// (vitest.config.ts, project `browser`), with the app's stylesheets from
// `#test/browser-styles`, in a 480 px column at the pane heights the
// direction measured. jsdom has no layout, so the geometry lives here: the
// form, the heading, the reason line and the buttons never shrink; only the
// arguments scroll; a control reached with Tab is scrolled into view. So does
// the scroll hold on Allow: a real IntersectionObserver against the
// viewport, released when the argument scroller's end comes on screen
// through every clip (scroller, band, pane, viewport).

import "#test/browser-styles";
import { getDefaultStore } from "jotai";
import { Activity } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type TestContext, vi } from "vitest";
import { page, server, userEvent } from "vitest/browser";
import { AIChat } from "#components/ai/AIChat";
import { CommandPalette } from "#components/command/CommandPalette";
import { hasCapability } from "#lib/tauri";
import { getPendingToolApprovals } from "#lib/tool-approvals";
import { executeTool, resetToolApprovals, resolveToolApproval } from "#lib/tools";
import { commandPaletteOpenAtom, currentPageAtom } from "#store/ui";
import { withFingers } from "#test/finger.browser";

vi.mock(import("#lib/tauri"), { spy: true });

const W = "11111111-2222-4333-8444-555555555555";
const PROV = { originWorker: W, causeSeq: 1 } as const;
const SCROLL_REASON = "Allow Is Off Until You Have Scrolled To The End Of The Arguments.";

/** A 23-line heredoc, the long command the direction drew; its line breaks show spelled. */
const HEREDOC = [
  "cd crates/swarm-core && cat > /tmp/ship-check.sh <<'EOF'",
  "#!/usr/bin/env bash",
  "set -euo pipefail",
  'printf "%s\\n" "checking ship flow on $(git rev-parse --abbrev-ref HEAD)"',
  "root=$(git rev-parse --show-toplevel)",
  'cd "$root"',
  "git fetch --quiet origin main",
  "ahead=$(git rev-list --count origin/main..HEAD)",
  "behind=$(git rev-list --count HEAD..origin/main)",
  'echo "ahead $ahead, behind $behind"',
  'if [ "$behind" -gt 0 ]; then',
  '  echo "rebase first" >&2',
  "  exit 1",
  "fi",
  "cargo fmt --all --check",
  "cargo clippy --workspace --all-targets --locked -- -D warnings",
  "cargo test -p swarm-core --locked --all-targets",
  "git status --short | tee /tmp/ship-status.txt",
  "test ! -s /tmp/ship-status.txt || { echo dirty >&2; exit 1; }",
  'git push --dry-run origin "HEAD:refs/heads/$(git branch --show-current)"',
  'echo "ship check passed"',
  "EOF",
  "bash /tmp/ship-check.sh",
].join("\n");

/** A write_file whose content passes the 500-character cut, so Show All holds Allow too. */
const WRITE_CONTENT = [
  'import { invoke } from "#lib/tauri";',
  'import { ShipErrorSchema, type ShipError } from "#store/types";',
  "",
  "/** Stages, commits and pushes one worker's branch; every step reports its own failure. */",
  "export async function shipFlow(workerId: string, message: string): Promise<ShipError | null> {",
  '  const preflight = await invoke("git_preflight", { workerId });',
  '  if (!preflight.canShip) return { kind: "blocked", blockers: preflight.blockers };',
  '  const commit = await invoke("git_stage_commit", { workerId, message });',
  "  if (!commit.ok) return ShipErrorSchema.parse(commit.error);",
  '  const push = await invoke("git_push", { workerId });',
  "  if (!push.ok) return ShipErrorSchema.parse(push.error);",
  '  const compare = await invoke("git_compare_url", { workerId });',
  "  return compare.ok ? null : ShipErrorSchema.parse(compare.error);",
  "}",
].join("\n");

let root: Root | undefined;
let host: HTMLElement | undefined;

/** Renders the real AIChat in a fixed 480 px column `height` pixels tall, its top-left corner at `left`, `top` in the viewport. */
function mount(height: number, top = 0, left = 0): HTMLElement {
  host = document.createElement("div");
  host.style.cssText = `position: fixed; inset-block-start: ${top}px; inset-inline-start: ${left}px; inline-size: 480px; block-size: ${height}px`;
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(<AIChat workerId={W} />));
  return host;
}

function resize(height: number): void {
  host?.style.setProperty("block-size", `${height}px`);
}

const band = page.getByRole("group", { name: "Tool Approval" });
const allowOnce = page.getByRole("button", { name: "Allow Once" });
const allowSession = page.getByRole("button", { name: "Allow For Session" });
const deny = page.getByRole("button", { name: "Deny" });

function argsOf(tool: string) {
  return page.getByRole("group", { name: `${tool} Arguments` });
}

/** Waits for the prompt, the fonts and the shown call's 500 ms arming, then returns its pieces' elements. */
async function prompt(tool: string) {
  await expect.element(band).toBeInTheDocument();
  await document.fonts.ready;
  await expect.element(deny, { timeout: 2000 }).toBeEnabled();
  const bandEl = band.element();
  // The last button of the actions row, so the lowest when the row wraps.
  const last = deny.element().parentElement?.lastElementChild;
  const form = host?.querySelector("form");
  if (!(bandEl instanceof HTMLElement) || last == null || form == null || host === undefined) {
    throw new Error("The prompt rendered without its band, actions row or form");
  }
  const args = argsOf(tool).element();
  if (!(args instanceof HTMLElement)) throw new Error("The argument scroller is not an element");
  return { band: bandEl, last, form, args, pane: host };
}

/** Whether `inner`'s border box lies inside `outer`'s (half a pixel of rounding allowed). */
function inside(inner: Element, outer: Element): boolean {
  const a = inner.getBoundingClientRect();
  const b = outer.getBoundingClientRect();
  return a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5;
}

function overflows(el: HTMLElement): boolean {
  return el.scrollHeight > el.clientHeight;
}

/** When the last pointer press reached the page. */
let pressedAt = Number.NaN;
window.addEventListener("pointerdown", () => (pressedAt = performance.now()), true);

/**
 * Skips a case whose press landed after the arming that restarted at
 * `restartedAt` had ended: on a busy machine the driver can take over 500 ms to
 * send it (534 to 663 ms measured), so it met a rightly armed call and shows
 * nothing about an unarmed one.
 */
function skipLatePress(context: TestContext, restartedAt: number): void {
  context.skip(pressedAt - restartedAt >= 500, "The driver's press landed after the call armed");
}

beforeEach(() => {
  pressedAt = Number.NaN;
  // The desktop build: the webview chat is only offered there.
  vi.mocked(hasCapability).mockReturnValue(true);
});

afterEach(() => {
  resetToolApprovals();
  root?.unmount();
  host?.remove();
  root = undefined;
  host = undefined;
  vi.resetAllMocks();
});

describe("ToolApprovalPrompt in AIChat (real browser)", () => {
  for (const height of [240, 330, 560]) {
    it(`keeps the actions row and the form whole at ${height} px for a blocked write_file and the heredoc`, async () => {
      mount(height);

      void executeTool(
        "write_file",
        { path: "/home/u/.swarm/flow.ts", content: WRITE_CONTENT },
        PROV,
      );
      const write = await prompt("write_file");
      expect(write.last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        write.band.getBoundingClientRect().bottom - 10 + 0.5,
      );
      expect(inside(write.form, write.pane)).toBe(true);
      await expect.element(allowOnce).toBeDisabled();

      await userEvent.click(deny);
      void executeTool("run_command", { workerId: W, command: HEREDOC }, PROV);
      const heredoc = await prompt("run_command");
      expect(heredoc.last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        heredoc.band.getBoundingClientRect().bottom - 10 + 0.5,
      );
      expect(inside(heredoc.form, heredoc.pane)).toBe(true);
    });

    it(`sizes a one-row call's scroller to its content at ${height} px and holds nothing`, async () => {
      mount(height);

      void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
      const { args } = await prompt("read_file");

      expect(args.scrollHeight).toBe(args.clientHeight);
      await expect.element(allowOnce).toBeEnabled();
      await expect.element(allowSession).toBeEnabled();
      await expect.element(page.getByText(SCROLL_REASON)).not.toBeInTheDocument();
    });
  }

  it("never shows the scroll sentence or changes the band's height while a call that fits mounts", async () => {
    const pane = mount(330);
    let sentenceSeen = false;
    const watcher = new MutationObserver(() => {
      if (pane.textContent.includes(SCROLL_REASON)) sentenceSeen = true;
    });
    watcher.observe(pane, { childList: true, subtree: true, characterData: true });
    const heights: number[] = [];
    let sampling = true;
    const sample = (): void => {
      const bandEl = pane.querySelector("fieldset");
      if (bandEl !== null) heights.push(bandEl.getBoundingClientRect().height);
      if (pane.textContent.includes(SCROLL_REASON)) sentenceSeen = true;
      if (sampling) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);

    void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
    await prompt("read_file");
    await expect.element(allowOnce).toBeEnabled();
    await new Promise((resolve) => setTimeout(resolve, 200));
    sampling = false;
    watcher.disconnect();

    expect(sentenceSeen).toBe(false);
    expect(heights.length).toBeGreaterThan(1);
    expect(new Set(heights).size).toBe(1);
  });

  it("never shows the scroll sentence when Show All grows the arguments to a size that still fits", async () => {
    const pane = mount(560);
    void executeTool(
      "write_file",
      { path: "/home/u/.swarm/x.txt", content: "x".repeat(560) },
      PROV,
    );
    const { args } = await prompt("write_file");
    let sentenceSeen = false;
    const visibleSentence = (): boolean =>
      [...pane.querySelectorAll("p")].some(
        (p) => p.textContent === SCROLL_REASON && p.getAttribute("aria-hidden") !== "true",
      );
    const watcher = new MutationObserver(() => {
      if (visibleSentence()) sentenceSeen = true;
    });
    watcher.observe(pane, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });
    let sampling = true;
    const sample = (): void => {
      if (visibleSentence()) sentenceSeen = true;
      if (sampling) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);

    await userEvent.click(page.getByRole("button", { name: "Show All" }));
    await expect.element(allowOnce).toBeEnabled();
    await new Promise((resolve) => setTimeout(resolve, 200));
    sampling = false;
    watcher.disconnect();

    expect(sentenceSeen).toBe(false);
    expect(overflows(args)).toBe(false);
  });

  it("ends the scroller in a one-pixel row over the list's last pixel row, with a 1 px sentinel at each end", async () => {
    mount(330);

    void executeTool("run_command", { workerId: W, command: HEREDOC }, PROV);
    const { args } = await prompt("run_command");

    const sentinel = args.lastElementChild;
    const list = args.querySelector("dl");
    if (sentinel === null || list === null) throw new Error("The scroller has no list or sentinel");
    expect(sentinel.getBoundingClientRect().height).toBe(1);
    // It overlaps the list's last row instead of adding to the scroll range.
    expect(sentinel.getBoundingClientRect().bottom).toBeCloseTo(
      list.getBoundingClientRect().bottom,
      1,
    );
    const [start, end] = [sentinel.firstElementChild, sentinel.lastElementChild];
    if (start === null || end === null || start === end)
      throw new Error("The row has no two corners");
    for (const corner of [start, end]) {
      expect(corner.getBoundingClientRect().width).toBe(1);
      expect(corner.getBoundingClientRect().height).toBe(1);
    }
    expect(start.getBoundingClientRect().left).toBeCloseTo(list.getBoundingClientRect().left, 1);
    expect(end.getBoundingClientRect().right).toBeCloseTo(list.getBoundingClientRect().right, 1);
  });

  it("holds a one-row call in a 90 px pane until the row's end is inside the band", async () => {
    mount(90);

    void executeTool("read_file", { path: "/home/u/.ssh/id_ed25519" }, PROV);
    const { band: bandEl, args } = await prompt("read_file");
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(inside(args, bandEl)).toBe(false);
    await expect.element(allowOnce).toBeDisabled();
    await expect.element(allowOnce).toHaveAccessibleDescription(SCROLL_REASON);

    // Scroll the band until the arguments' last pixel row is inside it.
    bandEl.scrollTop +=
      args.getBoundingClientRect().bottom - bandEl.getBoundingClientRect().bottom + 1;

    await expect.element(allowOnce).toBeEnabled();
  });

  it("keeps Allow Once off in a 60 px pane after End brings the heredoc's scroller to its end under the band's edge, and Deny answers", async () => {
    mount(60);

    void executeTool("run_command", { workerId: W, command: HEREDOC }, PROV);
    const { band: bandEl, args } = await prompt("run_command");
    args.focus();
    await userEvent.keyboard("{End}");
    await expect
      .poll(() => args.scrollTop + args.clientHeight)
      .toBeGreaterThanOrEqual(args.scrollHeight - 1);
    await new Promise((resolve) => setTimeout(resolve, 500));

    // The scroller is at its own end, but the band cannot show its last row: the hold fails closed.
    const sentinel = args.lastElementChild;
    if (sentinel === null) throw new Error("The scroller has no sentinel");
    expect(sentinel.getBoundingClientRect().bottom).toBeGreaterThan(
      bandEl.getBoundingClientRect().bottom,
    );
    await expect.element(allowOnce).toBeDisabled();
    await expect.element(allowOnce).toHaveAccessibleDescription(SCROLL_REASON);
    await expect.element(deny).toBeEnabled();

    await userEvent.click(deny);

    expect(getPendingToolApprovals()).toHaveLength(0);
  });

  it("never enables Allow Once with the arguments' end below the window when the window cuts the pane", async () => {
    // The window cuts the pane's last 130 px: the reason line, mounting, lifts
    // the arguments into view; a release must not drop them out again.
    mount(330, window.innerHeight - 200);
    void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
    const { args } = await prompt("read_file");
    await new Promise((resolve) => setTimeout(resolve, 300));

    const sentinel = args.lastElementChild;
    if (sentinel === null) throw new Error("The scroller has no sentinel");
    const allowed = !allowOnce.element().matches(":disabled");
    const endOnScreen = sentinel.getBoundingClientRect().bottom <= window.innerHeight;
    expect({ allowed, endOnScreen }).not.toEqual({ allowed: true, endOnScreen: false });
  });

  it("holds a call whose arguments' last row the window cuts on the right", async () => {
    // Only the pane's left 60 px are inside the viewport: every line is cut after about 44 px.
    mount(330, 0, window.innerWidth - 60);

    void executeTool(
      "read_file",
      { path: "/home/u/.swarm/worktrees/builder/src/lib/display-escape.ts" },
      PROV,
    );
    await prompt("read_file");
    await new Promise((resolve) => setTimeout(resolve, 300));

    await expect.element(allowOnce).toBeDisabled();
    await expect.element(allowOnce).toHaveAccessibleDescription(SCROLL_REASON);
  });

  it("holds a call whose arguments' end the window cuts away, with the scroll sentence", async () => {
    mount(330, window.innerHeight - 60);

    void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
    await prompt("read_file");
    await new Promise((resolve) => setTimeout(resolve, 300));

    await expect.element(allowOnce).toBeDisabled();
    await expect.element(allowOnce).toHaveAccessibleDescription(SCROLL_REASON);
  });

  it("holds the heredoc at 330 px until End in the focused scroller reaches its end; Deny is live throughout", async () => {
    mount(330);

    void executeTool("run_command", { workerId: W, command: HEREDOC }, PROV);
    const { args } = await prompt("run_command");
    expect(overflows(args)).toBe(true);
    await expect.element(allowOnce).toBeDisabled();
    await expect.element(allowSession).toBeDisabled();
    await expect.element(allowOnce).toHaveAccessibleDescription(SCROLL_REASON);
    await expect.element(deny).toBeEnabled();

    args.focus();
    await userEvent.keyboard("{End}");

    await expect
      .poll(() => args.scrollTop + args.clientHeight)
      .toBeGreaterThanOrEqual(args.scrollHeight - 1);
    await expect.element(allowOnce).toBeEnabled();
    await expect.element(allowSession).toBeEnabled();
    await expect.element(page.getByText(SCROLL_REASON)).not.toBeVisible();
    await expect.element(deny).toBeEnabled();

    // Back at the top, the release stands.
    await userEvent.keyboard("{Home}");
    await expect.poll(() => args.scrollTop).toBe(0);
    await expect.element(allowOnce).toBeEnabled();
  });

  it("keeps the hold while scrolling stops short of the end", async () => {
    mount(330);

    void executeTool("run_command", { workerId: W, command: HEREDOC }, PROV);
    const { args } = await prompt("run_command");
    args.scrollTop = args.scrollHeight - args.clientHeight - 30;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await new Promise((resolve) => setTimeout(resolve, 100));

    await expect.element(allowOnce).toBeDisabled();
    await expect.element(allowOnce).toHaveAccessibleDescription(SCROLL_REASON);
  });

  it("releases the hold when a taller pane lets the heredoc fit", async () => {
    mount(240);

    void executeTool("run_command", { workerId: W, command: HEREDOC }, PROV);
    const { args } = await prompt("run_command");
    expect(overflows(args)).toBe(true);
    await expect.element(allowOnce).toBeDisabled();

    // Still inside the 800 px viewport, so the whole block is on screen.
    resize(760);

    await expect.poll(() => overflows(args)).toBe(false);
    await expect.element(allowOnce).toBeEnabled();
  });

  it("re-arms the hold when Show All grows the arguments, until the new end is reached", async () => {
    mount(330);

    void executeTool(
      "write_file",
      { path: "/home/u/.swarm/flow.ts", content: WRITE_CONTENT },
      PROV,
    );
    const { args } = await prompt("write_file");
    args.focus();
    await userEvent.keyboard("{End}");
    await expect
      .poll(() => args.scrollTop + args.clientHeight)
      .toBeGreaterThanOrEqual(args.scrollHeight - 1);
    // The end has been seen; Show All still holds Allow with its own sentence.
    await expect.element(allowOnce).toHaveAccessibleDescription(/Show All/);

    await userEvent.click(page.getByRole("button", { name: "Show All" }));

    expect(overflows(args)).toBe(true);
    await expect.element(allowOnce).toBeDisabled();
    await expect.element(allowOnce).toHaveAccessibleDescription(SCROLL_REASON);

    args.focus();
    await userEvent.keyboard("{End}");
    await expect.element(allowOnce).toBeEnabled();
  });

  it("keeps Allow Once off at 330 px when Show All and Show Less run before the expanded end was on screen", async () => {
    mount(330);

    void executeTool(
      "write_file",
      { path: "/home/u/.swarm/flow.ts", content: WRITE_CONTENT },
      PROV,
    );
    const { args } = await prompt("write_file");
    args.focus();
    // Set, not pressed: a slow Chromium still scrolls for an End key after Show All has grown the list, to its new end.
    args.scrollTop = args.scrollHeight;
    await userEvent.keyboard("{Tab}");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("button", { name: "Show Less" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("button", { name: "Show All" })).toBeInTheDocument();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await new Promise((resolve) => setTimeout(resolve, 100));

    await expect.element(allowOnce).toBeDisabled();
    await expect.element(allowOnce).toHaveAccessibleDescription(/Show All .*\(Content\)/);
  });

  // No 0 ms case: both presses land before the next call's first observation, so the scroll hold
  // alone stops the second, and the case passes with the row always armed.
  for (const delay of [30, 120]) {
    it(`answers exactly one of two waiting calls from a real double click on Allow Once (${delay} ms presses)`, async () => {
      mount(330);

      void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
      void executeTool("read_file", { path: "/home/u/secret-b.txt" }, PROV);
      await prompt("read_file");
      await expect.element(allowOnce).toBeEnabled();

      await userEvent.dblClick(allowOnce, { delay });
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(getPendingToolApprovals()).toHaveLength(1);
      await expect.element(band).toMatchTextContent("/home/u/secret-b.txt");
    });
  }

  it("hands focus to the next call's arguments after a real click on Deny from the focused arguments", async () => {
    mount(330);

    void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
    void executeTool("read_file", { path: "/home/u/b.txt" }, PROV);
    const { args } = await prompt("read_file");
    args.focus();

    await userEvent.click(deny);

    await expect.element(band).toMatchTextContent("/home/u/b.txt");
    expect(getPendingToolApprovals()).toHaveLength(1);
    await expect.element(argsOf("read_file")).toHaveFocus();
  });

  it("hands focus to the message box after a real click on Deny answers the last call", async () => {
    mount(330);

    void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
    const { args } = await prompt("read_file");
    args.focus();

    await userEvent.click(deny);

    expect(getPendingToolApprovals()).toHaveLength(0);
    await expect.element(page.getByRole("textbox")).toHaveFocus();
  });

  it("arms a call 500 ms after the first frame that paints it, even when a long task delays that frame", async () => {
    const pane = mount(330);
    let firstFrame = Number.NaN;
    let armedAt = Number.NaN;
    const watcher = new MutationObserver(() => {
      const denyEl = pane.querySelector<HTMLButtonElement>("fieldset button:last-of-type");
      if (denyEl === null) return;
      if (Number.isNaN(firstFrame)) {
        firstFrame = 0;
        // A long task between the commit and the paint, as a heavy transcript render would be.
        const until = performance.now() + 400;
        while (performance.now() < until) {
          // Busy: no frame can start.
        }
        // The callback's own clock: Chromium's frame timestamp can predate the long task.
        requestAnimationFrame(() => {
          firstFrame = performance.now();
        });
      }
      if (Number.isNaN(armedAt) && !denyEl.disabled) armedAt = performance.now();
    });
    watcher.observe(pane, { childList: true, subtree: true, attributes: true });

    void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
    await prompt("read_file");
    watcher.disconnect();

    expect(firstFrame).toBeGreaterThan(0);
    expect(armedAt - firstFrame).toBeGreaterThanOrEqual(500);
  });

  it("answers nothing from a slow press that began before the call was armed and ends after", async () => {
    mount(330);

    void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
    await expect.element(allowOnce).toBeInTheDocument();
    await expect.element(allowOnce).toBeDisabled();
    // Down at once, up 700 ms later: the click lands after the call has armed.
    await userEvent.click(allowOnce, { force: true, delay: 700 });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(getPendingToolApprovals()).toHaveLength(1);
    // A press that begins once the call is armed answers it.
    await expect.element(allowOnce).toBeEnabled();
    await userEvent.click(allowOnce);
    expect(getPendingToolApprovals()).toHaveLength(0);
  });

  it("answers nothing from a click in the commit that shows a hidden page again", async () => {
    mount(330);
    const mounted = root;
    if (mounted === undefined) throw new Error("No root");
    const render = (mode: "visible" | "hidden") =>
      flushSync(() =>
        mounted.render(
          <Activity mode={mode}>
            <AIChat workerId={W} />
          </Activity>,
        ),
      );
    render("visible");
    void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
    await prompt("read_file");
    await expect.element(allowOnce).toBeEnabled();

    render("hidden");
    await new Promise((resolve) => setTimeout(resolve, 100));
    render("visible");
    const button = allowOnce.element();
    const enabledOnShow = !button.matches(":disabled");
    if (button instanceof HTMLButtonElement) button.click();

    expect(enabledOnShow).toBe(false);
    expect(getPendingToolApprovals()).toHaveLength(1);
    await expect.element(allowOnce, { timeout: 2000 }).toBeEnabled();
  });

  for (const [label, comeBack] of [
    ["a window focus event", () => window.dispatchEvent(new FocusEvent("focus"))],
    ["a visibilitychange to visible", () => document.dispatchEvent(new Event("visibilitychange"))],
  ] as const) {
    it(`disarms an armed call on ${label}, answers nothing meanwhile, and arms it again no sooner than 500 ms after`, async (context) => {
      mount(330);
      void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
      await prompt("read_file");
      await expect.element(allowOnce).toBeEnabled();
      expect(document.visibilityState).toBe("visible");

      const restarted = performance.now();
      comeBack();
      await expect.element(deny).toBeDisabled();
      await expect.element(allowOnce).toBeDisabled();
      await expect.element(allowSession).toBeDisabled();
      await userEvent.click(deny, { force: true });
      skipLatePress(context, restarted);
      expect(getPendingToolApprovals()).toHaveLength(1);

      await expect.element(deny, { timeout: 2000 }).toBeEnabled();
      expect(performance.now() - restarted).toBeGreaterThanOrEqual(500);
      await expect.element(allowOnce).toBeEnabled();
      await userEvent.click(allowOnce);
      expect(getPendingToolApprovals()).toHaveLength(0);
    });
  }

  it("drops focus from Deny to the page when the window's return disarms it, so Enter answers nothing and Tab continues from Deny's place", async () => {
    mount(330);
    void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
    await prompt("read_file");
    await expect.element(deny).toBeEnabled();
    deny.element().focus();
    expect(document.activeElement).toBe(deny.element());

    window.dispatchEvent(new FocusEvent("focus"));
    await expect.element(deny).toBeDisabled();
    await expect.poll(() => document.activeElement).toBe(document.body);
    await expect.element(deny, { timeout: 2000 }).toBeEnabled();
    expect(document.activeElement).toBe(document.body);
    await userEvent.keyboard("{Enter}");
    expect(getPendingToolApprovals()).toHaveLength(1);

    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(page.getByRole("textbox").element());
  });

  for (const [label, dismissThenPress] of [
    [
      "a double click on the backdrop over Allow Once",
      () => userEvent.dblClick(allowOnce, { force: true }),
    ],
    [
      "Escape and then a click on Allow Once",
      async () => {
        await userEvent.keyboard("{Escape}");
        await userEvent.click(allowOnce, { force: true });
      },
    ],
  ] as const) {
    it(`answers nothing from ${label} when the call armed under a modal dialog`, async (context) => {
      mount(330);
      // A modal dialog in the viewport's corner, away from the band: its backdrop covers the prompt.
      const dialog = document.createElement("dialog");
      dialog.setAttribute("closedby", "any");
      dialog.style.cssText = "margin: 0; inset: auto 0 0 auto; inline-size: 40px; block-size: 40px";
      document.body.append(dialog);
      dialog.showModal();
      try {
        void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
        await prompt("read_file");
        await expect.element(allowOnce).toBeEnabled();
        let dismissedAt = Number.NaN;
        dialog.addEventListener("cancel", () => {
          dismissedAt = performance.now();
        });

        await dismissThenPress();
        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(dialog.open).toBe(false);
        skipLatePress(context, dismissedAt);
        expect(getPendingToolApprovals()).toHaveLength(1);
        await expect.element(allowOnce, { timeout: 2000 }).toBeEnabled();
        expect(performance.now() - dismissedAt).toBeGreaterThanOrEqual(500);
        await userEvent.click(allowOnce);
        expect(getPendingToolApprovals()).toHaveLength(0);
      } finally {
        dialog.remove();
      }
    });
  }

  for (const [label, close] of [
    ["Escape", () => userEvent.keyboard("{Escape}")],
    [
      "a click on a palette item",
      () => userEvent.click(page.getByRole("option", { name: "Go To Workers" })),
    ],
  ] as const) {
    it(`answers nothing from ${label} and then a click on Allow Once when the call is armed under the command palette`, async (context) => {
      const pane = mount(330);
      // A real press first: the frame starts without focus, and the palette's
      // focus() on its input would then fire a window focus event that restarts the arming.
      await userEvent.click(pane, { position: { x: 5, y: 5 } });
      // The call arms before the palette opens over it, not after arriving
      // under it: every frame that paints under the palette's full-window
      // backdrop-filter is slow in WebKit on Linux (Playwright's WebKit 27.2
      // in ubuntu:26.10, 16 ms without the filter): 50 to 66 ms at 4 CPUs,
      // 150 to 180 ms at 1 CPU and 600 to 800 ms at a 0.3 CPU quota. The
      // arming waits two such frames and its 500 ms, so under heavy load a
      // call that arrives under the palette can stay unarmed past a 2 s
      // poll: one of these two cases failed that way in each of 3 runs at a
      // 0.25 CPU quota, and PR 96's End-to-End job failed the same
      // assertion. The press meets the same state either way: an armed call
      // under the open palette.
      void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
      await prompt("read_file");
      await expect.element(allowOnce).toBeEnabled();
      // The real palette: a Radix dialog over the whole window, which fires neither cancel nor close.
      const paletteHost = document.createElement("div");
      document.body.append(paletteHost);
      const palette = createRoot(paletteHost);
      flushSync(() => palette.render(<CommandPalette />));
      const store = getDefaultStore();
      const shownPage = store.get(currentPageAtom);
      store.set(commandPaletteOpenAtom, true);
      // Read as the palette closes, which is when the arming restarts: close()
      // returns a driver round trip after Escape, and before a clicked item's
      // command, which runs in a later frame.
      let closedAt = Number.NaN;
      const unsubscribe = store.sub(commandPaletteOpenAtom, () => (closedAt = performance.now()));
      try {
        await expect
          .element(page.getByRole("dialog", { name: "SWARM Command Palette" }))
          .toBeVisible();
        // The open palette hides the page from the accessibility tree, so the button is found by its text.
        const allowUnder = () =>
          [...pane.querySelectorAll("button")].find(
            (button) => button.textContent === "Allow Once",
          );
        // Opening the palette restarts nothing: the call is still armed under it.
        expect(allowUnder()?.disabled).toBe(false);

        await close();
        await userEvent.click(allowOnce, { force: true });

        await expect.poll(() => store.get(commandPaletteOpenAtom)).toBe(false);
        skipLatePress(context, closedAt);
        expect(getPendingToolApprovals()).toHaveLength(1);
        await expect.element(allowOnce, { timeout: 2000 }).toBeEnabled();
        expect(performance.now() - closedAt).toBeGreaterThanOrEqual(500);
        await userEvent.click(allowOnce);
        expect(getPendingToolApprovals()).toHaveLength(0);
      } finally {
        unsubscribe();
        store.set(commandPaletteOpenAtom, false);
        store.set(currentPageAtom, shownPage);
        palette.unmount();
        paletteHost.remove();
      }
    });
  }

  it("scrolls Show All into its scroller when Tab reaches it", async () => {
    mount(240);

    void executeTool(
      "write_file",
      { path: "/home/u/.swarm/flow.ts", content: WRITE_CONTENT },
      PROV,
    );
    const { args } = await prompt("write_file");
    const showAll = page.getByRole("button", { name: "Show All" }).element();
    expect(inside(showAll, args)).toBe(false);

    args.focus();
    await userEvent.keyboard("{Tab}");

    expect(document.activeElement).toBe(showAll);
    await expect.poll(() => inside(showAll, args)).toBe(true);
  });

  it("scrolls Deny into the band when Tab reaches it in a 185 px pane", async () => {
    const pane = mount(185);
    // A real press first: the frame starts without focus, and the first
    // focus() in it fires a window focus event that restarts the arming.
    await userEvent.click(pane, { position: { x: 5, y: 5 } });

    void executeTool(
      "write_file",
      { path: "/home/u/.swarm/flow.ts", content: WRITE_CONTENT },
      PROV,
    );
    const { band: bandEl } = await prompt("write_file");
    expect(overflows(bandEl)).toBe(true);
    page.getByRole("button", { name: "Show All" }).element().focus();

    await userEvent.keyboard("{Tab}");

    const denyEl = deny.element();
    expect(document.activeElement).toBe(denyEl);
    await expect.poll(() => inside(denyEl, bandEl)).toBe(true);
    // The focus ring lies outside the button's box, so the band scrolls on to
    // keep the 10 px under the buttons in view below Deny, and the ring in it.
    const style = getComputedStyle(denyEl);
    const ring = Number.parseFloat(style.outlineOffset) + Number.parseFloat(style.outlineWidth);
    expect(ring).toBeLessThan(10);
    await expect
      .poll(() => bandEl.getBoundingClientRect().bottom - denyEl.getBoundingClientRect().bottom)
      .toBeGreaterThanOrEqual(9.5);
  });

  it.for([
    ["Allow Once", allowOnce],
    ["Allow For Session", allowSession],
    ["Deny", deny],
  ] as const)(
    "answers by a finger on %s the call it was put on, and not the one that took its place",
    async ([, button], context) => {
      if (server.browser !== "chromium") {
        context.skip("Only Chromium can be told to feel a finger");
      }
      await withFingers(async (down) => {
        // A tap in a window without the focus gives it that, and what is armed begins again.
        window.focus();
        const pane = mount(330);
        void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
        void executeTool("read_file", { path: "/home/u/b.txt" }, PROV);
        await prompt("read_file");
        await expect.element(button).toBeEnabled();
        const [first] = getPendingToolApprovals();
        const lift = await down(button.element());
        // It ends without this press: answered elsewhere, or its turn was stopped.
        if (first !== undefined) resolveToolApproval(first.id, "deny");
        await expect.element(button).toBeDisabled();
        await expect.element(button).toBeEnabled();
        const under = button.element();
        let hit: EventTarget | null = null;
        pane.addEventListener("click", ({ target }) => (hit = target), true);
        await lift();
        // The browser does click the button of the call that is there now.
        expect(hit).toBe(under);
        expect(getPendingToolApprovals()).toHaveLength(1);
        await (await down(button.element()))();
        expect(getPendingToolApprovals()).toHaveLength(0);
      });
    },
  );
});
