import { act, render } from "@testing-library/react";
import { StrictMode, useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cappedBackingSize,
  MAX_BACKING_PIXELS,
  MAX_RECOVERIES,
  RECOVERY_DELAY_MS,
  type UseWebGPUResult,
  useWebGPU,
} from "#hooks/useWebGPU";
import type { WebGPUContext, WebGPUInitResult } from "#lib/webgpu";
import { initWebGPU } from "#lib/webgpu";

vi.mock("#lib/webgpu", () => ({
  isWebGPUSupported: () => true,
  initWebGPU: vi.fn(),
}));

class StubResizeObserver {
  observe(): void {}
  disconnect(): void {}
}

function fakeContext(): WebGPUContext {
  return {
    device: { destroy: vi.fn() } as unknown as GPUDevice,
    context: {} as GPUCanvasContext,
    format: "bgra8unorm",
  };
}

/** Every context handed out by the mocked `initWebGPU`, in call order. */
let created: WebGPUContext[] = [];
/** The `onDeviceLost` callback of each `initWebGPU` call, in call order. */
let lostCallbacks: Array<() => void> = [];
let latest: UseWebGPUResult | null = null;

function Probe(): React.ReactElement {
  const gpu = useWebGPU();
  const { canvasRef } = gpu;
  useEffect(() => {
    latest = gpu;
  });
  return <canvas ref={canvasRef} />;
}

/** Lets the serialized init chain (a few promise hops) settle. */
async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

describe("useWebGPU", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", StubResizeObserver);
    created = [];
    lostCallbacks = [];
    latest = null;
    vi.mocked(initWebGPU).mockImplementation(async (_canvas, onDeviceLost) => {
      const value = fakeContext();
      created.push(value);
      lostCallbacks.push(onDeviceLost ?? (() => {}));
      return { ok: true, value } satisfies WebGPUInitResult;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.mocked(initWebGPU).mockReset();
  });

  it("initializes exactly once under StrictMode and keeps that device", async () => {
    render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    );
    await settle();

    // The mount → unmount → mount double effect: the first init is
    // abandoned before it starts (the chain checks disposal first), the
    // second one runs and its device stays up.
    expect(latest?.isReady).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0]?.device.destroy).not.toHaveBeenCalled();
    expect(latest?.device).toBe(created[0]?.device);
  });

  it("destroys a device whose init finishes after the effect was disposed", async () => {
    let finish: (() => void) | undefined;
    vi.mocked(initWebGPU).mockImplementationOnce(
      (_canvas, onDeviceLost) =>
        new Promise((resolve) => {
          finish = () => {
            const value = fakeContext();
            created.push(value);
            lostCallbacks.push(onDeviceLost ?? (() => {}));
            resolve({ ok: true, value });
          };
        }),
    );
    const { unmount } = render(<Probe />);
    await settle();
    unmount();
    finish?.();
    await settle();

    expect(created[0]?.device.destroy).toHaveBeenCalledTimes(1);
  });

  it("re-initializes after an accidental device loss", async () => {
    render(<Probe />);
    await settle();
    expect(latest?.isReady).toBe(true);

    act(() => lostCallbacks[0]?.());
    expect(latest?.isReady).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(RECOVERY_DELAY_MS);
    });
    await settle();

    expect(initWebGPU).toHaveBeenCalledTimes(2);
    expect(latest?.isReady).toBe(true);
    expect(latest?.device).toBe(created[1]?.device);
  });

  it("does not recover a device it destroyed itself on unmount", async () => {
    const { unmount } = render(<Probe />);
    await settle();

    unmount();
    expect(created[0]?.device.destroy).toHaveBeenCalledTimes(1);
    // `device.lost` resolves after our own destroy().
    lostCallbacks[0]?.();
    await act(async () => {
      vi.advanceTimersByTime(RECOVERY_DELAY_MS * 2);
    });
    expect(initWebGPU).toHaveBeenCalledTimes(1);
  });

  it(`gives up after ${MAX_RECOVERIES} losses in a row`, async () => {
    render(<Probe />);
    await settle();

    for (let loss = 0; loss <= MAX_RECOVERIES; loss++) {
      act(() => lostCallbacks.at(-1)?.());
      await act(async () => {
        vi.advanceTimersByTime(RECOVERY_DELAY_MS);
      });
      await settle();
    }

    expect(initWebGPU).toHaveBeenCalledTimes(MAX_RECOVERIES + 1);
    expect(latest?.isReady).toBe(false);
    expect(latest?.failureReason).toBe("GPU Device Request Failed");
  });

  it("surfaces an initialization failure reason", async () => {
    vi.mocked(initWebGPU).mockResolvedValue({
      ok: false,
      reason: "No Compatible GPU Adapter Found",
    });
    render(<Probe />);
    await settle();

    expect(latest?.isReady).toBe(false);
    expect(latest?.failureReason).toBe("No Compatible GPU Adapter Found");
  });
});

