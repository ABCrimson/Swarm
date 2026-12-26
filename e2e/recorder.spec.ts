import type { Page } from "@playwright/test";
import { recordedNight } from "#test/recorded-night";
import { routeAnthropic } from "./anthropic-stream.ts";
import { expect, SwarmApp, test } from "./fixtures.ts";
import { type DomainEventFrame, emitEvents, installTauriIpc } from "./tauri-ipc.ts";
import {
  answerRequest,
  CHAT_WORKER_NAME,
  EventLog,
  openWorkerChat,
  sendChatMessage,
} from "./transcript.ts";

// The Recorder in the desktop bundle, over the IPC fixture with a log behind
// `events_since`: what the page does with the app around it (the store's
// worker list, the event bus, navigation, the record of the last absence).
// The strip itself is covered by `Recorder.browser.test.tsx`.

const night = recordedNight();
const MINUTE = 60_000;

/** The night, moved so that it ended a minute ago. */
function nightLog(): DomainEventFrame[] {
  const by = Date.now() - MINUTE - (night.events.at(-1)?.ts ?? 0);
  return night.events.map(({ payload, ts, ...event }) => ({
    ...event,
    ts: ts + by,
    payload: { ...(payload as object) },
  }));
}

/** `list_workers` for the workers of the night that were never killed or seen to exit. */
const LIVE = (["Night Desk", "CSV Importer", "Search Index"] as const).map((name) => ({
  id: night.workers[name],
  name,
  state: "running",
  pid: 4000,
  startedAt: 1_762_761_600,
  worktreePath: null,
  branch: null,
}));

async function openRecorder(page: Page, log: readonly DomainEventFrame[]): Promise<SwarmApp> {
  await installTauriIpc(page, { replies: { list_workers: LIVE }, log });
  const app = new SwarmApp(page);
  await app.open();
  await app.goTo("Recorder");
  return app;
}

