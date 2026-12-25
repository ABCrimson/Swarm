// What an interval of a recording came to, and what needs a person now.

import { asOf, type LiveWorkers } from "#lib/recorder/as-of";
import {
  type FileWrite,
  FOLD_AFTER_MS,
  type Lane,
  type Moment,
  type PermissionRequest,
  type Recording,
  type Stretch,
  subjectOf,
} from "#lib/recorder/recording";

/** The marks of an interval by what they say, each list in log order, so a count can be walked. */
export interface Digest {
  readonly from: number;
  readonly to: number;
  readonly finished: readonly Moment[];
  /** Failed, interrupted, cut off, or silent mid-turn. */
  readonly unfinished: readonly Moment[];
  /** Requests that waited on a person, answered or not; a reported denial is none. */
  readonly asked: readonly Moment[];
  readonly commits: readonly Moment[];
  readonly shipped: readonly Moment[];
  readonly shipFailed: readonly Moment[];
  /** What the settled turns of the interval cost, where their provider reports a price. */
  readonly dollars: number;
  /** Providers that worked in the interval and report no price. */
  readonly unpriced: readonly string[];
}

export function digest(
  recording: Recording,
  from: number,
  to: number = Number.POSITIVE_INFINITY,
): Digest {
  const by = Object.groupBy(
    recording.moments.filter(({ at }) => at >= from && at <= to),
    ({ kind }) => {
      switch (kind) {
        case "failed":
        case "interrupted":
        case "cut":
        case "silent":
          return "unfinished";
        case "commit":
          return "commits";
        case "finished":
        case "asked":
        case "shipped":
        case "shipFailed":
          return kind;
        default:
          return "rest";
      }
    },
  );
  const settled = recording.lanes
    .values()
    .flatMap((lane) => lane.turns)
    .filter(({ end }) => end !== null && end >= from && end <= to);
  return {
    from,
    to: Math.min(to, recording.now),
    finished: by.finished ?? [],
    unfinished: by.unfinished ?? [],
    asked: by.asked ?? [],
    commits: by.commits ?? [],
    shipped: by.shipped ?? [],
    shipFailed: by.shipFailed ?? [],
    dollars: settled.reduce((sum, { dollars }) => sum + (dollars ?? 0), 0),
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
  };
}

/** Why a worker needs a person, worst first. */
type NeedKind = "shipFailed" | "silent" | "exited" | "killedWithWork" | "turnFailed";
const RANK: Readonly<Record<NeedKind, number>> = {
  shipFailed: 0,
  silent: 1,
  exited: 2,
  killedWithWork: 3,
  turnFailed: 4,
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
      return lane.ends.at(-1)?.seq === moment.seq ? "exited" : null;
    case "killed":
      return moment.kept ? "killedWithWork" : null;
    case "failed":
      return lane.ends.length === 0 && lane.turns.at(-1)?.id === moment.turn ? "turnFailed" : null;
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
  const waiting = asOf(recording, { at }, live).lanes.flatMap((lane) =>
    lane.state === "waiting" && lane.explains !== null
      ? [{ request: lane.request, moment: lane.explains }]
      : [],
  );
  const others = recording.moments.flatMap((moment): Need[] => {
    const lane = moment.worker === null ? undefined : recording.lanes.get(moment.worker);
    const kind = lane === undefined ? null : needOf(recording, moment, lane);
    return kind === null ? [] : [{ kind, moment, older: moment.at < since }];
  });
  return {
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
 * money, from their first event to their last, and the quiet between them. The
 * log and its causes stay whole, so a thread still reaches a worker that is not
 * shown.
 */
export function narrow(recording: Recording, workers: ReadonlySet<string>): Recording {
  const quiet: Stretch[] = [];
  let from: number | null = null;
  let last: { readonly seq: number; readonly at: number } | null = null;
  for (const event of recording.log) {
    const subject = subjectOf(event);
    const shown =
      (subject !== null && workers.has(subject)) ||
      (event.originWorker !== undefined && workers.has(event.originWorker));
    if (!shown) continue;
    // The time the marks carry: held still over the whole log, not over these workers' part of it.
    const at = recording.log.timeOf(event.seq);
    const before = last;
    last = { seq: event.seq, at };
    from ??= at;
    if (before === null || at - before.at <= FOLD_AFTER_MS) continue;
    // History that is not loaded may hold anything: no quiet is claimed across it.
    if (recording.tears.some(({ toSeq }) => toSeq > before.seq && toSeq <= event.seq)) continue;
    quiet.push({ from: before.at, to: at, fromSeq: before.seq, toSeq: event.seq });
  }
  const within = ({ worker }: { readonly worker: string | null }) =>
    worker !== null && workers.has(worker);
  const written = new Set<string>();
  const files: FileWrite[] = recording.files.filter(within).map((write) => {
    written.add(write.file);
    return { ...write, distinct: written.size };
  });
  let dollars = 0;
  const lanes = new Map(recording.lanes.entries().filter(([id]) => workers.has(id)));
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
    tears: recording.tears.filter((tear) => tear.from >= start && tear.to <= end),
    lanes,
    moments: recording.moments.filter(within),
    quiet,
    files,
    spend,
  };
}