describe("cappedBackingSize", () => {
  it("keeps a size at or under the pixel cap as is", () => {
    expect(cappedBackingSize(1920, 1080)).toEqual({ width: 1920, height: 1080 });
    expect(cappedBackingSize(800, 600)).toEqual({ width: 800, height: 600 });
  });

  it("scales a larger size down uniformly to the cap", () => {
    expect(cappedBackingSize(3840, 2160)).toEqual({ width: 1920, height: 1080 });
    const { width, height } = cappedBackingSize(5120, 2880);
    expect(width * height).toBeLessThanOrEqual(MAX_BACKING_PIXELS);
    expect(width / height).toBeCloseTo(5120 / 2880, 2);
  });

  it.each([
    [3456, 2234],
    [2736, 1824],
    [2880, 1800],
    [5120, 2160],
  ])("never passes the cap after rounding (%i x %i)", (deviceWidth, deviceHeight) => {
    const { width, height } = cappedBackingSize(deviceWidth, deviceHeight);
    expect(width * height).toBeLessThanOrEqual(MAX_BACKING_PIXELS);
    expect(width / height).toBeCloseTo(deviceWidth / deviceHeight, 2);
  });

  it("never yields an empty axis, and the other axis gives way", () => {
    expect(cappedBackingSize(10_000_000, 1)).toEqual({ width: MAX_BACKING_PIXELS, height: 1 });
    expect(cappedBackingSize(1, 10_000_000)).toEqual({ width: 1, height: MAX_BACKING_PIXELS });
  });
});

describe("useWebGPU backing store", () => {
  let observe: (entry: Partial<ResizeObserverEntry>) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          observe = (entry) => callback([entry as ResizeObserverEntry], this as never);
        }
        observe(): void {}
        disconnect(): void {}
      },
    );
    vi.mocked(initWebGPU).mockResolvedValue({
      ok: false,
      reason: "No Compatible GPU Adapter Found",
    });
    latest = null;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.mocked(initWebGPU).mockReset();
  });

  it("caps the canvas and the reported size at the pixel cap, from the device-pixel box", async () => {
    const { container } = render(<Probe />);
    await settle();

    act(() => observe({ devicePixelContentBoxSize: [{ inlineSize: 3840, blockSize: 2160 }] }));

    const canvas = container.querySelector("canvas");
    expect([canvas?.width, canvas?.height]).toEqual([1920, 1080]);
    expect([latest?.canvasWidth, latest?.canvasHeight]).toEqual([1920, 1080]);
  });

  it("caps the WebKit fallback (CSS box times the device pixel ratio) the same way", async () => {
    vi.stubGlobal("devicePixelRatio", 2);
    const { container } = render(<Probe />);
    await settle();

    act(() => observe({ contentRect: { width: 1920, height: 1080 } as DOMRectReadOnly }));

    const canvas = container.querySelector("canvas");
    expect([canvas?.width, canvas?.height]).toEqual([1920, 1080]);
  });

  it("leaves a small canvas at its exact device-pixel size", async () => {
    const { container } = render(<Probe />);
    await settle();

    act(() => observe({ devicePixelContentBoxSize: [{ inlineSize: 1000, blockSize: 700 }] }));

    const canvas = container.querySelector("canvas");
    expect([canvas?.width, canvas?.height]).toEqual([1000, 700]);
  });
});
