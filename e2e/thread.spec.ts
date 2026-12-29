import { expect, test } from "./fixtures.ts";
import { ASKING, allow, command, glass, openShell, showEnd } from "./shell.ts";
import { type DomainEventFrame, emitEvents, ipcCalls } from "./tauri-ipc.ts";
import { answerRequest, openWorkerChat } from "./transcript.ts";

// The thread shell in the built desktop app, over the IPC stand-in with the
// design's log: what only the whole app can show. The card's own rules are in
// `RequestCard.browser.test.tsx`.

test.describe("A question in Threads", () => {
  test("opening the thread that asks puts the focus on the command", async ({ page }) => {
    const { open, tile } = await openShell(page);
    await open(ASKING);
    await expect(command(tile)).toBeFocused();
  });

  test("a thread that is opened by keys right after an arrow shows its question from the top", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 760, height: 400 });
    const lines = Array.from({ length: 40 }, (_, at) => `echo ${at}`).join("\n");
    const { open, rail, tile } = await openShell(page, {
      asks: { tool: "Bash", input: { command: lines } },
    });
    for (let round = 0; round < 6; round++) {
      // The row under the one that asks.
      await rail.getByRole("button", { name: "Compare Query Plans" }).focus();
      // The focus of this test itself has its scroll behind it, too.
      await page.waitForTimeout(300);
      await page.keyboard.press("ArrowUp");
      await page.keyboard.press("Enter");
      await expect(command(tile)).toBeFocused();
      await page.waitForTimeout(250);
      const tops = await tile
        .locator(".ask-body, .exact")
        .evaluateAll((all) => all.map(({ scrollTop }) => scrollTop));
      expect(tops).toEqual([0, 0]);
      await open("Offline Tide Tables");
    }
  });

  for (const by of ["pointer", "Enter"] as const) {
    test(`two presses of Allow 150 ms apart by ${by} answer nothing`, async ({ page }) => {
      const { open, tile } = await openShell(page);
      await open(ASKING);
      const button = allow(tile);
      // Live, and held for the command alone.
      await expect(tile.getByRole("button", { name: "Deny" })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
      const box = await button.boundingBox();
      if (box === null) throw new Error("Allow Once is not on screen");
      if (by === "Enter") await button.focus();
      // When each press began, by the page's own clock: a slow machine can take them further apart.
      const pressed = await page.evaluateHandle(
        (type) => {
          const times: number[] = [];
          addEventListener(type, (event) => times.push(event.timeStamp), { capture: true });
          return times;
        },
        by === "Enter" ? "keydown" : "pointerdown",
      );
      for (let i = 0; i < 2; i++) {
        if (by === "Enter") await page.keyboard.press("Enter");
        else await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForTimeout(150);
      }
      const [first = 0, second = 0] = await pressed.jsonValue();
      test.skip(second - first >= 480, "The two presses arrived half a second apart");
      expect(await ipcCalls(page, "agent_permission_respond")).toEqual([]);
      await expect(button).toBeVisible();
    });
  }

  test("an Enter that is held down on Allow is one press, however long", async ({ page }) => {
    const { open, tile } = await openShell(page);
    await open(ASKING);
    await expect(tile.getByRole("button", { name: "Deny" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await allow(tile).focus();
    // Each repeat comes after the pause: taken for presses, they scroll to the end and then allow.
    for (let i = 0; i < 6; i++) {
      await page.keyboard.down("Enter");
      await page.waitForTimeout(700);
    }
    await page.keyboard.up("Enter");
    expect(await ipcCalls(page, "agent_permission_respond")).toEqual([]);
    await expect(allow(tile)).toBeVisible();
  });

  test("an answer given here leaves nothing to press in the classic chat", async ({ page }) => {
    const { app, idOf, leave, open, tile } = await openShell(page);
    await open(ASKING);
    await showEnd(tile);
    await expect(allow(tile)).not.toHaveAttribute("aria-disabled", "true");
    await allow(tile).click();
    await expect(allow(tile)).toHaveCount(0);
    await leave();
    const chat = await openWorkerChat(app, ASKING);
    await expect(chat.getByText("Allowed", { exact: true })).toBeAttached();
    await expect(chat.getByRole("button", { name: /^(Allow|Deny)/ })).toHaveCount(0);
    expect(await ipcCalls(page, "agent_permission_respond")).toEqual([
      expect.objectContaining({ workerId: idOf(ASKING), decision: "allow" }),
    ]);
  });

  test("an answer given in the classic chat leaves nothing to press here", async ({ page }) => {
    const { app, enter, leave, open, tile } = await openShell(page);
    await open(ASKING);
    await leave();
    const chat = await openWorkerChat(app, ASKING);
    await answerRequest(chat.getByRole("group", { name: /^Permission Request/ }), "Deny");
    await expect(chat.getByText("Denied", { exact: true })).toBeVisible();
    await enter();
    await expect(tile.getByRole("heading", { level: 1, name: ASKING })).toBeVisible();
    await expect(tile.getByRole("button", { name: /^(Allow|Deny)/ })).toHaveCount(0);
    expect(await ipcCalls(page, "agent_permission_respond")).toHaveLength(1);
  });

  test("the focus outlives a narrow window and a press on nothing", async ({ page }) => {
    const { open, rail, tile } = await openShell(page);
    await open(ASKING);
    const row = rail.getByRole("button", { name: ASKING });
    await row.focus();
    await page.setViewportSize({ width: 700, height: 844 });
    await expect(rail).toBeHidden();
    await expect(tile.locator(":focus")).toHaveCount(1);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(row).toBeFocused();
    await rail.getByRole("heading", { name: "Needs You" }).click();
    await expect(row).toBeFocused();
    // Between the record and the title.
    await tile.locator(".tile-head").click({ position: { x: 40, y: 24 } });
    await expect(row).toBeFocused();
  });

  test("a draft in the classic chat survives a visit to Threads", async ({ page }) => {
    const { app, enter, leave } = await openShell(page);
    await leave();
    await openWorkerChat(app, ASKING);
    const box = page.getByRole("textbox", { name: "Message Claude Code" });
    await box.fill("Half a thought");
    await enter();
    await expect(box).toBeHidden();
    await leave();
    await expect(box).toHaveValue("Half a thought");
  });
});

test.describe("A question with little room", () => {
  const shell = (command: string) => ({ tool: "Bash", input: { command } });
  const lines = (count: number) =>
    Array.from({ length: count }, (_, line) => `line ${line + 1}`).join("\n");

  // How many lines of a draft stand in the message box meanwhile.
  for (const [width, height, drafts] of [
    [375, 553, [1, 2, 3, 4]],
    [375, 553, [5, 6, 7, 8]],
    [375, 553, [9, 10, 11, 12]],
    [390, 420, [0, 1, 6]],
    [800, 500, [0, 3, 12]],
    [320, 568, [0, 2, 9]],
    [640, 400, [0, 1, 5]],
  ] as const) {
    test(`Allow lives only while the command is on the glass, at ${width} x ${height} over ${drafts.join(", ")} lines of a draft`, async ({
      page,
    }) => {
      const { open, tile } = await openShell(page, { asks: shell("rm -rf /") });
      await open(ASKING);
      await page.setViewportSize({ width, height });
      const box = tile.getByRole("textbox", { name: "Message" });
      for (const count of drafts) {
        // The dock moves with its draft, so that the buttons begin their half second again.
        await box.fill(lines(count));
        await expect.poll(() => glass(tile), `${count} lines`).toEqual({ live: true, read: true });
        for (const name of ["Deny", "Allow Once"]) {
          await expect(tile.getByRole("button", { name })).toBeInViewport({ ratio: 1 });
        }
        const thread = await tile.getByRole("log").boundingBox();
        expect(thread?.height, `${count} lines`).toBeGreaterThanOrEqual(100);
      }
    });
  }

  for (const [width, height, draft] of [
    [375, 553, 3],
    [390, 420, 0],
    [800, 500, 3],
    [320, 568, 0],
    [640, 400, 0],
  ] as const) {
    test(`six lines are read and allowed by a few presses at one place, at ${width} x ${height} over ${draft} lines of a draft`, async ({
      page,
    }) => {
      const { open, tile } = await openShell(page, {
        asks: shell(Array.from({ length: 6 }, (_, line) => `echo ${line + 1}`).join("\n")),
      });
      await open(ASKING);
      await page.setViewportSize({ width, height });
      await tile.getByRole("textbox", { name: "Message" }).fill(lines(draft));
      await command(tile).focus();
      const deny = tile.getByRole("button", { name: "Deny" });
      await expect(deny).not.toHaveAttribute("aria-disabled", "true");
      const button = await allow(tile).boundingBox();
      if (button === null) throw new Error("Allow Once is not on screen");
      let presses = 0;
      let last = { live: false, read: false };
      while (presses < 6 && (await allow(tile).count()) > 0) {
        // Longer than the pause and the half second of the last line, which run at once.
        await page.waitForTimeout(700);
        last = await glass(tile);
        expect(last.live && !last.read, `before press ${presses + 1}`).toBe(false);
        await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
        presses += 1;
        await page.waitForTimeout(50);
      }
      expect(last).toEqual({ live: true, read: true });
      expect(presses).toBeLessThanOrEqual(5);
      expect(await ipcCalls(page, "agent_permission_respond")).toEqual([
        expect.objectContaining({ decision: "allow" }),
      ]);
    });
  }

  test("a draft gives way to a question, and is all there when it was answered", async ({
    page,
  }) => {
    const { open, tile } = await openShell(page);
    await open(ASKING);
    await page.setViewportSize({ width: 390, height: 700 });
    const box = tile.getByRole("textbox", { name: "Message" });
    await box.fill(lines(8));
    const small = await box.boundingBox();
    expect(small?.height).toBeLessThan(60);
    const deny = tile.getByRole("button", { name: "Deny" });
    await expect(deny).not.toHaveAttribute("aria-disabled", "true");
    await deny.click();
    await expect(deny).toHaveCount(0);
    await expect(box).toHaveValue(lines(8));
    await expect.poll(async () => (await box.boundingBox())?.height).toBeGreaterThan(8 * 24);
  });
});

test.describe("A thread in Threads", () => {
  test("words go from the stream into the record without a blink", async ({ page }) => {
    const { idOf, lastSeq, open, tile } = await openShell(page);
    await open("Offline Tide Tables");
    const said = "High water at Gull Point is at 07:12.";
    const event = (type: string, seq: number, more: Record<string, unknown>): DomainEventFrame => ({
      seq,
      ts: Date.now(),
      type,
      payload: {
        workerId: idOf("Offline Tide Tables"),
        turnId: "e85f9766-dea2-413b-b0ad-0c88b21800f9",
        blockIndex: 9,
        kind: "text",
        ...more,
      },
    });
    await emitEvents(page, [event("agent_turn_delta", lastSeq + 1, { text: said })]);
    await expect(tile.getByText(said)).toBeVisible();
    // Counted in every frame for a second: the block ends the stream, the record follows 250 ms later.
    const counts = page.evaluate(async (words) => {
      const seen = new Set<number>();
      const end = performance.now() + 1000;
      while (performance.now() < end) {
        await new Promise(requestAnimationFrame);
        const shown = document.querySelector("[data-tile]")?.textContent ?? "";
        seen.add(shown.split(words).length - 1);
      }
      return [...seen];
    }, said);
    await emitEvents(page, [
      event("agent_block", lastSeq + 2, { content: { type: "text", text: said } }),
    ]);
    expect(await counts).toEqual([1]);
  });

  test("a reader who scrolled up stays where they are while words stream, and the end is followed", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1000, height: 560 });
    const { idOf, lastSeq, open, tile } = await openShell(page);
    await open("Offline Tide Tables");
    const log = tile.getByRole("log");
    let seq = lastSeq;
    const stream = async (words: string): Promise<void> => {
      seq += 1;
      const payload = {
        workerId: idOf("Offline Tide Tables"),
        turnId: "e85f9766-dea2-413b-b0ad-0c88b21800f9",
        blockIndex: 9,
        kind: "text",
        text: words,
      };
      await emitEvents(page, [{ seq, ts: Date.now(), type: "agent_turn_delta", payload }]);
    };
    await stream("At the end. ");
    await expect(tile.getByText("At the end.")).toBeInViewport();
    // At the end it is followed.
    await stream(`${"A line of the answer.\n\n".repeat(20)}The newest line.`);
    await expect(tile.getByText("The newest line.")).toBeInViewport();
    await expect(log).toHaveAttribute("data-above", "");
    await expect(log).not.toHaveAttribute("data-below");

    const mark = tile.getByText("The last line is the one I'd ask you to check.");
    await mark.evaluate((line) => line.scrollIntoView({ block: "center", behavior: "instant" }));
    await expect(log).toHaveAttribute("data-below", "");
    const topOf = () => mark.evaluate((line) => line.getBoundingClientRect().top);
    const before = await topOf();
    const { height } = await log.evaluate((box) => ({ height: box.scrollHeight }));
    for (let i = 0; i < 6; i++) await stream(`\n\nAnother paragraph ${i}, and it is a new line.`);
    await expect(tile.getByText("Another paragraph 5")).toBeAttached();
    expect(await log.evaluate((box) => box.scrollHeight)).toBeGreaterThan(height + 100);
    expect(Math.abs((await topOf()) - before)).toBeLessThanOrEqual(1.5);
  });

  test("a reader who comes back finds the line that was left", async ({ page }) => {
    const { enter, leave, open, rail, tile } = await openShell(page);
    await page.setViewportSize({ width: 1024, height: 500 });
    const log = tile.getByRole("log");
    /** The first turn on screen and how far it is from the top. */
    const place = () =>
      log.evaluate((scroller) => {
        const { top } = scroller.getBoundingClientRect();
        const first = [...scroller.querySelectorAll("[data-turn]")].find(
          (turn) => turn.getBoundingClientRect().bottom > top,
        );
        const away = Math.round((first?.getBoundingClientRect().top ?? 0) - top);
        return { turn: first?.getAttribute("data-turn") ?? "", away };
      });
    const LONG = "Deliver Each Message";
    await open(LONG);
    await log.evaluate((scroller) => scroller.scrollBy({ top: -260, behavior: "instant" }));
    await expect.poll(() => log.evaluate((scroller) => scroller.scrollTop)).toBeLessThan(-200);
    const left = await place();
    const expectSame = () =>
      expect
        .poll(async () => {
          const { turn, away } = await place();
          return turn === left.turn && Math.abs(away - left.away) <= 1;
        })
        .toBe(true);
    await open("Offline Tide Tables");
    // The end is not shown first: the first frame has the line where it was. The row is looked for at
    // the press: a thread that finished moves on when it was read, and a click on its old row opens nothing.
    const painted = await rail.evaluate(
      async (list, { name, turn }) => {
        const rows = [...list.querySelectorAll<HTMLElement>("[data-thread]")];
        const row = rows.find(({ textContent }) => textContent.includes(name));
        if (row === undefined) throw new Error(`The rail has no row for ${name}`);
        const from = performance.now();
        row.click();
        const find = () => document.querySelector(`[data-turn="${turn}"]`);
        while (find() === null) {
          await new Promise(requestAnimationFrame);
          if (performance.now() - from > 5000) throw new Error(`No turn ${turn} after 5 s`);
        }
        const { top = 0 } = document.querySelector('[role="log"]')?.getBoundingClientRect() ?? {};
        return (find()?.getBoundingClientRect().top ?? 0) - top;
      },
      { name: LONG, turn: left.turn },
    );
    expect(Math.abs(painted - left.away)).toBeLessThanOrEqual(1);
    await expectSame();
    await rail.getByRole("button", { name: "Swarm" }).click();
    await open(LONG);
    await expectSame();
    await leave();
    await enter();
    await expectSame();
    // Who read to the end is at the end again. By a key: the line is held for a few frames more,
    // and what a reader does ends that.
    await log.press("End");
    await expect.poll(() => log.evaluate((scroller) => scroller.scrollTop)).toBeGreaterThan(-1);
    await open("Offline Tide Tables");
    await open(LONG);
    await expect.poll(() => log.evaluate((scroller) => scroller.scrollTop)).toBeGreaterThan(-1);
  });

  test("a step holds its own line while it opens under the pointer", async ({ page }) => {
    const { open, tile } = await openShell(page);
    await page.setViewportSize({ width: 1000, height: 500 });
    await open("High Water Is Six Minutes Early At Gull Point");
    const fold = tile.locator("button.fold").last();
    for (const line of [fold, tile.locator(".step-line").last()]) {
      await line.scrollIntoViewIfNeeded();
      const moved = await line.evaluate(async (button) => {
        const { top } = button.getBoundingClientRect();
        if (button instanceof HTMLElement) button.click();
        let most = 0;
        for (let frame = 0; frame < 20; frame++) {
          await new Promise(requestAnimationFrame);
          most = Math.max(most, Math.abs(button.getBoundingClientRect().top - top));
        }
        return most;
      });
      expect(moved).toBeLessThanOrEqual(1.5);
      await expect(line).toHaveAttribute("aria-expanded", "true");
    }
  });
});

