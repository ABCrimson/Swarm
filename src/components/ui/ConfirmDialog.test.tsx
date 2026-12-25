import "#test/top-layer-shim";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ConfirmDialog } from "#components/ui/ConfirmDialog";

function ask() {
  const onClose = vi.fn<(confirmed: boolean) => void>();
  render(
    <ConfirmDialog title="Delete Session?" confirmLabel="Delete Session" onClose={onClose}>
      This Cannot Be Undone.
    </ConfirmDialog>,
  );
  return onClose;
}

it("is a modal alert dialog named by its title and described by its text", () => {
  ask();
  const dialog = screen.getByRole("alertdialog", { name: "Delete Session?" });
  expect(dialog).toHaveAttribute("open");
  expect(dialog).toHaveAccessibleDescription("This Cannot Be Undone.");
});

it("answers yes only through the confirming button", async () => {
  const onClose = ask();
  await userEvent.click(screen.getByRole("button", { name: "Delete Session" }));
  expect(onClose).toHaveBeenCalledExactlyOnceWith(true);
});

it("answers no to Cancel", async () => {
  const onClose = ask();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledExactlyOnceWith(false);
});

it("answers no to Escape", async () => {
  const onClose = ask();
  await userEvent.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledExactlyOnceWith(false);
});
