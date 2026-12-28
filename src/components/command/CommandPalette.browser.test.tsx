// What only a real engine decides about the palette: that a list which draws
// only the commands in sight is as long as it says before it has drawn the rest.
//
// `#lib/tauri` is mocked in spy mode for the reason dialog.browser.test.tsx gives.

import "#test/browser-styles";
import { getDefaultStore } from "jotai";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import { CommandPalette } from "#components/command/CommandPalette";
import { ensureTemporal } from "#lib/polyfills";
import { commandPaletteOpenAtom } from "#store/ui";

vi.mock(import("#lib/tauri"), { spy: true });

/** A command out of sight gets its height when it comes into sight, which is told a frame late. */
const drawn = () =>
  new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined))));

// WebKit does not hold on to what is in sight when something above it changes
// its height: the commands would move away under the pointer, and a press be lost.
it.each([1280, 390])("keeps the length of its list while it is scrolled, at %s", async (width) => {
  await ensureTemporal();
  await page.viewport(width, 800);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    flushSync(() => getDefaultStore().set(commandPaletteOpenAtom, false));
    root.unmount();
    host.remove();
  });
  flushSync(() => root.render(<CommandPalette />));
  getDefaultStore().set(commandPaletteOpenAtom, true);
  const locator = page.getByRole("listbox", { name: "Swarm Command Palette" });
  await expect.element(locator).toBeVisible();
  await drawn();
  const list = locator.element();
  const length = list.scrollHeight;
  expect(length).toBeGreaterThan(list.clientHeight * 1.5);
  for (let top = 0; top < length; top += 100) {
    list.scrollTop = top;
    await drawn();
    expect(list.scrollHeight).toBe(length);
  }
});
