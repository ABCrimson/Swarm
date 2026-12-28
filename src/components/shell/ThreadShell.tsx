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
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Home } from "#components/home/Home";
import { NoticeLine } from "#components/shell/NoticeLine";
import { focusRail, Rail } from "#components/shell/Rail";
import { ServerLine } from "#components/shell/ServerLine";
import { ShellColors } from "#components/shell/ShellColors";
import { ThreadDetails } from "#components/shell/ThreadDetails";
import type { ThreadAct } from "#components/shell/ThreadMenu";
import { NewThread } from "#components/thread/NewThread";
import { ThreadTile } from "#components/thread/ThreadTile";
import { enterTile } from "#hooks/useHandOff";
import { useKeptFocus } from "#hooks/useKeptFocus";
import { useNavigate } from "#hooks/useNavigate";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { useShellKeys } from "#hooks/useShellKeys";
import { useThemeCommands } from "#hooks/useThemeCommands";
import { useThreads } from "#hooks/useThreads";
import { escapeForDisplay } from "#lib/display-escape";
import { appLog } from "#lib/recorder/feed";
import { goOnText, type LeftOver, pin, sayWhatGaveWay, settle, snooze } from "#lib/thread/actions";
import type { ShellKey } from "#lib/thread/keys";
import { isAsleep, isPutAway, nextNeeding, nextWithout, projectOf } from "#lib/thread/rail";
import { startThreads } from "#lib/thread/start";
import { needing, type ThreadRow } from "#lib/thread/threads";
import { needYou } from "#lib/thread/words";
import { askLog, useCompose } from "#store/compose";
import { undoLast, useNotices } from "#store/notices";
import { frameAtom, type Place, reduceTiles, samePlace, tilesAtom } from "#store/places";
import { useThreadFacts } from "#store/thread-facts";
import { classicPageAtom, type PaletteCommand, shellCommandsAtom } from "#store/ui";

const NEW = { kind: "new", project: null, from: null } as const satisfies Place;

/**
 * The threads' frame: the rail and one tile. It takes the place of the classic
 * view's whole frame, with its own colours, faces and stylesheet, which arrive
 * with this chunk. `App` keeps it mounted and hidden once it was visited.
 */
