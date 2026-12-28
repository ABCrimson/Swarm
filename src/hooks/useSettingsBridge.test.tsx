// ── useSettingsBridge ───────────────────────────────
// The agent concurrency sync (push, acknowledgement, Retry, the backend's
// reply, one call in flight, launch reconciliation) and the update check
// on launch. The max-workers sync is exercised through the Settings page,
// in src/pages/Settings.test.tsx.

import { act, cleanup, renderHook } from "@testing-library/react";
import { getDefaultStore } from "jotai";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSettingsBridge } from "#hooks/useSettingsBridge";
import { CAP_ACK_TIMEOUT_MS } from "#lib/acknowledged-sync";
import { checkForUpdates } from "#lib/tauri";
import { agentConcurrencySyncAtom, appSettingsAtom, DEFAULT_APP_SETTINGS } from "#store/ui";

const mockSetAgentConcurrency = vi.fn().mockResolvedValue(null);
const mockReadConfig = vi.fn().mockResolvedValue(null);
const mockHasTransport = vi.fn(() => false);
const mockHasCapability = vi.fn(() => true);
const mockIsTauri = vi.fn(() => false);

vi.mock(import("#lib/tauri"), () => ({
  isTauri: () => mockIsTauri(),
  hasTransport: () => mockHasTransport(),
  hasCapability: () => mockHasCapability(),
  readConfig: (...args: unknown[]) => mockReadConfig(...args),
  checkForUpdates: vi.fn().mockResolvedValue({ available: false }),
  setAgentConcurrency: (...args: unknown[]) => mockSetAgentConcurrency(...args),
  setMaxWorkers: vi.fn().mockResolvedValue(null),
}));

// The shared sonner mock (src/test/setup.ts) has no `dismiss`, which the
// bridge uses to clear a stale failure toast.
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    dismiss: vi.fn(),
  }),
  Toaster: () => null,
}));

const store = getDefaultStore();
const DEFAULT_LIMIT = DEFAULT_APP_SETTINGS.aiConcurrentLimit;

beforeEach(() => {
  mockSetAgentConcurrency.mockReset().mockResolvedValue(null);
  mockReadConfig.mockReset().mockResolvedValue(null);
  mockHasTransport.mockReturnValue(false);
  mockHasCapability.mockReturnValue(true);
  mockIsTauri.mockReturnValue(false);
  store.set(appSettingsAtom, DEFAULT_APP_SETTINGS);
  store.set(agentConcurrencySyncAtom, { status: "idle" });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  store.set(appSettingsAtom, DEFAULT_APP_SETTINGS);
});

/** The `action` of the most recent `toast.error` call. */
function lastToastAction(): { label: unknown; onClick: () => void } {
  const action = vi.mocked(toast.error).mock.lastCall?.[1]?.action;
  if (!action || typeof action !== "object" || !("onClick" in action)) {
    throw new Error("the last error toast has no action");
  }
  return action as { label: unknown; onClick: () => void };
}

function setLimit(limit: number): void {
  act(() => {
    store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, aiConcurrentLimit: limit });
  });
}

const limit = (): number => store.get(appSettingsAtom).aiConcurrentLimit;

// The backend persists its own agent concurrency cap and restores it at
// startup, so the bridge pushes only a change made during this launch:
// never the value it mounts with (which would be a redundant disk write
// and a scheduler down/up resize on every launch), not even under
// StrictMode's extra effect run, unless launch reconciliation finds a
// backend cap the field cannot show (11 to 16).
describe("useSettingsBridge — agent concurrency push", () => {
  it("does not push the value it mounts with", () => {
    renderHook(() => useSettingsBridge());

    expect(mockSetAgentConcurrency).not.toHaveBeenCalled();
  });

  it("does not push on mount under StrictMode's double effect run either", () => {
    store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, aiConcurrentLimit: 7 });
    renderHook(() => useSettingsBridge(), { reactStrictMode: true });

    expect(mockSetAgentConcurrency).not.toHaveBeenCalled();
  });

  it("pushes a change made after mount", () => {
    renderHook(() => useSettingsBridge(), { reactStrictMode: true });

    act(() => {
      store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, aiConcurrentLimit: 8 });
    });

    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8]]);
  });

  it("pushes every later change, including a change back to the mount value", async () => {
    renderHook(() => useSettingsBridge());

    // Each change waits for the previous reply, so let the first one settle.
    await act(async () => {
      store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, aiConcurrentLimit: 8 });
    });
    await act(async () => {
      store.set(appSettingsAtom, DEFAULT_APP_SETTINGS);
    });

    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8], [DEFAULT_LIMIT]]);
  });

  it("logs a rejected push instead of silently swallowing it", async () => {
    const failure = new Error("out of range");
    mockSetAgentConcurrency.mockRejectedValueOnce(failure);
    using consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    renderHook(() => useSettingsBridge());
    act(() => {
      store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, aiConcurrentLimit: 9 });
    });

    await vi.waitFor(() =>
      expect(consoleError).toHaveBeenCalledWith(
        "useSettingsBridge: setAgentConcurrency failed",
        failure,
      ),
    );
  });
});

