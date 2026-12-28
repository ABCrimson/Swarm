// What is known of a tool call: one reader for the log, for the live chat of
// this window and for the Recorder. A provider lists calls before it begins
// them, and which it runs side by side is its own affair, so a call is said to
// run only where that follows from what was recorded. Pure.

import { mayBeResultOf, type PermissionDecision } from "#lib/agent-events";
import {
  askedCall,
  fields,
  isRetry,
  namedCall,
  patchesMeant,
  sameInput,
  text,
} from "#lib/recorder/payload";
import {
  CODEX_ASKS,
  isDenied,
  isHeldBack,
  isNeverBegun,
  isStoppedRunning,
  leavesOpen,
  type PermissionRequest,
  partlyLoaded,
  type Recording,
  requestOutcome,
  type ToolCall,
  type Turn,
} from "#lib/recorder/recording";
import { type AgentTranscriptItem, askSeq, type PermissionItem } from "#store/agent-sessions";

/**
 * What is known of the questions that a call was held up by. `denied`: nobody allowed it.
 * `untold`: it is over, and nothing says how it was answered. `begun`: it had begun when it was asked
 * about again, and nobody is known to have allowed what was asked then. `retried`: Codex asked to run it
 * outside its sandbox, in which it had failed, and whatever was answered it had begun. `maybeAsked` and
 * `maybeRetried`: Codex asked about it, or asked that of it, or did so of another patch with its id.
 */
export type QuestionState =
  "open" | "allowed" | "denied" | "untold" | "begun" | "retried" | "maybeAsked" | "maybeRetried";

/** A call of a turn, with all that tells what became of it. */
export interface JudgedCall {
  readonly call: ToolCall;
  /** What came back, read only when it is asked for. */
  readonly result: () => unknown;
  /** Null where no question about it is known. */
  readonly asked: QuestionState | null;
}

/** One that can be shown. */
export interface KnownCall extends JudgedCall {
  /** Whether only the beginning of what came back is here, as a page of `worker_events` brings a long one. */
  readonly cut: () => boolean;
}

/**
 * What became of a call. `ran` has a result, `stopped` has one that says that it was stopped while it
 * ran, and `began` has none. `requested`: nobody knows whether it began, with a result or without one.
 * `held`: its question is open, and stands for it.
 */
export type CallState = "ran" | "stopped" | "notRun" | "began" | "requested" | "held";

/** The ends of a request that do not say what was answered. There the word of the window that answered stands. */
const UNSAID: ReadonlySet<PermissionRequest["outcome"]> = new Set([
  "waiting",
  "abandoned",
  "unanswered",
  "unclear",
]);

/** What `answer`, sent from this window, says of `request` where the log does not say how it ended; null where it adds nothing. */
export const answerFor = (
  { outcome, by }: PermissionRequest,
  answer: PermissionDecision | null,
): PermissionDecision | null => (by === null && UNSAID.has(outcome) ? answer : null);

/** What the log, and else the `answer` of this window, says of the question `request`; null where only the result of its call does. */
export function askedOf(
  request: PermissionRequest,
  answer: PermissionDecision | null,
): QuestionState | null {
  const { outcome } = request;
  const sent = answerFor(request, answer);
  if (isDenied(request) || sent === "deny") return "denied";
  if (outcome === "allowed" || sent === "allow") return "allowed";
  if (outcome === "waiting") return "open";
  return outcome === "unclear" ? null : "untold";
}

/** Whether a question that says `state` of a call may be about another one with its id. */
const isGuess = (state: QuestionState | null | undefined): boolean =>
  state === "maybeAsked" || state === "maybeRetried";

/** What is known of a call that no such question takes back. */
const SURE: ReadonlySet<QuestionState | null | undefined> = new Set([
  "open",
  "denied",
  "begun",
  "retried",
  "maybeRetried",
] as const);

