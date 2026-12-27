import { expect, SwarmApp, test } from "./fixtures.ts";
import { agentSessions, type FakeSwarmd, installSwarmd } from "./swarmd-ws.ts";
import type { DomainEventFrame } from "./tauri-ipc.ts";
import {
  AGENT_WORKER,
  AGENT_WORKER_NAME,
  answerRequest,
  EventLog,
  openWorkerChat,
  readRequest,
  sendChatMessage,
} from "./transcript.ts";

// The `pnpm build:web` bundle that `swarmd --serve-ui` serves: `wsTransport`
// talks to a frame-level stand-in for the daemon's `/ws` (`swarmd-ws.ts`)
// instead of Tauri IPC. Runs only in the `web` projects (playwright.config.ts).

const TOKEN = "e2e-daemon-token";

/** `useWorkerEvents` hydrates from this on a cold attach: Rust's `WorkerInfo`. */
const SNAPSHOT_WORKER = {
  id: "c0000000-0000-4000-8000-0000000000c3",
  state: "running",
  name: "Snapshot Worker",
  pid: 4444,
  startedAt: 1_762_761_600,
  worktreePath: null,
  branch: null,
  windowsBuild: null,
};

test.describe("swarmd --serve-ui", () => {
  test("hands the #t= token to hello and scrubs it from the URL", async ({ page }) => {
    const daemon = await installSwarmd(page, { token: TOKEN });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();

    await expect
      .poll(() => daemon.hellos)
      .toEqual([{ frame: "hello", lastSeq: null, token: TOKEN }]);
    expect(new URL(page.url()).hash).toBe("");
    expect(await page.evaluate(() => sessionStorage.getItem("swarmd.token"))).toBe(TOKEN);
    // The startup commands go over the socket (the stand-in answers every rpc).
    await expect.poll(() => daemon.commands).toContain("list_workers");
  });

  test("a cold attach hydrates from the snapshot, then shows live events", async ({ page }) => {
    const before = new EventLog();
    const daemon = await installSwarmd(page, {
      token: TOKEN,
      replies: { list_workers: [SNAPSHOT_WORKER] },
      // History the daemon holds before the tab attaches: never replayed to a cold `hello`.
      log: [before.webviewWorker(SNAPSHOT_WORKER.id, SNAPSHOT_WORKER.name)],
    });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();
    await app.goTo("Workers");
    await app.main.getByRole("tab", { name: "List" }).click();
    const workers = app.main.getByRole("listitem");
    await expect(workers.filter({ hasText: SNAPSHOT_WORKER.name })).toHaveCount(1);

    const [cold] = daemon.accepted;
    expect(cold?.hello.lastSeq).toBeNull();
    // These two pin the stand-in's daemon-order contract (`swarmd-ws.ts`
    // `attach`) for a cold `hello`, not the frontend.
    expect(cold?.replayed).toEqual([]);
    expect(cold?.sent.slice(0, 2)).toEqual([
      expect.objectContaining({ frame: "ready", serverSeq: 1, version: 1 }),
      { frame: "replayEnd", seq: 1 },
    ]);

    daemon.publish([before.webviewWorker(AGENT_WORKER, "Live Worker")]);
    await expect(workers.filter({ hasText: "Live Worker" })).toHaveCount(1);
    await expect(workers.filter({ hasText: SNAPSHOT_WORKER.name })).toHaveCount(1);
  });

  test("the Recorder reads the log behind a cold attach and grows with live events", async ({
    page,
  }) => {
    const before = new EventLog();
    const daemon = await installSwarmd(page, {
      token: TOKEN,
      replies: { list_workers: [SNAPSHOT_WORKER] },
      log: [before.webviewWorker(SNAPSHOT_WORKER.id, SNAPSHOT_WORKER.name)],
    });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();
    await app.goTo("Recorder");
    const lanes = app.main.getByRole("region", { name: "Workers At The Playhead" });
    await expect(lanes.getByRole("button")).toHaveText([/^Snapshot Worker/]);
    expect(daemon.rpcs).toContainEqual({ cmd: "events_since", args: { afterSeq: 0, limit: 1 } });

    daemon.publish([{ ...before.webviewWorker(AGENT_WORKER, "Live Worker"), ts: Date.now() }]);
    await expect(lanes.getByRole("button", { name: /^Live Worker/ })).toBeVisible();
  });

  test("a dropped socket reconnects from lastSeq, and the replay loses and repeats nothing", async ({
    page,
  }) => {
    const events = new EventLog();
    const daemon = await installSwarmd(page, { token: TOKEN });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();

    const row = (n: number): string => `Replay Row ${n} Of 7.`;
    daemon.publish(events.agentWorker());
    const log = await openWorkerChat(app, AGENT_WORKER_NAME);
    const shown = daemon.publish(
      [1, 2, 3].map((n) => events.text(AGENT_WORKER, "turn-1", n, row(n))),
    );
    await expect(log.getByText(row(3), { exact: true })).toBeAttached();

    // The daemon goes away; the next three rows land in its log while no socket is open.
    await daemon.drop(1001, "Daemon Shutting Down.");
    const missed = daemon.publish(
      [4, 5, 6].map((n) => events.text(AGENT_WORKER, "turn-1", n, row(n))),
    );

    await expect.poll(() => daemon.accepted.length).toBe(2);
    const [, warm] = daemon.accepted;
    // The last seq the page saw: row 3, or a heartbeat after it that arrived before the drop.
    const lastSeq = warm?.hello.lastSeq;
    expect(lastSeq).toBeGreaterThanOrEqual(shown.at(-1) ?? Number.NaN);
    expect(lastSeq).toBeLessThan(missed[0] ?? Number.NaN);
    expect(warm?.replayed).toEqual(missed);

    daemon.publish([events.text(AGENT_WORKER, "turn-1", 7, row(7))]);
    for (const n of [1, 2, 3, 4, 5, 6, 7]) {
      await expect(log.getByText(row(n), { exact: true })).toHaveCount(1);
    }
    // A heartbeat that took a seq after row 6 and before this socket's
    // `ready` leaves the first live event past `replayEnd.seq + 1`: the
    // event bus buffers the live events (row 7 included) and asks
    // `events_since` once from `replayEnd.seq`, which holds nothing it has
    // not seen. Without such a heartbeat the live lane has no gap and
    // nothing is asked.
    const frames = warm?.sent.flatMap((f) => ("frame" in f ? [f] : [])) ?? [];
    const ready = frames.find((f) => f.frame === "ready");
    const replayEnd = frames.find((f) => f.frame === "replayEnd");
    if (ready?.frame !== "ready" || replayEnd?.frame !== "replayEnd") {
      throw new Error("the warm socket sent no ready or replayEnd");
    }
    expect(replayEnd.seq).toBe(missed.at(-1));
    const backfills = daemon.rpcs.filter((rpc) => rpc.cmd === "events_since");
    expect(backfills.map((rpc) => rpc.args)).toEqual(
      ready.serverSeq > replayEnd.seq ? [{ afterSeq: replayEnd.seq }] : [],
    );
  });

  // A daemon that is killed logs no `worker_killed`: only the list says it.
  test("a worker that the daemon lost while the socket was away leaves the page", async ({
    page,
  }) => {
    const events = new EventLog();
    const workers = [SNAPSHOT_WORKER, { ...SNAPSHOT_WORKER, id: AGENT_WORKER, name: "Survivor" }];
    const daemon = await installSwarmd(page, {
      token: TOKEN,
      replies: { list_workers: () => workers },
      log: [events.webviewWorker(SNAPSHOT_WORKER.id, SNAPSHOT_WORKER.name)],
    });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();
    await app.goTo("Workers");
    await app.main.getByRole("tab", { name: "List" }).click();
    const rows = app.main.getByRole("listitem");
    await expect(rows.filter({ hasText: SNAPSHOT_WORKER.name })).toHaveCount(1);

    workers.shift();
    await daemon.drop(1001, "Daemon Shutting Down.");

    await expect(rows.filter({ hasText: SNAPSHOT_WORKER.name })).toHaveCount(0);
    await expect(rows.filter({ hasText: "Survivor" })).toHaveCount(1);
  });

  // The daemon's event log is deleted while a tab is open. The tab's
  // `lastSeq` is past the new head, where the event bus would drop every new
  // event as already seen, so the transport reloads the page and the new
  // document attaches cold.
  test("a tab whose cursor is past a replaced log reloads and follows the new log", async ({
    page,
  }) => {
    const events = new EventLog();
    const daemon = await installSwarmd(page, {
      token: TOKEN,
      // Far enough ahead that the new log's heartbeats cannot reach it before the reconnect.
      log: [{ ...events.webviewWorker(SNAPSHOT_WORKER.id, SNAPSHOT_WORKER.name), seq: 1000 }],
    });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();
    await app.goTo("Workers");
    await app.main.getByRole("tab", { name: "List" }).click();
    const workers = app.main.getByRole("listitem");
    daemon.publish([events.webviewWorker(SNAPSHOT_WORKER.id, "Old Log Worker")]);
    await expect(workers.filter({ hasText: "Old Log Worker" })).toHaveCount(1);

    daemon.resetLog();
    await daemon.drop(1001, "Daemon Shutting Down.");
    await expect.poll(() => daemon.hellos.length).toBe(3);
    const [cold, stale, reloaded] = daemon.hellos;
    expect(cold?.lastSeq).toBeNull();
    expect(stale?.lastSeq).toBeGreaterThan(1000);
    expect(reloaded).toEqual({ frame: "hello", lastSeq: null, token: TOKEN });

    await app.waitUntilReady();
    await app.goTo("Workers");
    await app.main.getByRole("tab", { name: "List" }).click();
    daemon.publish([events.webviewWorker(AGENT_WORKER, "New Log Worker")]);
    await expect(workers.filter({ hasText: "New Log Worker" })).toHaveCount(1);
    await expect(workers.filter({ hasText: "Old Log Worker" })).toHaveCount(0);
  });

  // A refused token (close code 4401) fails the event bus's subscription with
  // `DaemonAuthError`, and the app keeps its toast up. The startup commands
  // fail with it too, without a socket: the transport never retries a refused
  // token, so the daemon sees exactly one `hello`. Opening the fresh link in
  // the same tab is a fragment navigation: the transport reloads the refused
  // page with the fragment in its URL, and the reloaded page stores and
  // scrubs the new token and connects.
  test("a refused token tells the user to reopen the swarmd link, and the fresh link connects in the same tab", async ({
    page,
  }) => {
    const daemon = await installSwarmd(page, { token: TOKEN });
    const app = new SwarmApp(page);
    await page.goto("/#t=a-stale-token");
    await app.waitUntilReady();

    const refusal = page.getByText(
      "The SWARM Daemon Rejected The Access Token. Reopen The Link Printed By swarmd.",
      { exact: true },
    );
    await expect(refusal).toBeVisible();
    expect(daemon.hellos).toEqual([{ frame: "hello", lastSeq: null, token: "a-stale-token" }]);
    expect(daemon.accepted).toEqual([]);
    expect(daemon.commands).toEqual([]);

    await page.goto(`/#t=${TOKEN}`);
    await expect
      .poll(() => daemon.hellos.map((hello) => hello.token))
      .toEqual(["a-stale-token", TOKEN]);
    await expect.poll(() => daemon.accepted.length).toBe(1);
    await app.waitUntilReady();
    await expect(refusal).toBeHidden();
    expect(new URL(page.url()).hash).toBe("");
  });

  // A daemon that restarts with a new token refuses the reconnect of a tab
  // that was working. No connect caller awaits that refusal, so the transport
  // reports it on `swarm://refused` and the app shows the first load's toast,
  // once; the reconnect loop stops.
  test("a token refused on a reconnect tells the user to reopen the swarmd link", async ({
    page,
  }) => {
    const daemon = await installSwarmd(page, { token: TOKEN });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();
    await expect.poll(() => daemon.accepted.length).toBe(1);

    daemon.rotateToken("a-token-minted-on-restart");
    await daemon.drop(1001, "Daemon Shutting Down.");

    const refusal = page.getByText(
      "The SWARM Daemon Rejected The Access Token. Reopen The Link Printed By swarmd.",
      { exact: true },
    );
    await expect(refusal).toBeVisible();
    await expect(refusal).toHaveCount(1);
    expect(daemon.accepted).toHaveLength(1);
    expect(daemon.hellos.slice(1).map((hello) => hello.token)).toEqual([TOKEN]);
  });
});

