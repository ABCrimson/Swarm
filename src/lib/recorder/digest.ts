// What an interval of a recording came to, and what needs a person now.

import { asOf, type LiveWorkers } from "#lib/recorder/as-of";
import {
  countTo,
  type FileWrite,
  FOLD_AFTER_MS,
  isUnacknowledged,
  type Lane,
  type Moment,
  type PermissionRequest,
  type Recording,
  SILENT_AFTER_MS,
  type Stretch,
  subjectOf,
  tornAfter,
  tornIn,
  wasStopped,
} from "#lib/recorder/recording";

/** The marks of an interval by what they say, each list in log order, so a count can be walked. */
export interface Digest {
  readonly from: number;
  readonly to: number;
  readonly finished: readonly Moment[];
  /** Turns that failed, were stopped, interrupted or cut off, or fell silent. */
  readonly unfinished: readonly Moment[];
  /** Messages that never reached a turn. */
  readonly unsent: readonly Moment[];
  /** Messages that an agent may have had, though no turn came of them. */
  readonly unknown: readonly Moment[];
  /** Requests that waited on a person, answered or not; a reported denial is none. */
  readonly asked: readonly Moment[];
  readonly commits: readonly Moment[];
  readonly shipped: readonly Moment[];
  readonly shipFailed: readonly Moment[];
  /** What the settled turns of the interval cost, as far as they gave a cost. */
  readonly dollars: number;
  /** Who gave one; null for a worker whose session start is not loaded. Empty when nobody did: the sum is then no price. */
  readonly priced: readonly (string | null)[];
  /** How many turns of a provider that reports prices ended without one. */
  readonly uncosted: number;
  /** Providers that worked in the interval and report no price. */
  readonly unpriced: readonly string[];
  /** Whether part of the log of the interval could not be read. */
  readonly torn: boolean;
  /** Whether a turn of the interval has no recorded end: a chat's, or one its worker went on from. */
  readonly endless: boolean;
}

export function digest(
  recording: Recording,
  from: number,
  to: number = Number.POSITIVE_INFINITY,
): Digest {
  const by = Object.groupBy(
    recording.moments.filter(({ at }) => at >= from && at <= to),
    (moment) => {
      switch (moment.kind) {
        case "failed":
        case "interrupted":
        case "cut":
        case "silent":
          return "unfinished";
        case "commit":
          return "commits";
        case "unsent": {
          const error = recording.prompts.get(moment.prompt)?.error ?? null;
          return isUnacknowledged(error) ? "unknown" : "unsent";
        }
        case "finished":
        case "asked":
        case "shipped":
        case "shipFailed":
          return moment.kind;
        default:
          return "rest";
      }
    },
  );
  const turns = recording.lanes
    .values()
    .flatMap((lane) => lane.turns.map((turn) => ({ lane, turn })))
    .toArray();
  const settled = turns.filter(({ turn: { end } }) => end !== null && end >= from && end <= to);
  const costed = settled.filter(({ turn }) => turn.dollars !== null);
  return {
    from,
    to: Math.min(to, recording.now),
    finished: by.finished ?? [],
    unfinished: by.unfinished ?? [],
    unsent: by.unsent ?? [],
    unknown: by.unknown ?? [],
    asked: by.asked ?? [],
    commits: by.commits ?? [],
    shipped: by.shipped ?? [],
    shipFailed: by.shipFailed ?? [],
    dollars: costed.reduce((sum, { turn }) => sum + (turn.dollars ?? 0), 0),
    priced: [...new Set(costed.map(({ lane }) => lane.provider))],
    uncosted: settled.filter(({ lane, turn }) => lane.priced === true && turn.dollars === null)
      .length,
    unpriced: [
      ...new Set(
        recording.lanes
          .values()
          .filter(
            ({ priced, turns }) =>
              priced === false && turns.some(({ start, last }) => start <= to && last >= from),
          )
          .map(({ provider }) => provider)
          .filter((provider) => provider !== null),
      ),
    ],
    torn: tornIn(recording, from, to),
    endless: turns.some(
      ({ turn: { outcome, start, last } }) =>
        (outcome === "unrecorded" || outcome === "lost") && start <= to && last >= from,
    ),
  };
}

