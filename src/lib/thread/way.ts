// Why an event happened, as the panel says it: the recorder's chain, with each
// entry named by the event it is and each link by how it is known. Pure.

import { momentOf, turnStart } from "#lib/recorder/as-of";
import { type Chain, chain, momentAt, type Step } from "#lib/recorder/chain";
import { fields, text } from "#lib/recorder/payload";
import { isUnacknowledged, type Moment, type Recording, tornAfter } from "#lib/recorder/recording";

export interface WayEntry {
  readonly moment: Moment;
  /** What kind of event it is, in one or two words. */
  readonly name: string;
  /** How it is known to belong to the entry after it, or, of what followed, to the event itself. */
  readonly link: Step["link"];
  /** Whether the event that `link` leads from names a cause of its own, further back: then one was recorded. */
  readonly cited: boolean;
}

/** Where what is not here lies: before all that is loaded, or in a part between that is missing. */
export type Place = "before" | "between";

export interface Way {
  /** What led to the event, the first cause first. */
  readonly before: readonly WayEntry[];
  readonly here: { readonly moment: Moment; readonly name: string };
  readonly after: readonly WayEntry[];
  /** The recorded cause of the first entry, where the loaded log does not hold it. */
  readonly missing: number | null;
  /** Whether the first entry is a message of a person, before which there is no cause to look for. */
  readonly begins: boolean;
  /**
   * Where what the way starts with began, when that is not loaded: what led to it may be there, and nobody
   * can say that it was not recorded. Null when that beginning is here.
   */
  readonly unloaded: Place | null;
}

/** Keyed by a type that the log gives: a `Map` answers nothing for "constructor". */
const NAMES: ReadonlyMap<string, string> = new Map([
  ["agent_turn_requested", "Request"],
  ["agent_turn_dispatched", "Request"],
  ["agent_turn_started", "Request"],
  ["agent_permission_request", "Permission"],
  ["agent_permission_resolved", "Decision"],
  ["agent_tool_call", "Step"],
  ["agent_tool_result", "Result"],
  ["agent_turn_settled", "Turn End"],
  ["worker_spawned", "Start"],
  ["worker_killed", "Stop"],
  ["commit_created", "Commit"],
  ["ship_settled", "Ship"],
]);

const BLOCKS: ReadonlyMap<string, string> = new Map([
  ["text", "Answer"],
  ["thinking", "Thought"],
]);

function nameOf(recording: Recording, moment: Moment): string {
  const { kind, seq } = moment;
  // The start of a turn whose first event is a word or a step.
  if (kind === "running" || kind === "chat") return "Request";
  if (kind === "interrupted") return "Stop";
  if (kind === "unsent") {
    // Codex had been given it and did not say what it did with it: nothing proves that it was not sent.
    const error = recording.prompts.get(moment.prompt)?.error ?? null;
    return isUnacknowledged(error) ? "Not Confirmed" : "Not Sent";
  }
  const event = recording.log.find(seq);
  if (event === undefined) return "Event";
  if (event.type === "agent_block")
    return BLOCKS.get(text(fields(event.payload).kind) ?? "") ?? "Step";
  return NAMES.get(event.type) ?? "Event";
}

/**
 * The chain through `moment`. Words of the agent are no mark of the recorder's,
 * which joins them to nothing: they stand in their turn, and led there is what
 * led to it.
 */
function chainOf(recording: Recording, moment: Moment): Chain {
  const own = chain(recording, moment);
  if (moment.kind !== "other" || own.before.length > 0 || own.missing !== null) return own;
  const id = text(fields(recording.log.find(moment.seq)?.payload).turnId);
  const turn = id === null ? undefined : recording.turns.get(id);
  if (turn === undefined) return own;
  const start = turnStart(turn);
  const { before, missing } = chain(recording, start);
  return { ...own, before: [...before, { moment: start, link: "sameTurn" }], missing };
}

/** Where the event at `seq`, which is not loaded, lies; null when nothing is missing there. */
export function placeOf({ log, tears }: Recording, seq: number): Place | null {
  const [first] = log;
  if (first === undefined || seq < first.seq) return "before";
  return tears.some(({ fromSeq, toSeq }) => fromSeq < seq && seq < toSeq) ? "between" : null;
}

