import { useSetAtom } from "jotai";
import { useShallow } from "zustand/react/shallow";
import { Recorder as Surface } from "#components/recorder/Recorder";
import { useChatAsks } from "#hooks/useChatAsks";
import { useNavigate } from "#hooks/useNavigate";
import { useWaitingWorkers } from "#hooks/useWaitingWorkers";
import { detailPanelOpenAtom, detailTabAtom, selectedWorkerIdAtom } from "#store/ui";
import { useWorkerStore } from "#store/workers";

/** Recorder page: everything every worker did, from the persisted event log. */
export function Recorder(): React.ReactElement {
  const navigate = useNavigate();
  const select = useSetAtom(selectedWorkerIdAtom);
  const setDetailOpen = useSetAtom(detailPanelOpenAtom);
  const setDetailTab = useSetAtom(detailTabAtom);
  const waiting = useWaitingWorkers();
  const asks = useChatAsks();
  const listed = useWorkerStore((state) => state.listed);
  // Compared shallowly: a chunk of terminal output replaces a worker, not an id.
  const ids = useWorkerStore(useShallow((state) => [...state.workers.keys()]));
  const names = useWorkerStore(
    useShallow((state) => Array.from(state.workers.values(), ({ name }) => name)),
  );
  return (
    <Surface
      live={listed ? new Set(ids) : null}
      names={
        new Map(
          ids.flatMap((id, i) => {
            const name = names[i];
            return name === undefined ? [] : [[id, name] as const];
          }),
        )
      }
      asking={waiting}
      asks={asks}
      onOpenWorker={(id) => {
        select(id);
        setDetailOpen(true);
        // As from the top bar: what waits is answered in the chat.
        if (waiting.includes(id)) setDetailTab("ai");
        navigate("workers");
      }}
      onSpawn={() => navigate("workers")}
    />
  );
}
