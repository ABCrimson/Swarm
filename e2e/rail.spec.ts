import { expect, test } from "./fixtures.ts";
import { ASKING, command, openShell, type Shell } from "./shell.ts";
import { emitEvents, ipcCalls } from "./tauri-ipc.ts";
import { EventLog, READ_MS } from "./transcript.ts";

// Working from the rail in the built desktop app, over the IPC stand-in with
// the design's log: what only the whole app can show.

const TIDES = "Offline Tide Tables";
const FINISHED = "High Water Is Six Minutes Early At Gull Point";
/** The turn that runs in `TIDES` when the fixture ends. */
const TIDES_TURN = "e85f9766-dea2-413b-b0ad-0c88b21800f9";
const NEW_ID = "7b1f7f0e-3a51-4c55-9a39-0a5b8f7a1c20";

/** By what the row is of: a button that is called "Thread Menu" stands beside each. */
const rowOf = ({ rail }: Shell, name: string) =>
  rail.locator("[data-thread]").filter({ hasText: name });
const orderOf = ({ rail }: Shell) =>
  rail
    .locator("[data-thread]")
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-thread")));
/** The session of `TIDES` and its running turn, as they arrive while the window looks on: a chat knows both only from live events. */
const attached = (shell: Shell) => {
  const log = new EventLog();
  const id = shell.idOf(TIDES);
  return [...log.agentWorker(id, TIDES).slice(1), log.text(id, TIDES_TURN, 99, "On it.")].map(
    (event, i) => ({ ...event, seq: shell.lastSeq + 1 + i, ts: Date.now() }),
  );
};
/** The end of that turn, after the two events of `attached`. */
const settled = (shell: Shell, status: "ok" | "error") => ({
  seq: shell.lastSeq + 3,
  ts: Date.now(),
  type: "agent_turn_settled",
  payload: {
    workerId: shell.idOf(TIDES),
    turnId: TIDES_TURN,
    status,
    error: status === "ok" ? null : "The Provider Closed The Connection",
    durationMs: 1000,
    numTurns: 1,
    costUsd: 0.1,
    usage: {},
  },
});

test.describe("The sign at the top of the rail", () => {
  for (const [scale, cut] of [
    [1, "cut-16"],
    [1.25, "cut-20"],
    [1.5, "cut-24"],
    [1.75, "cut-28"],
    [2, "cut-32"],
  ] as const) {
    test.describe(`at ${scale * 100}%`, () => {
      test.use({ deviceScaleFactor: scale });

      test(`is ${cut} and no other`, async ({ page }) => {
        const { rail } = await openShell(page);
        const shown = rail.locator(".brand path").filter({ visible: true });
        await expect(shown).toHaveCount(1);
        await expect(shown).toHaveClass(cut);
      });
    });
  }
});

test.describe("A question in the rail", () => {
  test("is opened by A, read, and answered by A once", async ({ page }) => {
    const shell = await openShell(page);
    const block = shell.rail.locator(`[data-rail-ask="${shell.idOf(ASKING)}"]`);
    const deny = block.getByRole("button", { name: "Deny" });
    await expect(deny).not.toHaveAttribute("aria-disabled", "true");
    await rowOf(shell, ASKING).focus();
    await page.keyboard.press("a");
    await expect(block.getByRole("button", { name: "Close" })).toBeVisible();
    expect(await ipcCalls(page, "agent_permission_respond")).toEqual([]);
    // The first line has to be in sight long enough to be read, as the last one does.
    await expect(deny).not.toHaveAttribute("aria-disabled", "true");
    await page.waitForTimeout(READ_MS);
    await command(block).evaluate((well) => well.scrollTo({ top: well.scrollHeight }));
    const allow = block.getByRole("button", { name: "Allow Once" });
    await expect(allow).not.toHaveAttribute("aria-disabled", "true");
    await expect(rowOf(shell, ASKING)).toBeFocused();
    await page.keyboard.press("a");
    await page.keyboard.press("a");
    await expect(block).toHaveCount(0);
    expect(await ipcCalls(page, "agent_permission_respond")).toEqual([
      expect.objectContaining({ workerId: shell.idOf(ASKING), decision: "allow" }),
    ]);
  });

  test("is not in the rail while its thread is on screen", async ({ page }) => {
    const shell = await openShell(page);
    await shell.open(ASKING);
    await expect(shell.rail.locator(`[data-rail-ask="${shell.idOf(ASKING)}"]`)).toHaveCount(0);
  });
});