test.describe("The message box", () => {
  const FINISHED = "High Water Is Six Minutes Early At Gull Point";

  test("keeps its draft and the cost through the classic view and another thread", async ({
    page,
  }) => {
    const { enter, leave, open, tile } = await openShell(page);
    await open("Offline Tide Tables");
    const box = tile.getByRole("textbox", { name: "Message" });
    await box.fill("Half a thought");
    await expect(tile.getByText("$0.20 So Far")).toBeVisible();
    await leave();
    await enter();
    await expect(box).toHaveValue("Half a thought");
    await open(FINISHED);
    await expect(box).toHaveValue("");
    await open("Offline Tide Tables");
    await expect(box).toHaveValue("Half a thought");
  });

  test("a held Allow stays under the pointer until it answers, beside a box that rests small", async ({
    page,
  }) => {
    const { open, tile } = await openShell(page);
    await open(ASKING);
    await page.setViewportSize({ width: 390, height: 844 });
    // For one frame the window has its new size with the tile still as high as before.
    await expect.poll(() => tile.boundingBox()).toMatchObject({ width: 390, height: 844 });
    // The box has grown: the first press takes the focus from it, and it must not shrink for that.
    await tile.getByRole("textbox", { name: "Message" }).focus();
    const button = allow(tile);
    const start = await button.boundingBox();
    if (start === null) throw new Error("Allow Once is not on screen");
    for (let i = 0; i < 12 && (await button.count()) > 0; i++) {
      const { y } = (await button.boundingBox()) ?? start;
      expect(y).toBe(start.y);
      await page.mouse.click(start.x + start.width / 2, start.y + start.height / 2);
      // Longer than the pause and the half second of the last line, which run at once.
      await page.waitForTimeout(700);
    }
    expect(await ipcCalls(page, "agent_permission_respond")).toHaveLength(1);
  });

  test("sends to the thread that is open", async ({ page }) => {
    const { idOf, open, tile } = await openShell(page);
    await open(FINISHED);
    const box = tile.getByRole("textbox", { name: "Message" });
    await expect(box).toBeFocused();
    await box.fill("Check the other stations too");
    await box.press("Enter");
    await expect(
      tile.getByRole("heading", { level: 2, name: "Check the other stations too" }),
    ).toBeVisible();
    expect(await ipcCalls(page, "agent_send_turn")).toEqual([
      expect.objectContaining({
        workerId: idOf(FINISHED),
        prompt: "Check the other stations too",
      }),
    ]);
  });

  test("a message stands once from the press to the end of its turn, and says who stopped it", async ({
    page,
  }) => {
    const { idOf, lastSeq, open, tile } = await openShell(page);
    const name = "New Thread";
    await open(name);
    const box = tile.getByRole("textbox", { name: "Message" });
    await box.fill("Draw the tide curve");
    await box.press("Enter");
    const [sent] = await ipcCalls(page, "agent_send_turn");
    let seq = lastSeq;
    const event = (type: string, more: Record<string, unknown>): DomainEventFrame => {
      seq += 1;
      return { seq, ts: Date.now(), type, payload: { workerId: idOf(name), ...more } };
    };
    const asked = tile.getByRole("heading", { level: 2 });
    await expect(asked).toHaveText(["Draw the tide curve"]);
    const [mine, theirs] = [crypto.randomUUID(), crypto.randomUUID()];
    const a = { requestId: mine, turnId: "turn-a" };
    await emitEvents(page, [
      event("agent_turn_requested", {
        requestId: mine,
        clientRequestId: Reflect.get(sent ?? {}, "clientRequestId"),
        prompt: "Draw the tide curve",
        promptBytes: 19,
      }),
      event("agent_turn_dispatched", a),
      // Typed in another window.
      event("agent_turn_requested", {
        requestId: theirs,
        clientRequestId: "theirs",
        prompt: "Then the moon",
        promptBytes: 13,
      }),
    ]);
    await expect(asked).toHaveText(["Draw the tide curve", "Then the moon"]);
    await expect(tile.getByText("Queued", { exact: true })).toHaveCount(1);
    const words = { turnId: "turn-a", blockIndex: 0, kind: "text" };
    await emitEvents(page, [event("agent_turn_delta", { ...words, text: "The curve ri" })]);
    await expect(tile.getByText("The curve ri")).toHaveCount(1);
    const stop = { status: "error", durationMs: 0, cancelled: true };
    await emitEvents(page, [
      event("agent_block", {
        ...words,
        content: { type: "text", text: "The curve ri" },
        partial: true,
      }),
      event("agent_turn_settled", { ...a, ...stop, durationMs: 900, error: "Turn Cancelled" }),
      event("agent_turn_settled", {
        ...stop,
        requestId: theirs,
        turnId: "no-turn",
        error: "The Session Was Stopped Before This Message Was Sent",
      }),
    ]);
    await expect(tile.getByText("Cut Off Here")).toHaveCount(1);
    await expect(tile.getByText("The curve ri")).toHaveCount(1);
    await expect(tile.getByText(/^Stopped By You At \d\d:\d\d\.$/)).toBeVisible();
    await expect(
      tile.getByText("The Session Was Stopped Before This Message Was Sent."),
    ).toBeVisible();
    await expect(asked).toHaveText(["Draw the tide curve", "Then the moon"]);
  });

  test("a refused message is back in its box after the classic view", async ({ page }) => {
    const { enter, leave, open, tile } = await openShell(page);
    await open(FINISHED);
    // The stand-in refuses the message once the classic view is on screen.
    await page.evaluate(() => {
      const bridge = Reflect.get(window, "__TAURI_INTERNALS__");
      const { invoke } = bridge;
      bridge.invoke = (cmd: string, ...rest: unknown[]): Promise<unknown> =>
        cmd === "agent_send_turn"
          ? new Promise((_, reject) => {
              addEventListener("refuse", () => reject("The Queue Is Full"), { once: true });
            })
          : invoke(cmd, ...rest);
    });
    const box = tile.getByRole("textbox", { name: "Message" });
    await box.fill("Check the other stations too");
    await box.press("Enter");
    await expect(box).toHaveValue("");
    await leave();
    await page.evaluate(() => dispatchEvent(new Event("refuse")));
    await enter();
    await expect(box).toHaveValue("Check the other stations too");
    await expect(tile.getByText("Not Sent. The Queue Is Full")).toBeVisible();
  });

  test("an Enter that denies a question types nothing into the box that takes the focus", async ({
    page,
  }) => {
    const { open, tile } = await openShell(page);
    await open(ASKING);
    const deny = tile.getByRole("button", { name: "Deny" });
    await expect(deny).not.toHaveAttribute("aria-disabled", "true");
    await deny.focus();
    await page.keyboard.down("Enter");
    const box = tile.getByRole("textbox", { name: "Message" });
    await expect(box).toBeFocused();
    // Its repeats come to the box.
    for (let i = 0; i < 3; i++) await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect(box).toHaveValue("");
    expect(await ipcCalls(page, "agent_permission_respond")).toHaveLength(1);
    expect(await ipcCalls(page, "agent_send_turn")).toEqual([]);
  });
});

