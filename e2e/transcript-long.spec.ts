import type { Locator, Page } from "@playwright/test";
import { routeAnthropic } from "./anthropic-stream.ts";
import { expect, SwarmApp, test } from "./fixtures.ts";
import { emitEvents, installTauriIpc, ipcCalls } from "./tauri-ipc.ts";
import {
  AGENT_WORKER,
  AGENT_WORKER_NAME,
  CHAT_WORKER_NAME,
  EventLog,
  openWorkerChat,
  READ_MS,
  readRequest,
  sendChatMessages,
} from "./transcript.ts";

// Long transcripts: every AgentChat row and AIChat message carries
// `content-visibility: auto`, so the browser skips rendering the rows that
// are off-screen while they stay in the DOM, in the accessibility tree and
// in find-in-page. The column-reverse scroller must still keep the view on
// the newest row as rows arrive.

const ROWS = 200;
const BATCH = 20;

/** The scroller is pinned to its end: `column-reverse` puts the end at scrollTop 0. */
async function expectPinnedToEnd(log: Locator): Promise<void> {
  await expect.poll(() => log.evaluate((el) => Math.abs(el.scrollTop))).toBeLessThanOrEqual(1);
}

/** Whether `locator`'s element is rendered, counting a skipped `content-visibility: auto` subtree as not. */
function isRendered(locator: Locator): Promise<boolean> {
  return locator.evaluate((el) => el.checkVisibility({ contentVisibilityAuto: true }));
}

/** The AgentChat transcript's newest text row. */
function newestRow(log: Locator): Locator {
  return log.getByText(`Row ${ROWS} of ${ROWS}.`, { exact: true });
}

/**
 * One End press in the focused transcript reaches the newest row and one
 * Home press the oldest, across rows `content-visibility: auto` never
 * rendered (Chromium's native Home and End stop short over them).
 */
async function expectHomeEndReach(
  page: Page,
  log: Locator,
  oldest: Locator,
  newest: Locator,
): Promise<void> {
  await log.focus();
  await page.keyboard.press("End");
  await expect(newest).toBeInViewport();
  await expectPinnedToEnd(log);
  await page.keyboard.press("Home");
  await expect(oldest).toBeInViewport();
  await page.keyboard.press("End");
  await expect(newest).toBeInViewport();
}

/**
 * Find-in-page from script: `window.find` (non-standard, in Chromium and
 * WebKit; not in lib.dom) selects the next match, and, as the browser's find
 * bar does, the match is then scrolled into view (`window.find` itself
 * scrolls only the document, not the transcript's scroller).
 */
async function findInPage(page: Page, text: string): Promise<boolean> {
  return page.evaluate((needle) => {
    type Find = (
      text: string,
      caseSensitive: boolean,
      backwards: boolean,
      wrap: boolean,
    ) => boolean;
    // Case-sensitive, forwards, wrapping past the end as the find bar does.
    if (!(window as unknown as { find: Find }).find(needle, true, false, true)) return false;
    getSelection()?.getRangeAt(0).startContainer.parentElement?.scrollIntoView({ block: "center" });
    return true;
  }, text);
}

