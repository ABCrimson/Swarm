// Why a moment happened: the way back from it to its root, and what followed.
// A link is either recorded (the log's own `causeSeq`) or joined on an id that
// both events carry, and always says which: the adapters record no cause.

import type { DomainEvent } from "#lib/event-bus";
import { momentOf, turnStart } from "#lib/recorder/as-of";
import { fields, text } from "#lib/recorder/payload";
import { type Moment, type Recording, subjectOf } from "#lib/recorder/recording";

/** How one moment is known to belong to the next. */
type Link = "recordedCause" | "sameCall" | "sameTurn" | "sameShip" | "sameWorker";

export interface Step {
  readonly moment: Moment;
  readonly link: Link;
}

export interface Thread {
  /** What led to the moment, root first; each step's link leads to the next one. */
  readonly before: readonly Step[];
  readonly moment: Moment;
  /** What followed from it, in log order; each link leads back to the moment. */
  readonly after: readonly Step[];
  /**
   * The recorded cause that the loaded log does not hold, so `before` stops short
   * of the root. `useCauses` reads it, and what caused that, from the log.
   */
  readonly missing: number | null;
}

/** Any event as a moment: its mark, or a plain one for an event the strip does not mark. */
function momentFrom(recording: Recording, event: DomainEvent): Moment {
  const marked = momentOf(recording, event.seq);
  if (marked !== null) return marked;
  const { toolUseId, turnId, shipId } = fields(event.payload);
  const base = {
    seq: event.seq,
    at: recording.log.timeOf(event.seq),
    worker: subjectOf(event),
    cause: event.causeSeq ?? null,
    by: event.originWorker ?? null,
  };
  const call = text(toolUseId);
  const turn = text(turnId);
  const ship = text(shipId);
  if (call !== null && turn !== null) {
    return { ...base, kind: event.type === "agent_tool_result" ? "result" : "called", call, turn };
  }
  return ship === null
    ? { ...base, kind: "other", type: event.type }
    : { ...base, kind: "shipStarted", ship };
}

/** The moment recorded at `seq`, marked on the strip or not; null when that event is not loaded. */
export function momentAt(recording: Recording, seq: number): Moment | null {
  const event = recording.log.find(seq);
  return event === undefined ? null : momentFrom(recording, event);
}

/** The step before `moment` that no `causeSeq` gives, joined on what both carry. */
function joined(recording: Recording, moment: Moment): Step | null {
  const step = (seq: number | null | undefined, link: Link): Step | null => {
    const found = seq == null ? null : momentAt(recording, seq);
    return found === null ? null : { moment: found, link };
  };
  const began = (id: string | null): Step | null => {
    const turn = id === null ? undefined : recording.turns.get(id);
    return turn === undefined ? null : { moment: turnStart(turn), link: "sameTurn" };
  };
  const lane = moment.worker === null ? undefined : recording.lanes.get(moment.worker);
  switch (moment.kind) {
    case "cut": {
      const killed = lane?.ends
        .map(({ seq }) => momentOf(recording, seq))
        .find((end) => end?.kind === "killed" && end.turn === moment.turn);
      return killed ? { moment: killed, link: "sameWorker" } : began(moment.turn);
    }
    case "asked": {
      const request = recording.requests.get(moment.seq);
      const turn = moment.turn === null ? undefined : recording.turns.get(moment.turn);
      const call = turn?.calls.find(({ id }) => id === request?.call);
      return step(call?.seq, "sameCall") ?? began(moment.turn);
    }
    case "result": {
      const calls = recording.turns.get(moment.turn)?.calls;
      return step(calls?.find(({ id }) => id === moment.call)?.seq, "sameCall");
    }
    case "finished":
    case "failed":
    case "interrupted":
    case "silent":
    case "refused":
    case "model":
    case "subagents":
    case "called":
      return began(moment.turn);
    case "shipped":
    case "shipFailed": {
      const ship = recording.ships.get(moment.ship);
      return step(ship?.commit, "sameShip") ?? step(ship?.seq, "sameShip");
    }
    case "commit":
      return moment.ship === null ? null : step(recording.ships.get(moment.ship)?.seq, "sameShip");
    case "exited": {
      const typed = recording.moments.findLast(
        ({ kind, worker, seq }) => kind === "input" && worker === moment.worker && seq < moment.seq,
      );
      return typed ? { moment: typed, link: "sameWorker" } : step(lane?.spawn, "sameWorker");
    }
    default:
      return null;
  }
}

/** What followed that no `causeSeq` names. */
function joinedAfter(recording: Recording, moment: Moment): Step[] {
  const steps: Step[] = [];
  const add = (seq: number | null | undefined, link: Link) => {
    const found = seq == null ? null : momentAt(recording, seq);
    if (found !== null) steps.push({ moment: found, link });
  };
  switch (moment.kind) {
    case "running": {
      const turn = recording.turns.get(moment.turn);
      for (const seq of turn?.requests ?? []) add(seq, "sameTurn");
      add(turn?.endSeq, "sameTurn");
      break;
    }
    case "asked": {
      const request = recording.requests.get(moment.seq);
      add(request?.endSeq, request?.outcome === "abandoned" ? "sameTurn" : "sameCall");
      if (moment.turn !== null) add(recording.turns.get(moment.turn)?.endSeq, "sameTurn");
      break;
    }
    case "called": {
      const calls = recording.turns.get(moment.turn)?.calls;
      add(calls?.find(({ id }) => id === moment.call)?.endSeq, "sameCall");
      break;
    }
    case "subagents": {
      const calls = recording.turns.get(moment.turn)?.calls ?? [];
      for (const call of calls) if (moment.calls.includes(call.id)) add(call.endSeq, "sameCall");
      break;
    }
    case "commit":
      if (moment.ship !== null) add(recording.ships.get(moment.ship)?.endSeq, "sameShip");
      break;
    case "killed":
      if (moment.turn !== null) add(recording.turns.get(moment.turn)?.endSeq, "sameWorker");
      break;
    default:
      break;
  }
  return steps;
}

/** The causal thread through `moment`, over the loaded log. */
export function thread(recording: Recording, moment: Moment): Thread {
  const key = ({ kind, seq }: Moment) => `${kind}:${seq}`;
  const seen = new Set([key(moment)]);
  const before: Step[] = [];
  let missing: number | null = null;
  for (let at = moment; ; ) {
    // An event can only cite an earlier one; a row that does not is not followed.
    const cited = at.cause !== null && at.cause < at.seq ? at.cause : null;
    const cause = cited === null ? null : momentAt(recording, cited);
    if (cited !== null && cause === null) {
      missing = cited;
      break;
    }
    const step: Step | null =
      cause === null ? joined(recording, at) : { moment: cause, link: "recordedCause" };
    if (step === null || seen.has(key(step.moment))) break;
    seen.add(key(step.moment));
    before.unshift(step);
    at = step.moment;
  }
  const after: Step[] = [];
  const follow = (step: Step) => {
    if (seen.has(key(step.moment))) return;
    seen.add(key(step.moment));
    after.push(step);
  };
  for (const seq of recording.effects.get(moment.seq) ?? []) {
    // An effect the strip does not mark is the bookkeeping of one that it does.
    const effect = momentOf(recording, seq);
    if (effect !== null) follow({ moment: effect, link: "recordedCause" });
  }
  for (const step of joinedAfter(recording, moment)) follow(step);
  return { before, moment, after: after.sort((a, b) => a.moment.seq - b.moment.seq), missing };
}
