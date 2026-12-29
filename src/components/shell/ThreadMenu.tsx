import { useState } from "react";
import { Menu, type MenuEntry } from "#components/ui/Menu";
import { useRequestKill } from "#hooks/useRequestKill";
import { useWorker } from "#hooks/useWorker";
import { escapeForDisplay } from "#lib/display-escape";
import { isAsleep, isPutAway } from "#lib/thread/rail";
import type { ThreadRow } from "#lib/thread/threads";

/** What a list asks the shell to do with a thread. */
export type ThreadAct = "settle" | "snooze" | "pin" | "details" | "why";
/** What the menu asks its host for: a title is changed where the menu was opened. */
export type MenuAct = ThreadAct | "rename";

/** Everything that can be done to one thread. */
export function ThreadMenu({
  thread,
  rows,
  source,
  held = false,
  onRow = true,
  ways,
  onAct,
  onClose,
}: {
  readonly thread: ThreadRow;
  /** All threads: whether one is put away hangs on those that stand under it. */
  readonly rows: ReadonlyMap<string, ThreadRow>;
  readonly source: HTMLElement;
  readonly held?: boolean;
  /** Whether it hangs on a row of the list: only there its keys do something. */
  readonly onRow?: boolean;
  /** The ways to what the thread changed and to its ship: only its own header knows of them. */
  readonly ways?: readonly MenuEntry[];
  readonly onAct: (thread: ThreadRow, act: MenuAct) => void;
  readonly onClose: () => void;
}): React.ReactElement {
  const { worker, pause, resume, kill } = useWorker(thread.id);
  const requestKill = useRequestKill();
  const [now] = useState(Date.now);
  const { facts, id } = thread;
  const run = (act: MenuAct) => () => onAct(thread, act);
  const key = (hint: string) => (onRow ? hint : undefined);
  const gone = worker === undefined ? "Its Process Has Ended" : undefined;
  return (
    <Menu
      label={escapeForDisplay(thread.title)}
      source={source}
      held={held}
      onClose={onClose}
      groups={[
        [
          {
            label: isPutAway(thread, rows) ? "Bring Back" : "Settle",
            hint: key("S"),
            run: run("settle"),
          },
          {
            label: isAsleep(thread, rows, now) ? "Wake" : "Snooze Until Tomorrow",
            hint: key("Z"),
            run: run("snooze"),
          },
          { label: facts.pinned ? "Unpin" : "Pin", hint: key("P"), run: run("pin") },
          { label: "Rename", hint: key("F2"), run: run("rename") },
        ],
        [...(ways ?? []), { label: "Thread Details", run: run("details") }],
        [
          worker?.state === "paused"
            ? { label: "Resume", run: resume }
            : {
                label: "Pause",
                why: gone ?? (worker?.state === "running" ? undefined : "It Does Not Run"),
                run: pause,
              },
          { label: "Kill", danger: true, why: gone, run: () => requestKill(id, kill) },
        ],
      ]}
    />
  );
}
