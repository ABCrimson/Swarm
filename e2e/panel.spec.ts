import { expect, test } from "./fixtures.ts";
import { ASKING, allow, openShell, type Shell } from "./shell.ts";

// The record beside a thread and the panel that tells of it, in the built
// desktop app over the IPC stand-in with the design's log.

const DONE = "High Water Is Six Minutes Early At Gull Point";

const spine = ({ tile }: Shell) => tile.getByRole("slider", { name: "What Was Recorded" });
const panel = ({ tile }: Shell) => tile.getByRole("complementary", { name: "Panel" });
const focusIsSomewhere = (shell: Shell) =>
  expect
    .poll(() => shell.tile.evaluate(() => document.activeElement === document.body))
    .toBe(false);

test.describe("The record beside a thread", () => {
  test("the keys go through the whole thread, and each press says where they are", async ({
    page,
  }) => {
    const shell = await openShell(page);
    await shell.open(DONE);
    const slider = spine(shell);
    await slider.focus();
    await page.keyboard.press("Home");
    await expect(slider).toHaveAttribute("aria-valuenow", "1");
    // Shortly after midnight the first event is of the day before, and says so.
    await expect(slider).toHaveAttribute("aria-valuetext", /^(\w+ \d+, )?\d\d:\d\d:\d\d, \S/);
    await page.keyboard.press("End");
    const last = await slider.getAttribute("aria-valuemax");
    await expect(slider).toHaveAttribute("aria-valuenow", last ?? "");
    await page.keyboard.press("Escape");
    await expect(shell.tile.getByRole("textbox")).toBeFocused();
  });

  test("a press on a mark selects its row, and nothing moves under the pointer", async ({
    page,
  }) => {
    const shell = await openShell(page);
    await shell.open(DONE);
    const row = shell.tile.locator('.answer > [data-mark="answer"]').last();
    const [beside, line] = await Promise.all([spine(shell).boundingBox(), row.boundingBox()]);
    if (beside === null || line === null) throw new Error("Nothing to press");
    // The mark stands at the middle of the row's first line.
    await page.mouse.move(beside.x + 6, line.y + 12);
    await expect(shell.tile.locator(".spine-tip")).toHaveText(/^\d\d:\d\d:\d\d$/);
    await expect(row).toHaveAttribute("data-lined");
    await page.mouse.down();
    await page.mouse.up();
    await expect(row).toHaveAttribute("data-picked");
    expect((await row.boundingBox())?.y).toBe(line.y);
    await expect(panel(shell)).toHaveCount(0);
  });

  test("Why tells of the event a key went to, and leads back to it after a jump", async ({
    page,
  }) => {
    const shell = await openShell(page);
    await shell.open(DONE);
    const slider = spine(shell);
    await slider.focus();
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("w");
    await expect(panel(shell).getByRole("heading", { name: "What Led To This" })).toBeVisible();
    const picked = shell.tile.locator("[data-picked]");
    await expect(picked).toBeInViewport();
    await shell.tile.getByRole("log").focus();
    await page.keyboard.press("End");
    await expect(picked).not.toBeInViewport();
    await panel(shell).locator('[aria-current="true"]').click();
    await expect(picked).toBeInViewport();
  });

  test("an open question keeps its command free of what the spine says", async ({ page }) => {
    const shell = await openShell(page);
    await shell.open(ASKING);
    await spine(shell).focus();
    await page.keyboard.press("Home");
    const list = shell.tile.locator(".loupe, .spine-tip");
    await expect(list).toBeVisible();
    const [said, asked] = await Promise.all([
      list.boundingBox(),
      shell.tile.locator("[data-ask]").boundingBox(),
    ]);
    if (said === null || asked === null) throw new Error("Nothing to compare");
    expect(said.y + said.height).toBeLessThanOrEqual(asked.y);
  });
});

