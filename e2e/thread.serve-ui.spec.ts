import { expect, SwarmApp, test } from "./fixtures.ts";
import { allow, command, showEnd } from "./shell.ts";
import { agentSessions, type FakeSwarmd, installSwarmd, listedSession } from "./swarmd-ws.ts";
import type { DomainEventFrame } from "./tauri-ipc.ts";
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
test("a message waits in the browser that wrote it, goes out once over the socket, and what is settled is written to the daemon", async ({
  page,
}) => {
  const events = new EventLog();
  const daemon = await installSwarmd(page, { token: TOKEN });
  const app = new SwarmApp(page);
  await page.goto(`/#t=${TOKEN}`);
  await app.waitUntilReady();
  const publish = (list: readonly DomainEventFrame[]): void => {
    daemon.publish(list.map((event) => ({ ...event, ts: Date.now() })));
  };
  publish([...events.agentWorker(), events.text(AGENT_WORKER, "turn-1", 0, "On it.")]);
  await app.nav.getByRole("button", { name: "Threads" }).click();
  const rail = page.getByRole("navigation", { name: "Threads" });
  const row = rail.getByRole("button", { name: AGENT_WORKER_NAME });
  await row.click();
  const tile = page.locator("[data-tile]");
  const box = tile.getByRole("textbox", { name: "Message" });
  await box.fill("Then the release notes");
  await box.press("Enter");
  const queue = tile.getByRole("region", { name: "Queued Messages" });
  await expect(queue).toContainText("Then the release notes");
  const sent = (cmd: string) => daemon.rpcs.filter((rpc) => rpc.cmd === cmd);
  expect(sent("agent_send_turn")).toEqual([]);

  const end = {
    workerId: AGENT_WORKER,
    turnId: "turn-1",
    status: "ok",
    durationMs: 1,
    numTurns: 1,
  };
  publish([events.event("agent_turn_settled", end)]);
  await expect.poll(() => sent("agent_send_turn")).toHaveLength(1);
  await expect(queue).toHaveCount(0);
  const { requestId } =
    daemon.accepted[0]?.sent
      .filter((frame) => "type" in frame)
      .find(({ type }) => type === "agent_turn_requested")?.payload ?? {};
  publish([
    events.event("agent_turn_dispatched", {
      workerId: AGENT_WORKER,
      turnId: "turn-2",
      requestId,
    }),
    events.text(AGENT_WORKER, "turn-2", 0, "Done."),
    events.event("agent_turn_settled", { ...end, turnId: "turn-2" }),
  ]);
  // A thread that works cannot be settled, so the key waits until the page has heard the end.
  await expect(tile.locator(".turn", { hasText: "Done." })).toContainText("Answered");
  await row.focus();
  await page.keyboard.press("s");
  await expect(rail.getByRole("button", { name: "Settled, 1" })).toBeVisible();
  await expect
    .poll(() => sent("write_config").map(({ args: { key } }) => key))
    .toContain("thread_facts");
  expect(sent("agent_send_turn")).toHaveLength(1);
});

test("over plain http from another machine the app begins, and a window sends its own queue", async ({
  page,
  baseURL,
}) => {
  // A host that is not this one gives no secure context: no `crypto.randomUUID`, no Web Locks, no WebGPU.
  const host = "http://swarm.test";
  await page.route(`${host}/**`, async (route) => {
    const url = route
      .request()
      .url()
      .replace(host, baseURL ?? "");
    await route.fulfill({ response: await route.fetch({ url }) });
  });
  // As a person has it: the particles ask for WebGPU, and the log says why they are off.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const events = new EventLog();
  const daemon = await installSwarmd(page, { token: TOKEN });
  const app = new SwarmApp(page);
  await page.goto(`${host}/#t=${TOKEN}`);
  await app.waitUntilReady();
  expect(await page.evaluate(() => isSecureContext || "locks" in navigator)).toBe(false);
  // What the page calls unguarded was filled in before it began.
  expect(await page.evaluate(() => crypto.randomUUID())).toMatch(/^[\da-f-]{36}$/);
  daemon.publish(
    [...events.agentWorker(), events.text(AGENT_WORKER, "turn-1", 0, "On it.")].map((event) => ({
      ...event,
      ts: Date.now(),
    })),
  );
  await app.nav.getByRole("button", { name: "Threads" }).click();
  await page
    .getByRole("navigation", { name: "Threads" })
    .getByRole("button", { name: AGENT_WORKER_NAME })
    .click();
  const tile = page.locator("[data-tile]");
  const box = tile.getByRole("textbox", { name: "Message" });
  await box.fill("Then the release notes");
  await box.press("Enter");
  await expect(tile.getByRole("region", { name: "Queued Messages" })).toContainText(
    "Then the release notes",
  );
  const end = {
    workerId: AGENT_WORKER,
    turnId: "turn-1",
    status: "ok",
    durationMs: 1,
    numTurns: 1,
  };
  daemon.publish([{ ...events.event("agent_turn_settled", end), ts: Date.now() }]);
  await expect
    .poll(() => daemon.rpcs.filter(({ cmd }) => cmd === "agent_send_turn").length)
    .toBe(1);
  await expect(page.getByText("Something Went Wrong")).toHaveCount(0);
});

