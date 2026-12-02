import { render } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonAuthError } from "#lib/transport";
import { App } from "./App.tsx";

const { connectEventBus } = vi.hoisted(() => ({
  connectEventBus: vi.fn<() => Promise<() => void>>(),
}));
vi.mock(import("#lib/event-bus"), () => ({ connectEventBus }) as never);

// The shell, the pages and the app-wide subscriptions are out of scope: this
// suite covers only what App does when the event bus fails to connect.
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
vi.mock(import("#hooks/useSystemLogEvents"), () => ({ useSystemLogEvents: () => {} }));
vi.mock(import("#hooks/useWorkerEvents"), () => ({ useWorkerEvents: () => {} }));
vi.mock(import("#lib/idle"), () => ({ onIdle: () => () => {} }));

describe("App (event bus connection failure)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("keeps the toast for a refused daemon token up until the user closes it", async () => {
    connectEventBus.mockRejectedValueOnce(new DaemonAuthError());
    render(<App />);

    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(toast.error).toHaveBeenCalledWith("Live Updates Unavailable", {
      description: "The SWARM Daemon Rejected The Access Token. Reopen The Link Printed By swarmd.",
      duration: Number.POSITIVE_INFINITY,
    });
  });

  it("gives any other failure the toaster's default duration", async () => {
    connectEventBus.mockRejectedValueOnce(new Error("socket refused"));
    render(<App />);

    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(toast.error).toHaveBeenCalledWith("Live Updates Unavailable", {
      description: "socket refused",
    });
  });
});
