import "@fontsource-variable/hanken-grotesk/wght-italic.css";
import "@fontsource/ibm-plex-sans-arabic/arabic-400.css";
import "@fontsource/ibm-plex-sans-arabic/arabic-500.css";
import "@fontsource/ibm-plex-sans-hebrew/hebrew-400.css";
import "@fontsource/ibm-plex-sans-hebrew/hebrew-500.css";
import "#styles/shell.css";
import "#styles/rail.css";
import "#styles/spine.css";
import { useAtom, useAtomValue, useSetAtom, useStore } from "jotai";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Home } from "#components/home/Home";
import { loadPanel } from "#components/panel/PanelPart";
import { FullView } from "#components/shell/FullView";
import { NoticeLine } from "#components/shell/NoticeLine";
import { focusRail, Rail } from "#components/shell/Rail";
import { ServerLine } from "#components/shell/ServerLine";
import { ShellColors } from "#components/shell/ShellColors";
import { ThreadDetails } from "#components/shell/ThreadDetails";
import type { ThreadAct } from "#components/shell/ThreadMenu";
import { NewThread } from "#components/thread/NewThread";
import { ThreadTile } from "#components/thread/ThreadTile";
import { enterTile, focusView } from "#hooks/useHandOff";
import { useKeptFocus } from "#hooks/useKeptFocus";
import { useNavigate } from "#hooks/useNavigate";
import { usePageKeys } from "#hooks/usePageKeys";
import { usePanel } from "#hooks/usePanel";
import { useRecorderFeed } from "#hooks/useRecorderFeed";
import { useShellKeys } from "#hooks/useShellKeys";
import { useThemeCommands } from "#hooks/useThemeCommands";
import { useThreads } from "#hooks/useThreads";
import { newestRead } from "#hooks/useThreadTurns";
import type { ViewDoors } from "#hooks/useViewDoors";
import { escapeForDisplay } from "#lib/display-escape";
import { onIdle } from "#lib/idle";
import { appLog } from "#lib/recorder/feed";
import { goOnText, type LeftOver, pin, sayWhatGaveWay, settle, snooze } from "#lib/thread/actions";
import { bringTo } from "#lib/thread/hold";
import type { ShellKey } from "#lib/thread/keys";
import { isAsleep, isPutAway, nextNeeding, nextWithout, projectOf } from "#lib/thread/rail";
import { startThreads } from "#lib/thread/start";
import { needing, restsOn, type ThreadRow } from "#lib/thread/threads";
import { VIEWS } from "#lib/thread/views";
import { needYou } from "#lib/thread/words";
import { askLog, useCompose } from "#store/compose";
import { undoLast, useNotices } from "#store/notices";
import {
  frameAtom,
  type PanelTab,
  type Place,
  readingPlacesAtom,
  reduceTiles,
  samePlace,
  tilesAtom,
  VIEW_IDS,
  type ViewId,
} from "#store/places";
import { selectedEventAtom } from "#store/selection";
import { useThreadFacts } from "#store/thread-facts";
import { classicPageAtom, type PaletteCommand, shellCommandsAtom } from "#store/ui";

const NEW = { kind: "new", project: null, from: null } as const satisfies Place;

/** Whether one column is all there is (spine.css, shell.css). */
const isNarrow = (): boolean => globalThis.matchMedia?.("(width < 760px)").matches ?? false;

