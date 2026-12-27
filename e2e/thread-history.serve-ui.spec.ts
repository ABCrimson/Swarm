import { expect, SwarmApp, test } from "./fixtures.ts";
import { installSwarmd, type SwarmdScript } from "./swarmd-ws.ts";
import { AGENT_WORKER, AGENT_WORKER_NAME, EventLog } from "./transcript.ts";

// A thread whose beginning lies before the newest page of the daemon's log is
// read by itself, and from a daemon too old for that through the whole log.

const TOKEN = "e2e-daemon-token";
const OTHER = "c0000000-0000-4000-8000-0000000000c3";
const FIRST_WORDS = "The Very First Words";

const row = (id: string, name: string) => ({
  id,
  name,
  state: "running",
  pid: 4242,
  startedAt: 0,
  worktreePath: null,
  branch: null,
  lastShippedSeq: null,
  lastShippedCommit: null,
  windowsBuild: null,
});

function oldThread(): NonNullable<SwarmdScript["log"]> {
  const events = new EventLog();
  return [
    ...events.agentWorker(),
    events.text(AGENT_WORKER, "turn-1", 0, FIRST_WORDS),
    events.event("agent_turn_settled", {
      workerId: AGENT_WORKER,
      turnId: "turn-1",
      status: "ok",
      durationMs: 1000,
    }),
    ...events.agentWorker(OTHER, "Busy Worker"),
    ...Array.from({ length: 5200 }, (_, n) => events.text(OTHER, "turn-2", n, `Line ${n + 1}`)),
  ];
}

const LISTED = { list_workers: [row(AGENT_WORKER, AGENT_WORKER_NAME), row(OTHER, "Busy Worker")] };

for (const { name, script, reads } of [
  { name: "by itself", script: { threadPage: 2 }, reads: "worker_events" },
  {
    name: "through the whole log, from a daemon that cannot read one thread",
    script: { unknown: ["worker_events"] },
    reads: "events_since",
  },
] as const) {
  test(`an old thread is read back to its first words ${name}`, async ({ page }) => {
    const daemon = await installSwarmd(page, {
      token: TOKEN,
      log: oldThread(),
      replies: LISTED,
      ...script,
    });
    const app = new SwarmApp(page);
    await page.goto(`/#t=${TOKEN}`);
    await app.waitUntilReady();
    await app.nav.getByRole("button", { name: "Threads" }).click();
    const rail = page.getByRole("navigation", { name: "Threads" });
    const thread = rail.getByRole("button", { name: AGENT_WORKER_NAME });
    await expect(thread).toBeVisible();
    const asked = (cmd: string) => daemon.commands.filter((sent) => sent === cmd).length;
    await thread.click();
    const tile = page.locator("[data-tile]");
    const more = tile.getByRole("button", { name: "Load Earlier Turns" });
    const words = tile.getByText(FIRST_WORDS);
    // It stands there once the newest events of the whole log are in, which takes several reads.
    await expect(more).toBeVisible();
    const before = asked("events_since");
    await expect(async () => {
      if (await more.isVisible()) await more.click({ timeout: 1000 });
      await expect(more).toHaveCount(0, { timeout: 500 });
    }).toPass();
    await expect(words).toBeVisible();
    if (reads === "worker_events") expect(asked("events_since")).toBe(before);
    else expect(asked("events_since")).toBeGreaterThan(before);

    // What was loaded is there when the thread is opened again.
    await rail.getByRole("button", { name: "Busy Worker" }).click();
    await expect(words).toHaveCount(0);
    await thread.click();
    await expect(words).toBeVisible();
    await expect(more).toHaveCount(0);
  });
}