/**
 * What the questions of one call say together, where `now` is what the question `ask` says, which is about the
 * same call as those before it, which said `was`; undefined where there were none. One that was allowed had
 * begun when it was asked about again: Codex never asks twice about a call that it has not begun. Its question
 * to run one outside the sandbox (`isRetry`) proves that alone.
 */
function askedAgain(
  was: QuestionState | null | undefined,
  now: QuestionState | null,
  { tool, input }: { readonly tool: string; readonly input?: unknown },
): QuestionState | null {
  if (now === "open") return now;
  if (was === "retried" || now === "retried" || isRetry(tool, input)) return "retried";
  if (isGuess(now)) return was !== undefined && SURE.has(was) ? was : now;
  if (was === undefined || isGuess(was) || now === "allowed") return now;
  return was === "allowed" || was === "begun" || CODEX_ASKS.has(tool) ? "begun" : now;
}

/**
 * Adds to `asked`, by the seq of a call, what the question `ask` about the call `about` says of the `calls` of
 * its turn, where it `says` so itself and names them by `id`, and returns the calls that it says something of. Where
 * it may be about several patches, and does not hold the one that it means, the tie to `about` is a guess: it says the
 * same of each of them, and nothing for sure, but where more is known (`SURE`). One that was denied counts among them:
 * its result can have been given to a call that does the same, which is then the one that runs. A question that holds
 * its patch is about one of those that make just that, and any of them will do.
 */
function noteAsk(
  asked: Map<number, QuestionState | null>,
  about: number,
  says: QuestionState | null,
  ask: Parameters<typeof patchesMeant>[2],
  calls: Parameters<typeof patchesMeant>[0],
  id: string | null,
): readonly number[] {
  const may = id === null ? [] : patchesMeant(calls, id, ask);
  if (says !== "open" && may.length > 1 && !Array.isArray(fields(ask.input).changes)) {
    const guess = isRetry(ask.tool, ask.input) ? "maybeRetried" : "maybeAsked";
    for (const seq of may) {
      if (!SURE.has(asked.get(seq))) asked.set(seq, guess);
    }
    return may;
  }
  const endSeq = calls.find(({ seq }) => seq === about)?.endSeq ?? null;
  // One that was over is not asked about again: the one that is meant is not here.
  const isIt = endSeq === null || endSeq > ask.seq;
  asked.set(about, askedAgain(asked.get(about), says, isIt ? ask : { tool: ask.tool }));
  return [about];
}

/**
 * What the questions of `turn` that were asked up to the event `upTo` say of its calls, by the seq of the call, where
 * each `says` so much of its own.
 */
export function asksOf(
  { requests }: Recording,
  turn: Turn,
  says: (request: PermissionRequest) => QuestionState | null,
  upTo = Number.POSITIVE_INFINITY,
): Map<number, QuestionState | null> {
  const asked = new Map<number, QuestionState | null>();
  for (const seq of turn.requests) {
    const request = requests.get(seq);
    if (request == null || request.callSeq === null || seq > upTo) continue;
    noteAsk(asked, request.callSeq, says(request), request, turn.calls, request.call);
  }
  return asked;
}

/** The tools of Claude Code that only read. It runs those side by side. */
const ONLY_READS: ReadonlySet<string> = new Set(["Read", "Glob", "Grep", "WebFetch", "WebSearch"]);

/** How Claude Code names a tool of an MCP server, which writes its own results. */
const OF_A_SERVER = "mcp__";

/** What is known of a call that Codex can have answered for with `declined`. An open question hides what one before it said. */
const COMES_BACK_DECLINED: ReadonlySet<QuestionState | null> = new Set([
  "open",
  "denied",
  "untold",
  "retried",
  "maybeRetried",
] as const);

/**
 * What a result that says `declined` says of the call that it was given to, one of `calls`. Codex says it of one that
 * it never began, and of a patch that had failed in its sandbox, with a part of it written, and was not tried again. Of
 * a command that had, it says `failed`. A result does not tell two calls apart that do the same under one id, so where
 * this one is not known to be denied and the other may be the one that was declined, nobody knows of which it is.
 */
