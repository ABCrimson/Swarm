// The tool approval prompt inside the real AIChat in Chromium and WebKit
// (vitest.config.ts, project `browser`), with the app's stylesheets from
// `#test/browser-styles`, in a 480 px column at the pane heights the
// direction measured. jsdom has no layout, so the geometry lives here: the
// form, the heading, the reason line and the buttons never shrink; only the
// arguments scroll; a control reached with Tab is scrolled into view.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { AIChat } from "#components/ai/AIChat";
import { hasCapability } from "#lib/tauri";
import { executeTool, resetToolApprovals } from "#lib/tools";

vi.mock(import("#lib/tauri"), { spy: true });

const W = "11111111-2222-4333-8444-555555555555";
const PROV = { originWorker: W, causeSeq: 1 } as const;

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

/** Renders the real AIChat in a fixed 480 px column `height` pixels tall. */
function mount(height: number): HTMLElement {
  host = document.createElement("div");
  host.style.cssText = `position: fixed; inset-block-start: 0; inset-inline-start: 0; inline-size: 480px; block-size: ${height}px`;
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(<AIChat workerId={W} />));
  return host;
}

const band = page.getByRole("group", { name: "Tool Approval" });
const allowOnce = page.getByRole("button", { name: "Allow Once" });
const allowSession = page.getByRole("button", { name: "Allow For Session" });
const deny = page.getByRole("button", { name: "Deny" });

function argsOf(tool: string) {
  return page.getByRole("group", { name: `${tool} Arguments` });
}

/** Waits for the prompt and the fonts, then returns its pieces' elements. */
async function prompt(tool: string) {
  await expect.element(band).toBeInTheDocument();
  await document.fonts.ready;
  const bandEl = band.element();
  const actions = deny.element().parentElement;
  const form = host?.querySelector("form");
  if (!(bandEl instanceof HTMLElement) || actions === null || form == null || host === undefined) {
    throw new Error("The prompt rendered without its band, actions row or form");
  }
  const args = argsOf(tool).element();
  if (!(args instanceof HTMLElement)) throw new Error("The argument scroller is not an element");
  return { band: bandEl, actions, form, args, pane: host };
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

beforeEach(() => {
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
      expect(write.actions.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        write.band.getBoundingClientRect().bottom - 10 + 0.5,
      );
      expect(inside(write.form, write.pane)).toBe(true);
      await expect.element(allowOnce).toBeDisabled();

      await userEvent.click(deny);
      void executeTool("run_command", { workerId: W, command: HEREDOC }, PROV);
      const heredoc = await prompt("run_command");
      expect(heredoc.actions.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        heredoc.band.getBoundingClientRect().bottom - 10 + 0.5,
      );
      expect(inside(heredoc.form, heredoc.pane)).toBe(true);
    });

    it(`sizes a one-row call's scroller to its content at ${height} px`, async () => {
      mount(height);

      void executeTool("read_file", { path: "/home/u/a.txt" }, PROV);
      const { args } = await prompt("read_file");

      expect(args.scrollHeight).toBe(args.clientHeight);
      await expect.element(allowOnce).toBeEnabled();
      await expect.element(allowSession).toBeEnabled();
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
    mount(185);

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
  });
});
