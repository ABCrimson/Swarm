import { routeAnthropic } from "./anthropic-stream.ts";
import { expect, SwarmApp, test } from "./fixtures.ts";
import { emitEvents, installTauriIpc, ipcCalls } from "./tauri-ipc.ts";
import {
  AGENT_WORKER,
  AGENT_WORKER_NAME,
  answerRequest,
  CHAT_WORKER_NAME,
  EventLog,
  openWorkerChat,
  readRequest,
  sendChatMessage,
  sendChatMessages,
} from "./transcript.ts";

// The desktop bundle runs against a scripted IPC bridge (`tauri-ipc.ts`):
// workers, sessions and transcripts arrive as `swarm://events` frames in the
// shapes the Rust core emits, and the webview chat streams from a routed
// Anthropic API (`anthropic-stream.ts`). No test-only code runs in the app.

test.describe("Transcript fixture", () => {
  test("an agent worker's chat shows every row kind from the event stream", async ({ page }) => {
    await installTauriIpc(page);
    const app = new SwarmApp(page);
    await app.open();
    const events = new EventLog();
    await emitEvents(page, events.agentWorker());
    const log = await openWorkerChat(app, AGENT_WORKER_NAME);

    // The user row is the composer's own optimistic bubble, as in production.
    await page.getByRole("textbox", { name: "Message Claude Code" }).fill("Fix the lint errors");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await emitEvents(page, events.turn(AGENT_WORKER, "turn-1", 1));
    await emitEvents(page, [events.pendingApproval(AGENT_WORKER, "turn-2")]);

    await expect(log.getByText("Fix the lint errors")).toBeVisible();
    await expect(log.getByText("Turn 1: check the lint output before editing.")).toBeAttached();
    await expect(log.getByText(/Turn 1: the linter reports/)).toBeAttached();
    await expect(log.getByLabel("Tool Call: Read, Complete", { exact: true })).toBeAttached();
    await expect(log.getByLabel("Tool Call: Bash, Error", { exact: true })).toBeAttached();
    await expect(log.getByText("Turn Complete, 8.4s, 3 Turns, $0.0123")).toBeAttached();
    const approval = log.getByRole("group", { name: "Permission Request: Bash" });
    await expect(approval).toBeVisible();
    await readRequest(approval);
    await expect(approval.getByRole("button", { name: "Allow" })).toBeEnabled();
  });

  test("denying a pending approval sends the deny decision and leaves no half-applied state", async ({
    page,
  }) => {
    await installTauriIpc(page);
    const app = new SwarmApp(page);
    await app.open();
    const events = new EventLog();
    await emitEvents(page, events.agentWorker());
    const log = await openWorkerChat(app, AGENT_WORKER_NAME);
    const request = events.pendingApproval(AGENT_WORKER, "turn-ask");
    const { requestId } = request.payload;
    await emitEvents(page, [request]);

    const approval = log.getByRole("group", { name: "Permission Request: Bash" });
    await answerRequest(approval, "Deny");

    await expect(approval.getByText("Denied", { exact: true })).toBeVisible();
    await expect(approval.getByText("Allowed", { exact: true })).toHaveCount(0);
    await expect(approval.getByRole("button", { name: "Allow" })).toHaveCount(0);
    await expect
      .poll(() => ipcCalls(page, "agent_permission_respond"))
      .toEqual([{ workerId: AGENT_WORKER, requestId, decision: "deny" }]);
  });

  test("a webview worker's chat shows a streamed conversation and a pending approval", async ({
    page,
  }) => {
    await installTauriIpc(page, {
      config: { anthropic_api_key: "sk-ant-e2e" },
      replies: { agent_turn_started: 1, get_metrics: { cpuPercent: 12, perWorker: [] } },
    });
    await routeAnthropic(page);
    const app = new SwarmApp(page);
    await app.open();
    await emitEvents(page, [new EventLog().webviewWorker()]);
    const log = await openWorkerChat(app, CHAT_WORKER_NAME);

    await sendChatMessages(app, log, ["Summarize the worker", "Show the metrics"]);
    await expect(log.getByText(/Reply 1: the worker finished its/)).toBeVisible();
    await expect(log.getByLabel("Tool Call: get_metrics, Complete", { exact: true })).toBeVisible();
    await expect(log.getByText(/The metrics show/)).toBeVisible();

    await sendChatMessage(app, "Now read the file");
    await expect(page.getByRole("group", { name: "Approve read_file" })).toBeVisible();
  });

  // The body's fade needs a start style (`starting:opacity-0`): a closed card's content is skipped
  // (`content-visibility`), so on Chromium the body would otherwise read 1 from its first frame.
  // The card is pressed as a person would, which scrolls to it and holds it there: the chat stays at
  // its newest message, and a row out of view is skipped, so WebKit leaves its fade where it began.
  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    test(`a tool card's body ${reducedMotion === "reduce" ? "appears at once" : "fades in"} as it opens (${reducedMotion})`, async ({
      page,
    }) => {
      await page.emulateMedia({ reducedMotion });
      await installTauriIpc(page);
      const app = new SwarmApp(page);
      await app.open();
      await emitEvents(page, new EventLog().agentWorker());
      const log = await openWorkerChat(app, AGENT_WORKER_NAME);
      await emitEvents(page, new EventLog().turn(AGENT_WORKER, "turn-1", 1));

      const card = log.getByLabel("Tool Call: Read, Complete", { exact: true });
      const body = card.locator("xpath=following-sibling::*[1]");
      const fades = await body.evaluateHandle((element) => {
        const seen: string[] = [];
        for (const type of ["transitionrun", "transitionend"] as const) {
          element.addEventListener(type, (event) => {
            if (!(event instanceof TransitionEvent) || event.target !== element) return;
            if (event.propertyName === "opacity") seen.push(type);
          });
        }
        return seen;
      });

      await card.click();
      await expect(body).toBeInViewport();
      await expect(body).toHaveCSS("opacity", "1");
      const expected = reducedMotion === "reduce" ? [] : ["transitionrun", "transitionend"];
      await expect.poll(() => fades.jsonValue()).toEqual(expected);
    });
  }
});
