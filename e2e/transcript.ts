import type { Locator } from "@playwright/test";
import { expect, type SwarmApp } from "./fixtures.ts";
import type { DomainEventFrame } from "./tauri-ipc.ts";

/**
 * Deterministic event logs in the shapes the Rust core emits
 * (`crates/swarm-core` `DomainEvent`, validated on arrival by
 * `#lib/event-payloads` and `#lib/agent-events`). A log is replayed through
 * `emitEvents`, so the transcript is reduced by the same stores production
 * feeds (`#store/agent-sessions`, `#store/workers`).
 */

/** A fixed epoch, so every rendered timestamp is the same on every run. */
const T0 = Date.parse("2026-11-10T08:00:00Z");

export const AGENT_WORKER = "a0000000-0000-4000-8000-0000000000a1";
export const AGENT_WORKER_NAME = "Lint Fixer";

/** A worker with no provider session: its AI tab is the webview `AIChat`. */
const CHAT_WORKER = "b0000000-0000-4000-8000-0000000000b2";
export const CHAT_WORKER_NAME = "Chat Worker";

/**
 * Opens a worker's AI tab from the Workers list and returns its transcript
 * (the chat's `role="log"` scroller).
 */
export async function openWorkerChat(app: SwarmApp, workerName: string): Promise<Locator> {
  await app.goTo("Workers");
  await app.main.getByRole("tab", { name: "List" }).click();
  await app.main.getByRole("listitem").filter({ hasText: workerName }).getByRole("button").click();
  await app.page.getByRole("tab", { name: "AI Chat" }).click();
  const log = app.page.getByRole("log", { name: /Chat/ });
  await log.waitFor();
  return log;
}

/** Longer than a request takes to count as read, and its buttons to arm (`ARMING_DELAY_MS`, 500 ms). */
export const READ_MS = 700;

/**
 * Answers a permission request of the agent chat as a person does: the pane is
 * low, so what the request would run is scrolled into view first, from its head
 * to the end of its arguments, and then the button.
 */
export async function answerRequest(request: Locator, answer: "Allow" | "Deny"): Promise<void> {
  const page = request.page();
  const button = request.getByRole("button", { name: answer });
  if (answer === "Allow") {
    await readRequest(request);
  }
  // At the lower edge, where the last line of the arguments has room over it: Allow answers only beside that line.
  await button.evaluate((element) => element.scrollIntoView({ block: "end" }));
  await page.waitForTimeout(READ_MS);
  await expect(button).toBeEnabled();
  // A bare press: `click()` centers the button first in WebKit, and a row that has just moved answers nothing.
  const { x, y, width, height } = await button.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  });
  await page.mouse.click(x + width / 2, y + height / 2);
}

/**
 * Scrolls the head of `request`, and then the end of its arguments, into view, and stays at each.
 * Goes over it again while the request itself says that a part of it was not read: a browser that
 * draws one frame a second has not counted a part that was there for `READ_MS`.
 */
export async function readRequest(request: Locator): Promise<void> {
  const unread = request
    .getByText(/^Allow Is Off Until You Have Scrolled/)
    .filter({ visible: true });
  await expect(async () => {
    for (const [part, block] of [
      [request, "start"],
      [request.getByRole("definition").last(), "end"],
    ] as const) {
      await part.evaluate((element, to) => element.scrollIntoView({ block: to }), block);
      await request.page().waitForTimeout(READ_MS);
    }
    expect(await unread.count()).toBe(0);
  }).toPass();
}

/**
 * Sends each message through the webview chat's composer and waits for its
 * turn to commit (its user bubble is in the log and the composer offers
 * Send again), so the transcript grows by one user and one assistant
 * message per send. Messages must be unique. Needs `routeAnthropic`; a
 * message that triggers an approval never commits, so send it with
 * {@link sendChatMessage} instead.
 */
export async function sendChatMessages(
  app: SwarmApp,
  log: Locator,
  messages: readonly string[],
): Promise<void> {
  for (const message of messages) {
    await sendChatMessage(app, message);
    await expect(log.getByText(message, { exact: true })).toBeAttached();
    await expect(log.locator('[aria-busy="true"]')).toHaveCount(0);
  }
}

/**
 * Types `message` into the webview chat's composer and sends it, then waits
 * for the form reset: on WebKit a mocked turn can end before React resets
 * the form, and a late reset would wipe the next `fill`.
 */
export async function sendChatMessage(app: SwarmApp, message: string): Promise<void> {
  const box = app.page.getByRole("textbox", { name: /^Message / });
  await box.fill(message);
  await app.page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(box).toHaveValue("");
}

