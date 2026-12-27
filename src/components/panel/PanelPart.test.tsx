// The panel before its chunk is here: a press is answered at once, and the way out is there.

import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { Panel } from "#components/panel/Panel";

type Props = Parameters<typeof Panel>[0];
/** Its own suite says what is in it. */
const Tabs = ({ onClose }: Props) => (
  <aside className="panel" aria-label="Panel">
    <button type="button" role="tab" aria-selected="true">
      Why
    </button>
    <button type="button" onClick={onClose}>
      Close The Panel
    </button>
  </aside>
);
const onClose = vi.fn();
/** Draws the panel in a tile. `read` answers the read of its chunk. */
const show = async (read: () => Promise<unknown>) => {
  vi.resetModules();
  vi.doMock("#components/panel/Panel", read as () => Promise<object>);
  const part = await import("#components/panel/PanelPart");
  const drawn = (open: boolean) => (
    <main data-tile="a">{open && <part.PanelPart {...({ onClose } as unknown as Props)} />}</main>
  );
  const { rerender } = render(drawn(true));
  return { ...part, open: (is: boolean) => rerender(drawn(is)) };
};
const panel = () => screen.getByRole("complementary", { name: "Panel" });

beforeEach(() => {
  onClose.mockReset();
});

it("opens at once, has a way out, and keeps the focus when the rest comes", async () => {
  const { promise, resolve } = Promise.withResolvers<object>();
  const { loadPanel } = await show(() => promise);
  expect(panel()).toBeVisible();
  expect(screen.queryByRole("tab")).toBeNull();
  const close = screen.getByRole("button", { name: "Close The Panel" });
  await userEvent.setup().click(close);
  expect(onClose).toHaveBeenCalledOnce();
  expect(close).toHaveFocus();
  resolve({ Panel: Tabs });
  await act(loadPanel);
  expect(screen.getByRole("tab", { name: "Why" })).toHaveFocus();
});

it("takes no focus that is elsewhere when the rest comes", async () => {
  const { promise, resolve } = Promise.withResolvers<object>();
  const { loadPanel } = await show(() => promise);
  const box = document.body.appendChild(document.createElement("textarea"));
  box.focus();
  resolve({ Panel: Tabs });
  await act(loadPanel);
  expect(screen.getByRole("tab", { name: "Why" })).toBeVisible();
  expect(box).toHaveFocus();
  box.remove();
});

it("says that it could not be loaded, and reads it again when it is opened again", async () => {
  let fails = true;
  const read = vi.fn(async () => {
    if (fails) throw new Error("Gone");
    return { Panel: Tabs };
  });
  const { open } = await show(read);
  expect(await screen.findByRole("alert")).toHaveTextContent("The Panel Could Not Be Loaded.");
  expect(screen.getByRole("button", { name: "Close The Panel" })).toBeVisible();
  fails = false;
  open(false);
  open(true);
  expect(await screen.findByRole("tab", { name: "Why" })).toBeVisible();
});