/** Why a worker needs a person, worst first. */
type NeedKind = "shipFailed" | "silent" | "exited" | "killedWithWork" | "turnFailed" | "unanswered";
const RANK: Readonly<Record<NeedKind, number>> = {
  shipFailed: 0,
  silent: 1,
  exited: 2,
  killedWithWork: 3,
  turnFailed: 4,
  unanswered: 5,
};

export interface Need {
  readonly kind: NeedKind;
  readonly moment: Moment;
  /** Whether it is from before the time the needs were asked about. */
  readonly older: boolean;
}

export interface Needs {
  /** Requests waiting now, the longest wait first. */
  readonly waiting: readonly { readonly request: PermissionRequest; readonly moment: Moment }[];
  /** What else needs a look: the time asked about before what is older, then worst first, then newest first. */
  readonly others: readonly Need[];
  /** Whether more requests may wait than the loaded log holds. */
  readonly unread: boolean;
  /** Whether a sub-agent's request has no recorded answer, so that it may still wait. */
  readonly unanswered: boolean;
}

/** The need a mark still stands for at the end of the log, or null. */
function needOf(recording: Recording, moment: Moment, lane: Lane): NeedKind | null {
  switch (moment.kind) {
    case "shipFailed": {
      const later = recording.moments.some(
        ({ kind, worker, seq }) => kind === "shipped" && worker === lane.id && seq > moment.seq,
      );
      return later ? null : "shipFailed";
    }
    case "silent":
      return "silent";
    case "exited":
      // Whoever stopped its agent knows.
      return lane.ends.at(-1)?.seq === moment.seq && !wasStopped(lane, moment.seq)
        ? "exited"
        : null;
    case "killed":
      return moment.kept !== null ? "killedWithWork" : null;
    case "failed":
    case "cut": {
      const last = lane.turns.at(-1);
      // Whoever stopped it knows, although its process had to be ended for that.
      const open = last?.id === moment.turn && !last.cancelled && lane.ends.length === 0;
      return open ? "turnFailed" : null;
    }
    case "asked": {
      // The person's next prompt, a new turn, is the sign that they have been there.
      const request = recording.requests.get(moment.seq);
      const open =
        request?.outcome === "unanswered" && request.expires === null && lane.ends.length === 0;
      return open && lane.turns.at(-1)?.endSeq === request.endSeq ? "unanswered" : null;
    }
    default:
      return null;
  }
}

/** Quiet this long before it makes the newest activity a stretch of its own. */
const REST_MS = 6 * 3_600_000;

/** When the newest night's work began; the start of what is loaded when nothing sets it apart. */
export function newestStretch({ quiet, from, to }: Recording): number {
  return quiet.findLast((gap) => gap.to - gap.from >= REST_MS && gap.to < to)?.to ?? from;
}

/**
 * What needs a person at the end of the log, never at a playhead. `at` is the
 * present time; `live` the workers that exist, without which a request left
 * behind by a crash cannot be told from one that still waits. `since` is when
 * the person left: ten nights of old failures must not hide last night's.
 */
export function needs(
  recording: Recording,
  {
    at = recording.now,
    live = null,
    since = newestStretch(recording),
  }: { at?: number; live?: LiveWorkers; since?: number } = {},
): Needs {
  const { lanes, unread, unanswered } = asOf(recording, { at }, live);
  const waiting = lanes.flatMap((lane) =>
    lane.state === "waiting" && lane.explains !== null
      ? [{ request: lane.request, moment: lane.explains }]
      : [],
  );
  const others = recording.moments.flatMap((moment): Need[] => {
    const lane = moment.worker === null ? undefined : recording.lanes.get(moment.worker);
    const kind = lane === undefined ? null : needOf(recording, moment, lane);
    // Nobody is left to answer.
    if (kind === "unanswered" && live !== null && lane !== undefined && !live.has(lane.id)) {
      return [];
    }
    return kind === null ? [] : [{ kind, moment, older: moment.at < since }];
  });
  // A turn that its worker's request held has no mark of its silence: only `live`
  // tells that the worker is gone, and the wait with it.
  for (const { state, explains } of lanes) {
    if (state !== "silent" || explains?.kind !== "silent") continue;
    const { turn, at: heard } = explains;
    if (others.some(({ moment }) => moment.kind === "silent" && moment.turn === turn)) continue;
    others.push({ kind: "silent", moment: explains, older: heard < since });
  }
  return {
    unread,
    unanswered,
    waiting: waiting.sort((a, b) => a.request.seq - b.request.seq),
    others: others.sort(
      (a, b) =>
        Number(a.older) - Number(b.older) ||
        RANK[a.kind] - RANK[b.kind] ||
        b.moment.seq - a.moment.seq,
    ),
  };
}

