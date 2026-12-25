import { useEffect, useState } from "react";
import { toast } from "sonner";
import { CommandPalette } from "#components/command/CommandPalette";
import { AppShell } from "#components/layout/AppShell";
import { PageHost } from "#components/layout/PageHost";
import { PerformanceOverlay } from "#components/metrics/PerformanceOverlay";
import { ErrorBoundary } from "#components/ui/ErrorBoundary";
import { SwarmToaster } from "#components/ui/Toast";
import { KillWorkerDialog } from "#components/worker/KillWorkerDialog";
import { useAgentSessionEvents } from "#hooks/useAgentSessionEvents";
import { useAlerts } from "#hooks/useAlerts";
import { useAutoSnapshot } from "#hooks/useAutoSnapshot";
import { useMetrics } from "#hooks/useMetrics";
import { useProvenanceEvents } from "#hooks/useProvenanceEvents";
import { useSessionEvents } from "#hooks/useSessionEvents";
import { useSettingsBridge } from "#hooks/useSettingsBridge";
import { pullStartupNotices, useSystemLogEvents } from "#hooks/useSystemLogEvents";
import { useWorkerEvents } from "#hooks/useWorkerEvents";
import { escapeForDisplay } from "#lib/display-escape";
import { connectEventBus } from "#lib/event-bus";
import { onIdle } from "#lib/idle";
import { errorMessage } from "#lib/is-error";
import { watchAbsence } from "#lib/recorder/absence";
import { validateStoreData } from "#lib/store-integrity";
import { listen } from "#lib/tauri";
import { DaemonAuthError, REFUSED_CHANNEL } from "#lib/transport";

/** Runs the auto-snapshot loop; mounted only once startup has gone idle. */
function DeferredAutoSnapshot(): null {
  useAutoSnapshot();
  return null;
}

/**
 * Root component: connects the event bus, starts the app-wide
 * subscriptions (worker/session/provenance/log events, metrics, alerts,
 * settings), and renders the shell around the page host.
 *
 * Deferred until the first idle period: the auto-snapshot loop and the
 * persisted-store integrity check, so neither competes with startup.
 *
 * The toaster sits outside the root error boundary, so the toast a
 * root-level failure raises (and its "Retrying" follow-up) still shows
 * while the boundary's fallback replaces everything else.
 */
export function App(): React.ReactElement {
  // Connect the single ordered event bus once at mount, and hear a refused
  // token the reconnect loop meets later (the daemon restarted with a new
  // one), which no connect caller is there to see.
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let offRefused: (() => void) | undefined;
    let cancelled = false;
    const reportFailure = (err: unknown): void => {
      console.error("[App] Event bus connection failed:", err);
      // A refused daemon token is final (the transport never retries it), so its toast stays up.
      // The first connect and the refusal channel can both report one refusal; the fixed id makes
      // the second raise update the toast still shown instead of stacking another.
      toast.error("Live Updates Unavailable", {
        id: "live-updates-unavailable",
        description: escapeForDisplay(errorMessage(err)),
        ...(err instanceof DaemonAuthError && { duration: Number.POSITIVE_INFINITY }),
      });
    };
    void listen<unknown>(REFUSED_CHANNEL, reportFailure).then((off) => {
      if (cancelled) off();
      else offRefused = off;
    });
    void connectEventBus()
      .then((off) => {
        if (cancelled) {
          off();
          return;
        }
        dispose = off;
        void pullStartupNotices();
      })
      .catch((err: unknown) => {
        if (!cancelled) reportFailure(err);
      });
    return () => {
      cancelled = true;
      offRefused?.();
      dispose?.();
    };
  }, []);

  // When the window was last hidden, for the recorder: kept whatever page is open.
  useEffect(watchAbsence, []);

  useWorkerEvents();
  useAgentSessionEvents();
  useProvenanceEvents();
  useSystemLogEvents();
  useSessionEvents();
  useMetrics();
  useAlerts();
  useSettingsBridge();

  const [startupIdle, setStartupIdle] = useState(false);
  useEffect(
    () =>
      onIdle(() => {
        setStartupIdle(true);
        validateStoreData().catch((err: unknown) => {
          console.warn("[App] Store integrity validation failed:", err);
        });
      }),
    [],
  );

  return (
    <>
      <ErrorBoundary>
        <AppShell>
          <PageHost />
        </AppShell>
        <PerformanceOverlay />
        <CommandPalette />
        <KillWorkerDialog />
        {startupIdle && <DeferredAutoSnapshot />}
      </ErrorBoundary>
      <SwarmToaster />
    </>
  );
}
