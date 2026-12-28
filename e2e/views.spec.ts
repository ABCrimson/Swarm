// Every page of the shell in both themes at the sizes people have: what axe
// finds, what runs out of the window or of a box, what is too small to read or
// to touch, what the keyboard reaches, where a press leaves the focus, and that
// the classic frame is left as it was.

import type { Locator, Page } from "@playwright/test";
import axe, { type AxeResults, type RunOptions } from "axe-core";
import { expect, SIDEBAR_PAGES, test } from "./fixtures.ts";
import { openShell, type Shell } from "./shell.ts";
import { ipcCalls } from "./tauri-ipc.ts";

/** The page on screen: React hides the others behind an `<Activity>` by an inline style. */
const VIEW = '[data-view]:not([style*="display: none"])';
const CLASSIC = 'main:not([data-view], .tile, [style*="display: none"])';
const VIEWS = ["Swarm", "Recorder", "Diagnostics", "Sessions", "Tools", "Workspace", "Settings"];
/** The four sizes of the pictures, and 1440 by 900 at 200 percent. */
const SIZES = [
  [390, 844],
  [720, 450],
  [1024, 768],
  [1440, 900],
  [1920, 1080],
] as const;
const RULES = {
  runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
  // 24 by 24 px, which axe leaves out unless it is asked for by name.
  rules: { "target-size": { enabled: true } },
} satisfies RunOptions;

/** What stands on a page once it has read its log. */
const READ: ReadonlyMap<string, string> = new Map([
  ["Swarm", ".react-flow__node"],
  ["Recorder", ".rec-stage"],
]);

/** Opens a page and waits until it has read what it shows. */
async function read(shell: Shell, title: string): Promise<Locator> {
  const view = await shell.view(title);
  await expect(view.locator(READ.get(title) ?? "h1").first()).toBeVisible();
  // The mark of a page that still reads turns.
  await expect(view.locator(".animate-spin:visible")).toHaveCount(0);
  return view;
}

/** What axe finds in `selector`, a line for each element. */
async function findings(page: Page, selector: string, options: RunOptions): Promise<string[]> {
  await page.evaluate(axe.source);
  const { violations } = await page.evaluate(
    ([inside, run]) =>
      (window as unknown as { axe: { run(on: string, how: object): Promise<AxeResults> } }).axe.run(
        inside,
        run,
      ),
    [selector, options] as const,
  );
  return violations.flatMap(({ id, nodes }) =>
    nodes.map(({ target, failureSummary }) => `${id}: ${target.join(" ")} ${failureSummary ?? ""}`),
  );
}

const soft = expect.configure({ soft: true });

/** What a finger or a key presses. */
const TARGETS =
  'button, select, summary, textarea, a[href], input:not([type="hidden"]), [role="button"], [role="menuitem"], [role="treeitem"], [role="option"]';

/**
 * What can be seen in `selector` and is too small: words under 11 px and, on a touch screen,
 * targets under 44 and fields under 16, at which a phone zooms in.
 */
