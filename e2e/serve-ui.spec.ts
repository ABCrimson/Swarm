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
    daemon.publish([1, 2, 3].map((n) => events.text(AGENT_WORKER, "turn-1", n, row(n))));
    await expect(log.getByText(row(3), { exact: true })).toBeAttached();
    const lastSeen = daemon.headSeq;

    // The daemon goes away; the next three rows land in its log while no socket is open.
    await daemon.drop(1001, "Daemon Shutting Down.");
    daemon.publish([4, 5, 6].map((n) => events.text(AGENT_WORKER, "turn-1", n, row(n))));

    await expect.poll(() => daemon.accepted.length).toBe(2);
    const [, warm] = daemon.accepted;
    expect(daemon.hellos.at(-1)).toEqual({ frame: "hello", lastSeq: lastSeen, token: TOKEN });
    expect(warm?.replayed).toEqual([lastSeen + 1, lastSeen + 2, lastSeen + 3]);

    daemon.publish([events.text(AGENT_WORKER, "turn-1", 7, row(7))]);
    for (const n of [1, 2, 3, 4, 5, 6, 7]) {
      await expect(log.getByText(row(n), { exact: true })).toHaveCount(1);
    }
    // No backfill was needed: the replay left no gap for the event bus to fill.
    expect(daemon.commands).not.toContain("events_since");
  });

  // Product defect: a refused token (close code 4401) rejects every command
  // with `DaemonAuthError`, whose message tells the user to reopen the link
  // swarmd printed, but nothing renders it: the hooks that call those commands
  // only log it to the console, so the user sees an empty dashboard that looks
  // like an idle daemon. That the transport then stops reconnecting is
  // covered by `src/lib/transport.test.ts`.
  test.fail("a refused token tells the user to reopen the swarmd link", async ({ page }) => {
    await installSwarmd(page, { token: TOKEN });
    const app = new SwarmApp(page);
    await page.goto("/#t=a-stale-token");
    await app.waitUntilReady();
    await expect(page.getByText(/Rejected The Access Token/)).toBeVisible();
  });

  // `test.fail` above passes on any failure, so it cannot tell the defect
  // from a bundle that never sends `hello` or a daemon that accepts the
  // token. This pins the defect's own signature: the stale token reaches
  // `hello`, the daemon refuses it before `ready`, and nothing says so. It
  // fails if the token stops reaching the daemon, and when the defect is fixed.
  test("a refused token reaches hello, is refused, and is not shown (the open defect)", async ({
    page,
  }) => {
    const daemon = await installSwarmd(page, { token: TOKEN });
    const app = new SwarmApp(page);
    await page.goto("/#t=a-stale-token");
    await app.waitUntilReady();
    await expect
      .poll(() => daemon.hellos)
      .toEqual([{ frame: "hello", lastSeq: null, token: "a-stale-token" }]);
    expect(daemon.accepted).toEqual([]);
    await expect(page.getByText(/Rejected The Access Token/)).toHaveCount(0);
  });
});