function declined({ call, result, asked }: JudgedCall, calls: readonly JudgedCall[]): CallState {
  if (asked === "denied") return "notRun";
  const isPatch = call.name === "fileChange" || Array.isArray(fields(result()).changes);
  const isRetried = asked === "retried" && isPatch;
  const isOfTwin = calls.some(
    ({ call: twin, asked: said }) =>
      twin.seq !== call.seq &&
      twin.id === call.id &&
      twin.name === call.name &&
      (isRetried ? said === "denied" : COMES_BACK_DECLINED.has(said)) &&
      sameInput(twin.input, call.input, null),
  );
  if (isOfTwin || asked === "maybeRetried") return "requested";
  if (isRetried) return "ran";
  return asked === "retried" ? "requested" : "notRun";
}

/**
 * What the result of a call says of it. A provider writes the words of a refusal for a call that it
 * stopped while it ran, too, and a server may write them after it did the work: where the call was
 * allowed, or nothing tells that it was asked about, they prove nothing. Words that say of Claude
 * Code's own call that it never began do, and those that leave it open (`leavesOpen`) prove neither.
 */
function resulted(known: JudgedCall, calls: readonly JudgedCall[]): CallState {
  const { call, result, asked } = known;
  const back = result();
  // Codex says so itself, whatever was answered: it gives an answer to another call where two share an id.
  if (fields(back).status === "declined") return declined(known, calls);
  const outcome = requestOutcome(call.failed, back);
  if (outcome === "allowed") return call.failed && isStoppedRunning(back) ? "stopped" : "ran";
  if (asked === "denied") return "notRun";
  const ofServer = call.name.startsWith(OF_A_SERVER);
  const never = isNeverBegun(back) || (!ofServer && isHeldBack(back));
  if (asked === "begun") return never ? "notRun" : "ran";
  if (leavesOpen(back)) return "requested";
  if (outcome === "unclear" && !never) return "ran";
  if (ofServer) return asked === "untold" ? "notRun" : "requested";
  return asked === "allowed" && !never ? "requested" : "notRun";
}

/**
 * What became of each of `calls`, which are those of one turn in their order. One without a result
 * has begun only if `provider` reports calls as they start, as Codex does, if it is the first that has
 * none, or if it and all before it that have none only read and wait for no answer. Where the turn is
 * only `partial`ly loaded, one that has none may stand before the first of them. Only those after the
 * event `newest` are told of: what came back for the others is not read.
 */
export function callStates(
  calls: readonly JudgedCall[],
  provider: string | null,
  partial = false,
  newest = -1,
): CallState[] {
  let first = !partial;
  let onlyReads = !partial;
  const stateOf = (known: JudgedCall): CallState => {
    const { call, asked } = known;
    if (call.end !== null) return resulted(known, calls);
    onlyReads &&= ONLY_READS.has(call.name) && (asked === null || asked === "allowed");
    const begun = provider === "codex" || CODEX_ASKS.has(call.name) || first || onlyReads;
    first = false;
    if (asked === "open") return "held";
    if (asked === "denied") return "notRun";
    if (asked === "begun") return "began";
    return begun && asked !== "untold" && asked !== "maybeAsked" ? "began" : "requested";
  };
  return calls.flatMap((known) => {
    const isOld = known.call.seq <= newest;
    // One without a result still says of those after it whether they began.
    if (isOld && known.call.end !== null) return [];
    const state = stateOf(known);
    return isOld ? [] : [state];
  });
}

/** What this window answered, by the seq of the request. */
export type Answers = ReadonlyMap<number, PermissionDecision>;
export const NO_ANSWERS: Answers = new Map();

/** A report that the provider refused a call by itself. */
export interface Refusal {
  readonly seq: number;
  /** The id of the call; null where the report names none. */
  readonly call: string | null;
  readonly tool: string;
  readonly reason: string | null;
}

