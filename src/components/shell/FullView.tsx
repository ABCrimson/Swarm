import "#styles/view.css";
import {
  Activity,
  type ComponentType,
  lazy,
  Suspense,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ThreadAct } from "#components/shell/ThreadMenu";
import { Button } from "#components/ui/Button";
import { ErrorBoundary } from "#components/ui/ErrorBoundary";
import { isNowhere } from "#hooks/usePageKeys";
import type { Threads } from "#hooks/useThreads";
import { HeadContext, type ViewDoors, ViewDoorsContext } from "#hooks/useViewDoors";
import type { ThreadRow } from "#lib/thread/threads";
import { VIEWS } from "#lib/thread/views";
import { VIEW_IDS, type ViewId } from "#store/places";

const Swarm = lazy(() => import("#pages/Swarm").then((m) => ({ default: m.Swarm })));
const PAGES: Readonly<Record<Exclude<ViewId, "swarm">, ComponentType>> = {
  recorder: lazy(() => import("#pages/Recorder").then((m) => ({ default: m.Recorder }))),
  diagnostics: lazy(() => import("#pages/Diagnostics").then((m) => ({ default: m.Diagnostics }))),
  sessions: lazy(() => import("#pages/Sessions").then((m) => ({ default: m.Sessions }))),
  tools: lazy(() => import("#pages/Tools").then((m) => ({ default: m.Tools }))),
  workspace: lazy(() => import("#pages/Workspace").then((m) => ({ default: m.Workspace }))),
  settings: lazy(() => import("#pages/Settings").then((m) => ({ default: m.Settings }))),
};

/** The way out of a page that broke: its own went with it, and in one column it covers the list. */
function WayOut({ onBack }: { readonly onBack: () => void }): React.ReactElement {
  return (
    <Button
      ref={(button) => {
        if (isNowhere(document.activeElement)) button?.focus({ preventScroll: true });
      }}
      variant="ghost"
      size="sm"
      onClick={onBack}
    >
      Back
    </Button>
  );
}

/** A page on its way. Its title takes the focus later only from what has it now. */
function Opening({ title }: { readonly title: string }): React.ReactElement {
  const { ledRef } = use(HeadContext);
  useEffect(() => {
    // A menu that led here has given the focus back to its button by then.
    const later = setTimeout(() => {
      ledRef.current = document.activeElement;
    });
    return () => clearTimeout(later);
  }, [ledRef]);
  return <p className="view-wait">Opening {title}</p>;
}

/**
 * The pages of the shell. One that was visited stays mounted behind whatever
 * is on screen, a thread and Home too: what was typed, filtered and scrolled
 * there is there when it comes back, and its effects rest meanwhile. Each has
 * its own boundary, so a page that breaks takes no other with it.
 */
export function FullView({
  view,
  doors,
  threads,
  waiting,
  onAct,
}: {
  /** The view on screen; null while a thread or Home is. */
  readonly view: ViewId | null;
  readonly doors: ViewDoors;
  /** The shell's own list, whole: the graph has to know whether it was read. */
  readonly threads: Threads;
  /** How many of them need you: where one column hides the list, the way back to it says so. */
  readonly waiting: number;
  /** `act` of the shell. "Rename" is not its: whoever shows the menu changes the title there. */
  readonly onAct: (thread: ThreadRow, act: ThreadAct) => void;
}): React.ReactElement {
  const [visited, setVisited] = useState<ReadonlySet<ViewId>>(new Set());
  if (view !== null && !visited.has(view)) setVisited(visited.union(new Set([view])));
  // The graph behind another page keeps what it was given last: it draws nothing for a thread that moves.
  const [drawn, setDrawn] = useState({ threads, onAct });
  if (view === "swarm" && (drawn.threads !== threads || drawn.onAct !== onAct)) {
    setDrawn({ threads, onAct });
  }
  const ledRef = useRef<Element | null>(null);
  // A cleanup runs before the effects of the page that comes, which says what led to it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: it is another way each time another page is open
  useLayoutEffect(
    () => () => {
      ledRef.current = null;
    },
    [view],
  );
  const pages = (
    <ViewDoorsContext value={doors}>
      {VIEW_IDS.filter((id) => visited.has(id)).map((id) => {
        const Page = id === "swarm" ? null : PAGES[id];
        return (
          <Activity key={id} name={id} mode={id === view ? "visible" : "hidden"}>
            <main className="view" data-view={id} aria-label={VIEWS[id].title} tabIndex={-1}>
              <ErrorBoundary wayOut={<WayOut onBack={doors.back} />}>
                <Suspense fallback={<Opening title={VIEWS[id].title} />}>
                  {Page === null ? <Swarm {...drawn} /> : <Page />}
                </Suspense>
              </ErrorBoundary>
            </main>
          </Activity>
        );
      })}
    </ViewDoorsContext>
  );
  return <HeadContext value={{ waiting, ledRef }}>{pages}</HeadContext>;
}