const tooSmall = (page: Page, selector: string, touch: boolean): Promise<string[]> =>
  page.locator(selector).evaluate(
    (view, [byTouch, pressed]) => {
      const seen = (el: Element) => el.checkVisibility({ opacityProperty: true });
      const all = byTouch ? [...view.querySelectorAll(pressed)] : [];
      const words = [...view.querySelectorAll("*")].filter(
        (el) =>
          seen(el) &&
          [...el.childNodes].some((node) => node.nodeType === 3 && node.textContent?.trim()) &&
          Number.parseFloat(getComputedStyle(el).fontSize) < 11,
      );
      /** The box in which a press on a switch, a box or a disc is its own: its label takes one, too, and may reach past its words. */
      const pressable = (el: HTMLInputElement | HTMLButtonElement) => {
        el.scrollIntoView({ block: "center" });
        const box = el.getBoundingClientRect();
        const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
        const takes = (atX: number, atY: number) => {
          const hit = document.elementFromPoint(atX, atY);
          return hit !== null && [el, ...(el.labels ?? [])].some((one) => one.contains(hit));
        };
        const far = (dx: number, dy: number) => {
          let steps = 0;
          while (steps < 44 && takes(x + dx * steps, y + dy * steps)) steps += 1;
          return steps;
        };
        return { width: far(-1, 0) + far(1, 0), height: far(0, -1) + far(0, 1) };
      };
      /** A word that is pressed in the middle of a sentence is as high as its line, which WCAG allows. */
      const inSentence = (el: Element) =>
        getComputedStyle(el).display.startsWith("inline") &&
        [...(el.parentElement?.childNodes ?? [])].some(
          (node) => node.nodeType === 3 && node.textContent?.trim(),
        );
      const targets = all.filter((el) => {
        const small = el.matches('[type="checkbox"], [type="radio"], [role="switch"]');
        const { width, height } = small
          ? pressable(el as HTMLInputElement | HTMLButtonElement)
          : el.getBoundingClientRect();
        return (
          el.checkVisibility({ visibilityProperty: true }) &&
          !inSentence(el) &&
          // A slider is taken anywhere along it, and the one of the traces is as wide as what was measured.
          (height < 43.5 || (width < 43.5 && !el.matches('[type="range"]')))
        );
      });
      const fields = all.filter(
        (el) =>
          el.matches(
            'select, textarea, input:not([type="checkbox"], [type="radio"], [type="range"])',
          ) &&
          seen(el) &&
          Number.parseFloat(getComputedStyle(el).fontSize) < 16,
      );
      return [...words, ...targets, ...fields].map((el) => el.outerHTML.slice(0, 160));
    },
    [touch, TARGETS] as const,
  );

/**
 * The boxes in `selector` that scroll down and are wider inside than they are: what stands past
 * their edge is found by no measure of the window. A box that only scrolls sideways may do so.
 */
const tooWide = (page: Page, selector: string): Promise<string[]> =>
  page
    .locator(selector)
    .evaluate((view) =>
      [view, ...view.querySelectorAll("*")]
        .filter(
          (el) =>
            el.checkVisibility() &&
            el.scrollWidth > el.clientWidth &&
            (el.matches(".page-body") ||
              (el.scrollHeight > el.clientHeight &&
                ["auto", "scroll"].includes(getComputedStyle(el).overflowY))),
        )
        .map((el) => `${el.scrollWidth} in ${el.clientWidth}: ${el.outerHTML.slice(0, 160)}`),
    );

for (const theme of ["dark", "light"] as const) {
  for (const [width, height] of SIZES) {
    test(`every page can be read at ${width} by ${theme}`, async ({ page }) => {
      test.slow();
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      const shell = await openShell(page);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      for (const title of VIEWS) {
        await test.step(title, async () => {
          const view = await read(shell, title);
          // From its top to its foot: axe reads the words of a control only while they are on screen.
          const body = view.locator(".page-body:visible");
          for (let down = true; down; ) {
            // Asked again until it holds: a page that was just opened is still set into its size.
            await soft.poll(() => findings(page, VIEW, RULES)).toEqual([]);
            down =
              (await body.count()) === 1 &&
              (await body.evaluate((el) => {
                const before = el.scrollTop;
                el.scrollBy({ top: el.clientHeight, behavior: "instant" });
                return el.scrollTop > before;
              }));
          }
          await soft.poll(() => tooSmall(page, VIEW, width < 760)).toEqual([]);
          const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          expect.soft(wide).toBeLessThanOrEqual(0);
          expect.soft(await tooWide(page, VIEW)).toEqual([]);
          // Nothing is cut off at the foot: the last thing to press can be reached.
          const last = view.locator("button:visible").last();
          await last.scrollIntoViewIfNeeded();
          await expect.soft(last).toBeInViewport();
        });
      }
    });
  }
}

/** What has the focus, in a few words, or `null` where a key would go nowhere. */
const holder = (page: Page): Promise<string | null> =>
  page.evaluate(() => {
    const at = document.activeElement;
    return at === null || at === document.body ? null : at.outerHTML.slice(0, 120);
  });

