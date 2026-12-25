// What only a real engine decides about the kill question: where focus lands
// when the command palette (a Radix modal outside the top layer) closes as the
// question opens, and that the palette's `pointer-events: none` on the body
// is gone by then, so the question's buttons take clicks.
//
// `#lib/tauri` is mocked in spy mode for the reason dialog.browser.test.tsx gives.

import "#test/browser-styles";
import { getDefaultStore } from "jotai";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CommandPalette } from "#components/command/CommandPalette";
import { KillWorkerDialog } from "#components/worker/KillWorkerDialog";
import { ensureTemporal } from "#lib/polyfills";
import { killWorker } from "#lib/tauri";
import { commandPaletteOpenAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";

vi.mock(import("#lib/tauri"), { spy: true });

beforeEach(async () => {
  await ensureTemporal();
  vi.mocked(killWorker).mockReset().mockResolvedValue(undefined);
});

async function askFromPalette(): Promise<void> {
  useWorkerStore.getState().addWorker({
    id: "w-1",
    name: "Lint Fixer",
    state: "running",
    startedAt: new Date(0).toISOString(),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    root.unmount();
    host.remove();
    useWorkerStore.getState().removeWorker("w-1");
  });
  flushSync(() =>
    root.render(
      <>
        <CommandPalette />
        <KillWorkerDialog />
      </>,
    ),
  );
  getDefaultStore().set(commandPaletteOpenAtom, true);
  await userEvent.fill(page.getByPlaceholder("Type A Command Or Search…"), "Kill Lint Fixer");
  const command = page.getByRole("option", { name: "Kill Lint Fixer" });
  await expect.element(command).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("alertdialog", { name: "Kill Lint Fixer?" })).toBeVisible();
}

it("focuses Cancel when the palette asks, so a second Enter kills nothing", async () => {
  await askFromPalette();
  await expect.element(page.getByRole("button", { name: "Cancel" })).toHaveFocus();

  await userEvent.keyboard("{Enter}");

  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(killWorker).not.toHaveBeenCalled();
});

it("takes the click on Kill Worker after the palette closed", async () => {
  await askFromPalette();

  await userEvent.click(page.getByRole("button", { name: "Kill Worker" }));

  await expect.poll(() => vi.mocked(killWorker).mock.calls).toEqual([["w-1"]]);
});