/** The agent worker as a cold attach lists it: Rust's `WorkerInfo`. */
const LISTED_AGENT = { ...SNAPSHOT_WORKER, id: AGENT_WORKER, name: AGENT_WORKER_NAME };

/** Rust's `AgentSessionSnapshot` of the session that `started` announced. */
function listedSession(started: DomainEventFrame | undefined, openPermissions: readonly unknown[]) {
  return {
    ...started?.payload,
    trustTier: "standard",
    startedAtMs: started?.ts,
    turn: { turnId: "t1", startedAtMs: started?.ts, cancelling: false },
    openPermissions,
  };
}

/** Rust's `OpenPermission` for a logged request, with its input whole or cut. */
function listedQuestion(event: DomainEventFrame, cut?: unknown) {
  const { requestId, turnId, toolUseId = null, tool, input, message } = event.payload;
  return {
    requestId,
    seq: event.seq,
    turnId,
    toolUseId,
    tool,
    input: cut ?? input,
    inputTruncated: cut !== undefined,
    message,
    askedAtMs: event.ts,
    expiresAtMs: null,
  };
}

/** The log's row for a question of turn `t1` that a person allowed. */
function allowed(events: EventLog, requestId: string): DomainEventFrame {
  return events.event("agent_permission_resolved", {
    workerId: AGENT_WORKER,
    turnId: "t1",
    requestId,
    decision: "allow",
    by: "user",
  });
}