test.describe("The queue", () => {
  test("goes out when the turn has ended well, once, and to its own thread", async ({ page }) => {
    const shell = await openShell(page);
    await shell.open(TIDES);
    await emitEvents(page, attached(shell));
    const box = shell.tile.getByRole("textbox", { name: "Message" });
    await box.fill("Then the port of Lorient");
    await box.press("Enter");
    await expect(shell.tile.getByRole("region", { name: "Queued Messages" })).toContainText(
      "Then the port of Lorient",
    );
    await shell.open(FINISHED);
    expect(await ipcCalls(page, "agent_send_turn")).toEqual([]);
    await emitEvents(page, [settled(shell, "ok")]);
    await expect
      .poll(() => ipcCalls(page, "agent_send_turn"))
      .toEqual([
        expect.objectContaining({
          workerId: shell.idOf(TIDES),
          prompt: "Then the port of Lorient",
        }),
      ]);
  });

  test("is held after a turn that failed, and says why", async ({ page }) => {
    const shell = await openShell(page);
    await shell.open(TIDES);
    await emitEvents(page, attached(shell));
    const box = shell.tile.getByRole("textbox", { name: "Message" });
    await box.fill("Then the port of Lorient");
    await box.press("Enter");
    await emitEvents(page, [settled(shell, "error")]);
    await expect(shell.tile.getByRole("region", { name: "Queued Messages" })).toContainText(
      "Held. The Turn Before It Did Not Finish",
    );
    expect(await ipcCalls(page, "agent_send_turn")).toEqual([]);
  });

  test("is held after a reload, and says why, until a person sends it", async ({ page }) => {
    const shell = await openShell(page);
    await shell.open(TIDES);
    await emitEvents(page, attached(shell));
    const box = shell.tile.getByRole("textbox", { name: "Message" });
    const queue = shell.tile.getByRole("region", { name: "Queued Messages" });
    await box.fill("Then the port of Lorient");
    await box.press("Enter");
    // It is said to wait before the window goes, as a person sees it.
    await expect(queue).toContainText("Then the port of Lorient");
    await page.reload();
    await shell.app.waitUntilReady();
    await shell.open(TIDES);
    await emitEvents(page, attached(shell));
    await expect(queue).toContainText("Held. The Window That Would Send It Is Gone");
    await emitEvents(page, [settled(shell, "ok")]);
    await page.waitForTimeout(1000);
    expect(await ipcCalls(page, "agent_send_turn")).toEqual([]);
    await queue.getByRole("button", { name: "Send Them When It Is Idle" }).click();
    await expect.poll(() => ipcCalls(page, "agent_send_turn")).toHaveLength(1);
  });
});

test.describe("The list", () => {
  test("puts a thread away with S and brings it back with Ctrl+Z; a reload keeps what was done", async ({
    page,
  }) => {
    const shell = await openShell(page);
    await rowOf(shell, FINISHED).focus();
    await page.keyboard.press("s");
    await expect(shell.rail.getByRole("button", { name: /^Settled, / })).toBeVisible();
    await expect(rowOf(shell, FINISHED)).toHaveCount(0);
    await page.keyboard.press("Control+z");
    await expect(rowOf(shell, FINISHED)).toBeVisible();
    await rowOf(shell, FINISHED).focus();
    await page.keyboard.press("s");
    await expect(rowOf(shell, FINISHED)).toHaveCount(0);
    await expect.poll(() => ipcCalls(page, "write_config")).not.toEqual([]);
    await page.reload();
    await shell.app.waitUntilReady();
    await expect(shell.rail.getByRole("button", { name: /^Settled, / })).toBeVisible();
    await expect(rowOf(shell, FINISHED)).toHaveCount(0);
  });

  test("keeps its order while a turn streams, and stands still under the pointer", async ({
    page,
  }) => {
    const shell = await openShell(page);
    const before = await orderOf(shell);
    await emitEvents(
      page,
      Array.from({ length: 40 }, (_, i) => ({
        seq: shell.lastSeq + 1 + i,
        ts: Date.now(),
        type: "agent_block",
        payload: {
          workerId: shell.idOf(TIDES),
          turnId: TIDES_TURN,
          blockIndex: 100 + i,
          kind: "text",
          content: { type: "text", text: `Step ${i}` },
        },
      })),
    );
    expect(await orderOf(shell)).toEqual(before);
    // The pointer is at work in the list: a thread that works again stays where it is until it is done.
    const row = rowOf(shell, FINISHED);
    await expect(row.getByRole("img", { name: "Working" })).toHaveCount(0);
    await row.hover();
    await page.mouse.down();
    const again = new EventLog(shell.lastSeq + 40).text(shell.idOf(FINISHED), "again", 0, "On it.");
    await emitEvents(page, [{ ...again, ts: Date.now() }]);
    await expect(row.getByRole("img", { name: "Working" })).toBeVisible();
    expect(await orderOf(shell)).toEqual(before);
    await page.mouse.move(900, 500);
    await page.mouse.up();
    await expect.poll(() => orderOf(shell)).not.toEqual(before);
  });

  test("a key opens the menu, Escape gives the focus back, and a click asks before it kills", async ({
    page,
  }) => {
    const shell = await openShell(page);
    const row = rowOf(shell, TIDES);
    await row.focus();
    await page.keyboard.press("Tab");
    const button = shell.rail.locator(":focus");
    await expect(button).toHaveAccessibleName("Thread Menu");
    await page.keyboard.press("Enter");
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    // The shell's own keys are not heard under it.
    await page.keyboard.press("Control+j");
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(button).toHaveAccessibleName("Thread Menu");
    await expect(page.locator("[data-tile]")).toHaveCount(0);
    await row.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Kill" }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    expect(await ipcCalls(page, "kill_worker")).toEqual([]);
  });
});