/**
 * The recording with what the chats know of its requests: each one's seq, and
 * when it was answered, or null while it is open; the same object when that
 * changes nothing. A request whose end the log records (`by`) is left as it is:
 * no chat knows that better, and one that missed the row would hold it open.
 * For any other the log holds no answer, only the result that can follow
 * long after it, or never does for a sub-agent's request, so the answer stays
 * the end of the wait once there is a result. The turn goes on from the
 * answer, so that is when it was last heard of. And by the clock an
 * open Claude Code request has run out when the machine slept meanwhile,
 * although its adapter's timer stood still: its denial would have come back as
 * the result of the call, so where that is known and missing, the request waits on.
 */
export function answered(
  recording: Recording,
  chats: readonly ReadonlyMap<number, number | null>[],
): Recording {
  const requests = new Map(recording.requests);
  const turns = new Map(recording.turns);
  const workers = new Set<string>();
  /** The turns that are not silent, whatever the log says: held by an open request, or answered lately. */
  const awake = new Set<string | null>();
  /** The open turns that an answer let go on. */
  const freed = new Set<string>();
  for (const [seq, at] of chats.flatMap((asks) => [...asks])) {
    const request = requests.get(seq);
    if (request === undefined || request.by !== null) continue;
    const open = request.outcome === "waiting" || request.outcome === "unanswered";
    if (at === null && (!open || request.expires === null || request.call === null)) continue;
    const until = at === null ? null : Math.max(request.at, at);
    // The answer came before what followed from it, but a sub-agent's can come long after its worker's turn.
    const bound = request.outlived ? null : request.end;
    const answeredAt = until === null ? null : Math.min(until, bound ?? Number.POSITIVE_INFINITY);
    requests.set(seq, { ...request, expires: until, answeredAt });
    workers.add(request.worker);
    if (!open) continue;
    if (until === null || recording.now - until <= SILENT_AFTER_MS) awake.add(request.turn);
    const turn = turns.get(request.turn ?? "");
    if (turn?.outcome === "open" && until !== null) {
      freed.add(turn.id);
      if (until > turn.last) turns.set(turn.id, { ...turn, last: until });
    }
  }
  if (workers.size === 0) return recording;
  const lanes = new Map(recording.lanes);
  for (const id of workers) {
    const lane = lanes.get(id);
    if (lane === undefined) continue;
    lanes.set(id, {
      ...lane,
      requests: lane.requests.map((request) => requests.get(request.seq) ?? request),
      turns: lane.turns.map((turn) => turns.get(turn.id) ?? turn),
    });
  }
  const moments = recording.moments.filter((m) => m.kind !== "silent" || !awake.has(m.turn));
  // The fold makes no silent mark of a turn that a request without an expiry holds.
  for (const id of freed) {
    const turn = turns.get(id);
    if (turn === undefined || recording.now - turn.last <= SILENT_AFTER_MS) continue;
    if (tornAfter(recording, turn.lastSeq)) continue;
    if (moments.some((m) => m.kind === "silent" && m.turn === id)) continue;
    const held = turn.requests.some((seq) => {
      const request = requests.get(seq);
      return request?.outcome === "waiting" && request.expires === null;
    });
    if (held) continue;
    const { worker, lastSeq: seq } = turn;
    const at = recording.log.timeOf(seq);
    const silent = { kind: "silent", turn: id, worker, seq, at, cause: null, by: null } as const;
    moments.splice(countTo(moments, seq), 0, silent);
  }
  return { ...recording, requests, turns, lanes, moments };
}

