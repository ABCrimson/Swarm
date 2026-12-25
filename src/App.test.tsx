import { render } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { listen as tauriListen } from "#lib/tauri";
import { DaemonAuthError, REFUSED_CHANNEL } from "#lib/transport";
import { App } from "./App.tsx";

const { connectEventBus, listen, pullStartupNotices } = vi.hoisted(() => ({
  connectEventBus: vi.fn<() => Promise<() => void>>(),
  listen: vi.fn<typeof tauriListen>(),
  pullStartupNotices: vi.fn(async () => {}),
}));
vi.mock(import("#lib/event-bus"), () => ({ connectEventBus }) as never);
// A Mock is not assignable to the generic `listen`, so the factory is cast as the event-bus one is.
vi.mock(
  import("#lib/tauri"),
  async (importOriginal) =>
    ({ ...(await importOriginal<typeof import("#lib/tauri")>()), listen }) as never,
);

// The shell, the pages and the app-wide subscriptions are out of scope: this
// suite covers only what App does when the event bus connects or fails to, or
// the daemon later refuses the token on a reconnect.
vi.mock(import("#components/command/CommandPalette"), () => ({ CommandPalette: () => <></> }));
vi.mock(import("#components/layout/AppShell"), () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock(import("#components/layout/PageHost"), () => ({ PageHost: () => <></> }));
vi.mock(import("#components/metrics/PerformanceOverlay"), () => ({
  PerformanceOverlay: () => null,
}));
vi.mock(import("#components/ui/Toast"), () => ({ SwarmToaster: () => null }) as never);
vi.mock(import("#hooks/useAgentSessionEvents"), () => ({ useAgentSessionEvents: () => {} }));
vi.mock(import("#hooks/useAlerts"), () => ({ useAlerts: () => {} }) as never);
vi.mock(import("#hooks/useMetrics"), () => ({ useMetrics: () => {} }) as never);
vi.mock(import("#hooks/useProvenanceEvents"), () => ({ useProvenanceEvents: () => {} }));
vi.mock(import("#hooks/useSessionEvents"), () => ({ useSessionEvents: () => {} }));
vi.mock(import("#hooks/useSettingsBridge"), () => ({ useSettingsBridge: () => {} }) as never);
vi.mock(import("#hooks/useSystemLogEvents"), () => ({
  pullStartupNotices,
  useSystemLogEvents: () => {},
}));
vi.mock(import("#hooks/useWorkerEvents"), () => ({ useWorkerEvents: () => {} }));
vi.mock(import("#lib/idle"), () => ({ onIdle: () => () => {} }));

describe("App (startup notices)", () => {
  // A notice raised between an earlier pull and the backend subscription
  // would reach neither.
  it("pulls the startup notices once, only after the event bus is connected", async () => {
    listen.mockResolvedValue(() => {});
    const connected = Promise.withResolvers<() => void>();
    connectEventBus.mockReturnValueOnce(connected.promise);
    render(<App />);
    await vi.waitFor(() => expect(connectEventBus).toHaveBeenCalledOnce());
    expect(pullStartupNotices).not.toHaveBeenCalled();

    connected.resolve(() => {});
    await vi.waitFor(() => expect(pullStartupNotices).toHaveBeenCalledOnce());
  });
});

describe("App (event bus connection failure)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    listen.mockResolvedValue(() => {});
  });

  it("shows the refused-token toast once when the daemon refuses the token on a reconnect", async () => {
    connectEventBus.mockResolvedValueOnce(() => {});
    render(<App />);
    await vi.waitFor(() =>
      expect(listen).toHaveBeenCalledWith(REFUSED_CHANNEL, expect.any(Function)),
    );
    expect(toast.error).not.toHaveBeenCalled();

    const [, report] = listen.mock.calls.find(([event]) => event === REFUSED_CHANNEL) ?? [];
    report?.(new DaemonAuthError());

    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Live Updates Unavailable", {
      id: "live-updates-unavailable",
      description: "The SWARM Daemon Rejected The Access Token. Reopen The Link Printed By swarmd.",
      duration: Number.POSITIVE_INFINITY,
    });
  });

  // The first connect and a reconnect can both meet the refusal (connect
  // rejects, and the transport also reports it on swarm://refused). Both
  // raises carry one toast id, and sonner updates a toast whose id is still
  // shown instead of stacking a second one.
  it("raises the refusal toast under one id however many paths report it", async () => {
    connectEventBus.mockRejectedValueOnce(new DaemonAuthError());
    render(<App />);
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(listen).toHaveBeenCalledWith(REFUSED_CHANNEL, expect.any(Function)),
    );

    const [, report] = listen.mock.calls.find(([event]) => event === REFUSED_CHANNEL) ?? [];
    report?.(new DaemonAuthError());

    expect(toast.error).toHaveBeenCalledTimes(2);
    const ids = vi.mocked(toast.error).mock.calls.map(([, options]) => options?.id);
    expect(ids).toEqual(["live-updates-unavailable", "live-updates-unavailable"]);
  });

  it("stops listening for refusals on unmount", async () => {
    const offRefused = vi.fn();
    listen.mockResolvedValueOnce(offRefused);
    connectEventBus.mockResolvedValueOnce(() => {});
    const { unmount } = render(<App />);
    await vi.waitFor(() => expect(listen).toHaveBeenCalledOnce());

    unmount();
    await vi.waitFor(() => expect(offRefused).toHaveBeenCalledOnce());
  });

  it("stops listening for refusals when it unmounts before listen() resolves (StrictMode's first mount)", async () => {
    let settle: (off: () => void) => void = () => {};
    listen.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    connectEventBus.mockResolvedValueOnce(() => {});
    const { unmount } = render(<App />);
    expect(listen).toHaveBeenCalledOnce();

    unmount();
    const offRefused = vi.fn();
    settle(offRefused);
    await vi.waitFor(() => expect(offRefused).toHaveBeenCalledOnce());
  });

  it("keeps the toast for a refused daemon token up until the user closes it", async () => {
    connectEventBus.mockRejectedValueOnce(new DaemonAuthError());
    render(<App />);

    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(toast.error).toHaveBeenCalledWith("Live Updates Unavailable", {
      id: "live-updates-unavailable",
      description: "The SWARM Daemon Rejected The Access Token. Reopen The Link Printed By swarmd.",
      duration: Number.POSITIVE_INFINITY,
    });
  });

  it("gives any other failure the toaster's default duration", async () => {
    connectEventBus.mockRejectedValueOnce(new Error("socket refused"));
    render(<App />);

    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(toast.error).toHaveBeenCalledWith("Live Updates Unavailable", {
      id: "live-updates-unavailable",
      description: "socket refused",
    });
  });
});
