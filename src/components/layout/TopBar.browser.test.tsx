// Where focus goes around the command palette in a real engine: into the
// palette's input when the top bar's button opens it, back to the button
// when it closes.

import "#test/browser-styles";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CommandPalette } from "#components/command/CommandPalette";
import { TopBar } from "#components/layout/TopBar";
import { ensureTemporal } from "#lib/polyfills";

beforeEach(ensureTemporal);

it("returns focus to the button when Escape closes the palette it opened", async () => {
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

  await userEvent.keyboard("{Escape}");

  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(button).toHaveFocus();
});
