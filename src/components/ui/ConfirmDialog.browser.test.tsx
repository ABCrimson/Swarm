// What only a real engine decides: which button `showModal()` focuses, and
// that a click on the backdrop closes the question unanswered.

import "#styles/global.css";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ConfirmDialog } from "#components/ui/ConfirmDialog";

function ask() {
  const onClose = vi.fn<(confirmed: boolean) => void>();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    root.unmount();
    host.remove();
  });
  flushSync(() =>
    root.render(
      <ConfirmDialog title="Delete Session?" confirmLabel="Delete Session" onClose={onClose}>
        "Research Sprint" Will Be Deleted. This Cannot Be Undone.
      </ConfirmDialog>,
    ),
  );
  return onClose;
}

it("focuses Cancel, so Enter changes nothing", async () => {
  const onClose = ask();
  await expect.element(page.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => onClose.mock.calls).toEqual([[false]]);
});

it("answers no to a click on the backdrop", async () => {
  const onClose = ask();
  await expect.element(page.getByRole("alertdialog")).toBeVisible();
  await userEvent.pointer({ coords: { x: 5, y: 5 }, keys: "[MouseLeft]" });
  await expect.poll(() => onClose.mock.calls).toEqual([[false]]);
});

it("answers no to the backdrop where the engine lacks `closedby`", async () => {
  // Hides the feature test and the native light dismiss, as an older WebKit would.
  const closedBy = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "closedBy");
  if (closedBy === undefined) throw new Error("this engine lacks closedBy already");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "closedBy");
  onTestFinished(() => {
    Object.defineProperty(HTMLDialogElement.prototype, "closedBy", closedBy);
  });
  const onClose = ask();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toBeVisible();
  dialog.element().removeAttribute("closedby");
  await userEvent.pointer({ coords: { x: 5, y: 5 }, keys: "[MouseLeft]" });
  await expect.poll(() => onClose.mock.calls).toEqual([[false]]);
});
