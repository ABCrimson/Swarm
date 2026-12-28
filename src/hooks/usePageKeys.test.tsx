// Which box a key is given to, in jsdom, which has neither layout nor a scroll
// of its own: both are said here. What the engines do is asked in
// usePageKeys.browser.test.tsx and, of every page, in e2e/focus.spec.ts.

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isDrawn, isNowhere, usePageKeys } from "#hooks/usePageKeys";

function Page(): React.ReactElement {
  usePageKeys();
  return (
    <main id="main-content" tabIndex={-1}>
      <button type="button">Refresh</button>
      <input aria-label="Filter" />
      <div data-testid="first" style={{ overflowY: "auto" }}>
        <p>Words</p>
      </div>
      <div data-testid="second" style={{ overflowY: "auto" }}>
        <p>Other Words</p>
        <button type="button">Save</button>
      </div>
    </main>
  );
}

/** jsdom has none. `told` is what it calls when what it observes is no longer drawn. */
let told: (() => void) | undefined;
class Observer {
  constructor(callback: () => void) {
    told = callback;
  }
  observe(): void {}
  disconnect(): void {}
}

const box = (name: string) => screen.getByTestId(name);

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", Observer);
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (this: Element) {
    return (this.isConnected ? [new DOMRect(0, 0, 10, 10)] : []) as unknown as DOMRectList;
  });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(500);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(100);
  return () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  };
});

describe("usePageKeys", () => {
  it("lends the focus to the first box, and takes its place back when the focus goes", () => {
    render(<Page />);
    screen.getByRole("main").focus();
    fireEvent.keyDown(screen.getByRole("main"), { key: "PageDown" });
    expect(box("first")).toHaveFocus();
    expect(isNowhere(box("first"))).toBe(true);
    screen.getByRole("button", { name: "Refresh" }).focus();
    expect(box("first")).not.toHaveAttribute("tabindex");
    expect(box("first")).not.toHaveAttribute("data-box");
  });

  it("gives the keys to the box that was pressed", () => {
    render(<Page />);
    fireEvent.mouseDown(screen.getByText("Other Words"));
    fireEvent.mouseUp(screen.getByText("Other Words"));
    expect(screen.getByRole("main")).toHaveFocus();
    fireEvent.keyDown(document.body, { key: "End" });
    expect(box("second")).toHaveFocus();
  });

  it("gives a pressed button the focus that the engine did not", () => {
    render(<Page />);
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.mouseDown(save);
    fireEvent.mouseUp(save);
    expect(save).toHaveFocus();
  });

  it.each([
    ["a field", { key: "End" }, () => screen.getByRole("textbox")],
    ["a button, by Space", { key: " " }, () => screen.getByRole("button", { name: "Refresh" })],
    ["a page, by a letter", { key: "j" }, () => screen.getByRole("main")],
    ["a page, with Shift", { key: "End", shiftKey: true }, () => screen.getByRole("main")],
  ])("leaves the focus to %s", (_what, key, holder) => {
    render(<Page />);
    holder().focus();
    fireEvent.keyDown(holder(), key);
    expect(holder()).toHaveFocus();
  });

  it("catches the focus of what is taken away, once the observer is done", async () => {
    render(<Page />);
    const save = screen.getByRole("button", { name: "Save" });
    save.focus();
    told?.();
    await new Promise((resolve) => setTimeout(resolve));
    expect(save).toHaveFocus();
    save.remove();
    told?.();
    expect(document.body).toHaveFocus();
    await vi.waitFor(() => expect(screen.getByRole("main")).toHaveFocus());
  });

  it("hears nothing after the page is gone", () => {
    const { unmount } = render(<Page />);
    unmount();
    const main = document.body.appendChild(document.createElement("main"));
    main.id = "main-content";
    main.innerHTML = '<div style="overflow-y: auto"></div>';
    fireEvent.keyDown(document.body, { key: "PageDown" });
    expect(document.body).toHaveFocus();
    expect(isDrawn(main)).toBe(true);
    main.remove();
    expect(isDrawn(main)).toBe(false);
    expect(isDrawn(null)).toBe(false);
  });
});
