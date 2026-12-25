// The Settings page's shortcut capture in Chromium and WebKit
// (vitest.config.ts, project `browser`). Clicking a shortcut chip captures
// every key until the chip loses focus, so clicking into a field must end the
// capture and let the field be typed in. WebKit on macOS does not focus a
// clicked button, but Playwright's WebKit on Linux (GTK/WPE) does, so there
// this case passes even if the chip does not focus itself; the jsdom case in
// Settings.test.tsx is the proof on every host.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { hasCapability } from "#lib/tauri";
import { Settings } from "#pages/Settings";

vi.mock(import("#lib/tauri"), { spy: true });

let root: Root | undefined;
let host: HTMLElement | undefined;

beforeEach(() => {
  // No desktop capability, so the page reads no saved API key.
  vi.mocked(hasCapability).mockReturnValue(false);
});

afterEach(() => {
  root?.unmount();
  host?.remove();
  root = undefined;
  host = undefined;
});

it("ends a shortcut capture when another field is clicked, so the field takes the typed keys", async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(<Settings />));
  const chip = page.getByRole("button", { name: "Change Shortcut For Performance Overlay" });
  const retention = page.getByLabelText("Log Retention");
  const binding = chip.element().textContent;

  await userEvent.click(chip);
  await expect.element(chip).toHaveTextContent("Press Keys…");
  await userEvent.click(retention);
  await userEvent.clear(retention);
  await userEvent.keyboard("500");

  await expect.element(retention).toHaveValue(500);
  expect(chip.element().textContent).toBe(binding);
});
