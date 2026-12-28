// Every sentence the recorder says about the log. Its own words are Title
// Case; commands, paths and what a worker said keep theirs and stay apart
// from them, so a page can set them in mono. Everything that comes from the
// log passes through the display escaper here and nowhere else.

import { escapeForDisplay, escapeLines, escapePathForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import type { LaneAt } from "#lib/recorder/as-of";
import { clock, clockSeconds, DAY_MS, day, elapsed } from "#lib/recorder/clock";
import type { Need, Needs } from "#lib/recorder/digest";
import { type CallState, recordedStates } from "#lib/recorder/evidence";
import { titled } from "#lib/recorder/marks";
import { type Action, describeCall } from "#lib/recorder/payload";
import {
  callAt,
  type EndedBy,
  isUnacknowledged,
  type Lane,
  type Moment,
  type PermissionRequest,
  type Prompt,
  type Recording,
  type ToolCall,
  tornAfter,
  tornIn,
  wasStopped,
} from "#lib/recorder/recording";
import { isLimit } from "#lib/thread/status";

/** A sentence, and what it quotes from the log. */
export interface Line {
  readonly words: string;
  readonly quote: string | null;
  /** Whether the quote is a command, a path or an id, and not prose. */
  readonly code: boolean;
}

const line = (words: string, quote: string | null = null, code = false): Line => ({
  words,
  quote,
  code,
});

/** A line as one string, for a title, a label or the live region. */
export function spoken({ words, quote }: Line): string {
  return quote === null ? words : `${words} ${quote}`;
}

const MONEY = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function dollars(amount: number): string {
  return MONEY.format(amount);
}

export function tokens(amount: number, plus = ""): string {
  return `${COMPACT.format(amount)}${plus} Tokens`;
}

const SIZE = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

function sizeOf(bytes: number): string {
  if (bytes < 1024) return pluralize("Byte", bytes);
  const kib = bytes / 1024;
  return kib < 1024 ? `${SIZE.format(kib)} KiB` : `${SIZE.format(kib / 1024)} MiB`;
}

/** How much of a message the log holds, "The First 256 KiB Of 1.2 MiB"; null when that is all of it, or nothing. */
export function cutWords({
  text,
  truncated,
  bytes,
}: Pick<Prompt, "text" | "truncated" | "bytes">): string | null {
  if (text === null || !truncated) return null;
  const kept = `The First ${sizeOf(new TextEncoder().encode(text).length)}`;
  return bytes === null ? `${kept} Only` : `${kept} Of ${sizeOf(bytes)}`;
}

const PROVIDERS: Readonly<Record<string, string>> = { claude_code: "Claude Code", codex: "Codex" };

export function providerName(provider: string): string {
  return PROVIDERS[provider] ?? titled(provider);
}

/** What runs a lane, for a person. */
export function runsOn(lane: Lane): string {
  if (lane.kind === "terminal") return "Plain Terminal";
  if (lane.kind === "chat") return "Chat";
  if (lane.kind === "unknown") return "What It Runs Is Not Loaded";
  return lane.provider === null ? "An Unnamed Agent" : providerName(lane.provider);
}

/** A thread's name; the start of its id while its spawn is not loaded. */
export function workerName(recording: Recording, id: string | null): string {
  if (id === null) return "Swarm";
  return escapeForDisplay(recording.lanes.get(id)?.name ?? `Thread ${id.slice(0, 8)}`);
}

/** A time on the page: with its date when `spread` milliseconds are in view and that is over a day. */
export function stamp(at: number, spread: number, seconds = false): string {
  const time = seconds ? clockSeconds(at) : clock(at);
  return spread > DAY_MS ? `${day(at)}, ${time}` : time;
}

/** A past time as seen from `at`: the clock says which one it was for a day, then it needs its date. */
export function since(past: number, at: number, seconds = false): string {
  return stamp(past, at - past, seconds);
}

/** From when to when, naming the date once when it is one day. */
export function rangeWords(from: number, to: number): string {
  const one = day(from) === day(to);
  return `${day(from)}${one ? "," : ""} ${clock(from)} To ${one ? "" : `${day(to)} `}${clock(to)}`;
}

/** A stretch as seen with `spread` milliseconds in view: with its dates when that is over a day. */
export function spanWords(from: number, to: number, spread: number): string {
  return spread > DAY_MS ? rangeWords(from, to) : `${clock(from)} To ${clock(to)}`;
}

/** What a tool call does, its object made safe to show. */
export function callLine(name: string, input: unknown, root: string | null): Line {
  const { verb, object }: Action = describeCall(name, input, root);
  const shown = verb === "Editing" || verb === "Reading";
  return line(
    verb,
    object === "" ? null : shown ? escapePathForDisplay(object) : escapeForDisplay(object),
    verb !== "Subagent",
  );
}

const isBlank = (letter: string | undefined): boolean => letter === " " || letter === "\t";

/** Where the blanks at the end of `text` begin. A pattern would look for them at every blank there is. */
function endOf(text: string): number {
  let end = text.length;
  while (isBlank(text[end - 1])) end -= 1;
  return end;
}

/**
 * A line of a script, without the blanks around it, that runs nothing: none, a remark, a shell
 * option, or a variable's plain value. One that may run something besides, by a `;` or a `$(`, is
 * none, nor is one with a break in it that is not a newline.
 */
const RUNS_NOTHING = /^(?:\\|#.*|set(?:[ \t]+[-+]?\w+)+|export[ \t]+\w+=[\w./:@%+,-]*)?$/;

function runsNothing(one: string): boolean {
  const text = one.replace(/\r$/, "");
  let start = 0;
  while (isBlank(text[start])) start += 1;
  return RUNS_NOTHING.test(text.slice(start, Math.max(start, endOf(text))));
}

/**
 * What a tool call does, for a row of one line: of a command of several the first that runs
 * something, and how many others there are, before it and after it. A row that shows the one says
 * the other, and all of them stand in what it opens to.
 */
export function callRow(
  name: string,
  input: unknown,
  root: string | null,
): Line & { readonly more: number } {
  const { verb, object } = describeCall(name, input, root);
  const lines = verb === "Running" ? object.replace(/\n$/, "").split("\n") : [];
  const first = lines.find((one) => !runsNothing(one)) ?? lines.find((one) => one.trim());
  if (first === undefined) return { ...callLine(name, input, root), more: 0 };
  const more = lines.length - 1;
  // Without the end of a line of Windows', and the backslash that goes on on the next line.
  const whole = first.replace(/\r$/, "");
  const goesOn = more > 0 && whole.endsWith("\\") && isBlank(whole.at(-2));
  const shown = goesOn ? whole.slice(0, endOf(whole.slice(0, -1))) : whole;
  return { ...line(verb, escapeForDisplay(shown), true), more };
}

const TO_DO: Readonly<Record<string, string>> = {
  Editing: "To Edit",
  Reading: "To Read",
  Running: "To Run",
  Fetching: "To Fetch",
  "Searching For": "To Search For",
  Subagent: "To Start A Subagent:",
  Using: "To Use",
};

const DONE: Readonly<Record<string, string>> = {
  Editing: "Edited",
  Reading: "Read",
  Running: "Ran",
  Fetching: "Fetched",
  "Searching For": "Searched For",
  Subagent: "Asked A Subagent:",
  Using: "Used",
};

const STATES: Readonly<Record<Exclude<CallState, "ran" | "stopped">, string>> = {
  notRun: "Not Run",
  began: "Began",
  requested: "Requested",
  held: "Requested",
};

/** A call and what became of it: "Ran", "Stopped While Running", "Not Run", "Began" or "Requested", and the command. */
export function callTold(
  { name, input, failed }: Pick<ToolCall, "name" | "input" | "failed">,
  state: CallState,
  root: string | null,
): Line {
  const call = callLine(name, input, root);
  const what = TO_DO[call.words] ?? "To Use";
  if (state === "ran") {
    // A command that failed ran all the same. A file that could not be read was not read.
    const done = failed && call.words !== "Running" ? `Failed ${what}` : DONE[call.words];
    return { ...call, words: done ?? "Used" };
  }
  if (state === "stopped") {
    const doing = call.words === "Subagent" ? "Asking A Subagent:" : call.words;
    return { ...call, words: `Stopped While ${doing}` };
  }
  // A command says by itself what was to be done.
  const words = STATES[state];
  return { ...call, words: call.words === "Running" ? words : `${words}, ${what}` };
}

/** A call by itself, with no claim of what became of it: the command, or "Edit" and the path. */
export function callName({ name, input }: ToolCall, root: string | null): string {
  const call = callLine(name, input, root);
  if (call.words === "Running" && call.quote !== null) return call.quote;
  return spoken({ ...call, words: (TO_DO[call.words] ?? "To Use").replace(/^To /, "") });
}

/** What a request asks for: "To Run" and the command. */
export function askLine(recording: Recording, request: PermissionRequest): Line {
  const root = recording.lanes.get(request.worker)?.root ?? null;
  const call = callLine(request.tool, request.input, root);
  return { ...call, words: TO_DO[call.words] ?? "To Use" };
}

function turnLength(recording: Recording, id: string): string | null {
  const turn = recording.turns.get(id);
  return turn?.startKnown && turn.end !== null ? elapsed(turn.end - turn.start) : null;
}

/** What happened, without the worker's name. */
export function tell(recording: Recording, moment: Moment): Line {
  const lane = moment.worker === null ? undefined : recording.lanes.get(moment.worker);
  switch (moment.kind) {
    case "spawned":
      return line(
        lane === undefined || lane.kind === "unknown" ? "Started" : `Started ${asWhat(lane)}`,
      );
    case "chat":
      return line("Started A Chat Turn");
    case "running":
      return line("Started A Turn");
    case "finished": {
      const length = turnLength(recording, moment.turn);
      return line(length === null ? "Finished A Turn" : `Finished A Turn In ${length}`);
    }
    case "failed": {
      const error = recording.turns.get(moment.turn)?.error ?? null;
      return line(
        isLimit(error) ? "Limit Reached" : "Turn Failed",
        error === null ? null : escapeForDisplay(error),
      );
    }
    case "interrupted":
    case "cut":
      if (recording.turns.get(moment.turn)?.cancelled) return line("Turn Stopped");
      return line(moment.kind === "cut" ? "Turn Cut Off With Its Process" : "Turn Interrupted");
    case "silent":
      return line("Went Silent Mid-Turn");
    case "sent": {
      const prompt = recording.prompts.get(moment.seq);
      const said = prompt?.text ?? null;
      const lost = prompt?.state === "lost" ? ", What Became Of It Is Not Known" : "";
      return line(`Was Sent A Message${lost}`, said && escapeForDisplay(said));
    }
    case "unsent": {
      const { error = null, cancelled = false } = recording.prompts.get(moment.prompt) ?? {};
      if (isUnacknowledged(error)) {
        return line("What Became Of A Message Is Not Known", error && escapeForDisplay(error));
      }
      if (cancelled) return line("Was Stopped Before It Got A Message");
      return line("Did Not Get A Message", error && escapeForDisplay(error));
    }
    case "asked": {
      const request = recording.requests.get(moment.seq);
      if (request === undefined) return line("Asked You");
      const asked = askLine(recording, request);
      const who = request.subagent === null ? "" : "Its Subagent ";
      return { ...asked, words: `${who}Asked You ${asked.words}` };
    }
    case "refused": {
      const asked = callLine(moment.tool, moment.input, lane?.root ?? null);
      return { ...asked, words: `Was Refused, ${TO_DO[asked.words] ?? "To Use"}` };
    }
    case "subagents":
      return line(`Sent Out ${pluralize("Subagent", moment.calls.length)}`);
    case "commit":
      return line("Committed", escapeForDisplay(moment.sha.slice(0, 8)), true);
    case "shipStarted":
      return line("Started To Ship");
    case "shipped": {
      const ref = recording.ships.get(moment.ship)?.pushedRef ?? null;
      return line(ref === null ? "Shipped" : "Shipped To", ref && escapeForDisplay(ref), true);
    }
    case "shipFailed": {
      const message = recording.ships.get(moment.ship)?.error?.message ?? null;
      return line("Could Not Ship", message && escapeForDisplay(message));
    }
    case "message": {
      const to = moment.to === null ? "Everyone" : workerName(recording, moment.to);
      return line(`Sent ${to} A Message`, moment.topic && escapeForDisplay(moment.topic), true);
    }
    case "killed":
      return line(`Killed${byWhom(recording, moment.by, moment.worker)}`);
    case "exited":
      if (lane !== undefined && wasStopped(lane, moment.seq)) return line("Its Agent Was Stopped");
      return line(isShellOnly(lane, moment.seq) ? "Its Shell Exited" : "Stopped By Itself");
    case "state":
      return line("Changed State To", titled(moment.state));
    case "model":
      return line(
        moment.once ? "Model Changed For This Turn To" : "Model Changed To",
        escapeForDisplay(moment.to),
        true,
      );
    case "input":
      return line("Was Given Input", moment.text && escapeForDisplay(moment.text), true);
    case "file":
      return line("Wrote", escapePathForDisplay(moment.path), true);
    case "called":
    case "result": {
      const turn = recording.turns.get(moment.turn);
      const call = callAt(recording, moment);
      if (turn === undefined || call === undefined) {
        return line(moment.kind === "called" ? "Requested A Tool" : "Got A Tool's Result");
      }
      // The event of a call says that it was asked for, and no more.
      const state =
        moment.kind === "called"
          ? undefined
          : recordedStates(recording, turn)[turn.calls.indexOf(call)];
      return callTold(call, state ?? "requested", lane?.root ?? null);
    }
    case "other":
      return line("Recorded", escapeForDisplay(moment.type), true);
  }
}

/** Whether the exit at `seq` is known to be of the worker's shell and no more: its agent ran on, or may have. */
function isShellOnly(lane: Lane | undefined, seq: number): boolean {
  if (lane === undefined || lane.kind === "unknown") return true;
  return lane.kind === "agent" && lane.ends.every((end) => end.seq !== seq);
}

function asWhat(lane: Lane): string {
  if (lane.kind === "terminal") return "As A Plain Terminal";
  return lane.kind === "chat" ? "As A Chat" : `On ${runsOn(lane)}`;
}

/** " By Night Desk" when another worker did it; the log names no person. */
function byWhom(recording: Recording, by: string | null, worker: string | null): string {
  return by === null || by === worker ? "" : ` By ${workerName(recording, by)}`;
}

/**
 * What a lane header says; `short` where name and state share one line. A state
 * from another day then has only its date, or it would take the name's room.
 */
export function stateLine(
  recording: Recording,
  lane: LaneAt,
  at: number,
  { short = false }: { readonly short?: boolean } = {},
): Line {
  const when = (past: number) => (short && at - past > DAY_MS ? day(past) : since(past, at));
  switch (lane.state) {
    case "notStarted":
      return line(short ? "Not Yet" : "Not Started Yet");
    case "unknown":
      return line("Not Loaded");
    case "working": {
      const lasted = `Working ${elapsed(at - lane.since)}`;
      if (lane.call === null || short) return line(lasted);
      return callLine(lane.call.name, lane.call.input, lane.lane.root);
    }
    case "unheard":
      return line(`${short ? "Not Loaded" : "Not Loaded Since"} ${when(lane.since)}`);
    case "waiting":
      if (tornAfter(recording, lane.request.seq)) {
        return line(`Asked ${short ? "" : "You At "}${when(lane.since)}`);
      }
      return line(`${short ? "Waiting" : "Waiting On You"} ${elapsed(at - lane.since)}`);
    case "silent":
      return line(`${short ? "Silent" : "Silent Mid-Turn"} Since ${when(lane.since)}`);
    case "idle":
      if (at - lane.since >= 60_000) return line(`Idle ${elapsed(at - lane.since)}`);
      if (lane.turn === null) return line("Just Started");
      return line(lane.turn.outcome === "finished" ? "Just Finished" : "Just Stopped");
    case "agentGone": {
      const exit = lane.lane.agentExits.findLast((seq) => recording.log.timeOf(seq) <= lane.since);
      const how = exit !== undefined && wasStopped(lane.lane, exit) ? "Stopped" : "Exited";
      return line(`Agent ${how} ${short ? "" : "At "}${when(lane.since)}`);
    }
    case "lastHeard":
      return line(`${short ? "Heard" : "Last Heard"} ${when(lane.since)}`);
    case "terminal":
      return line("Terminal Open");
    case "ended": {
      const { how, by } = lane.end;
      const actor = short ? "" : byWhom(recording, by, lane.lane.id);
      const shell = lane.lane.kind === "unknown" && !short ? "Its Shell Exited" : "Exited";
      const what = how === "killed" ? "Killed" : shell;
      return line(short ? `${what} ${when(lane.since)}` : `${what} At ${when(lane.since)}${actor}`);
    }
  }
}

/**
 * What a worker had cost: dollars where its provider reports a price, tokens
 * where it reports only those; "$3.10+" where some of it may not be loaded.
 */
export function costOf({
  lane,
  dollars: spent,
  tokens: used,
  atLeast,
}: Pick<LaneAt, "lane" | "dollars" | "tokens" | "atLeast">): string | null {
  const plus = atLeast ? "+" : "";
  if (spent > 0) return `${dollars(spent)}${plus}`;
  return lane.priced !== true && used > 0 ? tokens(used, plus) : null;
}

/** What the brief says when no loaded request waits: as much as what is loaded can tell. */
export function calmWords(recording: Recording, { unread, unanswered }: Needs): string {
  if (unread && recording.tears.length > 0) {
    return "No Loaded Request Is Waiting On You; Part Of The Log Could Not Be Read";
  }
  if (unread) {
    const { from } = recording.log;
    return `No Request Since ${day(from)}, ${clock(from)} Is Waiting On You; Earlier Ones Are Not Loaded`;
  }
  return unanswered ? "Nothing Is Known To Be Waiting On You" : "Nothing Is Waiting On You";
}

/** A need besides a waiting request, worker first; one from before the time the brief is about, or from over a day ago, says its day. */
export function needLine(recording: Recording, need: Need, now: number): string {
  const words = needWords(recording, need);
  const { at, seq } = need.moment;
  const dated = need.older || now - at > DAY_MS ? `${words}, ${day(at)}` : words;
  // What came of it since may be in there.
  const open = need.kind === "shipFailed" || need.kind === "turnFailed";
  return open && tornAfter(recording, seq) ? `${dated}, Then Not Loaded` : dated;
}

function needWords(recording: Recording, { kind, moment }: Need): string {
  const name = workerName(recording, moment.worker);
  switch (kind) {
    case "shipFailed": {
      const ship = moment.kind === "shipFailed" ? recording.ships.get(moment.ship) : undefined;
      return ship?.commit === null || ship === undefined
        ? `${name} Could Not Ship`
        : `${name} Could Not Push Its Branch`;
    }
    case "silent":
      return `${name} Went Silent Mid-Turn`;
    case "exited":
      return isShellOnly(recording.lanes.get(moment.worker ?? ""), moment.seq)
        ? `${name}'s Shell Exited`
        : `${name} Stopped By Itself`;
    case "killedWithWork":
      return `${name} Was Killed, Its Work Is Kept`;
    case "turnFailed":
      if (moment.kind === "cut") return `${name} Lost Its Agent Mid-Turn`;
      return moment.kind === "failed" && isLimit(recording.turns.get(moment.turn)?.error ?? null)
        ? `${name} Stopped At A Limit`
        : `${name} Stopped At A Failed Turn`;
    case "unanswered":
      return `${name}'s Subagent Asked You, No Answer Is Recorded`;
  }
}

const REMEDIES: Readonly<Record<string, string>> = {
  fetchAndRebase: "Fetch And Rebase, Then Ship Again",
  reAuthenticate: "Sign In To The Git Host Again, Then Ship Again",
  configureIdentity: "Set Git's User Name And Email, Then Ship Again",
};

/** What the ship error's `remedy` id (`ShipRemedy`, `git/ship/error.rs`) asks for; an id this build does not know is shown as it is. */
export function remedyWords(remedy: string): string {
  return REMEDIES[remedy] ?? titled(remedy);
}

/** How a request ended, by its own row; `took` is how long it waited. */
const ENDED: Readonly<Record<EndedBy, (request: PermissionRequest, took: string) => string>> = {
  user: ({ outcome }, took) =>
    `You ${outcome === "denied" ? "Denied" : "Allowed"} It After ${took}`,
  timeout: (_, took) => `Auto-Denied After ${took}, Nobody Answered`,
  turn_cancelled: () => "The Turn Was Stopped Before Anybody Answered",
  provider: ({ note }, took) =>
    note === null ? `The Agent Withdrew It After ${took}` : "Swarm Declined It",
  turn_ended: () => "The Turn Ended Before Anybody Answered",
  session_closed: () => "The Agent's Process Ended Before Anybody Answered",
};

/**
 * How a request ended, and what the log leaves out. One without a row of its
 * own end (`by`) is told by what followed: an older build recorded no answer,
 * so none can be said to be missing.
 */
export function answerWords(
  recording: Recording,
  request: PermissionRequest,
  waiting: boolean,
): string {
  if (waiting) {
    return tornAfter(recording, request.seq)
      ? "No Answer Is Loaded; Part Of The Log After It Could Not Be Read"
      : "No Answer Is Recorded Yet";
  }
  const took = request.end === null ? null : elapsed(request.end - request.at);
  if (request.by !== null && took !== null) {
    const stopped =
      request.by === "session_closed" && recording.turns.get(request.turn ?? "")?.cancelled;
    const words = stopped
      ? "The Session Was Stopped Before Anybody Answered"
      : ENDED[request.by](request, took);
    return request.note === null ? words : `${words}: ${escapeLines(request.note)}`;
  }
  switch (request.outcome) {
    case "allowed":
      return `Allowed. The Answer Itself Is Not Recorded; Its Result Arrived ${took} Later`;
    case "denied":
      return `You Denied It Within ${took}`;
    case "timedOut":
      return `Auto-Denied After ${took}, Nobody Answered`;
    case "abandoned":
      if (tornIn(recording, request.at, request.end ?? recording.to)) {
        return "No Answer Is Loaded; Part Of The Log After It Could Not Be Read";
      }
      return request.subagent === null
        ? "The Turn Ended Before An Answer Was Recorded"
        : "Its Subagent Ended Before An Answer Was Recorded";
    case "unanswered":
      return "No Answer Is Recorded. A Subagent Asked, And The Log Does Not Say When One Ends";
    case "unclear":
      return `It Ended With An Error After ${took}; The Log Does Not Say Who Decided`;
    case "waiting":
      return "No Answer Is Recorded, And It No Longer Waits";
  }
}
