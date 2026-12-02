import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openContextMenu } from "#lib/context-menu";

const release = (): void => {
  window.dispatchEvent(new Event("pointerup"));
};

describe("openContextMenu", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens at once when no button is held (the keyboard, or a contextmenu fired on the release)", () => {
    const open = vi.fn();

    openContextMenu(false, open);

    expect(open).toHaveBeenCalledOnce();
  });

  it("with a button held, opens in a task after the release, not during it", () => {
    const open = vi.fn();

    openContextMenu(true, open);
    vi.runAllTimers();
    expect(open).not.toHaveBeenCalled();

    release();
    expect(open).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(open).toHaveBeenCalledOnce();
  });

  it("opens once, whatever the releases that follow", () => {
    const open = vi.fn();

    openContextMenu(true, open);
    release();
    vi.runAllTimers();
    release();
    vi.runAllTimers();

    expect(open).toHaveBeenCalledOnce();
  });

  it("never opens once cancelled before the release", () => {
    const open = vi.fn();

    const cancel = openContextMenu(true, open);
    cancel();
    release();
    vi.runAllTimers();

    expect(open).not.toHaveBeenCalled();
  });

  it("never opens once cancelled between the release and its task", () => {
    const open = vi.fn();

    const cancel = openContextMenu(true, open);
    release();
    cancel();
    vi.runAllTimers();

    expect(open).not.toHaveBeenCalled();
  });

  // A gesture can end with no `pointerup` the page sees: a touch pan the
  // engine takes over raises `pointercancel`, and a release outside the
  // window follows its blur. The next, unrelated `pointerup` must not open
  // the menu.
  for (const ending of ["pointercancel", "blur"] as const) {
    it(`never opens once a ${ending} on the window ended the gesture`, () => {
      const open = vi.fn();

      openContextMenu(true, open);
      window.dispatchEvent(new Event(ending));
      release();
      vi.runAllTimers();

      expect(open).not.toHaveBeenCalled();
    });

    it(`still opens when a ${ending} follows the release`, () => {
      const open = vi.fn();

      openContextMenu(true, open);
      release();
      window.dispatchEvent(new Event(ending));
      vi.runAllTimers();

      expect(open).toHaveBeenCalledOnce();
    });
  }
});