test.describe("Recorder", () => {
  test("names who waits on you, says what the time away held, and opens the worker", async ({
    page,
  }) => {
    const log = nightLog();
    // The window was last in view 40 minutes before the end of the night.
    const left = (log.at(-1)?.ts ?? 0) - 40 * MINUTE;
    await page.addInitScript((seen) => {
      localStorage.setItem("swarm.recorder.absence", JSON.stringify({ seen }));
    }, left);
    const { main } = await openRecorder(page, log);

    const brief = main.getByRole("region", { name: "What Needs You" });
    await expect(brief.getByRole("heading")).toHaveText("Search Index Is Waiting On You");
    await expect(brief).toContainText("You Were Away 41 min.");
    await brief.getByRole("button", { name: "Open Search Index" }).click();
    await expect(new SwarmApp(page).heading("Workers")).toBeVisible();
    await expect(page.getByRole("complementary").filter({ hasText: "Search Index" })).toBeVisible();
  });

  // Every spec runs with reduced motion, which gives each element a transition: a
  // colour read as that starts is the one before it, and the strip is then one near-black.
  test("draws the turns of a lane apart from the bare lane", async ({ page }) => {
    const { main } = await openRecorder(page, nightLog());
    const lane = main.getByRole("button", { name: /^Night Desk/ });
    const canvas = main.getByRole("group", { name: "Recording" }).locator("canvas").first();
    /** How far apart the darkest and the brightest green along the middle of the lane are, of 255. */
    const contrast = async () => {
      const [row, strip] = [await lane.boundingBox(), await canvas.boundingBox()];
      if (row === null || strip === null) return 0;
      const share = (row.y + row.height / 2 - strip.y) / strip.height;
      return canvas.evaluate((element, at) => {
        if (!(element instanceof HTMLCanvasElement)) throw new Error("the strip is a canvas");
        const { width, height } = element;
        const line = element.getContext("2d")?.getImageData(0, Math.round(height * at), width, 1);
        const greens = line?.data.filter((_, i) => i % 4 === 1) ?? [0];
        return Math.max(...greens) - Math.min(...greens);
      }, share);
    };
    await expect.poll(contrast).toBeGreaterThan(40);
  });

  test("names a worker whose webview chat asks, which the log does not hold", async ({ page }) => {
    const spawned = { ...new EventLog().webviewWorker(), ts: Date.now() - MINUTE };
    const { workerId } = spawned.payload;
    await installTauriIpc(page, {
      config: { anthropic_api_key: "sk-ant-e2e" },
      replies: {
        agent_turn_started: 2,
        list_workers: [{ ...LIVE[0], id: workerId, name: CHAT_WORKER_NAME }],
      },
      log: [spawned],
    });
    await routeAnthropic(page);
    const app = new SwarmApp(page);
    await app.open();
    await openWorkerChat(app, CHAT_WORKER_NAME);
    await sendChatMessage(app, "Now read the file");
    await expect(page.getByRole("group", { name: "Approve read_file" })).toBeVisible();

    await app.goTo("Recorder");
    const brief = app.main.getByRole("region", { name: "What Needs You" });
    await expect(brief.getByRole("heading")).toHaveText("Chat Worker Asks You In Its Chat");
    await expect(brief).not.toContainText("Waiting On You");
    const counts = "1 Waiting On You, 0 Working";
    await expect(app.main.getByText(counts, { exact: true })).toBeVisible();
    const grip = app.main.getByRole("slider", { name: "Playhead" });
    await expect(grip).toHaveAttribute("aria-valuetext", new RegExp(counts));
    await grip.press("End");
    await expect(app.main.getByRole("status")).toContainText(counts);

    await page.setViewportSize({ width: 800, height: 800 });
    await expect(app.main.getByText("1 Waiting, 0 Working", { exact: true })).toBeVisible();

    await brief.getByRole("button", { name: "Open Chat Worker" }).click();
    await expect(page.getByRole("tab", { name: "AI Chat" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.getByRole("group", { name: "Approve read_file" })).toBeVisible();
  });

  test("stops saying that a worker waits once you allowed it, before its result and after", async ({
    page,
  }) => {
    const log = nightLog();
    // The night, moved so that the question is an hour old: the silence counts from the answer, not from there.
    const asked = log.find(({ seq }) => seq === night.seqOf("stillWaiting"));
    if (asked === undefined) throw new Error("the night ends with a question");
    const by = Date.now() - 60 * MINUTE - asked.ts;
    const old = log.map((event) => ({ ...event, ts: event.ts + by }));
    const { workerId } = asked.payload;
    const { main } = await openRecorder(page, old);
    const brief = main.getByRole("region", { name: "What Needs You" });
    await expect(brief.getByRole("heading")).toHaveText("Search Index Is Waiting On You");
    // The window that was open all along holds the chat with the question.
    await emitEvents(
      page,
      old.filter(
        ({ payload: { workerId: of }, type }) => of === workerId && type.startsWith("agent_"),
      ),
    );
    await expect(brief.getByRole("heading")).toHaveText("Search Index Is Waiting On You");

    await brief.getByRole("button", { name: "Open Search Index" }).click();
    const panel = page.getByRole("complementary", { name: "Worker Details" });
    const request = panel.getByRole("group", { name: /^Permission Request/ }).last();
    await answerRequest(request, "Allow");
    await expect(request.getByText("Allowed", { exact: true })).toBeVisible();

    await new SwarmApp(page).goTo("Recorder");
    await expect(brief).toContainText("Nothing Is Waiting On You");
    await expect(brief).not.toContainText("Search Index");
    await expect(main.getByText("Nobody Waiting, 1 Working", { exact: true })).toBeVisible();
    const lane = main.getByRole("button", { name: /^Search Index/ });
    await expect(lane).toHaveAttribute("title", /Running pnpm migrate/);

    // The result comes 30 minutes after the answer. The time between was no wait, then or now.
    const { payload: call } =
      old.findLast(
        ({ seq, type, payload: { workerId: of } }) =>
          seq < asked.seq && type === "agent_tool_call" && of === workerId,
      ) ?? {};
    if (call === undefined) throw new Error("the question is about a call");
    const { turnId, toolUseId } = call;
    await emitEvents(page, [
      {
        seq: (old.at(-1)?.seq ?? 0) + 1,
        ts: Date.now() + 30 * MINUTE,
        type: "agent_tool_result",
        payload: { workerId, turnId, toolUseId, content: "Migrated", isError: false },
      },
    ]);
    const grip = main.getByRole("slider", { name: "Playhead" });
    await expect(grip).toHaveAttribute("aria-valuetext", /Nobody Waiting, 1 Working/);
    await grip.press("End");
    for (let minute = 0; minute < 10; minute++) await grip.press("Shift+ArrowLeft");
    await expect(grip).toHaveAttribute("aria-valuetext", /Nobody Waiting/);
    await expect(lane).not.toHaveAttribute("title", /Waiting On You/);
    await main.getByRole("button", { name: "List", exact: true }).click();
    const row = main
      .getByRole("row")
      .filter({ hasText: "Search Index" })
      .filter({ hasText: "Waited" });
    await expect(row.first()).toContainText(/Waited (59 min|1 h)/);
  });

  test("fits a phone's window, with and without a worker that waits", async ({ page }) => {
    await page.setViewportSize({ width: 420, height: 860 });
    const log = nightLog();
    const { main } = await openRecorder(page, log);
    const surface = main.getByRole("region", { name: "Recorder", exact: true });
    // The sidebar is its icons here, although nobody collapsed it.
    await expect(page.getByRole("button", { name: /^(Collapse|Expand) Sidebar$/ })).toHaveCount(0);
    const [time, back] = [
      surface.locator(".rec-bar time"),
      surface.locator(".rec-dock").getByRole("button", { name: "Previous Mark" }),
    ];
    /** How far the time and the counts under it reach under the button beside them. */
    const under = async () => {
      const [words, button] = [await time.locator("..").boundingBox(), await back.boundingBox()];
      return (words?.x ?? 0) + (words?.width ?? 0) - (button?.x ?? 0);
    };
    await expect.poll(under).toBeLessThanOrEqual(0);
    const past = () =>
      surface.evaluate((element) =>
        Math.max(
          ...[
            element,
            ...element.querySelectorAll(
              ".rec-headline button, .rec-digest, .rec-grip, .rec-dock button",
            ),
          ].map((each) => each.getBoundingClientRect().right),
        ),
      );
    await expect.poll(past).toBeLessThanOrEqual(420);
    const { workerId } =
      log.findLast(({ seq }) => seq === night.seqOf("stillWaiting"))?.payload ?? {};
    await emitEvents(
      page,
      log.filter(
        ({ payload: { workerId: of }, type }) => of === workerId && type.startsWith("agent_"),
      ),
    );
    await expect(page.getByRole("button", { name: "1 Worker Needs Approval" })).toBeVisible();
    await expect.poll(past).toBeLessThanOrEqual(420);
    // What the button to the palette holds stays inside it, however narrow it gets.
    const search = page.getByRole("button", { name: /^Search Or Run A Command/ });
    expect(await search.evaluate((each) => each.scrollWidth - each.clientWidth)).toBe(0);
    const [box, icon] = [await search.boundingBox(), await search.locator("svg").boundingBox()];
    const middle = (of: typeof box) => (of?.x ?? 0) + (of?.width ?? 0) / 2;
    expect(Math.abs(middle(box) - middle(icon))).toBeLessThan(1);
    await expect.poll(under).toBeLessThanOrEqual(0);

    // A wide window has the sidebar as it was left.
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect(page.getByRole("button", { name: "Collapse Sidebar" })).toBeVisible();
  });

  test("steps by keyboard, drags into a fold and lists the same moments", async ({ page }) => {
    const { main } = await openRecorder(page, nightLog());
    const grip = main.getByRole("slider", { name: "Playhead" });
    await expect(grip).toHaveText("Now");
    await grip.press("w");
    const details = main.getByRole("region", { name: /^Search Index: Asked You/ });
    await expect(details).toBeVisible();
    await grip.press("Escape");
    await expect(details).toHaveCount(0);

    const strip = await main.getByRole("group", { name: "Recording" }).boundingBox();
    const tab = await main
      .getByRole("button", { name: "1 h 50 min Of Quiet, Folded" })
      .boundingBox();
    if (strip === null || tab === null) throw new Error("the strip is not laid out");
    const y = strip.y + strip.height / 2;
    await page.mouse.move(tab.x + 200, y);
    await page.mouse.down();
    await page.mouse.move(tab.x + tab.width / 2, y, { steps: 6 });
    await page.mouse.up();
    await expect(grip).toHaveText(/, Quiet 1 h 50 min$/);

    await main.getByRole("button", { name: "List" }).click();
    const rows = main.getByRole("table").getByRole("row");
    await expect(rows.filter({ hasText: "1 h 50 min Of Quiet" })).toHaveCount(1);
  });

  test("follows the live log: an answered request no longer waits, and a new one opens on its chat", async ({
    page,
  }) => {
    const log = nightLog();
    const { main } = await openRecorder(page, log);
    const brief = main.getByRole("region", { name: "What Needs You" });
    await expect(brief.getByRole("heading")).toHaveText("Search Index Is Waiting On You");
    // The call the request holds up is the last one before it.
    const call = log.findLast(
      ({ seq, type }) => type === "agent_tool_call" && seq < night.seqOf("stillWaiting"),
    );
    const { workerId, turnId, toolUseId } = call?.payload ?? {};
    expect(workerId).toBe(night.workers["Search Index"]);
    await emitEvents(page, [
      {
        seq: (log.at(-1)?.seq ?? 0) + 1,
        ts: Date.now(),
        type: "agent_tool_result",
        payload: { workerId, turnId, toolUseId, content: "Migrated", isError: false },
      },
    ]);
    await expect(brief).toContainText("Nothing Is Waiting On You");

    // A worker whose session this window follows is opened on the chat that can answer it.
    const session = log.findLast(
      ({ type, payload: { workerId: started } }) =>
        type === "agent_session_started" && started === workerId,
    );
    if (session === undefined) throw new Error("the night has its session");
    await emitEvents(page, [
      { ...session, seq: (log.at(-1)?.seq ?? 0) + 2, ts: Date.now() },
      {
        seq: (log.at(-1)?.seq ?? 0) + 3,
        ts: Date.now(),
        type: "agent_permission_request",
        payload: {
          workerId,
          turnId,
          requestId: "again",
          tool: "commandExecution",
          input: { command: "pnpm test" },
          message: "Run pnpm test",
        },
      },
    ]);
    await brief.getByRole("button", { name: "Open Search Index" }).click();
    const panel = page.getByRole("complementary", { name: "Worker Details" });
    await expect(panel.getByRole("tab", { name: "AI Chat" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  test("shows the newest events first, finds a cause before them, and loads the rest", async ({
    page,
  }) => {
    const desk = night.workers["Night Desk"];
    const at = (seq: number) => Date.now() - (6000 - seq) * 1000;
    const event = (seq: number, type: string, payload: object = {}): DomainEventFrame => ({
      seq,
      ts: at(seq),
      type,
      payload: { workerId: desk, ...payload },
    });
    const log = [
      event(1, "worker_spawned", { name: "Night Desk" }),
      event(2, "agent_turn_started", { model: "claude-opus-5-6", requestId: "r" }),
      ...Array.from({ length: 5100 }, (_, i) => event(i + 3, "worker_state", { state: "running" })),
      { ...event(5200, "worker_killed"), causeSeq: 2 },
    ];
    const { main } = await openRecorder(page, log);
    await expect(main.getByText(/^History Before .* Is Not Loaded$/)).toBeVisible();
    await main.getByRole("slider", { name: "Playhead" }).press("ArrowLeft");
    const chain = main.getByRole("list", { name: "Why It Happened" });
    await expect(chain.getByRole("listitem").first()).toContainText("Agent Turn Started");

    await main.getByRole("button", { name: "Load Up To 5,000 Earlier Events" }).click();
    await expect(main.getByText(/^History Before .* Is Not Loaded$/)).toHaveCount(0);
    await expect(chain.getByRole("button", { name: /^Chat Turn/ })).toBeVisible();
  });
});
