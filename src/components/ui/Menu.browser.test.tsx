// The menu in real Chromium and WebKit (vitest.config.ts, project `browser`),
// with the app's stylesheets: only an engine places it at what it was opened at.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { Menu } from "#components/ui/Menu";

let root: Root | undefined;
const placed: HTMLElement[] = [];

afterEach(async () => {
  root?.unmount();
  root = undefined;
  for (const el of placed.splice(0)) el.remove();
  await page.viewport(1280, 800);
});

/** Opens a menu at a box of the window and says where it stands. */
async function open(left: number, top: number, entries = 1): Promise<DOMRect> {
  const source = document.createElement("button");
  source.style.cssText = `position:fixed;left:${left}px;top:${top}px;width:200px;height:60px`;
  const host = document.createElement("div");
  document.body.append(source, host);
  placed.push(source, host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() =>
    mounted.render(
      <Menu
        label="A Menu"
        groups={[
          Array.from({ length: entries }, (_, at) => ({
            label: `Snooze Until Tomorrow ${at}`,
            run: () => {},
          })),
        ]}
        source={source}
        onClose={() => {}}
      />,
    ),
  );
  await expect.element(page.getByRole("menuitem").first()).toBeVisible();
  return page.getByRole("menu").element().getBoundingClientRect();
}

it.each([
  ["cut by the right edge", 310, 300],
  ["cut by the left edge", -150, 300],
  ["cut by the right edge, at the foot", 310, 760],
])("stands whole in the window at a card that is %s", async (_, left, top) => {
  await page.viewport(390, 844);
  const box = await open(left, top);
  expect(box.left).toBeGreaterThanOrEqual(0);
  expect(box.right).toBeLessThanOrEqual(390);
  expect(box.top).toBeGreaterThanOrEqual(0);
  expect(box.bottom).toBeLessThanOrEqual(844);
  // Beside the card and not over it.
  expect(box.top >= top + 60 || box.bottom <= top).toBe(true);
});

it("stands at the start of what it was opened at where there is room", async () => {
  await page.viewport(1280, 800);
  const box = await open(300, 300);
  expect([box.left, box.top]).toEqual([300, 364]);
});

it("stands whole over what it was opened at where a low window has no room beside it", async () => {
  await page.viewport(720, 360);
  for (const left of [300, 600]) {
    const box = await open(left, 150, 8);
    expect(box.top).toBeGreaterThanOrEqual(8);
    expect(box.bottom).toBe(352);
    expect(box.right).toBeLessThanOrEqual(712);
    root?.unmount();
  }
});
