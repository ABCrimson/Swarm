import { expect, SwarmApp, test } from "./fixtures.ts";
import { allow, command, showEnd } from "./shell.ts";
import { installSwarmd } from "./swarmd-ws.ts";
import { AGENT_WORKER, AGENT_WORKER_NAME, EventLog } from "./transcript.ts";

// Threads in the bundle that `swarmd --serve-ui` serves: a question that comes
// over the daemon's socket is held, read and answered there, once.

const TOKEN = "e2e-daemon-token";
const LINES = Array.from({ length: 40 }, (_, i) => `echo "Step ${i + 1} Of 40"`).join("\n");

test("a question from the daemon is read to its end, answered once, and the thread goes on", async ({
  page,
}) => {
  const events = new EventLog();
  const daemon = await installSwarmd(page, { token: TOKEN });
  const app = new SwarmApp(page);
  await page.goto(`/#t=${TOKEN}`);
  await app.waitUntilReady();
  const ask = {
    workerId: AGENT_WORKER,
    turnId: "turn-1",
    requestId: "req-1",
    tool: "Bash",
    input: { command: LINES },
  };
  const now = Date.now();
  daemon.publish(
    [
      ...events.agentWorker(),
      events.text(AGENT_WORKER, "turn-1", 0, "Forty steps, then I am done."),
      events.event("agent_permission_request", ask),
    ].map((event) => ({ ...event, ts: now })),
  );
  await app.nav.getByRole("button", { name: "Threads" }).click();
  const rail = page.getByRole("navigation", { name: "Threads" });
  await rail.getByRole("button", { name: AGENT_WORKER_NAME }).click();
  const tile = page.locator("[data-tile]");
  await expect(command(tile)).toBeFocused();
  await expect(allow(tile)).toHaveAttribute("aria-disabled", "true");
  await showEnd(tile);
  await expect(allow(tile)).not.toHaveAttribute("aria-disabled", "true");
  await allow(tile).click();
  await expect(allow(tile)).toHaveCount(0);

  const sent = (cmd: string) => daemon.rpcs.filter((rpc) => rpc.cmd === cmd);
  await expect
    .poll(() => sent("agent_permission_respond"))
    .toEqual([
      {
        cmd: "agent_permission_respond",
        args: { workerId: AGENT_WORKER, requestId: "req-1", decision: "allow" },
      },
    ]);
  // A message to a turn that runs would wait for it in this browser.
  const end = {
    workerId: AGENT_WORKER,
    turnId: "turn-1",
    status: "ok",
    durationMs: 1,
    numTurns: 1,
  };
  daemon.publish([{ ...events.event("agent_turn_settled", end), ts: Date.now() }]);
  const box = tile.getByRole("textbox", { name: "Message" });
  await expect(tile.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await box.fill("Then the release notes");
  await box.press("Enter");
  await expect
    .poll(() => sent("agent_send_turn"))
    .toEqual([
      {
        cmd: "agent_send_turn",
        args: {
          workerId: AGENT_WORKER,
          prompt: "Then the release notes",
          clientRequestId: expect.any(String),
        },
      },
    ]);
});