describe("useSettingsBridge — agent concurrency acknowledgement", () => {
  it("marks a push pending until the backend acknowledges it", async () => {
    const ack = Promise.withResolvers<number | null>();
    mockSetAgentConcurrency.mockReturnValueOnce(ack.promise);
    renderHook(() => useSettingsBridge());

    setLimit(8);
    expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({ status: "pending", requested: 8 });

    await act(async () => ack.resolve(null));
    expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({ status: "idle" });
    expect(limit()).toBe(8);
  });

  it("rolls a rejected push back to the last acknowledged value and offers Retry", async () => {
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mockSetAgentConcurrency.mockRejectedValueOnce(new Error("limit out of range"));
    renderHook(() => useSettingsBridge());

    setLimit(9);

    await vi.waitFor(() =>
      expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({
        status: "failed",
        requested: 9,
        message: "limit out of range",
        retry: expect.any(Function),
      }),
    );
    expect(limit()).toBe(DEFAULT_LIMIT);
    // The rollback is not itself a change to push.
    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[9]]);
    expect(toast.error).toHaveBeenCalledWith(
      "Failed To Change Streams At Once",
      expect.objectContaining({ description: "limit out of range" }),
    );
    expect(lastToastAction().label).toBe("Retry");
  });

  it("pushes the requested value again on Retry and clears the error on success", async () => {
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mockSetAgentConcurrency.mockRejectedValueOnce(new Error("busy"));
    renderHook(() => useSettingsBridge());
    setLimit(9);
    await vi.waitFor(() => expect(store.get(agentConcurrencySyncAtom).status).toBe("failed"));

    await act(async () => lastToastAction().onClick());

    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[9], [9]]);
    await vi.waitFor(() =>
      expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({ status: "idle" }),
    );
    expect(limit()).toBe(9);
  });

  it("fails a push that never settles after the ack timeout, then adopts a late resolve", async () => {
    vi.useFakeTimers();
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const ack = Promise.withResolvers<number | null>();
    mockSetAgentConcurrency.mockReturnValueOnce(ack.promise);
    renderHook(() => useSettingsBridge());
    setLimit(8);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAP_ACK_TIMEOUT_MS - 1);
    });
    expect(store.get(agentConcurrencySyncAtom).status).toBe("pending");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(store.get(agentConcurrencySyncAtom).status).toBe("failed");
    expect(limit()).toBe(DEFAULT_LIMIT);
    expect(mockSetAgentConcurrency).toHaveBeenCalledTimes(1);

    await act(async () => ack.resolve(null));
    expect(limit()).toBe(8);
    expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({ status: "idle" });
    expect(mockSetAgentConcurrency).toHaveBeenCalledTimes(1);
  });

  it("never lets a stale push override a newer one", async () => {
    // The second push can only overlap the first once the first's ack
    // timeout frees the in-flight slot.
    vi.useFakeTimers();
    const first = Promise.withResolvers<number | null>();
    mockSetAgentConcurrency.mockReturnValueOnce(first.promise);
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    renderHook(() => useSettingsBridge());

    setLimit(8);
    setLimit(9);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAP_ACK_TIMEOUT_MS);
    });
    expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({ status: "idle" });

    await act(async () => first.reject(new Error("late")));

    expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({ status: "idle" });
    expect(limit()).toBe(9);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("useSettingsBridge — Retry of the acknowledged value", () => {
  it("pushes again even when the failed value is the one the field already shows", async () => {
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    // The second push can only overlap the hung first one once the first's
    // ack timeout frees the in-flight slot.
    vi.useFakeTimers();
    const hung = Promise.withResolvers<number | null>();
    mockSetAgentConcurrency
      .mockReturnValueOnce(hung.promise)
      .mockRejectedValueOnce(new Error("disk full"));
    renderHook(() => useSettingsBridge());

    setLimit(8);
    setLimit(DEFAULT_LIMIT);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAP_ACK_TIMEOUT_MS);
    });
    expect(store.get(agentConcurrencySyncAtom).status).toBe("failed");
    expect(limit()).toBe(DEFAULT_LIMIT);

    const sync = store.get(agentConcurrencySyncAtom);
    if (sync.status !== "failed") throw new Error("expected a failed sync");
    await act(async () => sync.retry());

    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([
      [8],
      [DEFAULT_LIMIT],
      [DEFAULT_LIMIT],
    ]);
  });
});