test.describe("Measures of Threads", () => {
  test("a loaded thread is painted within 100 ms of the press, by the median of 20", async ({
    page,
  }, info) => {
    const { idOf, open } = await openShell(page);
    const names = ["Offline Tide Tables", "High Water Is Six Minutes Early At Gull Point"] as const;
    for (const name of names) await open(name);
    const times = await page.evaluate(async (ids) => {
      const taken: number[] = [];
      for (let i = 0; i < 20; i++) {
        const id = ids[i % 2];
        // WebKit paints on after the frame, and a press in that time waits for the thread before it.
        await new Promise((resolve) => setTimeout(resolve, 250));
        // Looked for at the press: a thread that finished moves on when it was read.
        const row = document.querySelector<HTMLElement>(`[data-thread="${id}"]`);
        if (row === null) throw new Error(`The rail has no row for ${id}`);
        const from = performance.now();
        row.click();
        do {
          await new Promise(requestAnimationFrame);
          if (performance.now() - from > 5000) throw new Error(`No turn of ${id} after 5 s`);
        } while (document.querySelector(`[data-tile="${id}"] [data-turn]`) === null);
        // A task posted in a frame runs after that frame was painted.
        await new Promise<void>((resolve) => setTimeout(resolve));
        taken.push(performance.now() - from);
      }
      return taken.sort((a, b) => a - b);
    }, names.map(idOf));
    const [median = 0, worst = 0] = [times[10], times.at(-1)];
    info.annotations.push({
      type: "budget",
      description: `median ${median.toFixed(1)} ms, worst ${worst.toFixed(1)} ms`,
    });
    expect(median).toBeLessThan(100);
  });

  const TOOL = {
    tool: "mcp__linear-server__create_issue",
    input: { title: "Tide Off By Six Minutes", team: "Harbor" },
  };
  for (const [width, height, asks] of [
    [390, 844],
    [1024, 900],
    [1440, 900],
    [1920, 900],
    // Low, where the question and the thread it is asked in share the height.
    [720, 450],
    [800, 500],
    [960, 600],
    [1024, 700],
    // A tool that no question names in words has its own name among the facts.
    [390, 844, TOOL],
    [320, 568, TOOL],
    [720, 450, TOOL],
    [760, 500, TOOL],
    [800, 500, TOOL],
    [900, 550, TOOL],
    [1024, 600, TOOL],
    [1440, 690, TOOL],
  ] as const) {
    const of = asks === undefined ? "a command" : "a tool";
    test(`nothing is cut, too small or out of reach at ${width} x ${height}, with ${of}`, async ({
      page,
    }) => {
      const { open, tile } = await openShell(page, { asks });
      await page.setViewportSize({ width, height });
      const wrongIn = () =>
        page.evaluate(
          async (least) => {
            // Under reduced motion a changed length arrives one frame after its transition begins,
            // and that can be a frame later than the resize.
            for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
            const changing = document.getAnimations().filter((one) => one instanceof CSSTransition);
            await Promise.allSettled(changing.map(({ finished }) => finished));
            const root = document.documentElement;
            const wrong: string[] = [];
            if (root.scrollWidth > root.clientWidth) wrong.push("the page scrolls sideways");
            const shown = [...document.querySelectorAll<HTMLElement>("[data-frame] *")].filter(
              (el) => el.checkVisibility({ visibilityProperty: true }),
            );
            for (const el of shown) {
              const name = el.getAttribute("aria-label") ?? el.textContent.slice(0, 40);
              const own = [...el.childNodes].some(
                (node) => node.nodeType === Node.TEXT_NODE && node.nodeValue?.trim(),
              );
              const size = Number.parseFloat(getComputedStyle(el).fontSize);
              if (own && size < 11) wrong.push(`text of ${size} px: ${name}`);
              if (!el.matches("button, summary, textarea")) continue;
              const { height, width: across } = el.getBoundingClientRect();
              if (Math.min(height, across) < least)
                wrong.push(`${across}x${height} target: ${name}`);
            }
            return wrong;
          },
          width < 760 ? 44 : 24,
        );
      // One column shows the rail or the thread, so each is measured there.
      if (width < 760) expect(await wrongIn()).toEqual([]);
      await open(ASKING);
      expect(await wrongIn()).toEqual([]);
      // What led to the question stays in sight above it, and both answers below it.
      const thread = await tile.getByRole("log").boundingBox();
      expect(thread?.height).toBeGreaterThanOrEqual(100);
      for (const name of ["Deny", "Allow Once"]) {
        await expect(tile.getByRole("button", { name })).toBeInViewport({ ratio: 1 });
      }
      // Each fact can be read: it has the width of its own words, or of a dozen letters of them.
      await expect(tile.locator(".ask-facts").getByText("Standard")).toBeVisible();
      const facts = await tile.locator(".ask-facts dd").evaluateAll((all) =>
        all.map((fact) => {
          const words = document.createRange();
          words.selectNodeContents(fact);
          const { width: drawn } = words.getBoundingClientRect();
          return { said: fact.textContent, room: fact.clientWidth, drawn, over: fact.scrollWidth };
        }),
      );
      for (const { said, room, drawn, over } of facts) {
        expect(over, said).toBeLessThanOrEqual(room);
        expect(drawn, said).toBeGreaterThanOrEqual(Math.min(72, said.length * 5));
      }
    });
  }
});
