// The agent chat in real Chromium and WebKit (vitest.config.ts, project
// `browser`), with the app's stylesheets from `#test/browser-styles`: the
// sentence that says why Allow is held is read whole in a pane as narrow as a
// phone's. A row clips what leaves it (`content-visibility`), and jsdom has no
// layout, so a sentence that does not wrap passes every unit test and loses
// its end on screen.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { AgentChat } from "#components/ai/AgentChat";
import { listAgentSessions } from "#lib/tauri";
import { useAgentSessionStore } from "#store/agent-sessions";

vi.mock(import("#lib/tauri"), { spy: true });
// One try at once, where the page waits 7.75 s over five.
vi.mock(import("#lib/agent-attach"), async (importOriginal) => ({
  ...(await importOriginal()),
  RETRY_WAITS_MS: [0],
}));

const W = "11111111-2222-4333-8444-555555555555";
/** The longest of the reasons. */
const REASON =
  "The Session List Could Not Be Read, So This Request Cannot Be Allowed. Deny Still Works.";

let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
  root?.unmount();
  root = undefined;
  host?.remove();
  host = undefined;
  useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
});

/**
 * The chat, `width` by `height` pixels, of a session with one question whose
 * seq the list did not have.
 */
function mount(width: number, height = 600): void {
  useAgentSessionStore.getState().hydrate({
    asOfSeq: 9,
    turns: { limit: 3, running: 1, queued: 0 },
    sessions: [
      {
        workerId: W,
        provider: "claude_code",
        sessionKey: W,
        model: "opus",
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
        trustTier: "standard",
        startedAtMs: 1,
        turn: { turnId: "t1", startedAtMs: 2, cancelling: false },
        openPermissions: [
          {
            requestId: "r1",
            seq: null,
            turnId: "t1",
            tool: "Bash",
            input: { command: "make all" },
            inputTruncated: false,
            askedAtMs: 3,
          },
        ],
      },
    ],
  });
  host = document.createElement("div");
  host.style.cssText = `position: fixed; inset: 0 auto auto 0; inline-size: ${width}px; block-size: ${height}px`;
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(<AgentChat workerId={W} />));
}

describe("the reason why Allow is held", () => {
  it.each([320, 480, 640])("wraps inside its row in a pane %i px wide", async (width) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(listAgentSessions).mockRejectedValue(new Error("closed"));
    mount(width);
    const row = page.getByRole("group", { name: "Permission Request: Bash" });
    const reason = row.getByText(REASON, { exact: true });
    await expect.element(reason).toBeInTheDocument();
    await document.fonts.ready;

    // The text itself: a box can be narrower than the words in it.
    const text = document.createRange();
    text.selectNodeContents(reason.element());
    const edge = row.element().getBoundingClientRect();
    const words = text.getBoundingClientRect();
    expect(words.left).toBeGreaterThanOrEqual(edge.left);
    expect(words.right).toBeLessThanOrEqual(edge.right);
    const retry = row.getByRole("button", { name: "Retry" }).element().getBoundingClientRect();
    expect(retry.right).toBeLessThanOrEqual(edge.right);
    expect(row.element().scrollWidth).toBe(row.element().clientWidth);
  });

  it.each([
    [759, 44],
    [760, 28],
  ])("has a Retry a finger can hit in a window %i px wide", async (width, height) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(listAgentSessions).mockRejectedValue(new Error("closed"));
    await page.viewport(width, 800);
    mount(360);
    const retry = page.getByRole("button", { name: "Retry" });
    await expect.element(retry).toBeInTheDocument();
    expect(retry.element().getBoundingClientRect().height).toBe(height);
  });
});

describe("the transcript's height", () => {
  it.each([180.5, 191.7])("is whole pixels in a pane %f px tall", (height) => {
    vi.mocked(listAgentSessions).mockReturnValue(new Promise(() => {}));
    mount(480, height);
    const { height: scroller } = page.getByRole("log").element().getBoundingClientRect();
    expect(scroller).toBeGreaterThan(0);
    expect(scroller % 1).toBe(0);
  });
});