describe("useSettingsBridge — older push acknowledged after the newest", () => {
  it("rolls a failed push back to an older push the backend acknowledged", async () => {
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = Promise.withResolvers<number | null>();
    const second = Promise.withResolvers<number | null>();
    mockSetAgentConcurrency.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    renderHook(() => useSettingsBridge());

    setLimit(8);
    setLimit(9);
    await act(async () => first.resolve(null));
    await act(async () => second.reject(new Error("disk full")));

    expect(limit()).toBe(8);
    expect(store.get(agentConcurrencySyncAtom).status).toBe("failed");
  });

  it("shows an older push's late acknowledgement after the newest failed", async () => {
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = Promise.withResolvers<number | null>();
    const second = Promise.withResolvers<number | null>();
    mockSetAgentConcurrency.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    renderHook(() => useSettingsBridge());

    // The second push is only sent once the first's ack timeout frees the slot.
    vi.useFakeTimers();
    setLimit(8);
    setLimit(9);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAP_ACK_TIMEOUT_MS);
    });
    await act(async () => second.reject(new Error("disk full")));
    expect(limit()).toBe(DEFAULT_LIMIT);
    await act(async () => first.resolve(null));

    expect(limit()).toBe(8);
    expect(mockSetAgentConcurrency).toHaveBeenCalledTimes(2);
  });

  it("keeps the older push's value when a Retry of it fails after the late acknowledgement", async () => {
    vi.useFakeTimers();
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = Promise.withResolvers<number | null>();
    const retried = Promise.withResolvers<number | null>();
    mockSetAgentConcurrency.mockReturnValueOnce(first.promise).mockReturnValueOnce(retried.promise);
    renderHook(() => useSettingsBridge());
    setLimit(8);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAP_ACK_TIMEOUT_MS);
    });
    const failed = store.get(agentConcurrencySyncAtom);
    if (failed.status !== "failed") throw new Error("expected a failed sync");
    act(() => failed.retry());
    await act(async () => first.resolve(null));
    await act(async () => retried.reject(new Error("disk full")));

    expect(limit()).toBe(8);
    expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({
      status: "failed",
      requested: 8,
      message: "disk full",
      retry: expect.any(Function),
    });
    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8], [8]]);
  });
});

