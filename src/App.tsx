import { useAtomValue } from "jotai";
import { Activity, lazy, Suspense, useEffect, useLayoutEffect, useState } from "react";
import { toast } from "sonner";
import { CommandPalette } from "#components/command/CommandPalette";
import { AppShell } from "#components/layout/AppShell";
import { PageHost } from "#components/layout/PageHost";
import { PerformanceOverlay } from "#components/metrics/PerformanceOverlay";
import { ShellColors } from "#components/shell/ShellColors";
import { Button } from "#components/ui/Button";
import { ErrorBoundary } from "#components/ui/ErrorBoundary";
import { SwarmToaster } from "#components/ui/Toast";
import { KillWorkerDialog } from "#components/worker/KillWorkerDialog";
import { useAgentSessionEvents } from "#hooks/useAgentSessionEvents";
import { useAlerts } from "#hooks/useAlerts";
import { useMetrics } from "#hooks/useMetrics";
import { useNavigate } from "#hooks/useNavigate";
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
import { hasCapability, listen } from "#lib/tauri";
import { DaemonAuthError, REFUSED_CHANNEL } from "#lib/transport";
import { classicPageAtom, currentPageAtom } from "#store/ui";

/** The auto-snapshot loop: a chunk of its own, asked for once startup has gone idle, because nobody waits for it. */
const AutoSnapshot = lazy(() =>
  import("#components/session/AutoSnapshot").then((m) => ({ default: m.AutoSnapshot })),
);

const ThreadShell = lazy(() =>
  import("#components/shell/ThreadShell").then((m) => ({ default: m.ThreadShell })),
);

/**
 * The two frames, one on screen. The other keeps its state and runs no effects.
 * The boundary stands around both and is always there: one that mounts with the
 * threads would show its fallback at once, whatever the navigation. Every way
 * into the threads is a transition, which keeps the frame that is on screen
 * until the other can be drawn. So the fallback is seen only where the app
 * opens with the threads, and has their ground: the classic view's is another
 * by day.
 */
function Frames(): React.ReactElement {
  const threads = useAtomValue(currentPageAtom) === "threads";
  const classicPage = useAtomValue(classicPageAtom);
  const navigate = useNavigate();
  const [visited, setVisited] = useState(threads);
  if (threads && !visited) setVisited(true);
  // What was pressed is hidden with its frame, where `<Activity>` writes the
  // style. ThreadShell takes the focus itself; its fallback cannot.
  useLayoutEffect(() => {
    if (!visited) return;
    const at = document.activeElement;
    if (at && at !== document.body && !at.closest('[style*="display: none"]')) return;
    document
      .querySelector<HTMLElement>(
        threads ? "[data-way-back]" : 'nav[aria-label="Page Navigation"] [aria-current="page"]',
      )
      ?.focus();
  }, [threads, visited]);
  return (
    <Suspense fallback={<ShellColors />}>
      <Activity mode={threads ? "hidden" : "visible"}>
        <AppShell>
          <PageHost />
        </AppShell>
      </Activity>
      {visited && (
        <Activity mode={threads ? "visible" : "hidden"}>
          <ErrorBoundary
            wayOut={
              <Button
                variant="secondary"
                size="sm"
                data-way-back=""
                onClick={() => navigate(classicPage)}
              >
                Classic View
              </Button>
            }
          >
            <ThreadShell />
          </ErrorBoundary>
        </Activity>
      )}
    </Suspense>
  );
}

/**
 * Root component: connects the event bus, starts the app-wide
 * subscriptions (worker/session/provenance/log events, metrics, alerts,
 * settings), and renders the two frames. The subscriptions and what may open
 * over either frame stay here, because a hidden frame runs no effects.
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
        // Loaded here, because nobody waits for it: it reads the store files over, and changes nothing that is drawn.
        import("#lib/store-integrity")
          .then((m) => m.validateStoreData())
          .catch((err: unknown) => {
            console.warn("[App] Store integrity validation failed:", err);
          });
      }),
    [],
  );

  return (
    <>
      <ErrorBoundary>
        <Frames />
        <PerformanceOverlay />
        <CommandPalette />
        <KillWorkerDialog />
        {/* A browser has no snapshots. A chunk that does not come there must not take the app with it. */}
        {startupIdle && hasCapability("localStores") && (
          <Suspense fallback={null}>
            <AutoSnapshot />
          </Suspense>
        )}
      </ErrorBoundary>
      <SwarmToaster />
    </>
  );
}