test.describe("Long transcripts", () => {
  // The size the row-height estimates were measured at.
  test.use({ viewport: { width: 1440, height: 900 } });

  test("AgentChat stays pinned to the newest of 200 appended rows; off-screen rows skip rendering but stay findable", async ({
    page,
  }) => {
    await installTauriIpc(page);
    const app = new SwarmApp(page);
    await app.open();
    const events = new EventLog();
    await emitEvents(page, events.agentWorker());
    const log = await openWorkerChat(app, AGENT_WORKER_NAME);

    for (let start = 1; start <= ROWS; start += BATCH) {
      await emitEvents(
        page,
        Array.from({ length: BATCH }, (_, i) =>
          events.text(AGENT_WORKER, "turn-long", start + i, `Row ${start + i} of ${ROWS}.`),
        ),
      );
      const newest = log.getByText(`Row ${start + BATCH - 1} of ${ROWS}.`, { exact: true });
      await expect(newest).toBeInViewport();
      await expectPinnedToEnd(log);
    }

    const first = log.getByText(`Row 1 of ${ROWS}.`, { exact: true });
    // Off-screen: in the DOM and the accessibility tree, but not rendered.
    await expect(first).toBeAttached();
    await expect(first).not.toBeInViewport();
    await expect.poll(() => isRendered(first)).toBe(false);
    await expect(log).toMatchAriaSnapshot(String.raw`- text: /Row 1 of ${ROWS}\./`);

    // Find-in-page reaches the skipped row and scrolls it into view.
    expect(await findInPage(page, `Row 1 of ${ROWS}.`)).toBe(true);
    await expect(first).toBeInViewport();
    await expect.poll(() => isRendered(first)).toBe(true);
  });

  test("AgentChat stays pinned while a three-line draft is in the message box", async ({
    page,
  }) => {
    await installTauriIpc(page);
    const app = new SwarmApp(page);
    await app.open();
    const events = new EventLog();
    await emitEvents(page, events.agentWorker());
    const log = await openWorkerChat(app, AGENT_WORKER_NAME);
    // The box grows with its draft and takes its height from the scroller.
    await page.getByRole("textbox", { name: "Message Claude Code" }).fill("one\ntwo\nthree");

    for (let start = 1; start <= ROWS; start += BATCH) {
      await emitEvents(
        page,
        Array.from({ length: BATCH }, (_, i) =>
          events.text(AGENT_WORKER, "turn-long", start + i, `Row ${start + i} of ${ROWS}.`),
        ),
      );
      await expect(
        log.getByText(`Row ${start + BATCH - 1} of ${ROWS}.`, { exact: true }),
      ).toBeAttached();
      await expectPinnedToEnd(log);
    }
  });

  test("a pending approval scrolled out of view by 200 rows is reachable from the keyboard and answerable", async ({
    page,
  }) => {
    await installTauriIpc(page);
    const app = new SwarmApp(page);
    await app.open();
    const events = new EventLog();
    const worker = events.agentWorker();
    const request = events.pendingApproval(AGENT_WORKER, "turn-ask");
    const { requestId } = request.payload;
    await emitEvents(page, [...worker, request]);
    const log = await openWorkerChat(app, AGENT_WORKER_NAME);
    // Rows of the turn that asks: one of another turn would end it, and its question.
    await emitEvents(
      page,
      Array.from({ length: ROWS }, (_, i) =>
        events.text(AGENT_WORKER, "turn-ask", i, `Row ${i + 1} of ${ROWS}.`),
      ),
    );
    await expectPinnedToEnd(log);

    const approval = log.getByRole("group", { name: "Permission Request: Bash" });
    await expect(approval).not.toBeInViewport();
    const allow = approval.getByRole("button", { name: "Allow" });
    await expect.poll(() => isRendered(allow)).toBe(false);
    // Tab from the transcript reaches the oldest row's first control, and
    // focusing it renders the skipped row and scrolls it into view. Allow is
    // disabled until the request was on screen, and Tab skips a disabled
    // button. Deny is only `aria-disabled` for 500 ms after the rows moved it.
    const deny = approval.getByRole("button", { name: "Deny" });
    await expect(deny).toBeEnabled();
    await log.focus();
    await page.keyboard.press("Tab");
    await expect(deny).toBeFocused();
    await expect.poll(() => isRendered(deny)).toBe(true);
    await expect(allow).toBeDisabled();
    await readRequest(approval);
    // It keeps the focus while the row moves under it.
    await expect(deny).toBeFocused();
    await expect(allow).toBeEnabled();
    await page.keyboard.press("Shift+Tab");
    await expect(allow).toBeFocused();
    // The focus can scroll the row, and its half second then begins again.
    await page.waitForTimeout(READ_MS);
    await expect(allow).toBeEnabled();
    await expect(approval).toBeInViewport();
    await expect(approval).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(approval.getByText("Allowed", { exact: true })).toBeVisible();
    await expect
      .poll(() => ipcCalls(page, "agent_permission_respond"))
      .toEqual([{ workerId: AGENT_WORKER, requestId, decision: "allow" }]);

    // The 200 rows arrived in one batch while pinned, so the rows between
    // the oldest and the newest have never rendered: one End and one Home
    // must still cross them.
    await expectHomeEndReach(page, log, approval, newestRow(log));
  });

  test("AIChat keeps the newest message in view; off-screen messages skip rendering but stay findable", async ({
    page,
  }) => {
    await installTauriIpc(page, {
      config: { anthropic_api_key: "sk-ant-e2e" },
      replies: { agent_turn_started: 1 },
    });
    await routeAnthropic(page);
    const app = new SwarmApp(page);
    await app.open();
    await emitEvents(page, [new EventLog().webviewWorker()]);
    const log = await openWorkerChat(app, CHAT_WORKER_NAME);

    // Tall enough together that the oldest is past the margin around the viewport within which the
    // browser renders `content-visibility: auto` content. A few tall ones: a send takes a slow
    // machine two seconds.
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
    const sends = [
      "Summary request 1",
      ...[2, 3, 4, 5].map((n) => `Summary request ${n}\n${lines}`),
    ];
    await sendChatMessages(app, log, sends);
    await expect(log.getByText(/ship the branch/).last()).toBeInViewport();
    await expectPinnedToEnd(log);

    const first = log.getByText(sends[0] ?? "", { exact: true });
    await expect(first).not.toBeInViewport();
    await expect.poll(() => isRendered(first)).toBe(false);
    await expect(log).toMatchAriaSnapshot(String.raw`- text: /\b${sends[0]}\b/`);
    expect(await findInPage(page, sends[0] ?? "")).toBe(true);
    await expect(first).toBeInViewport();

    // A committed message is paint-contained, which clips at its padding
    // box: the focus ring of its Thinking summary must lie inside the row.
    await log.focus();
    await page.keyboard.press("Tab");
    const summary = log.locator("summary").first();
    await expect(summary).toBeFocused();
    const { ring, row } = await summary.evaluate((el) => {
      const style = getComputedStyle(el);
      const reach = Number.parseFloat(style.outlineOffset) + Number.parseFloat(style.outlineWidth);
      const box = el.getBoundingClientRect();
      const rowEl = el.closest("details")?.parentElement;
      if (!rowEl) throw new Error("The Thinking block has no message row.");
      const rowBox = rowEl.getBoundingClientRect();
      return {
        ring: {
          top: box.top - reach,
          left: box.left - reach,
          right: box.right + reach,
          bottom: box.bottom + reach,
        },
        row: { top: rowBox.top, left: rowBox.left, right: rowBox.right, bottom: rowBox.bottom },
      };
    });
    expect(ring.top).toBeGreaterThanOrEqual(row.top);
    expect(ring.left).toBeGreaterThanOrEqual(row.left);
    expect(ring.right).toBeLessThanOrEqual(row.right);
    expect(ring.bottom).toBeLessThanOrEqual(row.bottom);
  });
});
