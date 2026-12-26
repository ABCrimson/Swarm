// The arming of the card in Chromium and WebKit, with the shell's own styles:
// real layout, a real IntersectionObserver, real presses. Time is read from
// the page's own events, because a driver that is slow under load would make
// a wall clock lie (the same rule as ToolApprovalPrompt.browser.test.tsx).

import "#test/browser-styles";
import "#styles/shell.css";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type TestContext, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { RequestCard } from "#components/thread/RequestCard";
import type { PermissionRequest } from "#lib/recorder/recording";
import { agentPermissionRespond } from "#lib/tauri";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { useAnswers } from "#store/answers";
import { threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
vi.mock("#hooks/useRecorderFeed", () => ({
  useRecorderFeed: () => ({ state: { recording } }),
}));
vi.mock(import("#lib/tauri"), { spy: true });

const found = recording.requests.get(494_568);
if (found === undefined) throw new Error("The fixture has no request");
/** The 17 lines, without their deadline: the fixture's day is not today. */
const request: PermissionRequest = { ...found, expires: null };

const thread: ThreadRow = {
  id: request.worker,
  title: "Backfill",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "needs_you", since: request.at, request, deadline: null },
  unheard: false,
  family: "needs_you",
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: "/home/dev/w",
  branch: null,
  baseCommit: null,
  provider: "claude_code",
  model: null,
  tier: null,
  open: true,
  lastSeq: request.seq,
  lastAt: request.at,
  facts: NO_FACTS,
};

let host: HTMLElement;
let root: Root;
/** The page's own time of every press, and of every moment a button came to life. */
let presses: number[];

/** The card in a 640 px column that ends `height` px below the window's top. */
function mount(height = 700): void {
  host = document.createElement("div");
  host.style.cssText = `position: fixed; inset: 0 auto auto 0; inline-size: 640px; block-size: ${height}px; overflow: hidden`;
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(<RequestCard thread={thread} request={request} />));
}

const allow = page.getByRole("button", { name: "Allow Once" });
const deny = page.getByRole("button", { name: "Deny" });
const well = page.getByRole("region", { name: "The Exact Command, 17 Lines" });
const live = "false";
const answers = () =>
  vi.mocked(agentPermissionRespond).mock.calls.map(([, , decision]) => decision);
const toEnd = (): void => {
  const pre = well.element();
  pre.scrollTop = pre.scrollHeight;
};

/** Skips when the driver took so long between two presses that the second was a fair one. */
function needQuick(context: TestContext): void {
  const [first = 0, second = 0] = presses.slice(-2);
  if (second - first >= 480) context.skip("The two presses arrived half a second apart");
}

describe("RequestCard in a browser", () => {
  beforeEach(async () => {
    vi.mocked(agentPermissionRespond).mockReset().mockResolvedValue(undefined);
    useAnswers.setState({ answers: new Map() });
    presses = [];
    window.addEventListener("click", note, true);
    // The first press in a frame without the focus gives it the focus, which starts the half second again.
    window.focus();
    await document.fonts.ready;
  });
  const note = (event: Event): void => {
    presses.push(event.timeStamp);
  };
  afterEach(() => {
    window.removeEventListener("click", note, true);
    root.unmount();
    host.remove();
  });

  it("shows 17 lines in a well that scrolls, and holds Allow until its end", async () => {
    mount();
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    const pre = well.element();
    expect(pre.scrollHeight).toBeGreaterThan(pre.clientHeight + 100);
    // A wheel that reads it stops at its end.
    await expect.element(well).toHaveAttribute("data-scrolls");
    await expect.element(allow).toHaveAttribute("aria-disabled", "true");
    await expect.element(allow).toHaveAccessibleDescription("Scroll To The End To Allow");
    toEnd();
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    await allow.click();
    expect(answers()).toEqual(["allow"]);
  });

  it.for(["pointer", "Enter"] as const)(
    "leaves the request open when Allow is pressed twice by %s, 150 ms apart",
    async (by, context) => {
      mount();
      await expect.element(deny).toHaveAttribute("aria-disabled", live);
      const button = allow.element();
      // One well height does not reach the end of 17 lines from the top; two presses at once do.
      if (by === "pointer") {
        // Forced: the driver waits for a button that is not `aria-disabled`, and a held one is.
        await allow.dblClick({ delay: 0, force: true });
      } else {
        if (button instanceof HTMLElement) button.focus();
        await userEvent.keyboard("{Enter}");
        await new Promise((resolve) => setTimeout(resolve, 150));
        await userEvent.keyboard("{Enter}");
      }
      needQuick(context);
      expect(answers()).toEqual([]);
      expect(well.element().scrollTop).toBeGreaterThan(0);
      // A held Allow keeps the focus: it is not `disabled`.
      if (by === "Enter") expect(document.activeElement).toBe(button);
    },
  );

  it("does not take a last line that a clip hides for one that was seen", async () => {
    // The window ends in the middle of the card: the well's end is there and nobody can see it.
    mount(120);
    toEnd();
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    await new Promise((resolve) => setTimeout(resolve, 700));
    await expect.element(allow).toHaveAttribute("aria-disabled", "true");
  });

  it("starts the half second again when the card is pushed 3 px", async () => {
    mount();
    toEnd();
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    host.style.insetBlockStart = "3px";
    // Pressed in the same task: no frame has seen the move.
    const button = allow.element();
    if (button instanceof HTMLElement) button.click();
    expect(answers()).toEqual([]);
    await expect.element(allow).toHaveAttribute("aria-disabled", "true");
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
  });

  it("keeps the focus when a press lands beside its buttons", async () => {
    mount();
    const card = page.getByRole("region", { name: "Waiting For Your Answer" }).element();
    const button = allow.element();
    if (button instanceof HTMLElement) button.focus();
    await page.getByText("Waits Until You Answer").click();
    expect(card.contains(document.activeElement)).toBe(true);
  });

  it("keeps the card's height when the reason for the hold goes", async () => {
    mount();
    await expect.element(allow).toHaveAccessibleDescription("Scroll To The End To Allow");
    const card = page.getByRole("region", { name: "Waiting For Your Answer" }).element();
    const { height } = card.getBoundingClientRect();
    toEnd();
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    expect(card.getBoundingClientRect().height).toBe(height);
  });
});