/** Claude Code's announced capabilities: interactive permissions, so a request waits for an answer. */
const CLAUDE_CODE_CAPABILITIES = {
  partialDeltas: true,
  resume: true,
  nativeCost: true,
  permissionModes: ["default", "acceptEdits"],
  cancelGranularity: "graceful",
  interruptMidturn: true,
  worktreeAware: true,
  interactivePermissions: true,
};

/** Hands out continuous `seq`s, as the event log does. */
export class EventLog {
  private seq: number;

  constructor(lastSeq = 0) {
    this.seq = lastSeq;
  }

  event(type: string, payload: Record<string, unknown>, originWorker?: string): DomainEventFrame {
    this.seq += 1;
    return {
      seq: this.seq,
      ts: T0 + this.seq * 1000,
      type,
      payload,
      ...(originWorker ? { originWorker } : {}),
    };
  }

  /** A worker and its Claude Code session, ready for turns. */
  agentWorker(workerId = AGENT_WORKER, name = AGENT_WORKER_NAME): DomainEventFrame[] {
    return [
      this.event("worker_spawned", { workerId, name, pid: 4242, isolation: "worktree" }),
      this.event("agent_session_started", {
        workerId,
        provider: "claude_code",
        sessionKey: "sess-0001",
        model: "claude-fable-5-2",
        cwd: "/work/repo",
        capabilities: CLAUDE_CODE_CAPABILITIES,
      }),
    ];
  }

  /** A worker with no provider session (the webview chat's worker). */
  webviewWorker(workerId = CHAT_WORKER, name = CHAT_WORKER_NAME): DomainEventFrame {
    return this.event("worker_spawned", { workerId, name, pid: 4343, isolation: "worktree" });
  }

  /** One assistant text block (a transcript row of its own). */
  text(workerId: string, turnId: string, blockIndex: number, text: string): DomainEventFrame {
    return this.event("agent_block", {
      workerId,
      turnId,
      blockIndex,
      kind: "text",
      content: { type: "text", text },
    });
  }

  /**
   * One finished turn of mixed rows: a thinking block, assistant text, a
   * tool call with its result, a failed tool call, more text, and the
   * settle receipt.
   */
  turn(workerId: string, turnId: string, n: number): DomainEventFrame[] {
    const read = `toolu_${turnId}_read`;
    const bash = `toolu_${turnId}_bash`;
    return [
      this.event("agent_block", {
        workerId,
        turnId,
        blockIndex: 0,
        kind: "thinking",
        content: { type: "thinking", thinking: `Turn ${n}: check the lint output before editing.` },
      }),
      this.text(
        workerId,
        turnId,
        1,
        `Turn ${n}: the linter reports **3 problems** in \`src/lib/format.ts\`. Reading the file first.`,
      ),
      this.event("agent_tool_call", {
        workerId,
        turnId,
        toolUseId: read,
        name: "Read",
        input: { file_path: "src/lib/format.ts", limit: 40 },
      }),
      this.event("agent_tool_result", {
        workerId,
        turnId,
        toolUseId: read,
        isError: false,
        content: 'export function formatBytes(n: number): string {\n  return n + " B";\n}\n',
      }),
      this.event("agent_tool_call", {
        workerId,
        turnId,
        toolUseId: bash,
        name: "Bash",
        input: { command: "pnpm exec biome ci src/lib/format.ts" },
      }),
      this.event("agent_tool_result", {
        workerId,
        turnId,
        toolUseId: bash,
        isError: true,
        content:
          "src/lib/format.ts:2:10 lint/style/useTemplate  FIXABLE\n  × Template literal expected.",
      }),
      this.text(
        workerId,
        turnId,
        4,
        `Turn ${n} done:\n\n- replaced the concatenation with a template literal\n- re-ran the check`,
      ),
      this.event("agent_turn_settled", {
        workerId,
        turnId,
        status: "ok",
        costUsd: 0.0123,
        durationMs: 8400,
        numTurns: 3,
      }),
    ];
  }

  /** A permission request the provider waits on (no `suggestedDecision`). */
  pendingApproval(workerId: string, turnId: string): DomainEventFrame {
    return this.event("agent_permission_request", {
      workerId,
      turnId,
      requestId: `req_${turnId}`,
      toolUseId: `toolu_${turnId}_push`,
      tool: "Bash",
      input: { command: "git push origin swarm/lint-fixer" },
      message: "Claude wants to run: git push origin swarm/lint-fixer",
    });
  }
}
