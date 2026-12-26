import { FIRST_THREAD } from "#components/shell/Rail";
import { RailRow } from "#components/shell/RailRow";
import { useNow } from "#hooks/useNow";
import type { Threads } from "#hooks/useThreads";

/** An age under a minute is in seconds. */
const TICK_MS = 1000;

/** The tile while no thread is open: who needs you, as far as the log was read. */
export function Home({
  threads,
  onOpen,
}: {
  readonly threads: Threads;
  readonly onOpen: (id: string) => void;
}): React.ReactElement {
  const { status, rows, order } = threads;
  const now = useNow(TICK_MS);
  const waiting = (order.get("needs_you") ?? []).flatMap((id) => rows.get(id) ?? []);
  return (
    <main className="tile" tabIndex={-1}>
      <div className="home">
        <h1>Nothing Is Open</h1>
        {/* No list says that nobody waits, which only the log knows. The rail says why it is not read. */}
        {status !== "ready" && <p>Who Needs You Is Not Known Until The Log Is Read</p>}
        {status === "ready" && rows.size === 0 && <p>{FIRST_THREAD}</p>}
        {waiting.length > 0 && (
          <>
            <h2 id="home-needs_you">Needs You</h2>
            <ul aria-labelledby="home-needs_you">
              {waiting.map((row) => (
                <RailRow
                  key={row.id}
                  row={row}
                  now={now}
                  current={false}
                  tabbable
                  unread={false}
                  onOpen={onOpen}
                />
              ))}
            </ul>
          </>
        )}
      </div>
    </main>
  );
}