test.describe("The panel", () => {
  for (const width of [1024, 390]) {
    test(`leaves an open question free to be answered, at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      const shell = await openShell(page);
      await shell.open(ASKING);
      await shell.tile.getByRole("button", { name: "Panel", exact: true }).click();
      await expect(panel(shell)).toBeVisible();
      const [over, asked] = await Promise.all([
        panel(shell).boundingBox(),
        shell.tile.locator("[data-ask]").boundingBox(),
      ]);
      if (over === null || asked === null) throw new Error("Nothing to compare");
      expect(over.y + over.height).toBeLessThanOrEqual(asked.y);
      const free = await allow(shell.tile).evaluate((button) => {
        const { left, right, top, bottom } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
      });
      expect(free).toBe(true);
    });
  }

  test("is read before anybody asks for it, so that a press opens it whole", async ({ page }) => {
    const chunk = page.waitForResponse(/\/Panel[^/]*\.(js|tsx)/);
    const shell = await openShell(page);
    await shell.open(DONE);
    expect((await chunk).ok()).toBe(true);
    await expect(panel(shell)).toHaveCount(0);
    // Everything of one press is there in the frame that follows it.
    const whole = await shell.tile
      .getByRole("button", { name: "Panel", exact: true })
      .evaluate(async (button: HTMLElement) => {
        button.click();
        await new Promise(requestAnimationFrame);
        return document.querySelectorAll('.panel [role="tabpanel"]').length;
      });
    expect(whole).toBe(1);
  });

  test("opens with Ctrl+., goes round with F6, and gives the focus back", async ({ page }) => {
    const shell = await openShell(page);
    await shell.open(DONE);
    await page.keyboard.press("Control+.");
    await expect(panel(shell)).toBeVisible();
    await page.keyboard.press("F6");
    await expect(panel(shell).getByRole("tab", { selected: true })).toBeFocused();
    await page.keyboard.press("F6");
    await expect(shell.rail.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Shift+F6");
    await page.keyboard.press("Escape");
    await expect(panel(shell)).toBeHidden();
    await focusIsSomewhere(shell);
  });

  test("moves no line of the thread, at its end and in its middle", async ({ page }) => {
    const shell = await openShell(page);
    await shell.open(DONE);
    const log = shell.tile.getByRole("log");
    const drawn = log.locator(".prompt, .fold, .answer, .says, .ending").filter({ visible: true });
    /** 0 at the end, and negative above it. */
    const place = () => log.evaluate((scroller) => scroller.scrollTop);
    const boxes = () =>
      drawn.evaluateAll((all) =>
        all.map((row) => {
          const { x, y, width } = row.getBoundingClientRect();
          return { x, y, width };
        }),
      );
    for (const width of [1440, 1024]) {
      await page.setViewportSize({ width, height: 600 });
      for (const up of [0, 300]) {
        // A hand's: it ends what still holds the thread after the press before.
        await log.hover();
        await page.mouse.wheel(0, -up - (await place()));
        await expect.poll(async () => (await place()) + up).toBe(0);
        const before = await boxes();
        expect(before.length).toBeGreaterThan(2);
        await page.keyboard.press("Control+.");
        await expect(panel(shell)).toBeVisible();
        const after = await boxes();
        expect(after.map(({ x, width: w }) => [x, w])).toEqual(
          before.map(({ x, width: w }) => [x, w]),
        );
        const moved = after.map(({ y }, i) => Math.abs(y - (before[i]?.y ?? Number.NaN)));
        expect(Math.max(...moved)).toBeLessThanOrEqual(1.5);
        await page.keyboard.press("Control+.");
        await expect(panel(shell)).toBeHidden();
      }
    }
  });

  test("is still open after a reload, on the tab it was left on", async ({ page }) => {
    const shell = await openShell(page);
    await shell.open(DONE);
    await page.keyboard.press("Control+.");
    await panel(shell).getByRole("tab", { name: "Family" }).click();
    await expect(panel(shell).getByText(/^(No Family|Family Not Known)\./)).toBeVisible();
    await page.reload();
    await expect(panel(shell).getByRole("tab", { name: "Family", selected: true })).toBeVisible();
  });
});

// The desktop's window is never this narrow; the page that `swarmd` serves is.
test.describe("One column", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the way back to the threads is over the spine", async ({ page }) => {
    const shell = await openShell(page);
    await shell.open(DONE);
    await page.mouse.click(6, 24);
    await expect(shell.rail).toBeVisible();
    await expect(shell.tile).toBeHidden();
    await expect(page.locator("[data-picked]")).toHaveCount(0);
  });

  test("a step that is pressed is what Why tells of", async ({ page }) => {
    const shell = await openShell(page);
    await shell.open(DONE);
    await shell.tile.locator("button.fold").first().click();
    const step = shell.tile.locator(".step", { has: page.getByRole("button") }).first();
    await step.getByRole("button").click();
    await expect(step).toHaveAttribute("data-picked");
    await shell.tile.getByRole("button", { name: "Panel", exact: true }).click();
    await expect(panel(shell).getByRole("tab", { name: "Why", selected: true })).toBeFocused();
    await expect(panel(shell).locator('[aria-current="true"]')).toBeVisible();
    await panel(shell).getByRole("button", { name: "Back To The Thread" }).click();
    await expect(step).toBeInViewport();
  });

  // Reduced motion gives every property a transition of a moment, and what the panel hid is hidden for that long.
  for (const reducedMotion of ["reduce", "no-preference"] as const) {
    test(`the way back gives the focus back to the button, with motion: ${reducedMotion}`, async ({
      page,
    }) => {
      await page.emulateMedia({ reducedMotion });
      const shell = await openShell(page);
      await shell.open(DONE);
      const toggle = shell.tile.getByRole("button", { name: "Panel", exact: true });
      await toggle.press("Enter");
      await expect(panel(shell).getByRole("tab", { name: "Why", selected: true })).toBeFocused();
      await panel(shell).getByRole("button", { name: "Back To The Thread" }).press("Enter");
      await expect(panel(shell)).toHaveCount(0);
      await expect(toggle).toBeFocused();
    });
  }
});

test.describe("Two thousand events", () => {
  // Measures, not gates: a loaded machine would make them lie. `SWARM_MEASURE=1` runs them, and
  // `SWARM_MEASURE=4` runs them with the processor slowed four times, which only Chromium can.
  const { SWARM_MEASURE } = process.env;
  test.skip(SWARM_MEASURE === undefined, "Measured on request");

  test("the spine is pulled through all of them at 20 ms a frame or better", async ({
    page,
  }, info) => {
    const TURNS = 100;
    const STEPS = 20;
    // The id is only known once the fixture is read, and `more` is made before that.
    const workerId = "f0000000-0000-4000-8000-000000000001";
    const event = (type: string, payload: Record<string, unknown>) => ({
      type,
      payload: { workerId, ...payload },
    });
    const more = [
      event("worker_spawned", { name: "Long One", pid: 6000, isolation: "worktree" }),
      ...Array.from({ length: TURNS }, (_, turn) => {
        const turnId = `f0000000-0000-4000-8000-1${String(turn).padStart(11, "0")}`;
        return [
          ...Array.from({ length: STEPS }, (__, step) => {
            const toolUseId = `call-${turn}-${step}`;
            const input = { command: `pnpm test ${step}` };
            return [
              event("agent_tool_call", { turnId, toolUseId, name: "Bash", input }),
              event("agent_tool_result", { turnId, toolUseId, isError: false, content: "ok" }),
            ];
          }).flat(),
          event("agent_block", {
            turnId,
            blockIndex: 0,
            kind: "text",
            content: { type: "text", text: `Turn ${turn} is done.` },
          }),
          event("agent_turn_settled", { turnId, status: "ok", durationMs: 1000 }),
        ];
      }).flat(),
    ];
    const shell = await openShell(page, { more });
    await shell.open("Long One");
    await expect(spine(shell)).toHaveAttribute("aria-valuemax", String(TURNS * (STEPS + 1)));
    const taken = await spine(shell).evaluate(async (slider) => {
      const { height } = slider.getBoundingClientRect();
      const send = (type: string, clientY: number) =>
        slider.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            button: 0,
            clientX: 10,
            clientY,
            isPrimary: true,
          }),
        );
      const frames: number[] = [];
      send("pointerdown", height - 20);
      let last = await new Promise(requestAnimationFrame);
      for (let i = 0; i < 300; i++) {
        send("pointermove", height - 20 - ((height - 80) * i) / 300);
        const now = await new Promise(requestAnimationFrame);
        frames.push(now - last);
        last = now;
      }
      send("pointerup", 60);
      return frames.sort((a, b) => a - b);
    });
    const [median = 0, p99 = 0] = [taken[150], taken[296]];
    info.annotations.push({
      type: "budget",
      description: `median ${median.toFixed(1)} ms, p99 ${p99.toFixed(1)} ms a frame`,
    });
    expect(p99).toBeLessThanOrEqual(20);
  });

  test("a turn that has them gets 50 steps more a second, with Why and its fold open", async ({
    page,
    browserName,
  }, info) => {
    test.skip(browserName !== "chromium", "Only Chromium tells of its long tasks");
    test.setTimeout(120_000);
    const slow = Number(SWARM_MEASURE);
    const STEPS = 2000;
    const SECONDS = 30;
    const workerId = "f0000000-0000-4000-8000-000000000001";
    const turnId = "f0000000-0000-4000-8000-100000000001";
    const step = (at: number) => {
      const of = { workerId, turnId, toolUseId: `call-${at}` };
      const input = { command: `pnpm test ${at}` };
      return [
        { type: "agent_tool_call", payload: { ...of, name: "Bash", input } },
        { type: "agent_tool_result", payload: { ...of, isError: false, content: "ok" } },
      ];
    };
    const spawn = { name: "Long One", pid: 6000, isolation: "worktree" };
    const more = [
      { type: "worker_spawned", payload: { workerId, ...spawn } },
      ...Array.from({ length: STEPS }, (_, at) => step(at)).flat(),
    ];
    const shell = await openShell(page, { more });
    await shell.open("Long One");
    await expect(spine(shell)).toHaveAttribute("aria-valuemax", String(STEPS));
    // The selected step opens the fold that holds it.
    await spine(shell).focus();
    for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowUp");
    await page.keyboard.press("w");
    await expect(panel(shell).getByRole("heading", { name: "What Led To This" })).toBeVisible();
    await expect(shell.tile.locator(".steps").first()).toBeAttached();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: slow });

    const coming = Array.from({ length: 50 * SECONDS }, (_, at) => step(STEPS + at));
    const first = shell.lastSeq + 1;
    const measured = page.evaluate(
      async ({ steps, seq, ms }) => {
        const tasks: number[] = [];
        const presses: number[] = [];
        const frames: number[] = [];
        new PerformanceObserver((list) => {
          for (const { duration } of list.getEntries()) tasks.push(duration);
        }).observe({ type: "longtask" });
        const events = { type: "event", durationThreshold: 16 } as const;
        new PerformanceObserver((list) => {
          for (const { name, duration } of list.getEntries()) {
            if (name === "click") presses.push(duration);
          }
        }).observe(events);
        const began = performance.now();
        let next = 0;
        // Each event is a task of its own, as the shell and the socket bring them.
        const emit = () => {
          const due = Math.min(steps.length, ((performance.now() - began) / ms) * steps.length);
          for (; next < due; next++) {
            for (const [i, event] of (steps[next] ?? []).entries()) {
              const frame = { ...event, seq: seq + 2 * next + i, ts: Date.now() };
              setTimeout(() => window.__swarmIpc?.emit("swarm://events", frame));
            }
          }
        };
        const timer = setInterval(emit, 20);
        let last = began;
        while (last - began < ms) {
          const now = await new Promise(requestAnimationFrame);
          frames.push(now - last);
          last = now;
        }
        clearInterval(timer);
        return { tasks, presses, frames: frames.sort((a, b) => a - b) };
      },
      { steps: coming, seq: first, ms: SECONDS * 1000 },
    );
    const until = Date.now() + (SECONDS - 2) * 1000;
    while (Date.now() < until) {
      const box = await shell.tile.getByRole("log").boundingBox();
      if (box === null) throw new Error("No transcript");
      await page.mouse.click(box.x + 200, box.y + box.height * 0.6);
      await page.waitForTimeout(700);
    }
    const { tasks, presses, frames } = await measured;
    const worst = Math.max(0, ...tasks);
    const p99 = frames[Math.floor(frames.length * 0.99)] ?? 0;
    info.annotations.push({
      type: "budget",
      description: `worst task ${worst.toFixed(0)} ms, slowest press ${Math.max(0, ...presses).toFixed(0)} ms, p99 ${p99.toFixed(1)} ms a frame`,
    });
    expect(presses.length).toBeGreaterThan(5);
    expect(worst).toBeLessThanOrEqual(slow > 1 ? 250 : 100);
  });
});
