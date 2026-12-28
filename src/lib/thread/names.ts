// The names of threads that began before the loaded log. Its rows are made of the shared log, which
// holds nothing of a start that is older than it reaches, and the list of workers forgets one that
// has ended. So a row that is in view asks for the one event that names it: one at a time, while the
// page is idle, the newest first. It loads with the first such row.

import { onAttached } from "#lib/event-bus";
import { onIdle } from "#lib/idle";
import { appLog, feedOf } from "#lib/recorder/feed";
import { fields, text } from "#lib/recorder/payload";
import { workerEvents } from "#lib/thread/history";
import { noteName } from "#store/beginnings";

/** So many threads are asked for in the life of a window: each costs the server a look through its log. */
const MOST = 200;
/** A page that ran out of time is followed by the next one, up to so many. */
const PAGES = 3;

interface Row {
  readonly id: string;
  readonly seq: number;
}

const watched = new Map<Element, Row>();
const inView = new Set<Row>();
/** The threads that an answer came for, or is on its way for. */
const asked = new Set<string>();
/** `failed` until the stream attaches anew; `over` when the server does not know the command. */
let state: "resting" | "asking" | "failed" | "over" = "resting";

const sight = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    const row = watched.get(target);
    if (row === undefined) continue;
    if (isIntersecting) inView.add(row);
    else inView.delete(row);
  }
  wake();
});

onAttached(() => {
  if (state === "failed") state = "resting";
  wake();
});

/** Asks for the name of `id` once its row `line` is in view, until `signal` says that the row left or has a name. `seq`: its last event. */
export function lookForName(id: string, line: Element, seq: number, signal: AbortSignal): void {
  if (signal.aborted || asked.has(id)) return;
  const row = { id, seq };
  watched.set(line, row);
  sight.observe(line);
  signal.addEventListener("abort", () => {
    sight.unobserve(line);
    watched.delete(line);
    inView.delete(row);
  });
}

function wake(): void {
  if (state !== "resting") return;
  state = "asking";
  askAll().then(
    (after) => {
      state = after;
    },
    (error: unknown) => {
      console.error("names: could not read what a thread is called", error);
      state = "failed";
    },
  );
}

const idle = (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  onIdle(resolve);
  return promise;
};

/** Until the shared log reads nothing any more, which may bring a name by itself: its newest events, earlier ones, or what a tear lacks. */
async function sharedLogRests(): Promise<void> {
  const feed = feedOf(appLog);
  const isReading = (): boolean => {
    const { status, recording, loadingEarlier } = feed.getState();
    return status === "loading" || loadingEarlier || (recording?.tears.length ?? 0) > 0;
  };
  if (!isReading()) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  const leave = feed.subscribe(() => !isReading() && resolve());
  await promise;
  leave();
}

async function askAll(): Promise<"resting" | "over"> {
  for (;;) {
    await sharedLogRests();
    // The rows that got a name leave before the page is idle.
    await idle();
    const [next] = [...inView].filter(({ id }) => !asked.has(id)).sort((a, b) => b.seq - a.seq);
    if (next === undefined || asked.size >= MOST) return "resting";
    const { id } = next;
    asked.add(id);
    try {
      let before: number | undefined;
      for (let pages = 0; pages < PAGES; pages++) {
        const page = await workerEvents(id, before, undefined, ["worker_spawned"]);
        if (page === null) return "over";
        const name = text(fields(page.events[0]?.payload).name);
        if (name !== null) noteName(id, name);
        if (page.events.length > 0 || page.nextBefore === null) break;
        before = page.nextBefore;
      }
    } catch (error) {
      asked.delete(id);
      throw error;
    }
  }
}
