import { useAtom, useAtomValue, useSetAtom, useStore } from "jotai";
import { computeFrecencyBonus } from "modern-cmdk";
import { Command } from "modern-cmdk/react";
import { startTransition, useEffectEvent, useLayoutEffect, useState } from "react";
import { toast } from "sonner";
import { useShallow } from "zustand/react/shallow";
import type { PageId } from "#hooks/useNavigate";
import { useRequestKill } from "#hooks/useRequestKill";
import { escapeForDisplay } from "#lib/display-escape";
import { errorMessage } from "#lib/is-error";
import { matchesBinding } from "#lib/keybindings";
import { createSnapshot } from "#lib/snapshots";
import { hasCapability, killWorker } from "#lib/tauri";
import { nextWorkerName } from "#lib/worker-name";
import { spawnWorkerFromSpec } from "#lib/worker-spawn";
import { type FrecencyEntry, frecencyAtom } from "#store/frecency";
import { useSessionStore } from "#store/sessions";
import {
  type ColorTheme,
  colorThemeAtom,
  commandPaletteOpenAtom,
  currentPageAtom,
  detailPanelOpenAtom,
  graphViewAtom,
  keybindingsAtom,
  narrowWindowAtom,
  selectedWorkerIdAtom,
  sidebarCollapsedAtom,
} from "#store/ui";
import { useWorkerAgentStore } from "#store/worker-agents";
import { useWorkerStore } from "#store/workers";

interface CommandDef {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly keywords: readonly string[];
  readonly action: () => void;
}

type FrecencyStorage = NonNullable<
  NonNullable<React.ComponentProps<typeof Command.Dialog>["frecency"]>["storage"]
>;
type FrecencyRecords = Awaited<ReturnType<FrecencyStorage["load"]>>["records"];
/** `modern-cmdk`'s branded item id — the `forceId` each item registers under. */
type ItemId = FrecencyRecords extends ReadonlyMap<infer K, unknown> ? K : never;

/** A persisted {@link FrecencyEntry} as the engine's record. */
function toRecord(entry: FrecencyEntry): { frequency: number; lastUsed: number } {
  return {
    frequency: entry.uses,
    lastUsed: Temporal.Instant.from(entry.lastUsed).epochMilliseconds,
  };
}

/**
 * Global command palette (the remappable Command Palette binding,
 * Ctrl+K by default) built on `modern-cmdk`: navigation, the color theme while
 * the threads are on screen, worker spawn (a real backend spawn under the first
 * free `Worker N` name), open and kill (a real backend kill, asked first
 * through `useRequestKill`), the graph/list view toggle and session snapshots.
 *
 * Ranking uses `modern-cmdk`'s own frecency engine, persisted through
 * {@link frecencyAtom}: a typed query is scored by the machine's
 * matcher plus each command's frecency bonus, and an empty query lists
 * commands by that same bonus. The engine records selections itself and
 * flushes them to storage when the dialog unmounts on close.
 *
 * The open/close shortcut is registered in a layout effect, so it is
 * live before the first paint — a Ctrl+K pressed the moment the window
 * appears is never lost. It opens nothing while a native modal dialog is
 * open. (The graph/list toggle shortcut belongs to the Workers page, the
 * only place it applies.)
 */
export function CommandPalette(): React.ReactElement {
  const store = useStore();
  const [open, setOpen] = useAtom(commandPaletteOpenAtom);
  const frecency = useAtomValue(frecencyAtom);
  const keybindings = useAtomValue(keybindingsAtom);

  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (!matchesBinding(e, keybindings.commandPalette)) return;
    e.preventDefault();
    // A native modal makes the rest of the page inert, so a palette opened
    // under it could be neither seen nor used; closing still works.
    if (!open && document.querySelector("dialog[open]")) return;
    setOpen((prev) => !prev);
  });
  useLayoutEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // Radix returns focus only to its own trigger, and this dialog has none: the
  // palette opens from an atom. So it goes back to whatever held it, the top
  // bar's button or a field, before a dialog the command opened takes it.
  useLayoutEffect(() => {
    if (!open) return undefined;
    const opener = document.activeElement;
    return () => {
      if (opener instanceof HTMLElement && opener !== document.body) opener.focus();
    };
  }, [open]);

  const frecencyStorage: FrecencyStorage = {
    load: () => ({
      records: new Map(
        store
          .get(frecencyAtom)
          .entries()
          .map(([id, entry]) => [id as ItemId, toRecord(entry)]),
      ),
    }),
    save: (_namespace, data) => {
      store.set(
        frecencyAtom,
        new Map(
          data.records.entries().map(([id, record]) => [
            id,
            {
              uses: record.frequency,
              lastUsed: Temporal.Instant.fromEpochMilliseconds(record.lastUsed).toString(),
            },
          ]),
        ),
      );
    },
    [Symbol.dispose]() {},
  };

  return (
    <Command.Dialog
      // The machine's `search` state survives CLOSE while the input
      // unmounts empty — on reopen the stale query silently filters
      // group children out of registration and the list corrupts.
      // Keying by `open` remounts the dialog (fresh machine, empty
      // search) each cycle, which also flushes the frecency engine.
      key={String(open)}
      open={open}
      onOpenChange={setOpen}
      label="SWARM Command Palette"
      description="Type A Command Or Search, Then Press Enter To Run It"
      frecency={{ enabled: true, namespace: "swarm-palette", storage: frecencyStorage }}
      className="swarm-cmdk"
      overlayClassName="swarm-cmdk-overlay"
      contentClassName="swarm-cmdk-content"
    >
      <PaletteBody frecency={frecency} onRun={() => setOpen(false)} />
    </Command.Dialog>
  );
}

