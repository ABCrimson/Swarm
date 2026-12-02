import { configure, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoSnapshot } from "#hooks/useAutoSnapshot";
import { connectEventBus, resetEventBus } from "#lib/event-bus";
import { clearSnapshots, createSnapshot } from "#lib/snapshots";
import { useSessionStore } from "#store/sessions";
import { DEFAULT_APP_SETTINGS } from "#store/ui";
import type { LooseHandler } from "#test/mock-types";

// Like the app (main.tsx): effects run twice on mount.
configure({ reactStrictMode: true });

const listeners = new Map<string, LooseHandler<unknown>>();

/** `true` makes the active transport report no capabilities (the `build:web` page). */
const web = vi.hoisted(() => ({ on: false }));

vi.mock(import("#lib/tauri"), () => ({
  listen: vi.fn(async (event: string, handler: LooseHandler<unknown>) => {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  }),
  invoke: vi.fn(),
  isTauri: () => Boolean(Reflect.get(globalThis, "isTauri")),
  hasCapability: () => !web.on,
}));

vi.mock(import("#lib/snapshots"), () => ({
  createSnapshot: vi.fn(),
  clearSnapshots: vi.fn(),
}));

const SESSION = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";
const INTERVAL_MS = DEFAULT_APP_SETTINGS.snapshotIntervalMin * 60_000;

describe("useAutoSnapshot", () => {
  // Snapshots are local store files: the local-stores capability and the
  // Tauri bridge itself are both needed.
  beforeEach(async () => {
    web.on = false;
    vi.stubGlobal("isTauri", true);
    vi.useFakeTimers();
    listeners.clear();
    resetEventBus();
    vi.mocked(createSnapshot)
      .mockReset()
      .mockImplementation(async (session) => ({
        id: crypto.randomUUID(),
        sessionId: session.id,
        timestamp: new Date().toISOString(),
        data: {},
      }));
    vi.mocked(clearSnapshots).mockReset().mockResolvedValue(undefined);
    const now = new Date().toISOString();
    useSessionStore.setState({
      sessions: new Map([
        [SESSION, { id: SESSION, name: "Research", workerIds: [], createdAt: now, updatedAt: now }],
      ]),
      activeSessionId: null,
    });
    await connectEventBus();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["without the Tauri bridge", () => vi.unstubAllGlobals()],
    [
      "in the browser build",
      () => {
        web.on = true;
      },
    ],
  ])("schedules nothing %s", (_name, withdraw) => {
    withdraw();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    useSessionStore.setState({ activeSessionId: SESSION });
    renderHook(() => useAutoSnapshot());

    vi.advanceTimersByTime(INTERVAL_MS * 5);
    listeners.get("swarm://events")?.({
      seq: 1,
      ts: 1,
      type: "session_deleted",
      payload: { sessionId: SESSION },
    });

    expect(createSnapshot).not.toHaveBeenCalled();
    expect(clearSnapshots).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("snapshots the active session once per interval", () => {
    useSessionStore.setState({ activeSessionId: SESSION });
    renderHook(() => useAutoSnapshot());

    vi.advanceTimersByTime(INTERVAL_MS - 1);
    expect(createSnapshot).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(createSnapshot).toHaveBeenCalledExactlyOnceWith(
      useSessionStore.getState().sessions.get(SESSION),
    );
    vi.advanceTimersByTime(INTERVAL_MS);
    expect(createSnapshot).toHaveBeenCalledTimes(2);
  });

  it("reports a failed snapshot in one toast that later failures replace", async () => {
    const message =
      "swarm-snapshots.json Would Grow Past 1 GiB, So The Snapshot Was Not Saved. Delete Sessions You No Longer Need; Their Snapshots Go With Them.";
    vi.mocked(createSnapshot).mockRejectedValue(new Error(message));
    useSessionStore.setState({ activeSessionId: SESSION });
    renderHook(() => useAutoSnapshot());

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);

    expect(toast.error).toHaveBeenCalledTimes(2);
    expect(toast.error).toHaveBeenLastCalledWith(`Auto-Snapshot Failed: ${message}`, {
      id: "auto-snapshot-failed",
    });
  });

  it("spells out invisible characters in the backend's message", async () => {
    vi.mocked(createSnapshot).mockRejectedValue(new Error("Could Not Write \u202Etxt.exe"));
    useSessionStore.setState({ activeSessionId: SESSION });
    renderHook(() => useAutoSnapshot());

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      String.raw`Auto-Snapshot Failed: Could Not Write \u202Etxt.exe`,
      { id: "auto-snapshot-failed" },
    );
  });

  it("does nothing without an active session", () => {
    renderHook(() => useAutoSnapshot());

    vi.advanceTimersByTime(INTERVAL_MS * 3);

    expect(createSnapshot).not.toHaveBeenCalled();
  });

  it("deletes a deleted session's snapshots", () => {
    renderHook(() => useAutoSnapshot());

    listeners.get("swarm://events")?.({
      seq: 1,
      ts: 1,
      type: "session_deleted",
      payload: { sessionId: SESSION },
    });

    expect(clearSnapshots).toHaveBeenCalledExactlyOnceWith(SESSION);
  });

  it("stops both on unmount", () => {
    useSessionStore.setState({ activeSessionId: SESSION });
    const { unmount } = renderHook(() => useAutoSnapshot());
    unmount();

    vi.advanceTimersByTime(INTERVAL_MS);
    listeners.get("swarm://events")?.({
      seq: 1,
      ts: 1,
      type: "session_deleted",
      payload: { sessionId: SESSION },
    });

    expect(createSnapshot).not.toHaveBeenCalled();
    expect(clearSnapshots).not.toHaveBeenCalled();
  });
});
