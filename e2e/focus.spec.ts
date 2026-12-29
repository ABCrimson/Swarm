// Focus and scroll are one thing: after a press on a page the keys scroll the
// box that was pressed, whatever the press hit, and before any press the box
// that the page has. Every page beside the threads and of the classic frame,
// by each key, in Chromium and WebKit, whose defaults for a press differ.

import type { Locator, Page } from "@playwright/test";
import { expect, SIDEBAR_PAGES, type SwarmApp, test } from "./fixtures.ts";
import { openShell, type Shell } from "./shell.ts";
import { ipcCalls } from "./tauri-ipc.ts";

const VIEWS = ["Swarm", "Recorder", "Diagnostics", "Sessions", "Tools", "Workspace", "Settings"];

/** The box of a page that scrolls. The canvas of Swarm is moved and does not scroll. */
const BOX = ".page-body, .rec-page, [role=tabpanel] ul.scroll-area";

/** Each key, where the box stands before it, and which way it leads. */
const KEYS = [
  ["PageDown", 0, 1],
  ["PageUp", 1, -1],
  ["Space", 0, 1],
  ["Shift+Space", 1, -1],
  ["End", 0, 1],
  ["Home", 1, -1],
  ["ArrowDown", 0, 1],
  ["ArrowUp", 1, -1],
] as const;

/** More than a window of it on every page, at the end of what it holds. */
const LONG =
  ":is(.page-body, .rec-page, ul.scroll-area)::after { content: ''; display: block; flex: none; height: 3000px }";

const soft = expect.configure({ soft: true });

/** The one box on screen that `page` scrolls, or null. */
const boxOf = async (view: Locator): Promise<Locator | null> => {
  const box = view.locator(BOX).filter({ visible: true }).first();
  return (await box.count()) === 0 ? null : box;
};

/** What has the focus, in a few words, or "body"; and whether a ring is drawn round a box. */
const held = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const at = document.activeElement;
    if (at === null || at === document.body) return "body";
    const isBox = !at.matches("a, button, input, select, textarea, [role]");
    const ring = isBox && getComputedStyle(at).outlineStyle !== "none";
    return `${at.outerHTML.slice(0, 60)}${ring ? " with a ring" : ""}`;
  });

async function scrolls(
  page: Page,
  box: Locator,
  what: string,
  before: () => Promise<void>,
  keys: readonly (typeof KEYS)[number][] = KEYS,
) {
  for (const [key, from, way] of keys) {
    const start = await box.evaluate(async (el, at) => {
      const rest = async () => {
        for (let still = 0, last = el.scrollTop; still < 6; last = el.scrollTop) {
          await new Promise(requestAnimationFrame);
          still = el.scrollTop === last ? still + 1 : 0;
        }
      };
      // The engine may still be on its way with the key before.
      await rest();
      el.scrollTop = at;
      await rest();
      return el.scrollTop;
    }, from * 60);
    await before();
    await page.keyboard.press(key);
    const moved = () => box.evaluate((el, was) => Math.sign(el.scrollTop - was), start);
    await soft.poll(moved, { message: `${what}: ${key}`, timeout: 1500 }).toBe(way);
    soft(await held(page), `${what}: the focus after ${key}`).not.toMatch(/^body|ring$/);
  }
}

/** A point of `box` on nothing, and one on words that no control has. */
const points = (box: Locator) =>
  box.evaluate((el) => {
    const inside = el.getBoundingClientRect();
    const control =
      "a, button, input, select, textarea, label, summary, [tabindex='0'], [role=menu]";
    const words: [number, number][] = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walk.nextNode() && words.length === 0) {
      const at = walk.currentNode.parentElement;
      if (!walk.currentNode.textContent?.trim() || at === null || at.closest(control)) continue;
      const range = document.createRange();
      range.selectNodeContents(walk.currentNode);
      const [line] = range.getClientRects();
      if (line === undefined || line.width < 20) continue;
      const [x, y] = [line.left + 6, line.top + line.height / 2];
      const hit = document.elementFromPoint(x, y);
      if (y > inside.top && y < inside.bottom && hit !== null && at.contains(hit))
        words.push([x, y]);
    }
    return { blank: [inside.right - 24, inside.bottom - 24] as const, words: words[0] };
  });

async function pressed(page: Page, view: Locator, title: string): Promise<void> {
  const box = await boxOf(view);
  if (box === null) return;
  for (const kind of ["blank", "words"] as const) {
    await scrolls(page, box, `${title}: ${kind}`, async () => {
      const at = (await points(box))[kind];
      // The words of the log are the log's own, and those of the list of workers its rows'.
      if (at === undefined) {
        expect(["Logs", "Workers"]).toContain(title);
        return;
      }
      await page.mouse.click(at[0], at[1]);
      soft(await held(page), `${title}: the focus after a press on ${kind}`).not.toMatch(
        /^body|ring$/,
      );
    });
  }
}