/** Moments of which only their own event says what caused them: no other one that is not here could. */
const TELLS_ITSELF: ReadonlySet<Moment["kind"]> = new Set([
  "sent",
  "chat",
  "spawned",
  "killed",
  "message",
  "input",
  "file",
  "state",
  "shipStarted",
]);

/** Where the beginning of what `first` belongs to lies, its turn, its call or its ship; null when nothing of it is missing. */
function beginningOf(
  { log, lanes, turns, earlier, tears }: Recording,
  first: Moment,
): Place | null {
  if (TELLS_ITSELF.has(first.kind)) return null;
  const turn = first.kind === "running" ? turns.get(first.turn) : undefined;
  if (turn !== undefined && log.find(turn.seq)?.type === "agent_turn_dispatched") return null;
  const lane = lanes.get(first.worker ?? "");
  const previous = turn && lane?.turns[lane.turns.findIndex(({ id }) => id === turn.id) - 1];
  const after = previous?.lastSeq ?? lane?.spawn ?? null;
  if (tears.some(({ toSeq }) => toSeq > (after ?? -1) && toSeq <= first.seq)) return "between";
  return earlier && after === null ? "before" : null;
}

/**
 * What other threads did because of the event `seq`, and `own`, a thread's own read, does not bring: only
 * the log of all threads has it.
 */
function elsewhere(own: Recording, shared: Recording | null, seq: number): readonly Step[] {
  if (shared === null || shared === own) return [];
  return (shared.effects.get(seq) ?? []).flatMap((effect) => {
    const moment = own.log.find(effect) === undefined ? momentOf(shared, effect) : null;
    return moment === null ? [] : [{ moment, link: "recordedCause" } as const];
  });
}

/** Whether something that `shared`, the log of all threads, does not hold came after the event `seq`. */
export function lacksAfter(shared: Recording | null, seq: number): boolean {
  const [first] = shared?.log ?? [];
  if (shared === null || first === undefined) return true;
  return (shared.earlier && first.seq > seq + 1) || tornAfter(shared, seq);
}

/**
 * The way to the event at `seq` and on from it; null when that event is not loaded. `shared` is the log of
 * all threads, where `recording` is what a thread read of itself.
 */
export function wayOf(
  recording: Recording,
  seq: number,
  shared: Recording | null = null,
): Way | null {
  const moment = momentAt(recording, seq);
  if (moment === null) return null;
  const { before, after, missing } = chainOf(recording, moment);
  const others = elsewhere(recording, shared, seq);
  const entry = ({ moment: of, link }: Step, by: Moment): WayEntry => ({
    moment: of,
    name: nameOf(recording.log.find(of.seq) === undefined ? (shared ?? recording) : recording, of),
    link,
    cited: by.cause !== null,
  });
  const steps: Step[] = [];
  for (const [index, step] of before.entries()) {
    const next = before[index + 1]?.moment ?? moment;
    const last = steps.at(-1)?.moment;
    // A turn's start says again what its message says, which stands before it.
    if (step.moment.kind === "running" && last?.kind === "sent") {
      const link = next.cause === last.seq ? "recordedCause" : "sameTurn";
      steps.splice(-1, 1, { moment: last, link });
      continue;
    }
    steps.push(step);
  }
  // And so it does after its message: what followed is what the turn did.
  const followed = after.flatMap((step) =>
    moment.kind === "sent" && step.moment.kind === "running"
      ? chain(recording, step.moment).after
      : [step],
  );
  const first = steps[0]?.moment ?? moment;
  return {
    before: steps.map((step, index) => entry(step, steps[index + 1]?.moment ?? moment)),
    here: { moment, name: nameOf(recording, moment) },
    after: [...followed, ...others]
      .sort((a, b) => a.moment.seq - b.moment.seq)
      .map((step) => entry(step, step.moment)),
    missing,
    begins: first.kind === "sent" || first.kind === "chat",
    unloaded: missing === null ? beginningOf(recording, first) : null,
  };
}
