// The Settings page in Chromium and WebKit (vitest.config.ts, project
// `browser`): where its parts stand, what it keeps while it is hidden, and its
// shortcut capture. Clicking a shortcut chip captures
// every key until the chip loses focus, so clicking into a field must end the
// capture and let the field be typed in. WebKit on macOS does not focus a
// clicked button, but Playwright's WebKit on Linux (GTK/WPE) does, so there
// this case passes even if the chip does not focus itself; the jsdom case in
// Settings.test.tsx is the proof on every host.

import "#test/browser-styles";
import { Activity } from "react";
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

/** Draws the page in a box of the size a view has, and hands back its parts. */
function draw(mode: "visible" | "hidden", width: number, height: number): HTMLElement {
  if (host === undefined) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  Object.assign(host.style, { width: `${width}px`, height: `${height}px` });
  flushSync(() =>
    root?.render(
      <Activity mode={mode}>
        <main className="view" style={{ height: "100%" }}>
          <Settings />
        </main>
      </Activity>,
    ),
  );
  return host;
}

const one = (at: ParentNode, selector: string): HTMLElement => {
  const found = at.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`No ${selector}`);
  return found;
};

it("is where it was left, to the pixel, after it was hidden", () => {
  const at = draw("visible", 760, 600);
  const body = one(at, ".page-body");
  body.scrollTop = 777;
  draw("hidden", 760, 600);
  draw("visible", 760, 600);
  expect(one(at, ".page-body").scrollTop).toBe(777);
});

it("names its sections beside them where there is room, and says which is in view", async () => {
  await page.viewport(1440, 900);
  const at = draw("visible", 1176, 900);
  const body = one(at, ".page-body");
  const named = (): string | null => one(at, 'nav [aria-current="true"]').textContent;
  expect(named()).toBe("Look");
  const alerts = [...at.querySelectorAll("h2")].find((one) => one.textContent === "Alerts");
  if (alerts === undefined) throw new Error("No Alerts");
  body.scrollTop += alerts.getBoundingClientRect().top - body.getBoundingClientRect().top;
  await expect.poll(named).toBe("Alerts");
  body.scrollTop = body.scrollHeight;
  await expect.poll(named).toBe("About");
  body.scrollTop = 0;
  await expect.poll(named).toBe("Look");
  // A section near the end cannot come to the top: the one that was asked for is still the one.
  for (const name of ["Keys", "Reading Aloud", "Limits"]) {
    await userEvent.click(page.getByRole("button", { name, exact: true }));
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    expect(named()).toBe(name);
  }
  await page.viewport(1239, 900);
  expect(one(at, "nav").checkVisibility()).toBe(false);
});

it.each([1440, 1024, 390])("puts nothing over anything, in a window of %i", async (width) => {
  await page.viewport(width, 900);
  const at = draw("visible", width < 760 ? width : width - 264, 900);
  const body = one(at, ".page-body");
  expect(body.scrollWidth).toBe(body.clientWidth);
  for (const row of at.querySelectorAll(".setting")) {
    const [words, control] = [one(row, ".setting-words"), row.querySelector(".setting-control")];
    if (control === null) continue;
    const [a, b] = [words.getBoundingClientRect(), control.getBoundingClientRect()];
    expect(a.right <= b.left || a.bottom <= b.top).toBe(true);
  }
});

it("sets the choices of a theme beside each other from the axis on, in one column", async () => {
  await page.viewport(720, 900);
  const at = draw("visible", 720, 900);
  const labels = [...at.querySelectorAll(".setting-choices > label")].map((label) =>
    label.getBoundingClientRect(),
  );
  const [first, second, third] = labels;
  if (!(first && second && third)) throw new Error("No Choices");
  expect(first.left).toBe(one(at, ".setting-words").getBoundingClientRect().left);
  expect([second.left - first.right, third.left - second.right]).toEqual([24, 24]);
  expect(labels.map(({ height }) => height)).toEqual([44, 44, 44]);
  // A button is as wide as its words where a line has room for more.
  const save = page.getByRole("button", { name: "Save API Key" }).element();
  expect(save.getBoundingClientRect().width).toBeLessThan(200);
  expect(save.getBoundingClientRect().left).toBe(first.left);
  await page.viewport(390, 844);
  draw("visible", 390, 844);
  expect(save.getBoundingClientRect().width).toBeGreaterThan(300);
});

it("gives a finger the whole row", async () => {
  await page.viewport(390, 844);
  const at = draw("visible", 390, 844);
  const toggle = page.getByRole("switch", { name: "Terminal Screen Reader Support" }).element();
  toggle.scrollIntoView({ block: "center" });
  const row = toggle.closest(".setting")?.getBoundingClientRect();
  if (row === undefined) throw new Error("No row");
  expect(row.height).toBeGreaterThanOrEqual(44);
  const hit = document.elementFromPoint(row.x + 4, row.bottom - 4);
  expect(hit?.closest("label")?.htmlFor).toBe(toggle.id);
  expect(at.contains(hit)).toBe(true);
});

it("ends a shortcut capture when another field is clicked, so the field takes the typed keys", async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(<Settings />));
  const chip = page.getByRole("button", { name: /Change Shortcut For Performance Overlay$/ });
  const retention = page.getByRole("spinbutton", { name: "Log Retention" });
  const binding = chip.element().textContent;

  await userEvent.click(chip);
  await expect.element(chip).toHaveTextContent("Press Keys…");
  await userEvent.click(retention);
  await userEvent.clear(retention);
  await userEvent.keyboard("500");

  await expect.element(retention).toHaveValue(500);
  expect(chip.element().textContent).toBe(binding);
});
