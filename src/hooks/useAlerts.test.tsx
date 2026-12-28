// ── useAlerts ───────────────────────────────────────
//
// The hook subscribes to the system store once and reads thresholds and
// settings through an Effect Event. Cooldowns are written to a ref at
// alert time, so two metric ticks that land before a re-render fire a
// given alert once, not as duplicate toasts.

import { act, renderHook } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAlerts } from "#hooks/useAlerts";
import { alertThresholdsAtom, DEFAULT_THRESHOLDS } from "#lib/alerts";
import { sendNotification } from "#lib/tauri";
import { useSystemStore } from "#store/system";
import { appSettingsAtom } from "#store/ui";

/** `true` makes the active transport report no native notifications (the `build:web` page). */
const web = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  hasCapability: () => !web.on,
  sendNotification: vi.fn().mockResolvedValue(undefined),
}));

function tick(cpuPercent: number): void {
  useSystemStore.getState().recordSample(
    {
      cpuPercent,
      memoryMb: 0,
      memoryTotalMb: 0,
      workerCount: 0,
      tokensPerSec: 0,
    },
    Date.now(),
  );
}

function renderAlerts() {
  const store = createStore();
  renderHook(() => useAlerts(), {
    wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
  });
  return store;
}

describe("useAlerts", () => {
  beforeEach(() => {
    useSystemStore.setState(useSystemStore.getInitialState(), true);
    web.on = false;
    vi.stubGlobal("isTauri", true);
  });

  it("mirrors an alert as a native notification when the setting is on", () => {
    const store = renderAlerts();
    act(() =>
      store.set(appSettingsAtom, { ...store.get(appSettingsAtom), nativeAlertNotifications: true }),
    );
    act(() => tick(95));
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it("still toasts but sends no native notification when the transport has none", () => {
    web.on = true;
    const store = renderAlerts();
    act(() =>
      store.set(appSettingsAtom, { ...store.get(appSettingsAtom), nativeAlertNotifications: true }),
    );
    act(() => tick(95));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it("fires one critical toast for a critical CPU reading", () => {
    renderAlerts();
    act(() => tick(95));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toContain("CPU Usage Critically High");
  });

  it("leaves the look to the toaster, and says how bad it is in words", () => {
    renderAlerts();
    act(() => tick(75));
    act(() => tick(95));
    for (const [say, words] of [
      [toast.warning, "CPU Usage Elevated"],
      [toast.error, "CPU Usage Critically High"],
    ] as const) {
      const [said, how] = vi.mocked(say).mock.calls[0] ?? [];
      expect(said).toMatch(new RegExp(`^${words}: \\d+\\.0% \\(Threshold: \\d+%\\)$`));
      expect(how?.className ?? "").not.toMatch(/oklch\(|font-mono/);
    }
  });

  it("does not fire twice for two ticks that land before any re-render", () => {
    renderAlerts();
    act(() => {
      tick(95);
      tick(96);
    });
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("announces a warning that rises to critical inside the cooldown, once", () => {
    renderAlerts();
    act(() => tick(75));
    act(() => tick(95));
    act(() => tick(96));
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("does not announce a critical reading easing to a warning inside the cooldown", () => {
    renderAlerts();
    act(() => tick(95));
    act(() => tick(75));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("uses thresholds changed after mount without re-subscribing", () => {
    const store = renderAlerts();
    act(() => tick(60));
    expect(toast.warning).not.toHaveBeenCalled();

    act(() => {
      store.set(alertThresholdsAtom, { ...DEFAULT_THRESHOLDS, cpuWarning: 50 });
    });
    act(() => tick(60));
    expect(toast.warning).toHaveBeenCalledTimes(1);
  });

  it("stays quiet below the thresholds", () => {
    renderAlerts();
    act(() => tick(10));
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
