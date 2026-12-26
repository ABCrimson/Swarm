// The swarm as it stood at one instant of a recording. Pure: it reads only
// what had been recorded by then, except where the log tells a thing late (a
// turn's true start, how far a chat turn reached), and says which worker is
// gone only as far as the caller knows.

import { askedAgain, askedOf, callStates, type QuestionState } from "#lib/recorder/evidence";
import {
  CLAUDE_ASK_EXPIRES_MS,
  countTo,
  isWaiting,
  type Lane,
  type LaneEnd,
  type Moment,
  type PermissionRequest,
  partlyLoaded,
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
  /** Nothing loaded says what it was doing, or whether it was there: its start is not loaded either. */
  | { readonly state: "unknown" }
  /** Not heard of since a part of the log that could not be read. */
  | { readonly state: "unheard"; readonly since: number; readonly turn: Turn | null }
  | {
      readonly state: "working";
      readonly since: number;
      readonly turn: Turn;
      /** The newest tool call that has begun, as far as is known, and has no result. */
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
  /** Its agent session is over, and its shell is not known to be. */
  | { readonly state: "agentGone"; readonly since: number; readonly turn: Turn | null }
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
  /** Whether what it had cost before is not all loaded, so that the two are the least it can be. */
  readonly atLeast: boolean;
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
  /** Whether what is not loaded leaves open how some worker stood: the two counts are then of what is loaded. */
  readonly unread: boolean;
  /** Whether a sub-agent asked something, before a turn of its worker ended, whose answer nothing records. */
  readonly unanswered: boolean;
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
 * The start of a turn as a mark of its own, caused by the message it answers.
 * It carries the seq of the turn's first event, and stands where the turn
 * began: at that event where it is the recorded start, else at the inferred one.
 */
export function turnStart(turn: Turn): Moment {
  const { id, worker, seq, start: at, prompt: cause } = turn;
  return { kind: "running", turn: id, worker, seq, at, cause, by: null };
}

/** What is known of the question `request` in the fold up to a moment. A chat says when it answered, and not what: then it is over. */
function askedAt(request: PermissionRequest): QuestionState | null {
  const { by, answeredAt } = request;
  const asked = askedOf(request, null);
  const isOver = by === null && answeredAt !== null && (asked === "open" || asked === "untold");
  return isOver ? null : asked;
}

/** The newest call of `turn` that was known at `seq` to have begun and had no result. */
function callAt(
  recording: Recording,
  { provider }: Lane,
  turn: Turn,
  seq: number,
): ToolCall | null {
  const { requests } = recording;
  const held = new Map<number, QuestionState | null>();
  for (const one of turn.requests) {
    const request = requests.get(one);
    if (request == null || request.callSeq === null || request.seq > seq) continue;
    const { callSeq: call, tool } = request;
    held.set(call, askedAgain(held.get(call), askedAt(request), tool));
  }
  const open = turn.calls.filter((c) => c.seq <= seq && (c.endSeq === null || c.endSeq > seq));
  const states = callStates(
    open.map((call) => ({
      call: { ...call, end: null },
      result: () => null,
      asked: held.get(call.seq) ?? null,
    })),
    provider,
    partlyLoaded(recording, turn),
  );
  return open[states.lastIndexOf("began")] ?? null;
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
  // An answer that only a chat knows is no event, but the turn goes on from it (`answered`).
  const awake = lane.requests.reduce(
    (last, { turn: asker, answeredAt }) =>
      asker !== null && asker === turn?.id && answeredAt !== null && answeredAt <= at
        ? Math.max(last, answeredAt)
        : last,
    heard,
  );
  const quiet = at - awake > SILENT_AFTER_MS;
  const torn = recording.tears.some(
    (tear) =>
      tear.fromSeq >= (heardSeq ?? -1) &&
      (tear.toSeq <= seq || (tear.fromSeq <= seq && tear.from < at)),
  );

  // Nobody can answer a worker that no longer exists, but when it went is not
  // recorded: its request counts as waiting until the worker counts as silent.
  const gone = live !== null && !live.has(lane.id);
  const request =
    gone && (quiet || torn) ? undefined : lane.requests.find((r) => isWaiting(r, seq, at));
  if (request !== undefined) {
    const held = request.turn === null ? null : (recording.turns.get(request.turn) ?? null);
    const explains = momentOf(recording, request.seq);
    return { state: "waiting", since: request.at, turn: held, request, explains };
  }

  // A turn heard of again later ran on through it.
  if (torn && !(turn !== undefined && turn.lastSeq > seq)) {
    const explains = turn === undefined ? spawned : turnStart(turn);
    return { state: "unheard", since: heard, turn: turn ?? null, explains };
  }
  if (turn?.outcome === "unrecorded") {
    if (at <= turn.last) {
      const explains = momentOf(recording, turn.seq);
      return { state: "working", since: turn.start, turn, call: null, explains };
    }
  } else if (turn !== undefined && (turn.endSeq === null || turn.endSeq > seq)) {
    const call = torn ? null : callAt(recording, lane, turn, seq);
    if (!quiet || torn) {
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
    return { state: "silent", since: awake, turn, call, explains };
  }

  if (lane.kind === "terminal") {
    return { state: "terminal", since: lane.first, explains: spawned };
  }
  const explains =
    turn === undefined ? spawned : (momentOf(recording, turn.endSeq ?? turn.lastSeq) ?? spawned);
  const settled = turn ?? null;
  if (heardSeq !== undefined && lane.agentExits.includes(heardSeq)) {
    return { state: "agentGone", since: heard, turn: settled, explains };
  }
  // No start of it is loaded and no turn: it can have been in one all along.
  const vague =
    (recording.earlier || recording.tears.length > 0) &&
    turn === undefined &&
    lane.spawn === null &&
    lane.provider === null;
  if (vague && heardSeq === undefined) return { state: "unknown", explains };
  return quiet || vague || lane.kind === "chat"
    ? { state: "lastHeard", since: heard, turn: settled, explains }
    : { state: "idle", since: turn?.end ?? lane.first, turn: settled, explains };
}

/**
 * Whether a request that a gap may hold can still wait, although its worker was
 * heard of since: what a worker goes on doing answers neither its sub-agents'
 * requests nor those of parallel calls. The end of its agent closes them all.
 * Claude Code's end with their turn too, or when its adapter denies them.
 */
function mayAskInGap(
  { tears }: Recording,
  lane: Lane,
  { state }: LaneState,
  seq: number,
  at: number,
): boolean {
  const claude = lane.provider === "claude_code";
  if (claude && state !== "working") return false;
  const closed = lane.agentExits.findLast((exit) => exit <= seq) ?? lane.spawn ?? -1;
  return tears.some(
    ({ toSeq, to }) =>
      toSeq > closed && toSeq <= seq && (!claude || at - to < CLAUDE_ASK_EXPIRES_MS),
  );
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
  const { earlier, tears } = recording;
  const torn = tears.some(({ toSeq, from }) => toSeq <= seq || (toSeq > seq && from < at));
  // A worker nothing loaded names at all has no lane to say so.
  let unread =
    (earlier || torn) && (live === null || live.values().some((id) => !recording.lanes.has(id)));
  let unanswered = false;
  const lanes = recording.lanes
    .values()
    .map((lane): LaneAt => {
      const state = laneState(recording, lane, seq, at, live);
      if (state.state === "waiting") waiting += 1;
      if (state.state === "working") working += 1;
      // One that is gone by the end of the log leaves nothing to know there.
      const gone = live !== null && !live.has(lane.id) && at >= recording.to;
      // The exit is only its shell's where the start of an agent may not be loaded.
      const shellOnly = state.state === "ended" && state.end.how === "exited";
      if (shellOnly && !gone) {
        unread ||=
          (lane.kind === "unknown" && (earlier || torn)) ||
          mayAskInGap(recording, lane, state, seq, at);
      }
      if (state.state !== "waiting" && state.state !== "ended" && !gone) {
        unread ||=
          state.state === "unknown" ||
          state.state === "unheard" ||
          (earlier && lane.spawn === null) ||
          mayAskInGap(recording, lane, state, seq, at);
      }
      unanswered ||=
        !gone &&
        lane.requests.some(
          ({ outcome, endSeq, expires }) =>
            outcome === "unanswered" &&
            endSeq !== null &&
            endSeq <= seq &&
            (expires === null || at < expires),
        );
      const money = lane.money[countTo(lane.money, seq) - 1];
      const atLeast =
        (recording.earlier && lane.spawn === null) ||
        recording.tears.some(({ toSeq }) => toSeq > (lane.spawn ?? -1) && toSeq <= seq);
      return { ...state, lane, dollars: money?.dollars ?? 0, tokens: money?.tokens ?? 0, atLeast };
    })
    .toArray();
  return {
    at,
    seq,
    lanes,
    waiting,
    working,
    unread,
    unanswered,
    dollars: spend[countTo(spend, seq) - 1]?.dollars ?? 0,
    files: files[countTo(files, seq) - 1]?.distinct ?? 0,
  };
}