/**
 * The threads' frame: the rail and one tile, or a page in the place of the tile.
 * It takes the place of the classic view's whole frame, with its own faces and
 * stylesheet, which arrive with this chunk. `App` keeps it mounted and hidden once it was visited.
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
  /** The page that stands in the place of the tile. */
  const view = place?.kind === "view" ? place.view : null;
  // The open thread says by itself that it waits.
  const waiting = needing(rows, order).filter(({ id }) => id !== focused).length;
  const isReading = place?.kind === "thread" && thread === undefined && status === "loading";
  /** What stands beside the rail: what it takes the place of took the focus with it. */
  const shown = place?.kind === "new" ? `new:${place.from ?? ""}` : focused;
  const frameRef = useRef<HTMLDivElement>(null);
  const [panel, showPanel] = usePanel(frameRef);
  const store = useStore();
  const setSelected = useSetAtom(selectedEventAtom);
  /** The event that Why led away from, by thread: whoever comes back finds it. */
  const leftRef = useRef(new Map<string, number>());
  /** Selects an event of the thread that opens. It opens there, and not where its reader left it. */
  const pick = (id: string, seq: number): void => {
    leftRef.current.delete(id);
    store.get(readingPlacesAtom).delete(id);
    setSelected({ thread: id, seq });
  };
  /** Where a page was opened from that is no page itself: its way back. */
  const beforeRef = useRef<Place>({ kind: "home" });
  const go = (to: Place): void => {
    if (to.kind === "view" && place !== undefined && place.kind !== "view")
      beforeRef.current = place;
    // A title that is being changed is kept when its field is left, and one that is taken away was not left.
    const { activeElement: at } = document;
    if (at instanceof HTMLElement && at.matches(".row-rename")) at.blur();
    setBegins("over");
    // There it would cover what was just opened. Not by `showPanel`: the tile that opens takes the focus.
    if (panel.open && isNarrow() && (place === undefined || !samePlace(place, to))) {
      setFrame((was) => ({ ...was, panel: { ...was.panel, open: false } }));
    }
    setTiles((was) => reduceTiles(was, { do: "open", place: to }));
    const back = to.kind === "thread" ? leftRef.current.get(to.id) : undefined;
    if (to.kind === "thread" && back !== undefined) pick(to.id, back);
  };
  const open = (id: string): void => go({ kind: "thread", id });
  const goHome = (): void => go({ kind: "home" });
  /** To a thread, and to an event of it. */
  const goTo = (id: string, seq: number | null): void => {
    if (!rows.has(id)) {
      useNotices.getState().say("That Thread Is Not In The List");
      return;
    }
    const selected = store.get(selectedEventAtom);
    if (selected !== null && selected.thread !== id) {
      leftRef.current.set(selected.thread, selected.seq);
    }
    // First the event: the tile looks for it when it opens.
    if (seq !== null) pick(id, seq);
    open(id);
  };
  /** The thread whose particulars are shown. */
  const [detailed, setDetailed] = useState<string | null>(null);
  /**
   * Whether a control of the frame has the focus, for as long as nobody takes it away on purpose. Not one
   * of a page: that hands its focus on by itself, and what the rail took in between would keep it.
   */
  const heldRef = useRef(false);
  useKeptFocus(frameRef);
  usePageKeys();

  // It has no cleanup: a hidden `<Activity>` would stop the queues each time the classic view is opened.
  useEffect(startThreads, []);
  // Nobody waits for it on a press, and the first screen of a thread does not wait for it.
  useEffect(() => onIdle(() => void loadPanel()), []);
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
    if (what === "why") {
      goTo(row.id, restsOn(row, recording));
      showPanel({ open: true, tab: "why" });
      // What opens a thread leads to its event, and this one was open.
      if (row.id === focused) {
        const tile = frameRef.current?.querySelector("[data-tile]");
        bringTo(() => tile?.querySelector<HTMLElement>("[data-picked]") ?? null);
      }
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
    if (!isHere || focusView(frameRef.current)) return;
    enterTile(frameRef.current?.querySelector("[data-tile]") ?? null);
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
  const openView = (id: ViewId): void => lead({ kind: "view", view: id });
  const leaveView = (): void => go(beforeRef.current);
  // One object for as long as the shell stands: a page is not drawn again for each thread that changes.
  const ways: ViewDoors = {
    back: leaveView,
    openThread: (id) => goTo(id, null),
    openStep: goTo,
    newThread: startNew,
  };
  const waysRef = useRef(ways);
  useLayoutEffect(() => {
    waysRef.current = ways;
  });
  const [doors] = useState<ViewDoors>(() => ({
    back: () => waysRef.current.back(),
    openThread: (id) => waysRef.current.openThread(id),
    openStep: (id, seq) => waysRef.current.openStep(id, seq),
    newThread: () => waysRef.current.newThread(),
  }));
  /** Gives the focus to the part of the frame after the one that has it, or to the one before it. */
  const goRound = (by: 1 | -1): boolean => {
    const frame = frameRef.current;
    const rail = frame?.querySelector(".rail");
    const tile = frame?.querySelector("[data-tile]") ?? null;
    const page = view === null ? null : (frame?.querySelector(`[data-view="${view}"]`) ?? null);
    const beside = tile?.querySelector(".panel") ?? null;
    const narrow = isNarrow();
    // One column shows one of them, and beside a panel the question of its thread.
    const isCovered = narrow && beside !== null && tile?.querySelector("[data-ask]") === null;
    const parts = [
      ...(rail && !(narrow && (tile ?? page))
        ? [{ part: rail, enter: () => focusRail(rail) }]
        : []),
      ...(page ? [{ part: page, enter: () => focusView(frame) }] : []),
      ...(tile && !isCovered ? [{ part: tile, enter: () => enterTile(tile) }] : []),
      ...(beside
        ? [
            {
              part: beside,
              enter: () =>
                beside.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus(),
            },
          ]
        : []),
    ];
    if (parts.length < 2) return false;
    const { activeElement: at } = document;
    // The panel stands in the tile.
    const now = parts.findLastIndex(({ part }) => part.contains(at));
    const to = now < 0 ? (by > 0 ? 0 : -1) : (now + by) % parts.length;
    parts.at(to)?.enter();
    return true;
  };
  const onKey = (key: ShellKey): boolean => {
    switch (key.do) {
      case "panel":
        if (thread === undefined) return false;
        showPanel({ ...panel, open: !panel.open });
        return true;
      case "close":
        if (thread === undefined || !panel.open) return false;
        showPanel({ ...panel, open: false });
        return true;
      case "part":
        return goRound(key.by);
      case "undo":
        return undoLast();
      case "settings":
        if (view === "settings") leaveView();
        else openView("settings");
        return true;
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
    const show = (tab: PanelTab) => (): void => showPanel({ open: true, tab });
    // What turns a thing round has a name for each way: one that was done meanwhile is not undone.
    const ofThread = (row: ThreadRow): readonly PaletteCommand[] => {
      const does = (what: ThreadAct) => () => act(row, what);
      // Without an event of this thread it would open on nothing.
      const why = (): void => {
        if (store.get(selectedEventAtom)?.thread === row.id) showPanel({ open: true, tab: "why" });
        else act(row, "why");
      };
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
        panel.open
          ? command("panel-hide", "Hide The Panel", () => showPanel({ ...panel, open: false }))
          : command("panel-show", "Show The Panel", show(panel.tab)),
        command("open-why", "Open Why", why, ["panel", "cause", "reason"]),
        command("open-family", "Open Family", show("family"), ["panel", "parent", "started"]),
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
      ...VIEW_IDS.map((id) => ({
        ...command(`view:${id}`, `Open ${VIEWS[id].title}`, () => openView(id), VIEWS[id].keywords),
        group: "Pages",
      })),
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
    if (row === undefined || status !== "ready") return;
    const read = newestRead(recording, id);
    if (row.unheard && read === null) return;
    useThreadFacts.getState().markSeen(id, Math.max(row.lastSeq, read ?? 0), Date.now());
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
  // took the focus when it was opened. A page gives it to its title. A dialog or
  // a toast over both frames keeps its focus.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again whenever another place is open
  useLayoutEffect(() => {
    if (view !== null) return;
    const at = document.activeElement;
    if (at && at !== document.body && !at.closest('[style*="display: none"]')) return;
    focusRail(frameRef.current?.querySelector(".rail"));
  }, [shown, isReading, view]);

  const told = detailed === null ? undefined : rows.get(detailed);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only hears where the focus is
    <div
      ref={frameRef}
      data-frame="threads"
      data-depth={shown === null && view === null && !isReading ? "rail" : "thread"}
      className="shell"
      onFocus={({ target }) => {
        heldRef.current = target.closest("[data-view]") === null;
      }}
      onBlur={({ target }) => {
        // A window that is left keeps its focused element, and React hears no blur of one it removes.
        heldRef.current &&= document.activeElement === target;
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
        view={view}
        numbered={numbered}
        heldRef={heldRef}
        onOpen={open}
        onAsk={ask}
        onAct={act}
        onNew={startNew}
        onHome={goHome}
        onView={openView}
        onClassic={() => navigate(classicPage)}
      />
      <NoticeLine />
      <FullView view={view} doors={doors} threads={threads} waiting={waiting} onAct={act} />
      {view !== null ? null : thread !== undefined ? (
        <ThreadTile
          thread={thread}
          rows={rows}
          waiting={waiting}
          panel={panel}
          onPanel={showPanel}
          onGo={goTo}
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
