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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, server, userEvent } from "vitest/browser";
import { AgentChat } from "#components/ai/AgentChat";
import { ARMING_DELAY_MS } from "#hooks/useArmed";
import { agentPermissionRespond, listAgentSessions } from "#lib/tauri";
import { useAgentSessionStore } from "#store/agent-sessions";
import { withFingers } from "#test/finger.browser";
import { isLive } from "#test/is-live";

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
  vi.unstubAllGlobals();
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
  const askFor = (requestId: string, tool: string, input: Record<string, unknown>): void => {
    seq += 1;
    const payload = { workerId: W, turnId: "t1", requestId, tool, input };
    applyEvent({ type: "agent_permission_request", seq, payload });
  };
  /** The question `id`, for a command that names it. */
  const ask = (id: string, command = `make ${id}`): void => askFor(id, "Bash", { command });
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

  beforeEach(() => page.viewport(1000, 800));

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
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
    await expect.poll(() => isLive(allowOf(1))).toBe(true);
    const place = middleOf(allowOf(0));
    // The driver's press can take longer than the half second that it has to come before, so that one does not end.
    // Fake timers would not hold it: Vitest runs them on while it clicks.
    const wait = setTimeout;
    const hold = (run: () => void, ms?: number) =>
      wait(run, ms === ARMING_DELAY_MS ? 3_600_000 : ms);
    vi.stubGlobal("setTimeout", hold);
    // A third question pushes the others up: another Allow stands under the pointer.
    ask("q3", "make three");
    await expect
      .poll(() => document.elementFromPoint(place.x, place.y)?.closest("button"))
      .toBe(allowOf(1));
    await pressAt(place);
    expect(answers()).toEqual([]);
    // Where it stands now it can be allowed again, after a half second that ends.
    vi.unstubAllGlobals();
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => isLive(allowOf(1))).toBe(true);
    await pressAt(middleOf(allowOf(1)));
    expect(answers()).toEqual([["q2", "allow"]]);
  });

  it.for([
    ["Allow", "allow"],
    ["Deny", "deny"],
  ] as const)(
    "goes by a finger on %s to the question it was put on, and not to one that came under it",
    async ([name, decision], context) => {
      if (server.browser !== "chromium") {
        context.skip("Only Chromium can be told to feel a finger");
      }
      const buttonOf = (row: number): Element => {
        const button = page.getByRole("button", { name }).elements()[row];
        if (button === undefined) throw new Error(`No ${name} in row ${row}`);
        return button;
      };
      await withFingers(async (down) => {
        draw(700, 600, "make one", "make two");
        await expect.poll(() => isLive(buttonOf(0))).toBe(true);
        const place = middleOf(buttonOf(0));
        const lift = await down(buttonOf(0));
        // A third question pushes the others up, and the finger stays down until they are live again.
        ask("q3", "make three");
        await expect
          .poll(() => document.elementFromPoint(place.x, place.y)?.closest("button"))
          .toBe(buttonOf(1));
        await read();
        await expect.poll(() => isLive(buttonOf(1))).toBe(true);
        const under = buttonOf(1);
        let hit: EventTarget | null = null;
        host?.addEventListener("click", ({ target }) => (hit = target), true);
        await lift();
        // The browser does click the button that came under it.
        expect(hit).toBe(under);
        expect(answers()).toEqual([]);
        await (await down(buttonOf(1)))();
        expect(answers()).toEqual([["q2", decision]]);
      });
    },
  );

  it.each([
    [390, 420],
    [320, 400],
  ])("allows no command whose beginning was not on screen, in %i by %i", async (width, height) => {
    const lines = Array.from({ length: 40 }, (_, line) => `echo step ${line}`);
    draw(width, height, ["sudo rm -rf /srv/production", ...lines].join("\n"));
    const deny = page.getByRole("button", { name: "Deny" });
    await expect.poll(() => isLive(deny.element())).toBe(true);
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
    await expect.poll(() => isLive(allowOf(0))).toBe(false);
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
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
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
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

  const boxOf = (element: Element): DOMRect => element.getBoundingClientRect();
  /** The rows of the text in `element` as they are drawn, from the top. */
  const rowsOf = (
    element: Element,
  ): readonly { readonly top: number; readonly bottom: number }[] => {
    const words = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
    if (words === null) return [];
    const text = document.createRange();
    text.selectNodeContents(words);
    const rows = new Map([...text.getClientRects()].map((row) => [Math.round(row.top), row]));
    return [...rows.values()].sort((one, other) => one.top - other.top);
  };
  /** The value of the first question's last field. */
  const lastValue = (): Element => {
    const value = page.getByRole("group", { name: /^Permission/ }).elements()[0];
    const last = [...(value?.querySelectorAll("dd") ?? [])].at(-1);
    if (last === undefined) throw new Error("No value is drawn");
    return last;
  };
  /** Which rows of the last value stand whole in the transcript, under no fade. */
  const wholeRows = (): readonly number[] => {
    const view = boxOf(log());
    const fade = Number.parseFloat(getComputedStyle(log()).scrollPaddingTop) || 0;
    return rowsOf(lastValue()).flatMap(({ top, bottom }, row) =>
      top >= view.top + fade && bottom <= view.bottom ? [row] : [],
    );
  };
  /** Makes the pane so high that the transcript's upper edge comes to `edge()`, and stays there. */
  async function cutAt(edge: () => number): Promise<void> {
    const pane = host;
    if (pane === undefined) throw new Error("No pane");
    let still = 0;
    await expect
      .poll(
        () => {
          const off = boxOf(log()).top - edge();
          still = Math.abs(off) < 1 ? still + 1 : 0;
          if (still === 0) pane.style.blockSize = `${Math.round(boxOf(pane).height + off)}px`;
          return still;
        },
        { interval: 20 },
      )
      .toBeGreaterThan(5);
  }
  /** To the upper edge of the transcript, which has its height once it was drawn. */
  const toItsStart = (): Promise<void> =>
    expect
      .poll(() => {
        const before = log().scrollTop;
        log().scrollTop = -log().scrollHeight;
        return before - log().scrollTop;
      })
      .toBe(0);
  /** Makes the transcript `px` high, whatever stands under it. */
  const heighten = (px: number): void => {
    const pane = host;
    if (pane === undefined) throw new Error("No pane");
    pane.style.blockSize = `${Math.round(boxOf(pane).height - boxOf(log()).height + px)}px`;
    expect(boxOf(log()).height).toBe(px);
  };
  /** From the first line of the request to its last, each on screen for long enough, and back to the end of the chat. */
  const readThrough = async (): Promise<void> => {
    // A row has its height once it was drawn.
    await read();
    await toItsStart();
    await read();
    log().scrollTop = 0;
    await read();
  };
  /** 160 commands, the last of which nobody may miss. */
  const LONG = [
    ...Array.from({ length: 160 }, (_, line) => `echo step ${line}`),
    "sudo rm -rf /srv/production",
  ].join("\n");

  it("allows no command whose last line was only ever cut, whatever Tab scrolls to", async () => {
    draw(700, 420, LONG);
    await expect.element(page.getByRole("button", { name: "Deny" })).toBeInTheDocument();
    // The transcript is pinned to its end, and the pane shows the lower third of the last line.
    await cutAt(() => (rowsOf(lastValue()).at(-1)?.bottom ?? 0) - 6);
    await read();
    await toItsStart();
    await read();
    const last = rowsOf(lastValue()).length - 1;
    expect(wholeRows()).not.toContain(last);
    expect(allowOf(0)).toBeDisabled();
    expect(allowOf(0)).toHaveAccessibleDescription(
      "Allow Is Off Until You Have Scrolled To The End Of The Arguments.",
    );
    log().focus();
    await userEvent.keyboard("{Tab}{Enter}");
    expect(answers()).not.toContainEqual(["q1", "allow"]);
  });

  it("answers nothing while the last line lies under the fade at the upper edge", async () => {
    draw(700, 700, "make one", "make two", "make three", "make four");
    await expect.poll(() => page.getByRole("button", { name: "Allow" }).elements().length).toBe(4);
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
    await cutAt(() => (rowsOf(lastValue()).at(-1)?.top ?? 0) - 4);
    expect(getComputedStyle(log()).scrollPaddingTop).toBe("12px");
    await read();
    expect(allowOf(0)).toHaveAttribute("aria-disabled", "true");
    expect(allowOf(0)).toHaveAccessibleDescription(
      "Allow Is Off While The End Of The Arguments Is Off Screen.",
    );
    await pressAt(middleOf(allowOf(0)));
    expect(answers()).toEqual([]);
    expect(isLive(allowOf(3))).toBe(true);
  });

  it("says how many lines were scrolled past, and leaves Allow free", async () => {
    draw(390, 420, LONG);
    await read();
    const seen = new Set(wholeRows());
    await toItsStart();
    await read();
    for (const row of wholeRows()) seen.add(row);
    log().scrollTop = 0;
    const passed = rowsOf(lastValue()).length - seen.size;
    expect(passed).toBeGreaterThan(1);
    const says = page.getByText(`You Scrolled Past ${passed} Lines`, { exact: true });
    await expect.element(says).toBeVisible();
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
    expect(allowOf(0)).toHaveAccessibleDescription(`You Scrolled Past ${passed} Lines`);
    await pressAt(middleOf(allowOf(0)));
    expect(answers()).toEqual([["q1", "allow"]]);
  });

  it("says nothing of lines that were all read on the way", async () => {
    draw(390, 420, LONG);
    await read();
    await toItsStart();
    await read();
    while (log().scrollTop < 0) {
      log().scrollTop += 200;
      await read();
    }
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
    expect(page.getByText(/You Scrolled Past/).elements()).toHaveLength(0);
    expect(allowOf(0)).not.toHaveAccessibleDescription();
  });

  it("counts the lines that Show All uncovers, and none that was read before Show Less", async () => {
    draw(390, 420);
    askFor("q1", "Write", { file_path: "/srv/a.txt", content: "word ".repeat(700) });
    await userEvent.click(page.getByRole("button", { name: "Show All" }));
    await read();
    await toItsStart();
    await read();
    expect(allowOf(0)).toBeDisabled();
    log().scrollTop = 0;
    const says = page.getByText(/^You Scrolled Past \d+ Lines$/);
    await expect.element(says).toBeVisible();
    const said = says.element().textContent;
    // It stands above the text, so whoever presses it goes there.
    await userEvent.click(page.getByRole("button", { name: "Show Less" }));
    log().scrollTop = 0;
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
    expect(says.element().textContent).toBe(said);
  });

  it("offers Allow at the end of the chat where the last value was shown whole", async () => {
    draw(700, 420);
    askFor("q1", "Write", { file_path: "/srv/a.txt", content: "word ".repeat(700) });
    const showAll = page.getByRole("button", { name: "Show All" });
    await expect.element(showAll).toBeInTheDocument();
    const toggle = showAll.element();
    await userEvent.click(showAll);
    const showLess = page.getByRole("button", { name: "Show Less" });
    await expect.element(showLess).toBeInTheDocument();
    // As high as the transcript is in a window of 1440 by 900, while a turn runs.
    heighten(146);
    await readThrough();
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
    expect(allowOf(0)).not.toHaveAttribute("aria-disabled", "true");
    // The button moved above the text and is the same one, so it keeps the focus.
    expect(showLess.element()).toBe(toggle);
    const text = lastValue().querySelector(".exact-block") ?? log();
    expect(boxOf(showLess.element()).bottom).toBeLessThanOrEqual(boxOf(text).top);
    // Cut again, the text ends beside Allow as well: its Show All stays above it.
    await userEvent.click(showLess);
    expect(toggle).toHaveTextContent("Show All");
    expect(boxOf(toggle).bottom).toBeLessThanOrEqual(boxOf(text).top);
    log().scrollTop = 0;
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
    await pressAt(middleOf(allowOf(0)));
    expect(answers()).toEqual([["q1", "allow"]]);
  });

  // The transcript in a window of 1366 by 768 and in one of 1280 by 800, while a turn runs.
  it.each([
    [93, "Bash", { command: "make all", description: "Builds every target" }],
    [93, "Write", { file_path: "/srv/a.txt", content: "one\ntwo\nthree" }],
    [106, "Bash", { command: "make all", description: "Builds every target" }],
  ])("offers Allow at the end of a transcript %i px high, for %s", async (px, tool, input) => {
    draw(480, 420);
    askFor("q1", tool, input);
    await expect.element(page.getByRole("button", { name: "Deny" })).toBeInTheDocument();
    heighten(px);
    await readThrough();
    expect(log().scrollTop).toBe(0);
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
    await pressAt(middleOf(allowOf(0)));
    expect(answers()).toEqual([["q1", "allow"]]);
  });

  it("is reached with Tab after Show Less, whose focus scrolls the row", async () => {
    draw(700, 420);
    askFor("q1", "Write", { file_path: "/srv/a.txt", content: "word ".repeat(700) });
    const showAll = page.getByRole("button", { name: "Show All" });
    await expect.element(showAll).toBeInTheDocument();
    // With the keys: WebKit goes on with Tab from what was clicked last, wherever the focus is.
    const toggle = showAll.element();
    if (toggle instanceof HTMLElement) toggle.focus();
    await userEvent.keyboard("{Enter}");
    heighten(146);
    await readThrough();
    log().focus();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toHaveTextContent("Show Less");
    // The row has moved, and its half second runs.
    await expect.poll(() => isLive(allowOf(0))).toBe(false);
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(allowOf(0));
    await userEvent.keyboard("{Enter}");
    expect(answers()).toEqual([]);
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
    await userEvent.keyboard("{Enter}");
    expect(answers()).toEqual([["q1", "allow"]]);
  });

  it.each(["Allow", "Deny"])(
    "answers nothing to a held Space that went down before %s had the focus",
    async (name) => {
      draw(700, 600, "make one");
      await expect.poll(() => isLive(allowOf(0))).toBe(true);
      const button = page.getByRole("button", { name }).element();
      if (!(button instanceof HTMLElement)) throw new Error("No button");
      log().focus();
      // The focus comes while the key is down, which then repeats and comes up.
      log().addEventListener("keydown", () => button.focus(), { once: true });
      await userEvent.keyboard("{ >3}");
      await userEvent.keyboard("{/ }");
      expect(document.activeElement).toBe(button);
      expect(answers()).toEqual([]);
      await userEvent.keyboard(" ");
      expect(answers()).toEqual([["q1", name.toLowerCase()]]);
    },
  );

  it("answers nothing while the end of what it allows is off the glass, though it was seen", async () => {
    draw(700, 600, "sudo rm -rf /srv/production");
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
    // Another question comes, and in a lower pane the first one's Allow stands at the upper edge.
    ask("q2", "ls");
    await expect.poll(() => page.getByRole("button", { name: "Allow" }).elements().length).toBe(2);
    await cutAt(() => boxOf(allowOf(0)).top - 2);
    await read();
    await pressAt(middleOf(allowOf(0)));
    expect(answers()).toEqual([]);
    expect(allowOf(0)).toHaveAttribute("aria-disabled", "true");
    expect(allowOf(0)).toHaveAccessibleDescription(
      "Allow Is Off While The End Of The Arguments Is Off Screen.",
    );
    await cutAt(() => boxOf(allowOf(0)).top - 60);
    await expect.poll(() => allowOf(0).getAttribute("aria-disabled")).toBe(null);
    await pressAt(middleOf(allowOf(0)));
    expect(answers()).toEqual([["q1", "allow"]]);
  });

  it.each([320, 390, 480, 900])(
    "shows the whole name of a tool in a pane %i px wide",
    async (width) => {
      draw(width, 600);
      const tool = "mcp__acme_admin_console_server__list_or_permanently_delete_every_customer";
      askFor("q1", tool, { id: 7 });
      const row = page.getByRole("group", { name: `Permission Request: ${tool}` });
      await expect.element(row).toBeInTheDocument();
      await document.fonts.ready;
      const text = document.createRange();
      text.selectNodeContents(row.getByText(tool, { exact: true }).element());
      expect(boxOf(row.element()).right - text.getBoundingClientRect().right).toBeGreaterThan(0);
      expect(row.element().scrollWidth).toBe(row.element().clientWidth);
      await expect.poll(() => isLive(allowOf(0))).toBe(true);
    },
  );

  // What a window of 1280 by 720 leaves it, without and with the line over the message box.
  it.each([74, 58])(
    "is reached and given with the keyboard in a transcript %i px high",
    async (px) => {
      draw(700, 200, LONG);
      await cutAt(() => boxOf(log()).bottom - px);
      await toItsStart();
      await read();
      lastValue().scrollIntoView({ block: "end" });
      await read();
      await toItsStart();
      // The row moved: its half second runs again.
      await read();
      log().focus();
      await userEvent.keyboard("{Tab}");
      expect(document.activeElement).toBe(allowOf(0));
      await read();
      await userEvent.keyboard("{Enter}");
      expect(answers()).toEqual([["q1", "allow"]]);
    },
  );

  it("is free after half a second for a command that is all on screen", async () => {
    draw(390, 420, "make one");
    await expect.poll(() => isLive(allowOf(0))).toBe(true);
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