export function ThreadShell(): React.ReactElement {
  useThemeCommands();
  const threads = useThreads();
  const classicPage = useAtomValue(classicPageAtom);
  const navigate = useNavigate();
  const [tiles, setTiles] = useAtom(tilesAtom);
  const [frame, setFrame] = useAtom(frameAtom);
  const setCommands = useSetAtom(shellCommandsAtom);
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
    // A title that is being changed is kept when its field is left, and one that is taken away was not left.
    const { activeElement: at } = document;
    if (at instanceof HTMLElement && at.matches(".row-rename")) at.blur();
    setBegins("over");
    setTiles((was) => reduceTiles(was, { do: "open", place: to }));
  };
  const open = (id: string): void => go({ kind: "thread", id });
  const goHome = (): void => go({ kind: "home" });
  /** The thread whose particulars are shown. */
  const [detailed, setDetailed] = useState<string | null>(null);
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

  const gaveWay = useThreadFacts((s) => s.gaveWay);
  useEffect(() => {
    // Before the list is read a thread has no name to say.
    if (gaveWay.size === 0 || status === "loading") return;
    const tell = (): void => sayWhatGaveWay(rows);
    tell();
    document.addEventListener("visibilitychange", tell);
    const stopHearing = useNotices.subscribe(tell);
    return () => {
      document.removeEventListener("visibilitychange", tell);
      stopHearing();
    };
  }, [gaveWay, rows, status]);

  const goOn = (row: ThreadRow, left: LeftOver): void => {
    const { drafts, setDraft } = useCompose.getState();
    const key = `new:${row.id}` as const;
    // What was typed there before is not written over.
    if (!drafts.has(key)) {
      setDraft(key, goOnText({ ...left, branch: row.branch }));
      if (left.request === null) useNotices.getState().say("Its Last Message Was Not Recorded");
    }
    go({ kind: "new", project: projectOf(row), from: row.id });
  };

  const act = (row: ThreadRow, what: ThreadAct): void => {
    if (what === "details") {
      setDetailed(row.id);
      return;
    }
    if (what === "pin") {
      pin(row);
      return;
    }
    const was = place;
    // Bringing back or waking the open thread leaves it open.
    const away = what === "settle" ? !isPutAway(row, rows) : !isAsleep(row, rows, Date.now());
    const leads = away && row.id === focused;
    const id = nextWithout(rows, order, row.id, threads.now);
    const then: Place = id === null ? { kind: "home" } : { kind: "thread", id };
    const back = (): void => {
      if (!leads || was === undefined) return;
      // Whoever went somewhere else since stays there.
      setTiles((now) =>
        samePlace(now.open[now.focus] ?? then, then)
          ? reduceTiles(now, { do: "open", place: was })
          : now,
      );
    };
    const done = what === "settle" ? settle(row, rows, back) : snooze(row, rows, back);
    if (done && leads) go(then);
  };

  /** By a key or from the palette: what is open already gets the focus, as what is opened does. */
  const lead = (to: Place): void => {
    const isHere = place !== undefined && samePlace(place, to);
    go(to);
    if (isHere) enterTile(frameRef.current?.querySelector("[data-tile]") ?? null);
  };
  const ask = (id: string): void => lead({ kind: "thread", id });
  const startNew = (): void => {
    // The page that is open keeps the folder it was opened with.
    if (place?.kind === "new" && place.from === null) lead(place);
    else lead({ ...NEW, project: thread === undefined ? null : projectOf(thread) });
  };
  const next = (): void => {
    const id = nextNeeding(rows, order, focused, threads.now);
    if (id !== null) ask(id);
    else {
      const words = status === "ready" ? "No Thread Needs You" : "Who Needs You Is Not Known Yet";
      useNotices.getState().say(words);
    }
  };
  const onKey = (key: ShellKey): boolean => {
    switch (key.do) {
      case "undo":
        return undoLast();
      case "new":
        startNew();
        return true;
      case "next":
        next();
        return true;
      case "open": {
        // The rows as they are drawn, and not those of the first page.
        const drawn = frameRef.current?.querySelectorAll(".rail-list [data-row]");
        const id = drawn?.[key.place]?.getAttribute("data-row");
        if (id == null) return false;
        ask(id);
        return true;
      }
    }
  };
  const numbered = useShellKeys(onKey);

  /** What the palette offers here. */
  const commands = (): readonly PaletteCommand[] => {
    const command = (
      id: string,
      label: string,
      action: () => void,
      keywords: readonly string[] = [],
    ): PaletteCommand => ({ id: `threads:${id}`, label, group: "Threads", keywords, action });
    const { dense, byProject } = frame;
    // What turns a thing round has a name for each way: one that was done meanwhile is not undone.
    const ofThread = (row: ThreadRow): readonly PaletteCommand[] => {
      const does = (what: ThreadAct) => () => act(row, what);
      return [
        isPutAway(row, rows)
          ? command("bring-back", "Bring This Thread Back", does("settle"), ["settled"])
          : command("settle", "Settle This Thread", does("settle"), ["done", "archive"]),
        isAsleep(row, rows, threads.now)
          ? command("wake", "Wake This Thread", does("snooze"), ["snoozed"])
          : command("snooze", "Snooze This Thread", does("snooze"), ["later", "tomorrow"]),
        row.facts.pinned
          ? command("unpin", "Unpin This Thread", does("pin"))
          : command("pin", "Pin This Thread", does("pin"), ["keep", "top"]),
      ];
    };
    return [
      command("new", "New Thread", startNew, ["start", "agent", "create"]),
      command("next", "Next That Needs You", next, ["question", "waiting", "approve"]),
      ...(thread === undefined ? [] : ofThread(thread)),
      command(
        dense ? "single" : "dense",
        dense ? "One Line For Each Thread" : "Two Lines For Each Thread",
        () => setFrame({ ...frame, dense: !dense }),
        ["list", "view"],
      ),
      command(
        byProject ? "by-need" : "by-project",
        byProject ? "Group By What Is Needed" : "Group By Project",
        () => setFrame({ ...frame, byProject: !byProject }),
        ["list", "view", "folder"],
      ),
      ...[...rows.values()].map(({ id, title }) => ({
        ...command(`open:${id}`, escapeForDisplay(title), () => ask(id)),
        group: "Open A Thread",
      })),
    ];
  };
  // The palette reads it while it renders, where no Effect Event may be called.
  const commandsRef = useRef(commands);
  useLayoutEffect(() => {
    commandsRef.current = commands;
  });
  useLayoutEffect(() => {
    // The palette gives the focus back when it closes, and a command may move it, so it runs one task
    // later. It is the command of that moment: a thread may have begun to work while the list was read.
    const later = (id: string) => () => {
      setTimeout(() =>
        commandsRef
          .current()
          .find((one) => one.id === id)
          ?.action(),
      );
    };
    setCommands({
      read: () => commandsRef.current().map((one) => ({ ...one, action: later(one.id) })),
    });
    return () => setCommands(null);
  }, [setCommands]);

  /** Seen when it is left, and not before: what is read is not done with. */
  const leave = useEffectEvent((id: string) => {
    const row = rows.get(id);
    if (row !== undefined && !row.unheard && status === "ready") {
      useThreadFacts.getState().markSeen(id, row.lastSeq, Date.now());
    }
  });
  useEffect(() => {
    if (focused === null) return;
    const hidden = (): void => {
      if (document.visibilityState === "hidden") leave(focused);
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      leave(focused);
    };
  }, [focused]);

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

  const told = detailed === null ? undefined : rows.get(detailed);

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
      <ShellColors />
      {/* The rail is not heard, and one column hides it: a thread that comes to wait is said here. */}
      <p role="status" className="sr-only">
        {waiting > 0 && needYou(waiting, focused === null ? "" : "Other ")}
      </p>
      <ServerLine />
      <Rail
        threads={threads}
        focused={focused}
        isNew={place?.kind === "new"}
        numbered={numbered}
        heldRef={heldRef}
        onOpen={open}
        onAsk={ask}
        onAct={act}
        onNew={startNew}
        onHome={goHome}
        onClassic={() => navigate(classicPage)}
      />
      <NoticeLine />
      {thread !== undefined ? (
        <ThreadTile
          thread={thread}
          rows={rows}
          waiting={waiting}
          onBack={goHome}
          onAct={act}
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
      {told !== undefined && (
        <ThreadDetails key={told.id} thread={told} onClose={() => setDetailed(null)} />
      )}
    </div>
  );
}
