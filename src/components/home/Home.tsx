import { FIRST_THREAD } from "#components/shell/Rail";
import { RailRow } from "#components/shell/RailRow";
import { askTitle } from "#components/thread/RequestCard";
import { useNow } from "#hooks/useNow";
import type { Threads } from "#hooks/useThreads";
import { escapeForDisplay } from "#lib/display-escape";
import { askedInShort } from "#lib/thread/ask";
import type { ThreadRow } from "#lib/thread/threads";
import { needYou } from "#lib/thread/words";

/** An age under a minute is in seconds. */
const TICK_MS = 1000;

/** Why a thread needs somebody, which the rail has no room to say. */
function Asks({ row }: { readonly row: ThreadRow }): React.ReactElement | null {
  const { status } = row;
  if (status.kind === "failed") {
    return <span className="row-asks">Its Last Turn Ended With An Error</span>;
  }
  if (status.kind === "limited") {
    return <span className="row-asks">A Provider's Limit Ended Its Last Turn</span>;
  }
  if (status.kind !== "needs_you") return null;
  const short = askedInShort(status.request);
  return (
    <span className="row-asks">
      {askTitle(row, status.request)}
      {short !== null && (
        <>
          {": "}
          <code dir="ltr">{escapeForDisplay(short)}</code>
        </>
      )}
    </span>
  );
}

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
        <h1 id="home-title">{waiting.length > 0 ? needYou(waiting.length) : "Nothing Is Open"}</h1>
        {/* No list says that nobody waits, which only the log knows. The rail says why it is not read. */}
        {status !== "ready" && <p>Who Needs You Is Not Known Until The Log Is Read</p>}
        {/* The way there is at the foot of the rail. */}
        {status === "ready" && rows.size === 0 && <p>{FIRST_THREAD}</p>}
        {waiting.length > 0 && (
          <ul aria-labelledby="home-title">
            {waiting.map((row) => (
              <RailRow
                key={row.id}
                row={row}
                now={now}
                current={false}
                tabbable
                unread={false}
                asks={<Asks row={row} />}
                onOpen={onOpen}
              />
            ))}
          </ul>
        )}
      </div>
    </main>
  );
}