describe("useSettingsBridge — launch reconciliation", () => {
  it("adopts the backend's persisted cap without pushing it back", async () => {
    mockHasTransport.mockReturnValue(true);
    mockReadConfig.mockResolvedValue(6);
    renderHook(() => useSettingsBridge(), { reactStrictMode: true });

    await vi.waitFor(() => expect(limit()).toBe(6));
    expect(mockReadConfig).toHaveBeenCalledWith("agent_concurrency", expect.anything());
    expect(mockSetAgentConcurrency).not.toHaveBeenCalled();
  });

  it("treats an unset key as the scheduler default", async () => {
    mockHasTransport.mockReturnValue(true);
    mockReadConfig.mockResolvedValue(null);
    store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, aiConcurrentLimit: 7 });
    renderHook(() => useSettingsBridge());

    await vi.waitFor(() => expect(limit()).toBe(3));
    expect(mockSetAgentConcurrency).not.toHaveBeenCalled();
  });

  it("keeps the field, logs and pushes its value when the backend value is outside the UI range", async () => {
    mockHasTransport.mockReturnValue(true);
    mockReadConfig.mockResolvedValue(14);
    using consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    renderHook(() => useSettingsBridge());

    await vi.waitFor(() => expect(consoleWarn).toHaveBeenCalled());
    expect(limit()).toBe(DEFAULT_LIMIT);
    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[DEFAULT_LIMIT]]);
  });

  it.each([
    ["no answer", new Error("no answer")],
    ["a locked file", "Config Error: Failed To Read /data/swarm-config.json: denied (os error 13)"],
  ])("leaves the field alone and logs when the read fails with %s", async (_, error) => {
    mockHasTransport.mockReturnValue(true);
    mockReadConfig.mockRejectedValue(error);
    store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, aiConcurrentLimit: 6 });
    using consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    renderHook(() => useSettingsBridge());

    await vi.waitFor(() => expect(consoleWarn).toHaveBeenCalledTimes(2));
    expect(limit()).toBe(6);
  });

  it.each(["Not A JSON Object", "Empty"])(
    "shows the scheduler default while the settings file is damaged: It Is %s",
    async (why) => {
      mockHasTransport.mockReturnValue(true);
      mockReadConfig.mockRejectedValue(
        `Config Error: Failed To Read /data/swarm-config.json: It Is ${why}`,
      );
      store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, aiConcurrentLimit: 6 });
      using consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
      renderHook(() => useSettingsBridge());

      await vi.waitFor(() => expect(limit()).toBe(3));
      expect(consoleWarn).toHaveBeenCalled();
      // A push would write the file, and set the damaged one aside unasked.
      expect(mockSetAgentConcurrency).not.toHaveBeenCalled();
    },
  );

  it("does not read without a backend", () => {
    renderHook(() => useSettingsBridge());

    expect(mockReadConfig).not.toHaveBeenCalled();
  });

  it("rolls a later failed push back to the reconciled value", async () => {
    mockHasTransport.mockReturnValue(true);
    mockReadConfig.mockResolvedValue(6);
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    renderHook(() => useSettingsBridge());
    await vi.waitFor(() => expect(limit()).toBe(6));

    mockSetAgentConcurrency.mockRejectedValueOnce(new Error("nope"));
    setLimit(2);

    await vi.waitFor(() => expect(limit()).toBe(6));
  });
});

describe("useSettingsBridge — update check on launch", () => {
  beforeEach(() => {
    store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, updateCheckOnLaunch: true });
  });

  it("checks once when the desktop updater is available", async () => {
    mockIsTauri.mockReturnValue(true);
    renderHook(() => useSettingsBridge(), { reactStrictMode: true });

    await vi.waitFor(() => expect(checkForUpdates).toHaveBeenCalledTimes(1));
  });

  it("does not check without the autoUpdate capability", () => {
    mockIsTauri.mockReturnValue(true);
    mockHasCapability.mockReturnValue(false);
    renderHook(() => useSettingsBridge(), { reactStrictMode: true });

    expect(checkForUpdates).not.toHaveBeenCalled();
  });
});

describe("useSettingsBridge — the backend's reply", () => {
  it("adopts the backend's value when the reply differs from the request", async () => {
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mockSetAgentConcurrency.mockResolvedValueOnce(6);
    renderHook(() => useSettingsBridge());

    setLimit(8);

    await vi.waitFor(() => expect(limit()).toBe(6));
    expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({ status: "idle" });
    // The adopted value is not a change to push back.
    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8]]);

    // It is also the acknowledged value: a later failure rolls back to it.
    mockSetAgentConcurrency.mockRejectedValueOnce(new Error("nope"));
    setLimit(9);
    await vi.waitFor(() => expect(store.get(agentConcurrencySyncAtom).status).toBe("failed"));
    expect(limit()).toBe(6);
  });

  it("acknowledges the requested value when the reply carries none", async () => {
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    renderHook(() => useSettingsBridge());

    setLimit(8);
    await vi.waitFor(() =>
      expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({ status: "idle" }),
    );
    mockSetAgentConcurrency.mockRejectedValueOnce(new Error("nope"));
    setLimit(9);

    await vi.waitFor(() => expect(store.get(agentConcurrencySyncAtom).status).toBe("failed"));
    expect(limit()).toBe(8);
  });
});

