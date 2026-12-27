import { Lack, type LackProps } from "#components/panel/Lack";
import { StatusMark, WORDS } from "#components/thread/StatusMark";
import { useNow } from "#hooks/useNow";
import type { useRecorderFeed } from "#hooks/useRecorderFeed";
import { escapeForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { elapsed } from "#lib/recorder/clock";
import { since as when } from "#lib/recorder/words";
import { familyOf, type Kin } from "#lib/thread/family";
import { heardKind, lastHeard } from "#lib/thread/status";
import type { ThreadRow } from "#lib/thread/threads";
import { useLostAt } from "#store/link";

/** The log of all threads, as the list reads it: no thread's own read tells what else was started. */
type Swarm = ReturnType<typeof useRecorderFeed>;

/** What a thread is doing and since when. `heardAt`: when the server was heard last, while it is away. */
function doing(row: ThreadRow, now: number, heardAt: number | null): string {
  const status = lastHeard(row.status, heardAt);
  const { kind, since } = status;
  const age = elapsed(now - since);
  switch (kind) {
    case "needs_you":
      // A length would say that it still waits, which only the server knows.
      return heardAt === null
        ? `Waiting ${age} For Your Answer`
        : `Waiting For Your Answer Since ${when(since, now)}`;
    case "queued":
      return heardAt === null
        ? `${WORDS[kind]} ${age}`
        : `${WORDS[kind]} Since ${when(since, now)}`;
    case "waiting":
      return `Waiting On ${pluralize("Thread", status.on.length)}`;
    case "working":
      // Its first event that was heard is not its start.
      return status.sinceKnown ? `${WORDS[kind]} ${age}` : WORDS[kind];
    case "failed":
      return "The Last Turn Failed";
    case "finished":
      return `Finished ${when(since, now)}`;
    case "silent":
      return `Last Heard ${when(since, now)}`;
    default:
      return `${WORDS[kind]} ${age}`;
  }
}

/** A component of its own: only this line renders when a minute has passed. */
function Detail({ row }: { readonly row: ThreadRow }): React.ReactElement {
  return <>{doing(row, useNow(60_000), useLostAt())}</>;
}

function KinList({
  kin,
  here,
  isRead,
  isTop = false,
  onOpen,
}: {
  readonly kin: readonly Kin[];
  readonly here: string;
  /** Whether the log is read: without it nothing is known of a thread that only its server named. */
  readonly isRead: boolean;
  /** The first thread stands at the edge: a line leads only to what was started. */
  readonly isTop?: boolean;
  readonly onOpen: (id: string) => void;
}): React.ReactElement {
  const isAway = useLostAt() !== null;
  return (
    <ul className={isTop ? "kin-list" : undefined}>
      {kin.map(({ row, children }) => {
        const unread = !isRead && row.lastSeq === 0;
        return (
          <li key={row.id}>
            <button
              type="button"
              className="kin"
              aria-current={row.id === here ? "true" : undefined}
              onClick={() => onOpen(row.id)}
            >
              {/* Its own state: a parent that rests would seem to ask what its child asks. */}
              {!row.unheard && !unread && <StatusMark kind={heardKind(row.status.kind, isAway)} />}
              <span>
                <span dir="auto">{escapeForDisplay(row.title)}</span>
                <span className="kin-detail">
                  {unread ? "Not Read Yet" : row.unheard ? "Not Read" : <Detail row={row} />}
                </span>
              </span>
            </button>
            {children.length > 0 && <KinList {...{ here, isRead, onOpen }} kin={children} />}
          </li>
        );
      })}
    </ul>
  );
}

/** What of the log is not here, in which `more` may be; null when all of it is. */
function lackOf(
  { state, retry, loadEarlier }: Swarm,
  isAway: boolean,
  more: string,
): LackProps | null {
  const { recording, status, earlier, earlierError, loadingEarlier: busy } = state;
  const isWhole =
    status === "ready" && recording !== null && !recording.earlier && recording.tears.length === 0;
  if (isWhole) return null;
  if (isAway) return { words: "Part Of The Log Is Not Loaded, And The Server Is Away." };
  if (status === "loading") return { words: "The Log Is Being Read." };
  const lost = `Part Of The Log Could Not Be Read, And ${more} May Be In It.`;
  if (status === "ready" && earlier !== null) {
    const press = { label: "Load Earlier Events", busy, onPress: loadEarlier };
    return earlierError === null
      ? { words: `Part Of The Log Is Not Loaded, And ${more} May Be In It.`, press }
      : { words: lost, failed: true, press };
  }
  return { words: lost, failed: true, press: { label: "Read It Again", onPress: retry } };
}

/** Who started whom, as far as the log says it. */
export function Family({
  thread,
  rows,
  swarm,
  onOpen,
}: {
  readonly thread: ThreadRow;
  readonly rows: ReadonlyMap<string, ThreadRow>;
  readonly swarm: Swarm;
  readonly onOpen: (id: string) => void;
}): React.ReactElement {
  const isAway = useLostAt() !== null;
  const family = familyOf(rows, thread.id);
  const { parent } = family?.row ?? thread;
  const isOrphan = parent !== null && !rows.has(parent);
  const more = family === null ? "What Started This Thread, Or What It Started," : "More Of It";
  const lack = lackOf(swarm, isAway, more);
  if (family === null) {
    return lack === null && !isOrphan ? (
      <p className="hollow">
        <strong>No Family.</strong> The Log Names No Thread That Started This One, And None That It
        Started.
      </p>
    ) : (
      <>
        <p className="hollow">
          <strong>Family Not Known.</strong>{" "}
          {isOrphan && "Another Thread Started This One, And It Is Not In The List."}
        </p>
        {lack !== null && <Lack {...lack} />}
      </>
    );
  }
  return (
    <>
      <KinList
        kin={[family]}
        here={thread.id}
        isRead={swarm.state.status === "ready"}
        isTop
        onOpen={onOpen}
      />
      {isOrphan && (
        <p className="said">
          Another Thread Started The First Of These, And It Is Not In The List.
        </p>
      )}
      {lack !== null && <Lack {...lack} />}
    </>
  );
}
