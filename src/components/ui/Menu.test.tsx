import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Menu } from "#components/ui/Menu";
import "#test/top-layer-shim";

const run = vi.fn();
function Page() {
  const [source, setSource] = useState<HTMLElement | null>(null);
  return (
    <>
      <button type="button" onClick={({ currentTarget }) => setSource(currentTarget)}>
        Open
      </button>
      {source !== null && (
        <Menu
          label="Tides"
          source={source}
          onClose={() => setSource(null)}
          groups={[
            [
              { label: "Settle", hint: "S", run: () => run("settle") },
              { label: "Dense", checked: true, run: () => run("dense") },
            ],
            [{ label: "Pause", why: "It Does Not Run", run: () => run("pause") }],
          ]}
        />
      )}
    </>
  );
}

describe("Menu", () => {
  it("opens on its first entry, moves with the arrows and wraps", async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByRole("menu", { name: "Tides" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Settle" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitemcheckbox", { name: "Dense", checked: true })).toHaveFocus();
    await user.keyboard("{End}{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Settle" })).toHaveFocus();
  });

  it("runs an entry once it has closed, and says why another does nothing", async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    const pause = screen.getByRole("menuitem", { name: /^Pause/ });
    expect(pause).toHaveAttribute("aria-disabled", "true");
    expect(pause).toHaveTextContent("It Does Not Run");
    await user.click(pause);
    expect(run).not.toHaveBeenCalled();
    await user.click(screen.getByRole("menuitem", { name: "Settle" }));
    expect(run.mock.calls).toEqual([["settle"]]);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("runs nothing for the Enter that opened it and is still down", async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    const settle = screen.getByRole("menuitem", { name: "Settle" });
    // False: its default, a click on the entry, was prevented.
    expect(fireEvent.keyDown(settle, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(settle, { key: "Enter" })).toBe(true);
  });

  it("closes on Escape and on Tab, and gives the focus back", async () => {
    const user = userEvent.setup();
    render(<Page />);
    for (const key of ["{Escape}", "{Tab}"]) {
      await user.click(screen.getByRole("button", { name: "Open" }));
      await user.keyboard(key);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      if (key === "{Escape}") expect(screen.getByRole("button", { name: "Open" })).toHaveFocus();
    }
  });

  it("opens under a right button that is down only once it comes up", () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(<Menu label="M" source={document.body} held groups={[[]]} onClose={onClose} />);
    const menu = screen.getByRole("menu", { hidden: true });
    expect(menu.matches(":popover-open")).toBe(false);
    fireEvent.pointerUp(window);
    act(() => vi.runAllTimers());
    expect(menu.matches(":popover-open")).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });
});
