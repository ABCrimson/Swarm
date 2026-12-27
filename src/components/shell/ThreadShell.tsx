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
import { useLayoutEffect, useRef } from "react";
import { Home } from "#components/home/Home";
import { focusRail, Rail } from "#components/shell/Rail";
import { ThreadTile } from "#components/thread/ThreadTile";
import { useColorTheme } from "#hooks/useColorTheme";
import { useKeptFocus } from "#hooks/useKeptFocus";
import { useNavigate } from "#hooks/useNavigate";
import { useThreads } from "#hooks/useThreads";
import { needing } from "#lib/thread/threads";
import { needYou } from "#lib/thread/words";
import { type Place, reduceTiles, tilesAtom } from "#store/places";
import { classicPageAtom } from "#store/ui";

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
  const place = tiles.open[tiles.focus];
  // A place whose thread is in no list any more has nothing to show.
  const thread = place?.kind === "thread" ? threads.rows.get(place.id) : undefined;
  const focused = thread?.id ?? null;
  // The open thread says by itself that it waits.
  const waiting = needing(threads.rows, threads.order).filter(({ id }) => id !== focused).length;
  const go = (to: Place): void => setTiles((was) => reduceTiles(was, { do: "open", place: to }));
  const open = (id: string): void => go({ kind: "thread", id });
  const goHome = (): void => go({ kind: "home" });
  const frameRef = useRef<HTMLDivElement>(null);
  /** Whether a control of the frame has the focus, for as long as nobody takes it away on purpose. */
  const heldRef = useRef(false);
  useKeptFocus(frameRef);

  // What was pressed on the way in is hidden with its frame, where `<Activity>`
  // writes the style, and the way back from a thread leaves with its tile, which
  // took the focus when it was opened. A dialog or a toast over both frames
  // keeps its focus.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again whenever another place is open
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (at && at !== document.body && !at.closest('[style*="display: none"]')) return;
    focusRail(frameRef.current?.querySelector(".rail"));
  }, [focused]);

  // A thread whose state changes gets a new row in another section, or leaves
  // the list of who needs you: the focus that its old row had goes to the rail,
  // whose Tab stop is the row that had it last.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again whenever a row may have moved
  useLayoutEffect(() => {
    if (heldRef.current && document.activeElement === document.body) {
      focusRail(frameRef.current?.querySelector(".rail"), true);
    }
  }, [threads.order]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only hears where the focus is
    <div
      ref={frameRef}
      data-frame="threads"
      data-depth={focused === null ? "rail" : "thread"}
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
        onOpen={open}
        onHome={goHome}
        onClassic={() => navigate(classicPage)}
      />
      {thread === undefined ? (
        <Home threads={threads} onOpen={open} />
      ) : (
        <ThreadTile
          thread={thread}
          waiting={waiting}
          onBack={goHome}
          onWorkers={() => navigate("workers")}
        />
      )}
    </div>
  );
}
