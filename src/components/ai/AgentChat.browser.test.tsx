// The agent chat in real Chromium and WebKit (vitest.config.ts, project
// `browser`), with the app's stylesheets from `#test/browser-styles`: the
// sentence that says why Allow is held is read whole in a pane as narrow as a
// phone's. A row clips what leaves it (`content-visibility`), and jsdom has no
// layout, so a sentence that does not wrap passes every unit test and loses
// its end on screen. Whether a press answers the question it was aimed at, and
// whether all of a tall question was on screen, only real layout and real
// presses can tell.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { AgentChat } from "#components/ai/AgentChat";
import { agentPermissionRespond, listAgentSessions } from "#lib/tauri";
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
 * seq the list did not have, or with none.
 */
function mount(width: number, height = 600, asks = true): void {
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
        openPermissions: asks
          ? [
              {
                requestId: "r1",
                seq: null,
                turnId: "t1",
                tool: "Bash",
                input: { command: "make all" },
                inputTruncated: false,
                askedAtMs: 3,
              },
            ]
          : [],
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

describe("an answer", () => {
  const { applyEvent } = useAgentSessionStore.getState();
  let seq = 0;
  /** The question `id`, for a command that names it. */
  const ask = (id: string, command = `make ${id}`): void => {
    seq += 1;
    const input = { command };
    const payload = { workerId: W, turnId: "t1", requestId: id, tool: "Bash", input };
    applyEvent({ type: "agent_permission_request", seq, payload });
  };
  const allowOf = (row: number): HTMLButtonElement => {
    const button = page.getByRole("button", { name: "Allow" }).elements()[row];
    if (!(button instanceof HTMLButtonElement)) throw new Error(`No Allow in row ${row}`);
    return button;
  };
  const answers = () =>
    vi.mocked(agentPermissionRespond).mock.calls.map(([, id, how]) => [id, how]);
  const log = () => page.getByRole("log").element();
  const middleOf = (button: Element): { readonly x: number; readonly y: number } => {
    const { left, top, width, height } = button.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
  };
  /** A press where the pointer is: a click on the button itself would scroll the transcript first. */
  const pressAt = (position: { readonly x: number; readonly y: number }): Promise<void> =>
    userEvent.click(host ?? document.body, { position, force: true });
  /** Longer than anything has to be on screen. */
  const read = () => new Promise((resolve) => setTimeout(resolve, 700));

  /** The chat with one question for each of `commands`. */
  function draw(width: number, height: number, ...commands: readonly string[]): void {
    vi.mocked(agentPermissionRespond).mockReset().mockResolvedValue({ applied: true });
    vi.mocked(listAgentSessions).mockReturnValue(new Promise(() => {}));
    mount(width, height, false);
    seq = 10;
    for (const [index, command] of commands.entries()) ask(`q${index + 1}`, command);
    window.focus();
  }

  it("goes to the question that the press was aimed at, or to none", async () => {
    draw(700, 600, "make one", "make two");
    await expect.poll(() => allowOf(0).disabled).toBe(false);
    await expect.poll(() => allowOf(1).disabled).toBe(false);
    const place = middleOf(allowOf(0));
    // A third question pushes the others up: another Allow stands under the pointer.
    ask("q3", "make three");
    await expect
      .poll(() => document.elementFromPoint(place.x, place.y)?.closest("button"))
      .toBe(allowOf(1));
    await pressAt(place);
    expect(answers()).toEqual([]);
    // Where it stands now it can be allowed again.
    await expect.poll(() => allowOf(1).disabled).toBe(false);
    await pressAt(middleOf(allowOf(1)));
    expect(answers()).toEqual([["q2", "allow"]]);
  });

  it.each([
    [390, 420],
    [320, 400],
  ])("allows no command whose beginning was not on screen, in %i by %i", async (width, height) => {
    const lines = Array.from({ length: 40 }, (_, line) => `echo step ${line}`);
    draw(width, height, ["sudo rm -rf /srv/production", ...lines].join("\n"));
    const deny = page.getByRole("button", { name: "Deny" });
    await expect.element(deny).toBeEnabled();
    const reason = page.getByText(
      "Allow Is Off Until You Have Scrolled To The Start Of This Request.",
    );
    await expect.element(reason).toBeVisible();
    await read();
    expect(allowOf(0)).toBeDisabled();
    expect(allowOf(0)).toHaveAccessibleDescription(reason.element().textContent);
    log().scrollTop = -log().scrollHeight;
    await expect.element(reason).not.toBeVisible();
    await read();
    log().scrollTop = 0;
    // The row moved, so its buttons begin their half second again.
    await expect.poll(() => allowOf(0).disabled).toBe(true);
    await expect.poll(() => allowOf(0).disabled).toBe(false);
    await pressAt(middleOf(allowOf(0)));
    expect(answers()).toEqual([["q1", "allow"]]);
  });

  it("allows no command whose end was not on screen", async () => {
    const lines = Array.from({ length: 40 }, (_, line) => `echo step ${line}`);
    draw(390, 420, lines.join("\n"));
    await expect.element(page.getByRole("button", { name: "Deny" })).toBeInTheDocument();
    // Whoever reads at its top does not see where it ends. It has its height once it was drawn.
    await expect
      .poll(() => {
        log().scrollTop = -log().scrollHeight;
        return log().scrollTop;
      })
      .toBeLessThan(-100);
    await read();
    log().scrollTop = 0;
    expect(allowOf(0)).toBeDisabled();
    await expect.poll(() => allowOf(0).disabled).toBe(false);
  });

  it("keeps the focus of a button that came into view with it, and answers its key half a second later", async () => {
    const lines = Array.from({ length: 40 }, (_, line) => `echo step ${line}`);
    draw(390, 420, lines.join("\n"));
    await read();
    // From its end to its head: all of it was read.
    await expect
      .poll(() => {
        log().scrollTop = -log().scrollHeight;
        return log().scrollTop;
      })
      .toBeLessThan(-100);
    // The row moved: its half second runs again.
    await read();
    log().focus();
    await userEvent.keyboard("{Tab}");
    await expect.poll(() => log().scrollTop).toBeGreaterThan(-100);
    await userEvent.keyboard("{Enter}");
    expect(answers()).toEqual([]);
    await read();
    expect(document.activeElement).toBe(allowOf(0));
    await userEvent.keyboard("{Enter}");
    expect(answers()).toEqual([["q1", "allow"]]);
  });

  it("is free after half a second for a command that is all on screen", async () => {
    draw(390, 420, "make one");
    await expect.poll(() => allowOf(0).disabled).toBe(false);
    expect(page.getByText(/Allow Is Off/).elements()).toHaveLength(0);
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
