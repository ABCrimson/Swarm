import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { Pill } from "#components/ui/Pill";
import { useNavigate } from "#hooks/useNavigate";
import { useWaitingWorkers } from "#hooks/useWaitingWorkers";
import { pluralizeWorkers, workersNeedApproval } from "#lib/format";
import { formatBinding } from "#lib/keybindings";
import { useSystemStore } from "#store/system";
import {
  commandPaletteOpenAtom,
  detailPanelOpenAtom,
  detailTabAtom,
  keybindingsAtom,
  selectedWorkerIdAtom,
} from "#store/ui";

/**
 * Top bar: a button that opens the command palette and shows its shortcut,
 * a button that appears while workers wait for the user's approval and opens
 * the first of them on its chat, and the live worker count. The product name
 * is there for screen readers only; the visible SWARM wordmark lives in the
 * sidebar.
 *
 * The window keeps its native title bar (`decorations: true` in
 * tauri.conf.json), so this is ordinary page chrome, not a drag region.
 * The name is not a heading: every page renders its own `<h1>`.
 */
export function TopBar(): React.ReactElement {
  const workerCount = useSystemStore((s) => s.metrics.workerCount) ?? 0;
  const { commandPalette } = useAtomValue(keybindingsAtom);
  const [paletteOpen, setPaletteOpen] = useAtom(commandPaletteOpenAtom);
  const setSelectedWorkerId = useSetAtom(selectedWorkerIdAtom);
  const setDetailOpen = useSetAtom(detailPanelOpenAtom);
  const setDetailTab = useSetAtom(detailTabAtom);
  const navigate = useNavigate();
  const waiting = useWaitingWorkers();
  const [firstWaiting] = waiting;
  const notice = firstWaiting === undefined ? "" : workersNeedApproval(waiting.length);

  const openWaiting = (workerId: string): void => {
    setSelectedWorkerId(workerId);
    setDetailOpen(true);
    setDetailTab("ai");
    navigate("workers");
  };

  return (
    <header className="glass-panel flex h-12 items-center justify-between gap-4 border-border border-b px-6">
      <span className="sr-only">SWARM Orchestrator</span>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={paletteOpen}
        onClick={() => setPaletteOpen(true)}
        className="@container flex h-8 w-70 min-w-0 cursor-pointer items-center gap-2 rounded-md border border-border bg-surface-0 pr-1.5 pl-2.5 text-fg-muted text-sm transition-colors duration-150 hover:border-border-2 hover:text-fg"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className="@max-[8rem]:ml-[calc(50cqw-9px)] size-3.5 shrink-0"
        >
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-4-4" />
        </svg>
        {/* Beside the approval button a narrow window leaves room for the icon alone, in the middle. */}
        <span className="@max-[8rem]:sr-only min-w-0 flex-1 truncate text-left">
          Search Or Run A Command
        </span>
        <kbd className="@max-[8rem]:hidden shrink-0 rounded-md border border-border px-1.5 py-0.5 font-mono text-fg-dim text-xs">
          {formatBinding(commandPalette)}
        </kbd>
      </button>

      {/* Always mounted: a live region announces only what changes inside it. */}
      <span role="status" className="sr-only">
        {notice}
      </span>

      <div className="flex shrink-0 items-center gap-4">
        {firstWaiting !== undefined && (
          <Pill interactive tone="warning" size="md" onClick={() => openWaiting(firstWaiting)}>
            {notice}
          </Pill>
        )}
        <p className="flex items-center gap-2 text-fg-muted text-sm tabular-nums">
          <span aria-hidden="true" className="size-1.5 rounded-full bg-lime" />
          {pluralizeWorkers(workerCount)}
        </p>
      </div>
    </header>
  );
}