describe("useSettingsBridge — one call in flight", () => {
  it("sends a second rapid edit only after the first reply", async () => {
    const first = Promise.withResolvers<number | null>();
    mockSetAgentConcurrency.mockReturnValueOnce(first.promise);
    renderHook(() => useSettingsBridge());

    setLimit(8);
    setLimit(9);
    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8]]);
    expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({ status: "pending", requested: 9 });

    await act(async () => first.resolve(8));

    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8], [9]]);
    await vi.waitFor(() =>
      expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({ status: "idle" }),
    );
    expect(limit()).toBe(9);
  });

  it("coalesces edits made while a call is in flight into the latest one", async () => {
    const first = Promise.withResolvers<number | null>();
    mockSetAgentConcurrency.mockReturnValueOnce(first.promise);
    renderHook(() => useSettingsBridge());

    setLimit(8);
    setLimit(9);
    setLimit(10);
    await act(async () => first.resolve(8));

    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8], [10]]);
  });

  it("sends the queued value after a rejected call too", async () => {
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = Promise.withResolvers<number | null>();
    mockSetAgentConcurrency.mockReturnValueOnce(first.promise);
    renderHook(() => useSettingsBridge());

    setLimit(8);
    setLimit(9);
    await act(async () => first.reject(new Error("disk full")));

    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8], [9]]);
    expect(store.get(agentConcurrencySyncAtom).status).not.toBe("failed");
  });

  it("releases the queued value when the in-flight call's ack timeout fires", async () => {
    vi.useFakeTimers();
    mockSetAgentConcurrency.mockReturnValueOnce(new Promise<number | null>(() => {}));
    renderHook(() => useSettingsBridge());

    setLimit(8);
    setLimit(9);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAP_ACK_TIMEOUT_MS - 1);
    });
    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8]]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8], [9]]);
    // The superseded call's timeout is not a failure of the newest push.
    expect(store.get(agentConcurrencySyncAtom).status).not.toBe("failed");
  });
});

describe("useSettingsBridge — a call that settles after its timeout", () => {
  it("re-sends the latest value when a late reply disagrees with it", async () => {
    vi.useFakeTimers();
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = Promise.withResolvers<number | null>();
    const b = Promise.withResolvers<number | null>();
    mockSetAgentConcurrency.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    renderHook(() => useSettingsBridge());

    setLimit(5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAP_ACK_TIMEOUT_MS);
    });
    expect(store.get(agentConcurrencySyncAtom).status).toBe("failed");
    setLimit(7);
    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[5], [7]]);

    await act(async () => b.resolve(7));
    // The older call reaches the server after the newer one and applies 5 last.
    await act(async () => a.resolve(5));

    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[5], [7], [7]]);
    await vi.waitFor(() =>
      expect(store.get(agentConcurrencySyncAtom)).toStrictEqual({ status: "idle" }),
    );
    expect(limit()).toBe(7);
  });

  it("keeps a further edit queued until the call in flight settles", async () => {
    vi.useFakeTimers();
    const a = Promise.withResolvers<number | null>();
    const b = Promise.withResolvers<number | null>();
    mockSetAgentConcurrency.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    renderHook(() => useSettingsBridge());

    setLimit(8);
    setLimit(9);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAP_ACK_TIMEOUT_MS);
    });
    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8], [9]]);

    // The stale call settling must not free the slot B holds.
    await act(async () => a.resolve(8));
    setLimit(10);
    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8], [9]]);

    await act(async () => b.resolve(9));
    expect(mockSetAgentConcurrency.mock.calls).toStrictEqual([[8], [9], [10]]);
  });
});