test.describe("swarmd --serve-ui: an agent that is asking when the page loads", () => {
  test("the question is back after a reload, and Allow sends one answer", async ({ page }) => {
    const events = new EventLog();
    const session = events.agentWorker();
    const ask = events.pendingApproval(AGENT_WORKER, "t1");
    let open = true;
    const daemon: FakeSwarmd = await installSwarmd(page, {
      token: TOKEN,
      log: [...session, ask],
      replies: {
        list_workers: [LISTED_AGENT],
        list_agent_sessions: () =>
          agentSessions(daemon.headSeq, [
            listedSession(session[1], open ? [listedQuestion(ask)] : []),
          ]),
        agent_permission_respond: () => {
          open = false;
          daemon.publish([allowed(events, "req_t1")]);
          return { applied: true };
        },
      },
    });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();
    await page.reload();
    await app.waitUntilReady();

    const chat = await openWorkerChat(app, AGENT_WORKER_NAME);
    const request = chat.getByRole("group", { name: "Permission Request: Bash" });
    await expect(request).toContainText("git push origin swarm/lint-fixer");
    await answerRequest(request, "Allow");

    await expect(request).toContainText("Allowed");
    expect(daemon.rpcs.filter((rpc) => rpc.cmd === "agent_permission_respond")).toEqual([
      {
        cmd: "agent_permission_respond",
        args: { workerId: AGENT_WORKER, requestId: "req_t1", decision: "allow" },
      },
    ]);
  });

  test("a Codex file change shows its own patch before Allow can be pressed", async ({ page }) => {
    const events = new EventLog();
    const [spawned, started] = events.agentWorker();
    if (!spawned || !started) throw new Error("agentWorker() gave no session");
    const codex = { ...started, payload: { ...started.payload, provider: "codex" } };
    const call = events.event("agent_tool_call", {
      workerId: AGENT_WORKER,
      turnId: "t1",
      toolUseId: "patch-1",
      name: "fileChange",
      input: { changes: [{ path: "/work/repo/src/lib/other.ts", kind: "update" }] },
    });
    const ask = events.event("agent_permission_request", {
      workerId: AGENT_WORKER,
      turnId: "t1",
      requestId: "7",
      tool: "fileChange",
      input: {
        itemId: "patch-1",
        changes: [{ path: "/work/repo/src/lib/format.ts", kind: "update" }],
      },
    });
    const daemon: FakeSwarmd = await installSwarmd(page, {
      token: TOKEN,
      log: [spawned, codex, call, ask],
      replies: {
        list_workers: [LISTED_AGENT],
        list_agent_sessions: () =>
          agentSessions(daemon.headSeq, [listedSession(codex, [listedQuestion(ask)])]),
      },
    });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();

    const chat = await openWorkerChat(app, AGENT_WORKER_NAME);
    const request = chat.getByRole("group", { name: "Permission Request: fileChange" });
    await expect(request).toContainText("/work/repo/src/lib/format.ts");
    await expect(request).not.toContainText("other.ts");
    await answerRequest(request, "Allow");

    await expect(request).toContainText("Allowed");
  });

  test("a 200 KiB request cannot be allowed until all of it was read and shown", async ({
    page,
  }) => {
    const events = new EventLog();
    const session = events.agentWorker();
    const content = `${"x".repeat(200 * 1024)}THE END`;
    const ask = events.event("agent_permission_request", {
      workerId: AGENT_WORKER,
      turnId: "t1",
      requestId: "r1",
      tool: "Write",
      input: { file_path: "/work/repo/big.txt", content },
    });
    const part = { file_path: "/work/repo/big.txt", content: content.slice(0, 60_000) };
    const daemon: FakeSwarmd = await installSwarmd(page, {
      token: TOKEN,
      log: [...session, ask],
      replies: {
        list_workers: [LISTED_AGENT],
        list_agent_sessions: () =>
          agentSessions(daemon.headSeq, [listedSession(session[1], [listedQuestion(ask, part)])]),
      },
    });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();

    const chat = await openWorkerChat(app, AGENT_WORKER_NAME);
    const request = chat.getByRole("group", { name: "Permission Request: Write" });
    const allow = request.getByRole("button", { name: "Allow" });
    // Every character past the first 500 of the whole value is counted, so the whole value is here.
    await expect(request).toContainText(`${content.length - 500} More Characters`);
    await expect(request.getByRole("button", { name: "Deny" })).toBeEnabled();
    await expect(allow).toBeDisabled();

    await request.getByRole("button", { name: "Show All" }).click();
    await expect(request).toContainText("THE END");
    await readRequest(request);
    await expect(allow).toBeEnabled();
  });

  test("a daemon too old for the list still attaches, and a live question can be answered", async ({
    page,
  }) => {
    const events = new EventLog();
    const daemon = await installSwarmd(page, {
      token: TOKEN,
      unknown: ["list_agent_sessions"],
      replies: { list_workers: [LISTED_AGENT] },
    });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();
    await expect.poll(() => daemon.commands).toContain("list_agent_sessions");

    daemon.publish([...events.agentWorker(), events.pendingApproval(AGENT_WORKER, "t1")]);

    const chat = await openWorkerChat(app, AGENT_WORKER_NAME);
    const request = chat.getByRole("group", { name: "Permission Request: Bash" });
    await answerRequest(request, "Deny");
    await expect(request).toContainText("Denied");
    // The refusal is an answer: a list that failed to be read would have been asked for again by now.
    expect(daemon.commands.filter((cmd) => cmd === "list_agent_sessions")).toHaveLength(1);
  });
});