test("a server that is gone is said in one line, nothing claims to run meanwhile, and a short loss is not said", async ({
  page,
}) => {
  const events = new EventLog();
  const [spawned, started] = events.agentWorker().map((event) => ({ ...event, ts: Date.now() }));
  if (spawned === undefined || started === undefined) throw new Error("No agent worker");
  const daemon: FakeSwarmd = await installSwarmd(page, {
    token: TOKEN,
    replies: {
      list_agent_sessions: () =>
        agentSessions(daemon.headSeq, [listedSession(started, [], "turn-1")]),
    },
  });
  const app = new SwarmApp(page);
  await page.goto(`/#t=${TOKEN}`);
  await app.waitUntilReady();
  const text = events.text(AGENT_WORKER, "turn-1", 0, "On it.");
  daemon.publish([spawned, started, { ...text, ts: Date.now() }]);
  await app.nav.getByRole("button", { name: "Threads" }).click();
  const rail = page.getByRole("navigation", { name: "Threads" });
  await rail.getByRole("button", { name: AGENT_WORKER_NAME }).click();
  const tile = page.locator("[data-tile]");
  await tile.getByRole("textbox", { name: "Message" }).fill("Then the release notes");
  await page.keyboard.press("Enter");
  const line = page.locator(".server");
  await line.evaluate((box) => {
    const said: string[] = [];
    new MutationObserver(() => said.push(box.textContent)).observe(box, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    Object.assign(window, { said });
  });
  const said = () => page.evaluate(() => Reflect.get(window, "said"));

  await daemon.drop(1011, "Replay Failed");
  await expect.poll(() => daemon.accepted.length).toBe(2);
  await expect(tile.getByText(/^Working/)).toBeVisible();
  expect(await said()).toEqual([]);

  await daemon.goAway();
  await expect(line).toHaveText(/^The Server Is Away\. Last Heard \d\d:\d\d\. Trying Again$/);
  await expect(
    tile.getByText(/^Last Heard \d\d:\d\d, In The Middle Of This Turn\.$/),
  ).toBeVisible();
  await expect(tile.getByText("Waits. The Server Is Away")).toBeVisible();
  await expect(rail.getByRole("region", { name: "Was Working" })).toBeVisible();
  await expect(page.locator(".shell")).not.toContainText(/Working \d|Sent From This Window/);
  daemon.comeBack();
  await expect(line).toHaveText("The Server Is Back", { timeout: 20_000 });
  await expect(tile.getByText(/^Working/)).toBeVisible();
  await expect(line).toBeEmpty({ timeout: 10_000 });
  expect(await said()).toHaveLength(3);
});

test("the seven pages open from the foot of the list, and say what a browser cannot do", async ({
  page,
}) => {
  await installSwarmd(page, { token: TOKEN });
  const app = new SwarmApp(page);
  await page.goto(`/#t=${TOKEN}`);
  await app.waitUntilReady();
  await app.nav.getByRole("button", { name: "Threads" }).click();
  const rail = page.getByRole("navigation", { name: "Threads" });
  const open = async (title: string) => {
    await rail.getByRole("button", { name: "Pages" }).click();
    await page.getByRole("menu", { name: "Pages" }).getByRole("menuitem", { name: title }).click();
    const view = page.getByRole("main", { name: title, exact: true });
    await expect(view.getByRole("heading", { level: 1, name: title })).toBeVisible();
    return view;
  };
  for (const title of ["Swarm", "Recorder", "Sessions", "Settings"]) await open(title);
  // A tool is kept in a file of the desktop app: none is taken here that a reload would lose.
  const tools = await open("Tools");
  await expect(tools.getByRole("region", { name: "Yours" })).toContainText(
    "Available In The Desktop App Only",
  );
  await expect(tools.getByRole("button")).toHaveCount(0);
  await expect(await open("Workspace")).toContainText(
    "Files Of A Project Can Be Read In The Desktop App Only",
  );
  await expect(await open("Diagnostics")).toContainText("Available In The Desktop App Only");
});