test("Alt+N, a text and two Enters start one thread, which then stands in the list", async ({
  page,
}) => {
  const shell = await openShell(page, {
    replies: {
      agent_probe: { available: true, version: "2.1.0" },
      agent_spawn: NEW_ID,
      validate_repo_root: "/home/dev/almanac",
    },
  });
  await page.keyboard.press("Alt+n");
  const box = shell.tile.getByRole("textbox", { name: "What Should Be Done?" });
  await expect(box).toBeFocused();
  await box.fill("Name the stations");
  await box.press("Enter");
  await page.keyboard.press("Enter");
  await expect.poll(() => ipcCalls(page, "agent_send_turn")).toHaveLength(1);
  expect(await ipcCalls(page, "agent_spawn")).toHaveLength(1);
  await emitEvents(page, [
    {
      seq: shell.lastSeq + 1,
      ts: Date.now(),
      type: "worker_spawned",
      payload: { workerId: NEW_ID, name: "Name the stations", pid: 1, isolation: "worktree" },
    },
  ]);
  await expect(rowOf(shell, "Name the stations")).toBeVisible();
});

test.describe("Two hundred threads", () => {
  // A measure, not a gate: a loaded machine would make it lie. `SWARM_MEASURE=1` runs it.
  const { SWARM_MEASURE } = process.env;
  test.skip(SWARM_MEASURE === undefined, "Measured on request");

  test("the list scrolls at 20 ms a frame or better while one of them streams", async ({
    page,
  }, info) => {
    const more = Array.from({ length: 200 }, (_, i) => ({
      type: "worker_spawned",
      payload: {
        workerId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        name: `Thread ${i}`,
        pid: 5000 + i,
        isolation: "worktree",
      },
    }));
    const shell = await openShell(page, { more });
    const frames = page.evaluate(async () => {
      const list = document.querySelector(".rail-list");
      if (list === null) throw new Error("No list");
      const taken: number[] = [];
      let last = await new Promise(requestAnimationFrame);
      for (let i = 0; i < 300; i++) {
        list.scrollTop = (i * 24) % Math.max(1, list.scrollHeight - list.clientHeight);
        const now = await new Promise(requestAnimationFrame);
        taken.push(now - last);
        last = now;
      }
      return taken.sort((a, b) => a - b);
    });
    for (let i = 0; i < 60; i++) {
      await emitEvents(page, [
        {
          seq: shell.lastSeq + 1 + i,
          ts: Date.now(),
          type: "agent_block",
          payload: {
            workerId: shell.idOf(TIDES),
            turnId: TIDES_TURN,
            blockIndex: 200 + i,
            kind: "text",
            content: { type: "text", text: "More. ".repeat(40) },
          },
        },
      ]);
    }
    const taken = await frames;
    const p99 = taken[Math.floor(taken.length * 0.99)] ?? 0;
    info.annotations.push({ type: "budget", description: `p99 ${p99.toFixed(1)} ms a frame` });
    expect(p99).toBeLessThanOrEqual(20);
  });
});