/**
 * The palette's commands, input and grouped list. Mounted fresh on every
 * open (the dialog is keyed by `open`, and its content renders only while
 * open), so the worker and session subscriptions live here: a closed
 * palette does not re-render on every `worker_output` chunk. `openedAt`
 * fixes the moment the empty-query order is computed for: commands by the
 * engine's own frecency bonus, highest first — a stable sort keeps
 * definition order among unused commands.
 */
function PaletteBody({
  frecency,
  onRun,
}: {
  readonly frecency: ReadonlyMap<string, FrecencyEntry>;
  readonly onRun: () => void;
}): React.ReactElement {
  const [page, setPage] = useAtom(currentPageAtom);
  const setColorTheme = useSetAtom(colorThemeAtom);
  const setSidebarCollapsed = useSetAtom(sidebarCollapsedAtom);
  const narrow = useAtomValue(narrowWindowAtom);
  const setSelectedWorkerId = useSetAtom(selectedWorkerIdAtom);
  const setDetailPanelOpen = useSetAtom(detailPanelOpenAtom);
  const requestKill = useRequestKill();
  const [graphView, setGraphView] = useAtom(graphViewAtom);
  // Only what the list renders: ids and names are plain values, so `useShallow`
  // keeps the palette still while `worker_output` chunks replace the Map.
  const workerIds = useWorkerStore(useShallow((s) => [...s.workers.keys()]));
  const workerNames = useWorkerStore(useShallow((s) => [...s.workers.values()].map((w) => w.name)));
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sessions = useSessionStore((s) => s.sessions);

  const spawn = async () => {
    try {
      const id = await spawnWorkerFromSpec({
        name: nextWorkerName(
          useWorkerStore
            .getState()
            .workers.values()
            .map((worker) => worker.name),
        ),
      });
      if (id === null) toast.error("Spawning Workers Needs The Desktop App");
    } catch (err) {
      toast.error(`Spawn Failed: ${escapeForDisplay(errorMessage(err))}`);
    }
  };

  const kill = async (id: string) => {
    try {
      await killWorker(id);
      useWorkerStore.getState().removeWorker(id);
      useWorkerAgentStore.getState().removeAgentMetadata(id);
    } catch (err) {
      toast.error(`Kill Failed: ${escapeForDisplay(errorMessage(err))}`);
    }
  };

  const snapshot = async () => {
    const session = activeSessionId ? sessions.get(activeSessionId) : undefined;
    if (!session) {
      toast.error("No Active Session To Snapshot");
      return;
    }
    try {
      await createSnapshot(session);
      toast.success("Snapshot Created");
    } catch (err) {
      toast.error(`Failed To Create Snapshot: ${escapeForDisplay(errorMessage(err))}`);
    }
  };

  const navigate = (to: PageId, label: string, keywords: readonly string[]): CommandDef => ({
    id: `nav:${to}`,
    label: `Go To ${label}`,
    group: "Navigation",
    keywords: ["navigate", ...keywords],
    action: () => setPage(to),
  });

  const theme = (value: ColorTheme, label: string): CommandDef => ({
    id: `theme:${value}`,
    label: `Theme: ${label}`,
    group: "UI",
    keywords: ["threads", "color", "appearance"],
    action: () => setColorTheme(value),
  });

  const commands: readonly CommandDef[] = [
    navigate("dashboard", "Dashboard", ["home"]),
    navigate("workers", "Workers", ["agents"]),
    navigate("recorder", "Recorder", ["timeline", "replay", "history", "waiting"]),
    navigate("sessions", "Sessions", ["history"]),
    navigate("metrics", "Metrics", ["performance", "stats"]),
    navigate("logs", "Logs", ["output", "console"]),
    navigate("tools", "Tools", ["custom", "builder"]),
    navigate("workspace", "Workspace", ["files", "project"]),
    navigate("settings", "Settings", ["preferences", "config"]),
    {
      ...navigate("threads", "Threads", ["agents", "conversation", "approve"]),
      // The classic view stays on screen until the threads' chunk has loaded.
      action: () => startTransition(() => setPage("threads")),
    },
    // The threads have a theme; the classic view has its own colours.
    ...(page === "threads"
      ? [theme("system", "System"), theme("dark", "Dark"), theme("light", "Light")]
      : []),
    // A narrow window shows the sidebar's icons alone, whatever the choice.
    ...(narrow
      ? []
      : [
          {
            id: "ui:toggle-sidebar",
            label: "Toggle Sidebar",
            group: "UI",
            keywords: ["panel", "collapse", "expand"],
            action: () => setSidebarCollapsed((prev) => !prev),
          } satisfies CommandDef,
        ]),
    // The command spawns a webview worker, whose Claude client only the desktop app has;
    // agent CLI workers spawn from the Spawn Worker dialog.
    ...(hasCapability("localAiChat")
      ? [
          {
            id: "worker:spawn",
            label: "Spawn Worker",
            group: "Workers",
            keywords: ["create", "new", "add", "agent"],
            action: () => void spawn(),
          } satisfies CommandDef,
        ]
      : []),
    ...workerIds.flatMap((id, index): CommandDef[] => {
      const name = escapeForDisplay(workerNames[index] ?? id.slice(0, 8));
      return [
        {
          id: `worker:open:${id}`,
          label: `Open ${name}`,
          group: "Workers",
          keywords: ["show", "inspect", "select"],
          action: () => {
            setPage("workers");
            setSelectedWorkerId(id);
            setDetailPanelOpen(true);
          },
        },
        {
          id: `worker:kill:${id}`,
          label: `Kill ${name}`,
          group: "Workers",
          keywords: ["remove", "stop", "terminate"],
          action: () => requestKill(id, () => void kill(id)),
        },
      ];
    }),
    {
      id: "graph:toggle-view",
      label: graphView === "graph" ? "Switch To List View" : "Switch To Graph View",
      group: "Graph",
      keywords: ["toggle", "view", "graph", "list", "switch"],
      action: () => setGraphView((prev) => (prev === "graph" ? "list" : "graph")),
    },
    // Snapshots are local store files, which only the desktop transport offers.
    ...(hasCapability("localStores")
      ? [
          {
            id: "session:snapshot",
            label: "Snapshot Session",
            group: "Sessions",
            keywords: ["snapshot", "save", "backup", "state"],
            action: () => void snapshot(),
          } satisfies CommandDef,
        ]
      : []),
  ];

  const [openedAt] = useState(Date.now);
  const bonus = (id: string) => {
    const entry = frecency.get(id);
    return entry ? computeFrecencyBonus(toRecord(entry), openedAt) : 0;
  };
  const groups = Map.groupBy(
    commands.toSorted((a, b) => bonus(b.id) - bonus(a.id)),
    (cmd) => cmd.group,
  );

  return (
    <>
      <Command.Input placeholder="Type A Command Or Search…" />
      <Command.List>
        <Command.Empty>No Commands Found</Command.Empty>
        {[...groups].map(([groupName, cmds]) => (
          <Command.Group key={groupName} heading={groupName}>
            {cmds.map((cmd) => (
              <Command.Item
                key={cmd.id}
                // The id the frecency engine records selections under.
                forceId={cmd.id}
                // The machine scores `value` + `keywords`: the visible
                // label is what users type, so it is the value.
                value={cmd.label}
                keywords={cmd.keywords}
                onSelect={() => {
                  cmd.action();
                  onRun();
                }}
              >
                {cmd.label}
                {frecency.has(cmd.id) && (
                  <Command.Badge
                    className="swarm-pill font-mono tabular-nums"
                    data-tone="info"
                    data-size="sm"
                    aria-hidden="true"
                  >
                    {frecency.get(cmd.id)?.uses}
                  </Command.Badge>
                )}
              </Command.Item>
            ))}
          </Command.Group>
        ))}
      </Command.List>
    </>
  );
}
