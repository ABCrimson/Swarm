import { expect, SwarmApp, test } from "./fixtures.ts";
import { installSwarmd } from "./swarmd-ws.ts";
import { AGENT_WORKER, AGENT_WORKER_NAME, EventLog, openWorkerChat } from "./transcript.ts";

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
