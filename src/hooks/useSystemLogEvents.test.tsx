// ── useSystemLogEvents ──────────────────────────────
//
// Backend system_log envelopes and the pulled startup notices (e.g. the
// worktree-isolation probe) reach the Logs page's store, each once; the
// bus and the command wrapper have already validated them.

import { renderHook, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pullStartupNotices, useSystemLogEvents } from "#hooks/useSystemLogEvents";
import { startupNotices } from "#lib/tauri";
import { useLogStore } from "#store/logs";
import type { LooseHandler } from "#test/mock-types";

type Handler = LooseHandler<{ ts?: number; payload: unknown }>;

const registered = new Map<string, Handler>();

vi.mock(import("#lib/event-bus"), () => ({
  onEvent: vi.fn((type: string, handler: Handler) => {
    registered.set(type, handler);
    return () => registered.delete(type);
  }),
}));

vi.mock(import("sonner"), () => ({ toast: { error: vi.fn() } }) as never);
vi.mock(import("#lib/tauri"), () => ({ startupNotices: vi.fn(async () => []) }));

const GIT_NOTICE = {
  level: "warn",
  message: "Git Unavailable — Isolated Spawns Will Fail Until Git Is Installed Or Upgraded: x",
  target: "swarm_core::git",
  timestamp: 1_700_000_000_000,
};

function resetStore(): void {
  useLogStore.getState().clear();
}

describe("useSystemLogEvents", () => {
  beforeEach(() => {
    resetStore();
    registered.clear();
  });
  afterEach(resetStore);

  it("feeds a system_log envelope into useLogStore with source 'backend'", () => {
    renderHook(() => useSystemLogEvents());

    registered.get("system_log")?.({
      payload: {
        level: "warn",
        message: "Git Unavailable — Isolated Spawns Will Fail Until Git Is Installed Or Upgraded",
        target: "swarm_core::git",
        timestamp: 1_700_000_000_000,
      },
    });

    const entries = useLogStore.getState().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.level).toBe("warn");
    expect(entries[0]?.source).toBe("backend");
    expect(entries[0]?.message).toContain("Git Unavailable");
    expect(entries[0]?.timestamp).toBe(1_700_000_000_000);
    expect(entries[0]?.metadata).toEqual({ target: "swarm_core::git" });
  });

  it("coerces an unrecognized level to 'info' rather than dropping the entry", () => {
    renderHook(() => useSystemLogEvents());

    registered.get("system_log")?.({
      payload: {
        level: "trace",
        message: "some backend log",
        target: "swarm_core::worker",
        timestamp: 1_700_000_000_000,
      },
    });

    const entries = useLogStore.getState().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.level).toBe("info");
  });

  it("pulls the startup notices into the store", async () => {
    vi.mocked(startupNotices).mockResolvedValueOnce([GIT_NOTICE]);
    renderHook(() => useSystemLogEvents());
    void pullStartupNotices();

    await waitFor(() => expect(useLogStore.getState().entries).toHaveLength(1));
    expect(useLogStore.getState().entries[0]).toMatchObject({
      timestamp: GIT_NOTICE.timestamp,
      level: "warn",
      source: "backend",
      message: GIT_NOTICE.message,
      metadata: { target: "swarm_core::git" },
    });
  });

  it("shows a pulled error-level notice as a toast too, its message escaped", async () => {
    vi.mocked(startupNotices).mockResolvedValueOnce([
      GIT_NOTICE,
      {
        level: "error",
        message: "Saved Sessions Could Not Be Loaded: \u202Ebad",
        target: "swarm_core::session",
        timestamp: 1_700_000_000_001,
      },
    ]);
    renderHook(() => useSystemLogEvents());
    void pullStartupNotices();

    await waitFor(() => expect(useLogStore.getState().entries).toHaveLength(2));
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Saved Sessions Could Not Be Loaded: \\u202Ebad",
      { id: "startup-notice-swarm_core::session" },
    );
  });

  it.each(["before", "after"])(
    "shows a notice once when its live event arrives %s the pull",
    async (order) => {
      const pull = Promise.withResolvers<(typeof GIT_NOTICE)[]>();
      vi.mocked(startupNotices).mockReturnValueOnce(pull.promise);
      renderHook(() => useSystemLogEvents());
      void pullStartupNotices();
      const live = () => registered.get("system_log")?.({ payload: GIT_NOTICE });

      if (order === "before") live();
      // The second notice marks the pull as processed.
      pull.resolve([GIT_NOTICE, { ...GIT_NOTICE, message: "Another Notice" }]);
      await waitFor(() =>
        expect(useLogStore.getState().entries.at(-1)?.message).toBe("Another Notice"),
      );
      if (order === "after") live();

      expect(useLogStore.getState().entries.map((e) => e.message)).toEqual([
        GIT_NOTICE.message,
        "Another Notice",
      ]);
    },
  );

  it("logs a rejected pull and keeps the live subscription", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("offline");
    vi.mocked(startupNotices).mockRejectedValueOnce(failure);
    renderHook(() => useSystemLogEvents());
    void pullStartupNotices();

    await waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        "useSystemLogEvents: could not read the startup notices",
        failure,
      ),
    );
    registered.get("system_log")?.({ payload: GIT_NOTICE });
    expect(useLogStore.getState().entries).toHaveLength(1);
  });

  it("unsubscribes on unmount", () => {
    const { unmount } = renderHook(() => useSystemLogEvents());
    expect(registered.has("system_log")).toBe(true);
    unmount();
    expect(registered.has("system_log")).toBe(false);
  });
});