/** The refusals that the log holds of `turn`: they are in no list of the fold. */
export function refusalsIn({ log }: Recording, turn: Turn): Refusal[] {
  const refusals: Refusal[] = [];
  for (const { type, seq, payload } of log.between(turn.seq, turn.lastSeq)) {
    if (type !== "agent_permission_request") continue;
    const p = fields(payload);
    if (p.workerId !== turn.worker || p.turnId !== turn.id || p.suggestedDecision !== "deny") {
      continue;
    }
    const tool = text(p.tool) ?? "A Tool";
    refusals.push({ seq, call: text(p.requestId), tool, reason: text(p.message) });
  }
  return refusals;
}

/**
 * The one of `calls` that Claude Code names by `id` in `ask`, by {@link namedCall}. It can ask about a call before it
 * lists it, so one that came later stands before one that was over.
 */
function calledSo<T extends Parameters<typeof namedCall>[0][number]>(
  calls: readonly T[],
  id: string,
  ask: Parameters<typeof namedCall>[2],
  taken: Parameters<typeof namedCall>[3],
  denied: Parameters<typeof namedCall>[4],
): T | undefined {
  const named = namedCall(calls, id, ask, taken, denied);
  const waits = named !== undefined && (named.endSeq === null || named.endSeq > ask.seq);
  return waits ? named : (calls.find((call) => call.id === id && call.seq > ask.seq) ?? named);
}

const NONE: ReadonlySet<number> = new Set();

/** What a chat says of the questions about calls that a recording holds, by the seq of the call. */
export type HeardAsks = ReadonlyMap<number, QuestionState>;
const NONE_HEARD: HeardAsks = new Map();

/** What the log holds of the calls of `turn`, and what a chat has `heard` since of the questions about them. */
export function recordedCalls(
  recording: Recording,
  turn: Turn,
  answers: Answers = NO_ANSWERS,
  refusals: readonly Refusal[] = [],
  heard: HeardAsks = NONE_HEARD,
): KnownCall[] {
  const { log } = recording;
  const refused = new Set(
    refusals.map(
      ({ call, seq, tool }) =>
        call && calledSo(turn.calls, call, { seq, tool, input: undefined }, NONE, NONE)?.seq,
    ),
  );
  const asked = asksOf(recording, turn, (request) => {
    const says = askedOf(request, answers.get(request.seq) ?? null);
    const { by, outcome, tool } = request;
    // The fold read it from what came back, which is read here, too, beside the other calls with the id.
    return CODEX_ASKS.has(tool) && by === null && outcome === "denied" ? null : says;
  });
  for (const { seq, name } of turn.calls) {
    const says = heard.get(seq);
    if (says !== undefined) asked.set(seq, askedAgain(asked.get(seq), says, { tool: name }));
  }
  const endOf = ({ endSeq }: ToolCall) =>
    fields(endSeq === null ? undefined : log.find(endSeq)?.payload);
  return turn.calls.map((call) => ({
    call,
    result: () => endOf(call).content,
    cut: () => endOf(call).truncated === true,
    asked: refused.has(call.seq) ? "denied" : (asked.get(call.seq) ?? null),
  }));
}

/** What the log says became of each call of `turn`, in the order of its calls. */
export const recordedStates = (recording: Recording, turn: Turn): CallState[] =>
  callStates(
    recordedCalls(recording, turn, NO_ANSWERS, refusalsIn(recording, turn)),
    recording.lanes.get(turn.worker)?.provider ?? null,
    partlyLoaded(recording, turn),
  );

type CallRow = Extract<AgentTranscriptItem, { kind: "tool_call" }>;

/** What a chat, or an answer of this window that it may not have, says of a question. */
function heardAsked(row: PermissionItem, answers: Answers): QuestionState {
  const { state, by, payload, why } = row;
  if (payload.suggestedDecision === "deny" || why !== undefined) return "denied";
  const sent = by === undefined ? answers.get(askSeq(row) ?? -1) : undefined;
  const now = sent ?? state;
  if (now === "allow") return "allowed";
  if (now === "deny") return "denied";
  if (now === "pending" || now === "answering" || now === "unknown") return "open";
  return by === undefined || by === "provider" ? "untold" : "denied";
}

