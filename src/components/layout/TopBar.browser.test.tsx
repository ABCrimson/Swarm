// Where focus goes around the command palette in a real engine: into the
// palette's input when the top bar's button opens it, back to the button
// when it closes.

import "#test/browser-styles";
import { getDefaultStore } from "jotai";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CommandPalette } from "#components/command/CommandPalette";
import { TopBar } from "#components/layout/TopBar";
import { ensureTemporal } from "#lib/polyfills";
import { commandPaletteOpenAtom, sidebarCollapsedAtom } from "#store/ui";

beforeEach(ensureTemporal);

/** Opens the palette from the focused top bar button and returns that button. */
async function openFromButton() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    root.unmount();
    host.remove();
  });
  flushSync(() =>
    root.render(
      <>
        <TopBar />
        <CommandPalette />
      </>,
    ),
  );
  const button = page.getByRole("button", { name: /^Search Or Run A Command/ });
  // From the keyboard: WebKit does not focus a button on a mouse click.
  button.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByPlaceholder("Type A Command Or Search…")).toHaveFocus();

  return button;
}

it("returns focus to the button when Escape closes the palette it opened", async () => {
  const button = await openFromButton();

  await userEvent.keyboard("{Escape}");

  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(button).toHaveFocus();
});

it("stays closed when Enter runs a command, though focus is back on the button by the key's release", async () => {
  // A narrow window has no such command.
  await page.viewport(1280, 800);
  const button = await openFromButton();
  const store = getDefaultStore();
  onTestFinished(() => store.set(sidebarCollapsedAtom, false));
  await userEvent.fill(page.getByPlaceholder("Type A Command Or Search…"), "Toggle Sidebar");
  await expect
    .element(page.getByRole("option", { name: "Toggle Sidebar" }))
    .toHaveAttribute("aria-selected", "true");

  await userEvent.keyboard("{Enter}");

  await expect.element(button).toHaveFocus();
  expect(store.get(sidebarCollapsedAtom)).toBe(true);
  expect(store.get(commandPaletteOpenAtom)).toBe(false);
});
