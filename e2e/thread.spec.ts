import { expect, test } from "./fixtures.ts";
import { ASKING, allow, command, openShell, showEnd } from "./shell.ts";
import { ipcCalls } from "./tauri-ipc.ts";
import { openWorkerChat } from "./transcript.ts";

// The thread shell in the built desktop app, over the IPC stand-in with the
// design's log: what only the whole app can show. The card's own rules are in
// `RequestCard.browser.test.tsx`.

test.describe("A question in Threads", () => {
  test("opening the thread that asks puts the focus on the command", async ({ page }) => {
    const { open, tile } = await openShell(page);
    await open(ASKING);
    await expect(command(tile)).toBeFocused();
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
    await chat.getByRole("button", { name: "Deny" }).click();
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
    await tile.locator(".tile-head").click({ position: { x: 4, y: 24 } });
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
