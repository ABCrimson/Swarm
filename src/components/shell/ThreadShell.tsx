import "@fontsource-variable/hanken-grotesk/index.css";
import "@fontsource-variable/hanken-grotesk/wght-italic.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-sans-arabic/arabic-400.css";
import "@fontsource/ibm-plex-sans-arabic/arabic-500.css";
import "@fontsource/ibm-plex-sans-hebrew/hebrew-400.css";
import "@fontsource/ibm-plex-sans-hebrew/hebrew-500.css";
import "#styles/shell.css";
import "#styles/rail.css";
import { useAtom, useAtomValue } from "jotai";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Home } from "#components/home/Home";
import { focusRail, Rail } from "#components/shell/Rail";
import { NewThread } from "#components/thread/NewThread";
import { ThreadTile } from "#components/thread/ThreadTile";
import { useColorTheme } from "#hooks/useColorTheme";
import { useKeptFocus } from "#hooks/useKeptFocus";
import { useNavigate } from "#hooks/useNavigate";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { useThreads } from "#hooks/useThreads";
import { appLog } from "#lib/recorder/feed";
import { goOnText, type LeftOver } from "#lib/thread/actions";
import { startThreads } from "#lib/thread/start";
import { needing, type ThreadRow } from "#lib/thread/threads";
import { needYou } from "#lib/thread/words";
import { askLog, useCompose } from "#store/compose";
import { useNotices } from "#store/notices";
import { type Place, reduceTiles, tilesAtom } from "#store/places";
import { classicPageAtom } from "#store/ui";

const NEW = { kind: "new", project: null, from: null } as const satisfies Place;

/**
 * The threads' frame: the rail and one tile. It takes the place of the classic
 * view's whole frame, with its own colours, faces and stylesheet, which arrive
 * with this chunk. `App` keeps it mounted and hidden once it was visited.
 */
export function ThreadShell(): React.ReactElement {
  useColorTheme();
  const threads = useThreads();
  const classicPage = useAtomValue(classicPageAtom);
  const navigate = useNavigate();
  const [tiles, setTiles] = useAtom(tilesAtom);
  const { status, rows, order } = threads;
  const stood = tiles.open[tiles.focus];
  // An app that holds no thread begins with the page that starts one. It stays when
  // that thread comes into the list, and is gone for good once somebody goes anywhere.
  const [begins, setBegins] = useState<"not yet" | "now" | "over">("not yet");
  if (begins === "not yet" && status === "ready") {
    setBegins(rows.size === 0 && stood?.kind === "home" ? "now" : "over");
  }
  const place = begins === "now" && stood?.kind === "home" ? NEW : stood;
  // A place whose thread is in no list any more has nothing to show.
  const thread = place?.kind === "thread" ? rows.get(place.id) : undefined;
  const focused = thread?.id ?? null;
  // The open thread says by itself that it waits.
  const waiting = needing(rows, order).filter(({ id }) => id !== focused).length;
  const isReading = place?.kind === "thread" && thread === undefined && status === "loading";
  /** What stands beside the rail: what it takes the place of took the focus with it. */
  const shown = place?.kind === "new" ? `new:${place.from ?? ""}` : focused;
  const go = (to: Place): void => {
    setBegins("over");
    setTiles((was) => reduceTiles(was, { do: "open", place: to }));
  };
  const open = (id: string): void => go({ kind: "thread", id });
  const goHome = (): void => go({ kind: "home" });
  const frameRef = useRef<HTMLDivElement>(null);
  /** Whether a control of the frame has the focus, for as long as nobody takes it away on purpose. */
  const heldRef = useRef(false);
  useKeptFocus(frameRef);

  // It has no cleanup: a hidden `<Activity>` would stop the queues each time the classic view is opened.
  useEffect(startThreads, []);
  const { recording } = useRecorderFeed(appLog).state;
  // What an earlier page sent is known to the log alone.
  useEffect(() => {
    if (recording !== null) askLog(recording);
  }, [recording]);

  const goOn = (row: ThreadRow, left: LeftOver): void => {
    const { drafts, setDraft } = useCompose.getState();
    const key = `new:${row.id}` as const;
    // What was typed there before is not written over.
    if (!drafts.has(key)) {
      setDraft(key, goOnText({ ...left, branch: row.branch }));
      if (left.request === null) useNotices.getState().say("Its Last Message Was Not Recorded");
    }
    go({ kind: "new", project: row.repoRoot, from: row.id });
  };

  // What was pressed on the way in is hidden with its frame, where `<Activity>`
  // writes the style, and the way back from a thread leaves with its tile, which
  // took the focus when it was opened. A dialog or a toast over both frames
  // keeps its focus.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again whenever another place is open
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (at && at !== document.body && !at.closest('[style*="display: none"]')) return;
    focusRail(frameRef.current?.querySelector(".rail"));
  }, [shown, isReading]);

  // A thread whose state changes gets a new row in another section, or leaves
  // the list of who needs you: the focus that its old row had goes to the rail,
  // whose Tab stop is the row that had it last.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again whenever a row may have moved
  useLayoutEffect(() => {
    if (heldRef.current && document.activeElement === document.body) {
      focusRail(frameRef.current?.querySelector(".rail"), true);
    }
  }, [order]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only hears where the focus is
    <div
      ref={frameRef}
      data-frame="threads"
      data-depth={shown === null && !isReading ? "rail" : "thread"}
      className="shell"
      onFocus={() => {
        heldRef.current = true;
      }}
      onBlur={({ target }) => {
        // A window that is left keeps its focused element, and React hears no blur of one it removes.
        heldRef.current = document.activeElement === target;
      }}
    >
      {/* The rail is not heard, and one column hides it: a thread that comes to wait is said here. */}
      <p role="status" className="sr-only">
        {waiting > 0 && needYou(waiting, focused === null ? "" : "Other ")}
      </p>
      <Rail
        threads={threads}
        focused={focused}
        isNew={place?.kind === "new"}
        onOpen={open}
        onNew={() => go(NEW)}
        onHome={goHome}
        onClassic={() => navigate(classicPage)}
      />
      {thread !== undefined ? (
        <ThreadTile
          thread={thread}
          waiting={waiting}
          onBack={goHome}
          onGoOn={(left) => goOn(thread, left)}
          onWorkers={() => navigate("workers")}
        />
      ) : place?.kind === "new" ? (
        <NewThread
          key={place.from}
          threads={threads}
          place={place}
          onStarted={open}
          onBack={goHome}
        />
      ) : isReading ? (
        <main className="tile" tabIndex={-1}>
          <p className="hollow">Reading The Log</p>
        </main>
      ) : (
        <Home threads={threads} onOpen={open} />
      )}
    </div>
  );
}