/** Those of `rows`, which are the calls of a turn, that have the id `named`, as the log would hold them. */
const callsSo = (rows: readonly CallRow[], named: string | null) =>
  rows.flatMap((row) => {
    const { payload, result, resultSeq = Number.POSITIVE_INFINITY } = row;
    if (row.isResultOnly || payload.toolUseId !== named) return [];
    const endSeq = result === null ? null : resultSeq;
    const { toolUseId: id, name, input } = payload;
    return { row, id, name, seq: Number(row.id), endSeq, input };
  });

/** A question of a chat, as it names its call. One that the log has not acknowledged is the newest. */
const naming = (ask: PermissionItem) => ({
  seq: askSeq(ask) ?? Number.POSITIVE_INFINITY,
  tool: ask.payload.tool,
  input: ask.payload.input,
});

/**
 * The row of the call that the question `ask` names by `named`, among `rows`, which are those of its turn. Earlier
 * questions were about those of `asked`, and nobody allowed those of `denied`.
 */
function namedRow(
  rows: readonly CallRow[],
  ask: PermissionItem,
  named: string,
  asked: ReadonlyMap<number, unknown>,
  denied: ReadonlySet<number>,
): CallRow | undefined {
  const find = CODEX_ASKS.has(ask.payload.tool) ? namedCall : calledSo;
  return find(callsSo(rows, named), named, naming(ask), asked, denied)?.row;
}

/** What a chat says of a call: the row that tells it, too. */
export interface HeardCall extends KnownCall {
  readonly row: CallRow;
  /** The last question that says something of it. */
  readonly ask: PermissionItem | null;
}

/** What the `items` of a chat hold of the calls of the turns that `holds` names, by turn, tied to their questions as the log ties them. */
export function heardCalls(
  items: readonly AgentTranscriptItem[],
  root: string | null,
  {
    holds,
    timeOf = () => 0,
    answers = NO_ANSWERS,
  }: {
    readonly holds?: (turn: string) => boolean;
    /** A chat keeps no times. */
    readonly timeOf?: (turn: string) => number;
    readonly answers?: Answers;
  } = {},
): ReadonlyMap<string, HeardCall[]> {
  const turns = Map.groupBy(
    items.filter((row) => row.kind === "tool_call"),
    ({ payload }) => payload.turnId,
  );
  const asked = new Map<number, QuestionState | null>();
  /** The last question about each. */
  const last = new Map<number, PermissionItem>();
  /** Those that a question was about that nobody allowed. */
  const denied = new Set<number>();
  /** The last question that says something of each, which can be one that may be about another. */
  const told = new Map<number, PermissionItem>();
  for (const ask of items) {
    if (ask.kind !== "permission" || holds?.(ask.payload.turnId) === false) continue;
    const { turnId, requestId, tool, input, suggestedDecision } = ask.payload;
    const says = heardAsked(ask, answers);
    const named = suggestedDecision === "deny" ? requestId : askedCall(ask.payload);
    const since = askSeq(ask) ?? Number.POSITIVE_INFINITY;
    const rows = turns.get(turnId) ?? [];
    const alike = (one: CallRow): boolean => {
      const { payload, result, resultSeq = since } = one;
      return (
        payload.name === tool &&
        !last.has(Number(one.id)) &&
        // One that was over is not asked about.
        (result === null || (says !== "open" && resultSeq >= since)) &&
        sameInput(payload.input, input, root)
      );
    };
    // Where the call is not here, the row of its result stands for it, and that came after the question.
    const standsFor = ({ id, isResultOnly, payload }: CallRow): boolean =>
      isResultOnly === true && payload.toolUseId === named && Number(id) > since;
    const row =
      named === null
        ? rows.find(alike)
        : (namedRow(rows, ask, named, last, denied) ??
          rows.find(
            (one) =>
              standsFor(one) &&
              !last.has(Number(one.id)) &&
              mayBeResultOf(input, one.result?.content),
          ));
    if (row === undefined) continue;
    const about = Number(row.id);
    // What came back can be heard before the word that the question is over.
    const isOver = row.result !== null && CODEX_ASKS.has(tool);
    const heard = says === "open" && isOver ? null : says;
    const by = { seq: since, tool, input };
    for (const seq of noteAsk(asked, about, heard, by, callsSo(rows, named), named)) {
      told.set(seq, ask);
    }
    last.set(about, ask);
    if (says === "denied") denied.add(about);
  }
  return new Map(
    [...turns].flatMap(([turn, rows]) => {
      if (holds?.(turn) === false) return [];
      const at = timeOf(turn);
      const calls = rows.map((row): HeardCall => {
        const { payload, result } = row;
        const { toolUseId: id, name, input } = payload;
        const end = result === null ? null : at;
        const failed = result?.isError ?? false;
        return {
          row,
          call: { id, seq: Number(row.id), at, end, endSeq: null, name, input, failed },
          result: () => result?.content,
          cut: () => false,
          asked: asked.get(Number(row.id)) ?? null,
          ask: told.get(Number(row.id)) ?? null,
        };
      });
      return [[turn, calls]];
    }),
  );
}