/** Presses every button of `view` once: whatever it takes away, the focus is on what is drawn, and the keys scroll. */
async function sweep(page: Page, view: Locator, title: string, again: () => Promise<unknown>) {
  const buttons = () => view.locator("button:enabled").filter({ visible: true });
  const count = await buttons().count();
  for (let i = 0; i < count; i++) {
    const button = buttons().nth(i);
    // What an earlier press took away.
    if ((await button.count()) === 0) break;
    const node = await button.elementHandle();
    const name = await node?.evaluate((el) => el.ariaLabel ?? el.textContent);
    // One that the page takes away by itself, as a row that loads in its place does, is not pressed.
    const isPressed = await node?.click({ timeout: 5000 }).then(
      () => true,
      async (error: unknown) => {
        if (await node.isVisible()) throw error;
        return false;
      },
    );
    if (!isPressed) continue;
    if (await page.locator("dialog[open], [role=menu]").count())
      await page.keyboard.press("Escape");
    if (await view.isHidden()) await again();
    const isLost = () =>
      page.evaluate(() => {
        const at = document.activeElement;
        return at === null || at === document.body || at.getClientRects().length === 0;
      });
    await soft.poll(isLost, `${title}: ${name}`).toBe(false);
    const isGone = await node?.evaluate((el) => !el.isConnected || !el.checkVisibility());
    // A field and the strip have keys of their own, and Space presses the button that follows it.
    const next = await page.evaluate(() => {
      const at = document.activeElement;
      const isOwn = at?.matches("input, select, textarea, [tabindex='0']");
      // What a press opened may be a box itself: the particulars of a mark.
      const isBox = at !== null && at.scrollHeight > at.clientHeight && at !== document.body;
      return isOwn || (isBox && !at.matches("main, button")) ? "own" : at?.localName;
    });
    const box = isGone && next !== "own" ? await boxOf(view) : null;
    const keys = next === "button" ? KEYS.filter(([key]) => !key.endsWith("Space")) : KEYS;
    if (box !== null) await scrolls(page, box, `${title}: ${name} went`, async () => {}, keys);
  }
}

const inThreads = async (page: Page): Promise<Shell> => {
  await page.setViewportSize({ width: 1280, height: 600 });
  const shell = await openShell(page);
  await page.addStyleTag({ content: LONG });
  return shell;
};

const inPages = (page: Page, title: string) =>
  page.getByRole("menuitem", { name: new RegExp(`^${title}`) });

/** The ways that a page beside the threads is opened. */
const WAYS = {
  "the palette": async (_: Page, shell: Shell, title: string) => {
    await shell.view(title);
  },
  mouse: async (page: Page, shell: Shell, title: string) => {
    await shell.rail.getByRole("button", { name: "Pages" }).click();
    await inPages(page, title).click();
  },
  key: async (page: Page, shell: Shell, title: string) => {
    await shell.rail.getByRole("button", { name: "Pages" }).focus();
    await page.keyboard.press("Enter");
    await inPages(page, title).focus();
    await page.keyboard.press("Enter");
  },
};

for (const title of VIEWS) {
  test(`${title}: a press beside the threads, and the keys`, async ({ page }) => {
    const shell = await inThreads(page);
    await pressed(page, await shell.view(title), title);
  });

  test(`${title}: every button beside the threads`, async ({ page }) => {
    test.slow();
    const shell = await inThreads(page);
    await sweep(page, await shell.view(title), title, () => shell.view(title));
  });

  for (const [way, open] of Object.entries(WAYS)) {
    test(`${title}: opened beside the threads by ${way}, and the keys`, async ({ page }) => {
      const shell = await inThreads(page);
      const view = page.getByRole("main", { name: title, exact: true });
      await shell.open("Search Index");
      await open(page, shell, title);
      await expect(view.getByRole("heading", { level: 1, name: title })).toBeVisible();
      soft(await held(page), way).not.toMatch(/^body|ring$/);
      const box = await boxOf(view);
      if (box !== null) await scrolls(page, box, `${title} by ${way}`, async () => {});
      // The palette closes over it, and what had the focus has it again.
      await shell.app.openPalette();
      await page.keyboard.press("Escape");
      await expect(shell.app.palette).toBeHidden();
      if (box !== null)
        await scrolls(page, box, `${title} by ${way}, under a dialog`, async () => {});
      soft(await held(page), way).not.toMatch(/^body|ring$/);
    });
  }

  test(`${title}: after a reload, and the keys`, async ({ page }) => {
    const shell = await inThreads(page);
    await shell.view(title);
    await expect.poll(() => ipcCalls(page, "store_set")).not.toEqual([]);
    await page.reload();
    const view = page.getByRole("main", { name: title, exact: true });
    // The list of threads and the Recorder's strip come out of the same reading of the log.
    await expect(shell.rail.getByRole("button", { name: "Search Index" })).toBeVisible();
    const heading = view.getByRole("heading", { level: 1, name: title });
    await expect(heading).toBeVisible();
    if (title === "Recorder") await expect(view.getByRole("slider").first()).toBeVisible();
    await expect(heading).toBeFocused();
    await page.addStyleTag({ content: LONG });
    const box = await boxOf(view);
    if (box !== null) await scrolls(page, box, `${title}, reloaded`, async () => {});
  });
}

for (const title of SIDEBAR_PAGES) {
  if (title === "Threads") continue;
  test(`${title}: the classic frame, and the keys`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    const shell = await openShell(page);
    await shell.leave();
    const { app }: { app: SwarmApp } = shell;
    await app.goTo(title);
    await page.addStyleTag({ content: LONG });
    // Its graph is moved and does not scroll.
    if (title === "Workers") await app.main.getByRole("tab", { name: "List" }).click();
    const box = await boxOf(app.main);
    if (box === null) throw new Error(`${title} has no box`);
    if (title !== "Workers") await scrolls(page, box, `${title}, opened`, async () => {});
    await pressed(page, app.main, title);
  });

  test(`${title}: every button of the classic frame`, async ({ page }) => {
    test.slow();
    const shell = await openShell(page);
    await shell.leave();
    await shell.app.goTo(title);
    await page.addStyleTag({ content: LONG });
    await sweep(page, shell.app.main, title, () => shell.app.goTo(title));
  });
}
