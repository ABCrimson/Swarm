// The swarm as it stood at one instant of a recording. Pure: it reads only
// what had been recorded by then, except where the log tells a thing late (a
// turn's true start, how far a chat turn reached), and says which worker is
// gone only as far as the caller knows.

import {
  countTo,
  isWaiting,
  type Lane,
  type LaneEnd,
  type Moment,
  type PermissionRequest,
  type Recording,
  SILENT_AFTER_MS,
  search,
  type ToolCall,
  type Turn,
} from "#lib/recorder/recording";

/** A time, or the state right after one event: several events can share a time. */
export type Point = { readonly at: number } | { readonly seq: number };

/** The ids of the workers that exist now; null when the caller does not know. */
export type LiveWorkers = ReadonlySet<string> | null;

/** What a worker was doing, one state each. `since` is when that began. */
type LaneState =
  | { readonly state: "notStarted" }
  /** Before its first loaded event, with its spawn not loaded: it may have been running. */
  | { readonly state: "unknown" }
  | {
      readonly state: "working";
      readonly since: number;
      readonly turn: Turn;
      /** The newest unfinished tool call. */
      readonly call: ToolCall | null;
    }
  | {
      readonly state: "waiting";
      readonly since: number;
      readonly turn: Turn | null;
      readonly request: PermissionRequest;
    }
  /** Mid-turn and unheard past {@link SILENT_AFTER_MS}. */
  | {
      readonly state: "silent";
      readonly since: number;
      readonly turn: Turn;
      readonly call: ToolCall | null;
    }
  | { readonly state: "idle"; readonly since: number; readonly turn: Turn | null }
  /** Between turns and unheard past {@link SILENT_AFTER_MS}. */
  | { readonly state: "lastHeard"; readonly since: number; readonly turn: Turn | null }
  /** A plain terminal: only its start and its end are in the log. */
  | { readonly state: "terminal"; readonly since: number }
  | { readonly state: "ended"; readonly since: number; readonly end: LaneEnd };

export type LaneAt = LaneState & {
  readonly lane: Lane;
  /** What it had cost by then. Zero is not a price where {@link Lane.priced} is not true. */
  readonly dollars: number;
  readonly tokens: number;
  /** The moment that explains the state; null when the log holds none. */
  readonly explains: Moment | null;
};

export interface SwarmAt {
  readonly at: number;
  /** The newest event recorded by then; -1 before the first. */
  readonly seq: number;
  /** One per lane of the recording, in its order. */
  readonly lanes: readonly LaneAt[];
  readonly waiting: number;
  readonly working: number;
  /** Over every worker whose provider reports a price. */
  readonly dollars: number;
  /** How many different files had been written. */
  readonly files: number;
}

/** The mark with exactly this seq in the recording. */
export function momentOf(recording: Recording, seq: number): Moment | null {
  const { moments } = recording;
  // A silent turn's mark shares the seq of the last event it stands for, and follows it.
  const first = search(moments.length, (i) => (moments[i]?.seq ?? seq) < seq);
  const moment = moments[first];
  return moment?.seq === seq ? moment : null;
}

/**
 * The start of a turn as a mark of its own. The log has none for a CLI turn, so
 * it stands at the inferred start and carries the seq of the first event.
 */
export function turnStart(turn: Turn): Moment {
  const { id, worker, seq, start: at } = turn;
  return { kind: "running", turn: id, worker, seq, at, cause: null, by: null };
}

function laneState(
  recording: Recording,
  lane: Lane,
  seq: number,
  at: number,
  live: LiveWorkers,
): LaneState & { readonly explains: Moment | null } {
  const spawned = lane.spawn === null ? null : momentOf(recording, lane.spawn);
  const turn = lane.turns[search(lane.turns.length, (i) => (lane.turns[i]?.start ?? at) <= at) - 1];
  if (at < lane.first && turn === undefined) {
    return { state: lane.spawn === null ? "unknown" : "notStarted", explains: spawned };
  }
  const end = lane.ends[countTo(lane.ends, seq) - 1];
  if (end !== undefined) {
    return { state: "ended", since: end.at, end, explains: momentOf(recording, end.seq) };
  }

  const heardSeq = lane.heard[search(lane.heard.length, (i) => (lane.heard[i] ?? seq) <= seq) - 1];
  const heard = heardSeq === undefined ? lane.first : recording.log.timeOf(heardSeq);
  const quiet = at - heard > SILENT_AFTER_MS;

  // Nobody can answer a worker that no longer exists, but when it went is not
  // recorded: its request counts as waiting until the worker counts as silent.
  const gone = live !== null && !live.has(lane.id);
  const request = gone && quiet ? undefined : lane.requests.find((r) => isWaiting(r, seq, at));
  if (request !== undefined) {
    const held = request.turn === null ? null : (recording.turns.get(request.turn) ?? null);
    const explains = momentOf(recording, request.seq);
    return { state: "waiting", since: request.at, turn: held, request, explains };
  }

  if (turn?.outcome === "unrecorded") {
    if (at <= turn.last) {
      const explains = momentOf(recording, turn.seq);
      return { state: "working", since: turn.start, turn, call: null, explains };
    }
  } else if (turn !== undefined && (turn.endSeq === null || turn.endSeq > seq)) {
    const call =
      turn.calls.findLast((c) => c.seq <= seq && (c.endSeq === null || c.endSeq > seq)) ?? null;
    if (!quiet) {
      return { state: "working", since: turn.start, turn, call, explains: turnStart(turn) };
    }
    const { id, worker } = turn;
    const explains: Moment = {
      kind: "silent",
      turn: id,
      worker,
      seq: heardSeq ?? turn.seq,
      at: heard,
      cause: null,
      by: null,
    };
    return { state: "silent", since: heard, turn, call, explains };
  }

  if (lane.kind === "terminal") {
    return { state: "terminal", since: lane.first, explains: spawned };
  }
  const explains =
    turn === undefined ? spawned : (momentOf(recording, turn.endSeq ?? turn.lastSeq) ?? spawned);
  const settled = turn ?? null;
  return quiet || lane.kind === "chat"
    ? { state: "lastHeard", since: heard, turn: settled, explains }
    : { state: "idle", since: turn?.end ?? lane.first, turn: settled, explains };
}

/**
 * The swarm at `point`. A time past the last event is allowed: with nothing
 * recorded since, waits grow and workers fall silent.
 */
export function asOf(recording: Recording, point: Point, live: LiveWorkers = null): SwarmAt {
  const { log, spend, files } = recording;
  const seq = "seq" in point ? point.seq : log.seqAt(point.at);
  const at = "seq" in point ? log.timeOf(point.seq) : point.at;
  let waiting = 0;
  let working = 0;
  const lanes = recording.lanes
    .values()
    .map((lane): LaneAt => {
      const state = laneState(recording, lane, seq, at, live);
      if (state.state === "waiting") waiting += 1;
      else if (state.state === "working") working += 1;
      const money = lane.money[countTo(lane.money, seq) - 1];
      return { ...state, lane, dollars: money?.dollars ?? 0, tokens: money?.tokens ?? 0 };
    })
    .toArray();
  return {
    at,
    seq,
    lanes,
    waiting,
    working,
    dollars: spend[countTo(spend, seq) - 1]?.dollars ?? 0,
    files: files[countTo(files, seq) - 1]?.distinct ?? 0,
  };
}
