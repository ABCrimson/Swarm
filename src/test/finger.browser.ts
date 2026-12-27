// A finger on the glass, by Chromium's own input, for the suites of the browser project
// alone (tsconfig.test.json leaves it out). The click of a tap goes to
// whatever stands under the finger when it lifts, wherever the tap began.

// Its types give `cdp()` a `send`.
import type {} from "@vitest/browser-playwright";
import { cdp } from "vitest/browser";

/**
 * Runs `use` in a window that feels fingers. `down` puts one on its target, and gives what lifts it and waits
 * for the click. Going in and out draws the page anew, so a suite mounts what it touches in `use`. Chromium
 * alone has it.
 */
export async function withFingers(
  use: (down: (target: Element) => Promise<() => Promise<void>>) => Promise<void>,
): Promise<void> {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true });
  try {
    await use(async (target) => {
      const { left, top, width, height } = target.getBoundingClientRect();
      // The input is the window's, in which the page of a suite is a frame that may be drawn smaller.
      const frame = window.frameElement?.getBoundingClientRect();
      const scale = frame === undefined ? 1 : frame.width / window.innerWidth;
      const x = (frame?.left ?? 0) + (left + width / 2) * scale;
      const y = (frame?.top ?? 0) + (top + height / 2) * scale;
      await cdp().send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      return async () => {
        const { promise, resolve } = Promise.withResolvers<Event>();
        window.addEventListener("click", resolve, { capture: true, once: true });
        await cdp().send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await promise;
      };
    });
  } finally {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  }
}