/** A call of the log as a chat would hold it that had heard it. */
function rowOf({ worker, id: turnId }: Turn, call: ToolCall): CallRow {
  const { id: toolUseId, seq, endSeq, name, input, failed: isError } = call;
  const of = { workerId: worker, turnId, toolUseId };
  return {
    kind: "tool_call",
    id: `${seq}`,
    payload: { ...of, name, input },
    ...(endSeq === null
      ? { result: null }
      : { result: { ...of, isError, content: null }, resultSeq: endSeq }),
  };
}

const NO_TURNS: ReadonlyMap<string, HeardAsks> = new Map();

/**
 * What a chat has heard of the questions that `recording`, which is published a moment later, does not
 * hold yet, by turn. `turns` are those of the worker that the recording has. The chat may have come
 * after the call, so those that only the log holds stand beside its own.
 */
export function asksAhead(
  recording: Recording,
  turns: ReadonlyMap<string, Turn>,
  items: readonly AgentTranscriptItem[],
  root: string | null,
  answers: Answers,
): ReadonlyMap<string, HeardAsks> {
  const { log, requests } = recording;
  const newest = log.seqAt(Number.POSITIVE_INFINITY);
  const isAhead = (ask: PermissionItem): boolean => {
    const { turnId, requestId } = ask.payload;
    const seq = askSeq(ask);
    if (seq !== null) return seq > newest;
    // The server listed it before its event was heard here.
    const known = turns.get(turnId)?.requests ?? [];
    return known.every((one) => requests.get(one)?.requestId !== requestId);
  };
  const asks = items.filter((row) => row.kind === "permission");
  const ahead = new Set(asks.filter((ask) => turns.has(ask.payload.turnId) && isAhead(ask)));
  if (ahead.size === 0) return NO_TURNS;
  const asking = new Set([...ahead].map(({ payload }) => payload.turnId));
  const own = items.filter((row) => row.kind === "tool_call" && row.isResultOnly !== true);
  const here = new Set(own.map(({ id }) => Number(id)));
  const missed = [...asking].flatMap((id) => {
    const turn = turns.get(id);
    const calls = turn?.calls.filter(({ seq }) => !here.has(seq)) ?? [];
    return turn === undefined ? [] : calls.map((call) => rowOf(turn, call));
  });
  const calls = [...missed, ...own].sort((a, b) => Number(a.id) - Number(b.id));
  const heard = heardCalls([...calls, ...asks], root, { holds: (id) => asking.has(id), answers });
  return new Map(
    [...heard].map(([turn, known]) => [
      turn,
      new Map(
        known.flatMap(({ call, asked, ask }): [number, QuestionState][] =>
          asked !== null && ask !== null && ahead.has(ask) ? [[call.seq, asked]] : [],
        ),
      ),
    ]),
  );
}