test.describe("swarmd --serve-ui: a turn from its message to its ending", () => {
  test("closes a question that another window answered, and says how it went", async ({
    page,
    pageErrors,
  }) => {
    const events = new EventLog();
    const daemon = await installSwarmd(page, {
      token: TOKEN,
      replies: { list_workers: [LISTED_AGENT] },
    });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();

    // A second window on the same daemon. The first one stays open to the end:
    // its `close` stops the daemon's heartbeat.
    const second = await page.context().newPage();
    second.on("pageerror", (error) => pageErrors.push(error));
    await second.routeWebSocket(/\/ws$/, (route) => daemon.accept(route));
    const other = new SwarmApp(second);
    await second.goto(`/#t=${TOKEN}`);
    await other.waitUntilReady();
    await expect
      .poll(() => daemon.commands.filter((cmd) => cmd === "list_agent_sessions"))
      .toHaveLength(2);

    daemon.publish(events.agentWorker());
    const chat = await openWorkerChat(app, AGENT_WORKER_NAME);
    const otherChat = await openWorkerChat(other, AGENT_WORKER_NAME);

    await page.bringToFront();
    await sendChatMessage(app, "Push The Branch");
    const recorded = (): DomainEventFrame | undefined =>
      daemon.accepted[0]?.sent
        .filter((frame) => "type" in frame)
        .find((frame) => frame.type === "agent_turn_requested");
    await expect.poll(recorded).toBeDefined();
    const { requestId, clientRequestId } = recorded()?.payload ?? {};
    expect(clientRequestId).toEqual(expect.any(String));
    daemon.publish([
      events.event("agent_turn_dispatched", { workerId: AGENT_WORKER, turnId: "t1", requestId }),
      events.pendingApproval(AGENT_WORKER, "t1"),
    ]);

    const name = "Permission Request: Bash";
    const request = chat.getByRole("group", { name });
    const otherRequest = otherChat.getByRole("group", { name });
    await expect(otherRequest.getByRole("button", { name: "Allow" })).toBeVisible();
    await answerRequest(request, "Allow");
    await expect(request).toContainText("Allowed");
    // Nothing told the other window yet.
    await expect(otherRequest).toContainText("Permission Requested");

    daemon.publish([allowed(events, "req_t1")]);
    await expect(otherRequest).toContainText("Allowed");
    await expect(otherRequest.getByRole("button")).toHaveCount(0);

    daemon.publish([
      events.event("agent_turn_settled", {
        workerId: AGENT_WORKER,
        turnId: "t1",
        requestId,
        status: "ok",
        durationMs: 1200,
      }),
    ]);
    await expect(chat.getByText("Turn Complete")).toBeVisible();
    await expect(otherChat.getByText("Turn Complete")).toBeVisible();
    await expect(chat.getByText("Working…")).toHaveCount(0);
    await expect(otherRequest).toContainText("Allowed");

    // One message and one answer reached the daemon, both from the first window.
    expect(daemon.rpcs.filter((rpc) => rpc.cmd.startsWith("agent_"))).toEqual([
      {
        cmd: "agent_send_turn",
        args: {
          workerId: AGENT_WORKER,
          prompt: "Push The Branch",
          clientRequestId,
        },
      },
      {
        cmd: "agent_permission_respond",
        args: { workerId: AGENT_WORKER, requestId: "req_t1", decision: "allow" },
      },
    ]);
  });

  // A daemon of 0.14.1: both commands answer `null`, and no event says that a
  // message was recorded, that its turn began or how a question ended.
  test("still sends, answers and finishes with a daemon that says nothing more", async ({
    page,
  }) => {
    const events = new EventLog();
    const daemon = await installSwarmd(page, {
      token: TOKEN,
      replies: {
        list_workers: [LISTED_AGENT],
        agent_send_turn: null,
        agent_permission_respond: null,
      },
    });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();
    await expect.poll(() => daemon.commands).toContain("list_agent_sessions");

    daemon.publish(events.agentWorker());
    const chat = await openWorkerChat(app, AGENT_WORKER_NAME);
    await sendChatMessage(app, "Push The Branch");
    await expect(chat.getByText("Push The Branch")).toBeVisible();
    await expect.poll(() => daemon.commands).toContain("agent_send_turn");

    daemon.publish([
      events.text(AGENT_WORKER, "t1", 0, "Pushing It Now."),
      events.pendingApproval(AGENT_WORKER, "t1"),
    ]);
    const request = chat.getByRole("group", { name: "Permission Request: Bash" });
    await answerRequest(request, "Allow");
    await expect(request).toContainText("Allowed");
    await expect(request.getByRole("button")).toHaveCount(0);

    daemon.publish([
      events.event("agent_turn_settled", {
        workerId: AGENT_WORKER,
        turnId: "t1",
        status: "ok",
        error: null,
        costUsd: null,
        usage: null,
        durationMs: 1200,
        numTurns: null,
      }),
    ]);
    await expect(chat.getByText("Turn Complete")).toBeVisible();
    await expect(chat.getByText("Pushing It Now.")).toBeVisible();
    await expect(request).toContainText("Allowed");
    await expect(chat.getByText(/Not Sent|Turn Failed|Working…/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel Turn" })).toHaveCount(0);
  });
});