/**
 * The recording with names from elsewhere for the lanes whose spawn is not
 * loaded; the same object when that changes nothing. A recorded name stands.
 */
export function named(recording: Recording, names: ReadonlyMap<string, string>): Recording {
  const nameless = recording.lanes
    .values()
    .filter(({ id, name }) => name === null && names.has(id))
    .toArray();
  if (nameless.length === 0) return recording;
  const lanes = new Map(recording.lanes);
  for (const lane of nameless) lanes.set(lane.id, { ...lane, name: names.get(lane.id) ?? null });
  return { ...recording, lanes };
}

/**
 * The same recording for some of its workers: their lanes, marks, files and
 * money, from their first event to their last, and the quiet between them. What
 * could not be read may have been theirs, so it stays, before their first event
 * too where that is not their start. The log and its causes stay whole, so a
 * thread still reaches a worker that is not shown.
 */
export function narrow(recording: Recording, workers: ReadonlySet<string>): Recording {
  const quiet: Stretch[] = [];
  const lanes = new Map(recording.lanes.entries().filter(([id]) => workers.has(id)));
  let tears = recording.tears;
  let from: number | null = null;
  let last: { readonly seq: number; readonly at: number } | null = null;
  /** The time from `last` on in which they recorded nothing, up to `at` or to the end of the tears. */
  const rest = (until: { readonly seq: number; readonly at: number } | null) => {
    let before = last;
    if (before === null) return;
    const lay = (to: number, toSeq: number) => {
      if (before !== null && to - before.at > FOLD_AFTER_MS) {
        quiet.push({ from: before.at, to, fromSeq: before.seq, toSeq });
      }
    };
    for (const tear of tears) {
      if (tear.toSeq <= before.seq || (until !== null && tear.toSeq > until.seq)) continue;
      lay(tear.from, tear.fromSeq);
      before = { seq: tear.toSeq, at: tear.to };
    }
    if (until !== null) lay(until.at, until.seq);
  };
  for (const event of recording.log) {
    const subject = subjectOf(event);
    const shown =
      (subject !== null && workers.has(subject)) ||
      (event.originWorker !== undefined && workers.has(event.originWorker));
    if (!shown) continue;
    // The time the marks carry: held still over the whole log, not over these workers' part of it.
    const at = recording.log.timeOf(event.seq);
    const here = { seq: event.seq, at };
    if (from === null) {
      const begun = lanes.values().every(({ spawn }) => spawn !== null);
      const lead = begun ? undefined : tears.findLast(({ toSeq }) => toSeq <= event.seq);
      tears = tears.filter((tear) => tear === lead || tear.toSeq > event.seq);
      from = lead?.from ?? at;
      if (lead !== undefined) last = { seq: lead.toSeq, at: lead.to };
    }
    rest(here);
    last = here;
  }
  rest(null);
  const within = ({ worker }: { readonly worker: string | null }) =>
    worker !== null && workers.has(worker);
  const written = new Set<string>();
  const files: FileWrite[] = recording.files.filter(within).map((write) => {
    written.add(write.file);
    return { ...write, distinct: written.size };
  });
  let dollars = 0;
  const spend = lanes
    .values()
    .flatMap(({ turns }) => turns)
    .flatMap(({ dollars: cost, endSeq: seq, end: at }) =>
      cost === null || seq === null || at === null ? [] : [{ seq, at, cost }],
    )
    .toArray()
    .sort((a, b) => a.seq - b.seq)
    .map(({ seq, at, cost }) => {
      dollars += cost;
      return { seq, at, dollars };
    });
  const [start, end] = [from ?? recording.from, last?.at ?? recording.to];
  return {
    ...recording,
    from: start,
    to: end,
    tears,
    lanes,
    moments: recording.moments.filter(within),
    quiet,
    files,
    spend,
  };
}