for (const width of [390, 1440]) {
  test(`Tab reaches every control of every page at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const shell = await openShell(page);
    for (const title of VIEWS) {
      const view = await read(shell, title);
      await view.evaluate((el: HTMLElement) => el.focus());
      const stops = await view.evaluateHandle(() => new Set<Element>());
      for (let inside = true, i = 0; inside && i < 200; i++) {
        await page.keyboard.press("Tab");
        inside = await view.evaluate((el, seen) => {
          const at = document.activeElement;
          if (at === null || at === el || !el.contains(at) || seen.has(at)) return false;
          seen.add(at);
          return true;
        }, stops);
      }
      const { missed, hidden } = await view.evaluate((el, seen) => {
        const words = (one: Element) => one.outerHTML.slice(0, 160);
        const drawn = (one: Element) =>
          one.checkVisibility({ visibilityProperty: true }) && one.getClientRects().length > 0;
        /** Arrow keys walk these, and Tab stops at one of them. */
        const group = (one: Element) =>
          one instanceof HTMLInputElement && one.type === "radio"
            ? [...el.querySelectorAll(`input[name="${CSS.escape(one.name)}"]`)]
            : [
                ...(one
                  .closest('[role="toolbar"], [role="tree"], [role="listbox"], [role="tablist"]')
                  ?.querySelectorAll("*") ?? [one]),
              ];
        const controls = el.querySelectorAll(
          ":is(a[href], button, input, select, textarea, summary, [tabindex='0']):not(:disabled)",
        );
        return {
          missed: [...controls]
            .filter((one) => drawn(one) && group(one).every((other) => !seen.has(other)))
            .map(words),
          hidden: [...seen].filter((one) => !drawn(one)).map(words),
        };
      }, stops);
      expect.soft(missed, `${title}: Not Reached`).toEqual([]);
      expect.soft(hidden, `${title}: Reached And Not Drawn`).toEqual([]);
      expect(await stops.evaluate((seen) => seen.size), title).toBeGreaterThan(0);
    }
  });
}

test("a press on a page leaves the focus somewhere, whatever it takes away", async ({ page }) => {
  test.slow();
  const shell = await openShell(page);
  for (const title of VIEWS) {
    const view = await read(shell, title);
    const buttons = () => view.locator("button:enabled:visible");
    const count = await buttons().count();
    for (let i = 0; i < count; i++) {
      const button = buttons().nth(i);
      // What an earlier press took away.
      if ((await button.count()) === 0) break;
      const name = await button.evaluate((el) => el.ariaLabel ?? el.textContent);
      await button.click();
      await expect.soft.poll(() => holder(page), `${title}: ${name}`).not.toBeNull();
      if (await page.locator("dialog[open], [role=menu]").count())
        await page.keyboard.press("Escape");
      if (await view.isHidden()) await shell.view(title);
    }
    // Blank ground takes nothing: the strip beside the end of every line, under the head.
    const control = view.locator("button:enabled:visible").first();
    await control.focus();
    const held = await holder(page);
    const box = await view.boundingBox();
    if (box === null) throw new Error(`${title} is not drawn`);
    await page.mouse.click(box.x + box.width - 6, box.y + 60);
    expect.soft(await holder(page), `${title}: Blank Ground`).toBe(held);
  }
});

test("a line of Settings that is put back leaves the focus in its control", async ({ page }) => {
  const shell = await openShell(page);
  const settings = await shell.view("Settings");
  await settings.getByText("Light", { exact: true }).click();
  const back = settings.getByRole("button", { name: "Put Back Theme" });
  await back.click();
  await expect(back).toHaveCount(0);
  await expect(settings.getByRole("radio", { name: "System" })).toBeFocused();
});

test("a view's title stands where a thread's stands", async ({ page }) => {
  const shell = await openShell(page);
  const title = (inside: string) =>
    page.locator(`${inside} h1`).evaluate((h1) => {
      const { fontSize, fontWeight } = getComputedStyle(h1);
      return { x: h1.getBoundingClientRect().x, fontSize, fontWeight };
    });
  for (const width of [1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await shell.open("Search Index");
    const thread = await title("[data-tile]");
    for (const name of VIEWS) {
      await shell.view(name);
      expect(await title(VIEW), `${name} at ${width}`).toEqual(thread);
    }
  }
});

test("a page is there as it was left, after a thread and after a reload", async ({ page }) => {
  const shell = await openShell(page);
  const sessions = await shell.view("Sessions");
  await sessions.getByRole("button", { name: "Search", exact: true }).click();
  await sessions.getByRole("searchbox").fill("tides");
  await shell.open("Search Index");
  await shell.view("Sessions");
  await expect(sessions.getByRole("searchbox")).toHaveValue("tides");
  await expect.poll(() => ipcCalls(page, "store_set")).not.toEqual([]);
  await page.reload();
  // The frame that was open opens by itself. Not `enter()`: it looks for a question that came as a
  // live event and is not in the log.
  await expect(page.getByRole("heading", { level: 1, name: "Sessions" })).toBeVisible();
});

test("nothing moves by itself on a page, and nothing at all under reduced motion", async ({
  page,
}) => {
  // The configuration reduces motion for every spec, which would hide what this one looks for.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const shell = await openShell(page);
  const endless = () =>
    page.evaluate(() =>
      document
        .getAnimations()
        .filter((one) => one.effect?.getComputedTiming().iterations === Number.POSITIVE_INFINITY)
        .map((one) => {
          const { target } = one.effect as KeyframeEffect;
          return target?.closest(".mark") === null ? target.outerHTML.slice(0, 120) : null;
        })
        .filter((one) => one !== null),
    );
  for (const title of VIEWS) {
    await read(shell, title);
    expect(await endless(), title).toEqual([]);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  // A fade at the edge of a list stands still until the person scrolls it: its time is the scroll.
  const moving = () =>
    page.evaluate(
      () =>
        document.getAnimations().filter(({ timeline }) => timeline === document.timeline).length,
    );
  await expect.poll(moving).toBe(0);
});

test("the classic frame stays dark and whole beside a light shell", async ({ page }) => {
  test.slow();
  await page.emulateMedia({ colorScheme: "light" });
  const shell = await openShell(page);
  // Under reduced motion a change of colour still takes the length of one frame.
  const ground = () =>
    page.evaluate(async () => {
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      return getComputedStyle(document.documentElement).backgroundColor;
    });
  const day = await ground();
  await shell.view("Settings");
  await shell.leave();
  await expect(page.locator("html")).not.toHaveAttribute("data-theme");
  const night = await ground();
  expect(night).not.toBe(day);
  for (const name of SIDEBAR_PAGES) {
    if (name === "Threads") continue;
    await shell.app.goTo(name);
    expect(await ground(), name).toBe(night);
    expect
      .soft(
        await findings(page, CLASSIC, { runOnly: { type: "rule", values: ["color-contrast"] } }),
        name,
      )
      .toEqual([]);
  }
  await shell.enter();
  expect(await ground()).toBe(day);
});

test("forced colours leave every page its choice and its focus", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Only Chromium emulates forced colours.");
  await page.emulateMedia({ forcedColors: "active" });
  const shell = await openShell(page);
  const sessions = await shell.view("Sessions");
  const list = sessions.getByRole("button", { name: "Sessions", exact: true });
  const search = sessions.getByRole("button", { name: "Search", exact: true });
  const outline = (el: typeof list) => el.evaluate((node) => getComputedStyle(node).outlineStyle);
  expect(await outline(list)).not.toBe("none");
  expect(await outline(search)).toBe("none");
  await search.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  expect(await outline(search)).toBe("solid");
  // A stroke is not repainted by the system: the tokens have to be its colours.
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ forcedColors: "active", colorScheme });
    const diagnostics = await shell.view("Diagnostics");
    const stroke = await diagnostics
      .locator('svg[viewBox="0 0 19 24"] path')
      .first()
      .evaluate((path) => getComputedStyle(path).stroke);
    expect(stroke).toBe(await page.evaluate(() => getComputedStyle(document.body).color));
  }
});
