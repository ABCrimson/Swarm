import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ARMING_DELAY_MS, useArmed } from "#hooks/useArmed";

const at = { top: 100, left: 40, width: 680, height: 240 };
const block = document.createElement("div");
const moving = { current: block };

/** Two frames, then the delay. */
const ARM_MS = 16 * 2 + ARMING_DELAY_MS;
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** Mounts the hook on `block` and returns whether a press would answer now. */
function arm(): () => boolean {
  const { result } = renderHook(() => useArmed(moving));
  return () => result.current.armedNow.current;
}

describe("useArmed with a block that moves", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.append(block);
    Object.assign(at, { top: 100, left: 40, width: 680, height: 240 });
    vi.spyOn(block, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(at.left, at.top, at.width, at.height),
    );
  });

  it("arms a block that stands still, and does not mind 2 px", async () => {
    const armed = arm();
    await wait(500);
    expect(armed()).toBe(false);
    await wait(ARM_MS - 500);
    expect(armed()).toBe(true);
    at.top += 2;
    await wait(16);
    expect(armed()).toBe(true);
  });

  it.each(["top", "left"] as const)("starts again when its %s moves more", async (side) => {
    const armed = arm();
    await wait(ARM_MS);
    at[side] += 3;
    await wait(16);
    expect(armed()).toBe(false);
    await wait(499);
    expect(armed()).toBe(false);
    await wait(ARM_MS);
    expect(armed()).toBe(true);
  });

  // What grows or wraps inside the block moves its buttons, though its corner stands.
  it.each(["width", "height"] as const)("starts again when its %s changes more", async (side) => {
    const armed = arm();
    await wait(ARM_MS);
    at[side] += 2;
    await wait(16);
    expect(armed()).toBe(true);
    at[side] += 1;
    await wait(16);
    expect(armed()).toBe(false);
    await wait(ARM_MS);
    expect(armed()).toBe(true);
  });

  it("adds up a slow slide", async () => {
    const armed = arm();
    await wait(ARM_MS);
    for (const _ of [1, 2, 3]) {
      at.top += 1;
      await wait(16);
    }
    expect(armed()).toBe(false);
  });

  it.each(["pointerdown", "keydown", "click"])(
    "sees a move that no frame has seen before the %s arrives",
    async (type) => {
      const armed = arm();
      await wait(ARM_MS);
      const seen: boolean[] = [];
      block.addEventListener(type, () => seen.push(armed()), { once: true });
      at.top -= 24;
      act(() => {
        block.dispatchEvent(new Event(type, { bubbles: true }));
      });
      expect(seen).toEqual([false]);
    },
  );

  it("counts from the frame that first finds the block", async () => {
    const late: { current: Element | null } = { current: null };
    const { result } = renderHook(() => useArmed(late));
    await wait(ARM_MS);
    late.current = block;
    await wait(16);
    expect(result.current.armedNow.current).toBe(false);
    await wait(ARM_MS);
    expect(result.current.armedNow.current).toBe(true);
  });

  it("starts again when a menu that lay over it begins to close, and not when one opens", async () => {
    const armed = arm();
    await wait(ARM_MS);
    const menu = document.body.appendChild(document.createElement("div"));
    const toggle = (newState: "open" | "closed") =>
      act(() => {
        menu.dispatchEvent(new ToggleEvent("beforetoggle", { newState }));
      });
    toggle("open");
    expect(armed()).toBe(true);
    toggle("closed");
    expect(armed()).toBe(false);
    await wait(ARM_MS);
    expect(armed()).toBe(true);
    menu.remove();
  });

  it("stops looking when it is unmounted", async () => {
    const { unmount } = renderHook(() => useArmed(moving));
    await wait(ARM_MS);
    unmount();
    const looks = vi.mocked(block.getBoundingClientRect);
    looks.mockClear();
    block.dispatchEvent(new Event("click", { bubbles: true }));
    await wait(ARM_MS);
    expect(looks).not.toHaveBeenCalled();
  });
});
