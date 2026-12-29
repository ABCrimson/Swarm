// How the newest ship of a thread stands, and whether what is on screen may be
// sent. The log is asked first: another window may have shipped, and this one
// may have been closed while it did. Of its own ship this window knows what the
// log cannot say yet (`OwnShip`).

import { shippableCandidatePaths } from "#lib/ship-message";
import { rpcDeadlineMs } from "#lib/transport";
import type { ShipPreflight, StagingMode, UnpushedElsewhere } from "#store/types";

/** The last thing a ship said it was doing. */
export interface ShipStep {
  readonly name: string;
  readonly status: "running" | "ok" | "error";
  readonly at: number;
}

/** What the fold keeps of one ship (`Recording.ships`). */
export interface ShipRecord {
  readonly id: string;
  readonly worker: string;
  readonly seq: number;
  readonly at: number;
  readonly end: number | null;
  readonly endSeq: number | null;
  readonly ok: boolean | null;
  readonly sha: string | null;
  readonly step: ShipStep | null;
  /** Said by its receipt, or before that by the step that pushed it. */
  readonly pushedRef: string | null;
  readonly url: string | null;
  readonly error: {
    readonly kind: string | null;
    readonly message: string | null;
    readonly remedy: string | null;
    readonly output: string | null;
  } | null;
}

/** What this window knows of the ship that it sent last for a thread (`#store/own-ships`). */
export interface OwnShip {
  readonly id: string;
  /** When it was pressed. */
  readonly at: number;
  /** `lost`: the answer to a command of it did not come. `over`: nothing of it goes on. */
  readonly how: "runs" | "lost" | "over";
  /** The command whose answer was lost. */
  readonly cmd: string | null;
  /** Until when this window waits for the log to tell it. */
  readonly until?: number;
}

export type ShipStand =
  | { readonly kind: "none" }
  /** A step may still run and nobody has said how it ended. Nothing may be sent. */
  | { readonly kind: "awaiting"; readonly ship: ShipRecord }
  /** Longer than the step can take: nobody will say it any more. */
  | { readonly kind: "unknown"; readonly ship: ShipRecord }
  /** It stopped between two steps. `sha` was committed and never left. */
  | { readonly kind: "stopped"; readonly ship: ShipRecord }
  | { readonly kind: "shipped"; readonly ship: ShipRecord }
  | { readonly kind: "failed"; readonly ship: ShipRecord };

/**
 * Why the log cannot say that no ship of a thread runs: it is being read, a part of it could not be,
 * or it is `short`: not loaded as far back as a step can take, while nothing loads more of it.
 */
export type LogLack = "reading" | "short" | "failed";

/** Between two steps a window asks for the next one, which takes a moment. */
const BETWEEN_STEPS_MS = 30_000;

/** The command that says a step in the log, `ship_progress`. */
const COMMANDS: ReadonlyMap<string, string> = new Map([
  ["staging", "git_stage_commit"],
  ["commit", "git_stage_commit"],
  ["push", "git_push"],
  ["compare", "ship_compare_url"],
]);

/** The most that a step can take: as long as this side waits for its command. For one it does not know, the longest. */
export const longestStep = (step: string): number =>
  rpcDeadlineMs(COMMANDS.get(step) ?? "git_stage_commit");

/** Whether its push arrived: git said so, or the ship had gone on to the compare page. */
const arrived = ({ step }: ShipRecord): boolean =>
  step?.name === "compare" || (step?.name === "push" && step.status === "ok");

/** When a ship of which nothing more is heard has had all the time that it can take. */
export function overBy(
  { step, at: began }: ShipRecord,
  longest: (step: string) => number = longestStep,
): number {
  const { name, status, at } = step ?? { name: "staging", status: "running", at: began };
  return at + (status === "running" ? longest(name) : BETWEEN_STEPS_MS);
}

function mayRun(ship: ShipRecord, now: number, longest: (step: string) => number): boolean {
  // Whether the window that sent it pushes older commits after a step that failed is told by its next step.
  if (ship.end !== null || arrived(ship) || ship.step?.status === "error") return false;
  return now < overBy(ship, longest);
}

/** Whether it was refused before it made anything, and wrote no receipt: it left nothing to speak of. */
const cameToNothing = ({ end, sha, step }: ShipRecord): boolean =>
  end === null && sha === null && step?.status === "error";

/** A ship of this window of which the log has no row. */
const unheard = ({ id, at }: OwnShip, worker: string): ShipRecord => ({
  id,
  worker,
  seq: 0,
  at,
  end: null,
  endSeq: null,
  ok: null,
  sha: null,
  step: null,
  pushedRef: null,
  url: null,
  error: null,
});

/**
 * How the ships of `thread` stand at `now`: one that may still run comes before
 * a newer one that ended, which another window may have been refused. `longest`
 * is the most that a step can take ({@link longestStep}). Of its `own` ship, and
 * of all of its ships that are `over`, by their ids, this window knows better
 * than the clock whether anything of them goes on.
 */
export function shipStand(
  ships: Iterable<ShipRecord>,
  thread: string,
  now: number,
  longest: (step: string) => number,
  own?: OwnShip,
  over: ReadonlySet<string> = new Set(),
): ShipStand {
  const all = [...ships].filter((one) => one.worker === thread);
  if (own !== undefined && own.how !== "over") {
    const mine = all.find(({ id }) => id === own.id) ?? unheard(own, thread);
    if (mine.end === null) return { kind: "awaiting", ship: mine };
  }
  const told = all.filter((one) => !cameToNothing(one)).sort((a, b) => b.seq - a.seq);
  const [ship] = told;
  if (ship === undefined) return { kind: "none" };
  // Whoever stopped before the push has none to make once another ship brought that commit to `origin`.
  const isOver = ({ id, sha, step }: ShipRecord): boolean =>
    id === own?.id ||
    over.has(id) ||
    (step?.status === "ok" &&
      sha !== null &&
      told.some((one) => one.pushedRef !== null && one.sha === sha));
  const running = told.find((one) => !isOver(one) && mayRun(one, now, longest));
  if (running !== undefined) return { kind: "awaiting", ship: running };
  if (ship.end !== null) return { kind: ship.ok === true ? "shipped" : "failed", ship };
  if (arrived(ship)) return { kind: "shipped", ship };
  if (ship.step === null || ship.step.status === "running") return { kind: "unknown", ship };
  // Nothing was committed, so nothing was left behind.
  return ship.sha === null ? { kind: "none" } : { kind: "stopped", ship };
}

/** What a commit in `mode` would hold: the files of its lists that are not left out, and what it takes away beside them. */
export function commitPaths(preflight: ShipPreflight, mode: StagingMode): readonly string[] {
  return [...shippableCandidatePaths(preflight, mode), ...(preflight.gone ?? [])];
}

/** What of the last ship is still true: how it stands, or that it is `out` while more may stand there than it sent. */
export type LeftStand = ShipStand | { readonly kind: "out"; readonly ship: ShipRecord };

/** Whether its commit went out and is still the newest. A ship whose compare page alone failed did send it. */
export const isOut = ({ sha, pushedRef }: ShipRecord, preflight: ShipPreflight): boolean =>
  pushedRef !== null && preflight.headSha === sha && waiting(preflight) === 0;

/**
 * Whether no file stands there otherwise than in the newest commit. One that is left out of every
 * commit counts, too: nobody can say of it whether it is what it was when the ship ended.
 */
const isClean = ({ staged, unstaged, untracked, skipped, gone = [] }: ShipPreflight): boolean =>
  [staged, unstaged, untracked, skipped, gone].every(({ length }) => length === 0);

/** Whether a ship by `mode` leaves files that stood there before it. */
export const leavesRest = (
  { skipped, unstaged, untracked }: ShipPreflight,
  mode: StagingMode,
): boolean => skipped.length > 0 || (mode === "staged" && unstaged.length + untracked.length > 0);

/** Whether there is a file to commit or a commit to push. */
const hasMore = (preflight: ShipPreflight): boolean =>
  commitPaths(preflight, "all").length > 0 || waiting(preflight) > 0;

/** How many commits a push would send. What the thread took over from its base branch waits for nobody. */
export function waiting({ unpushed, unpushedElsewhere, ahead }: ShipPreflight): number {
  return unpushed === undefined ? ahead : unpushed.length + (unpushedElsewhere?.waiting ?? 0);
}

/**
 * Whose word it is that a branch of `origin` has a commit. Nobody asks `origin`, and
 * whoever works in the clone, the agent too, can write a ref. It stands with
 * {@link elsewhereLines} wherever they are shown.
 */
export const ELSEWHERE_SOURCE = "By What This Clone Says Of origin";

/**
 * The commits of a push that are not listed by name, in a line for each branch
 * that has them, by {@link ELSEWHERE_SOURCE}.
 */
export function elsewhereLines({ branches, moreBranches }: UnpushedElsewhere): readonly string[] {
  const lines = branches.map(
    ({ branch, commits }) =>
      `${commits} ${commits === 1 ? "Commit" : "Commits"} That ${branch} Has`,
  );
  if (moreBranches === 0) return lines;
  const rest = moreBranches === 1 ? "1 More Branch Has" : `${moreBranches} More Branches Have`;
  return [...lines, `${rest} Some Of Them`];
}

/** Why commits that another branch has hold a push: never their number, only what is in them. */
function whyNotElsewhere({ withheld, allRead }: UnpushedElsewhere): string | null {
  const [bad] = withheld;
  const file = bad?.files[0];
  if (bad !== undefined && file !== undefined) {
    const from = bad.branch === null ? "Another Branch" : bad.branch;
    return `${ELSEWHERE_SOURCE}, ${from} Has Commit ${bad.sha.slice(0, 7)}. It Holds \`${file.path}\`: ${file.reason}. If It May Go Out, Push It By Hand.`;
  }
  return allRead
    ? null
    : `${ELSEWHERE_SOURCE}, Other Branches Have Commits That Go Along, And Not All Were Looked Through For Credentials. Look At Them And Push By Hand.`;
}

/**
 * What of `stand` is still true of the files and commits there are now: people
 * push by hand, and agents go on working. The foot and the header both ask this.
 * It is `shipped` only while git says that nothing else stands there, by whatever
 * mode it went: what else stands there may have come after it.
 */
export function stillTrue(
  stand: ShipStand,
  { preflight, isCurrent }: { readonly preflight: ShipPreflight; readonly isCurrent: boolean },
): LeftStand {
  if (stand.kind === "none" || stand.kind === "awaiting") return stand;
  const { ship } = stand;
  if ((stand.kind === "shipped" || stand.kind === "failed") && isOut(ship, preflight))
    return { kind: isCurrent && isClean(preflight) ? "shipped" : "out", ship };
  const { unpushed, unpushedMore, unpushedElsewhere } = preflight;
  // A commit that `origin` has did arrive, whoever sent it. A list that was cut does not say so.
  // One that only another branch has did not get to its own.
  const isElsewhere = preflight.headSha === ship.sha && (unpushedElsewhere?.waiting ?? 0) > 0;
  const isListed = unpushed?.some(({ sha }) => sha === ship.sha) ?? true;
  const waits = unpushedMore === true || isElsewhere || isListed;
  const holds = {
    shipped: false,
    failed: hasMore(preflight),
    stopped: waits,
    unknown: ship.sha === null || waits,
  }[stand.kind];
  return holds ? stand : { kind: "none" };
}

/**
 * What a header can say of it in a word, as the foot says it: what is left of the last ship; else,
 * where nothing is in the way, that there is something to send. `isCut`: not every file is listed.
 * `mayShip`: no turn runs, no question is open, and the log says that no ship runs.
 */
export function shipWord(
  stand: ShipStand,
  {
    preflight,
    isCurrent,
    mode,
    isCut,
    mayShip,
  }: {
    readonly preflight: ShipPreflight | null;
    /** Whether it still says what stands there. */
    readonly isCurrent: boolean;
    readonly mode: StagingMode;
    readonly isCut: boolean;
    readonly mayShip: boolean;
  },
  own: OwnShip | undefined,
): "offer" | "shipped" | "rejected" | "failed" | "shipping" | "awaiting" | "committed" | null {
  if (stand.kind === "awaiting") {
    return own?.how === "runs" && own.id === stand.ship.id ? "shipping" : "awaiting";
  }
  if (preflight === null) return null;
  const left = stillTrue(stand, { preflight, isCurrent });
  switch (left.kind) {
    case "shipped":
      return "shipped";
    case "failed":
      return left.ship.error?.kind === "pushRejected" ? "rejected" : "failed";
    case "stopped":
      return "committed";
    default:
      return mayShip && !isCut && mayGo(preflight, mode) ? "offer" : null;
  }
}

/** Whether something can leave from here, by `mode` or once somebody chooses everything. */
const mayGo = (preflight: ShipPreflight, mode: StagingMode): boolean =>
  whyNever(preflight, mode) === null ||
  (isUnstaged(preflight, mode) && whyNever(preflight, "all") === null);

/** Whether files changed of which the mode sends none, because nobody staged one. */
export const isUnstaged = (preflight: ShipPreflight, mode: StagingMode): boolean =>
  mode === "staged" &&
  preflight.staged.length === 0 &&
  waiting(preflight) === 0 &&
  commitPaths(preflight, "all").length > 0;

/** What is on screen, by the seal that was taken before it was read. */
export interface OnScreen {
  readonly list: string | null;
  /** One for each open file. `failed`: it could not be read, and nothing reads it now. */
  readonly files: readonly { readonly seal: string | null; readonly failed: boolean }[];
  /** Why the preflight or the list could not be read; null while something reads. */
  readonly error: string | null;
  /** Whether something of it is being read. */
  readonly reads: boolean;
}

/** Whether something on screen was not read under the seal that would be sent. */
export const isOld = ({ seal }: ShipPreflight, { list, files }: OnScreen): boolean =>
  list !== seal || files.some((one) => one.seal !== seal);

/**
 * Why the button waits, in words; null when it may be pressed. The order is the
 * order in which a person can do something about it. `candidates` is how many
 * files a commit would hold ({@link commitPaths}), `pushes` whether anything
 * leaves this computer.
 */
export function whyNot(
  preflight: ShipPreflight | null,
  mode: StagingMode,
  message: string,
  screen: OnScreen,
  candidates: number,
  pushes: boolean,
): string | null {
  if (screen.error !== null) return "What Would Be Sent Could Not Be Read. Read It Again.";
  if (preflight === null) return "Reading What Would Be Sent";
  const { seal, blockers, unpushed, unpushedMore, unpushedElsewhere, ahead } = preflight;
  if (seal === undefined || seal === null) {
    return "This Server Cannot Promise That What You Read Is What It Sends. Update It First.";
  }
  if (blockers[0] !== undefined) return blockers[0];
  if (pushes) {
    // A push sends every commit that waits, and not only the new one.
    if (unpushed === undefined)
      return "This Server Does Not Say Which Commits Wait. Update It First.";
    if (unpushed.some(({ withheld }) => withheld.length > 0)) {
      return "An Earlier Commit Holds A File That Looks Like A Credential. If It May Go Out, Push It By Hand.";
    }
    if (unpushed.some(({ files }) => files === null)) {
      return "This Clone Does Not Have The Files Of An Earlier Commit, So Nobody Can Look Into It. Push It By Hand.";
    }
    if (unpushedMore === true) {
      return "More Commits Are Waiting Than Can Be Shown Here. Push Them By Hand.";
    }
    const elsewhere = unpushedElsewhere && whyNotElsewhere(unpushedElsewhere);
    if (elsewhere) return elsewhere;
  }
  // `ahead` counts from the upstream or from where the thread began, the others
  // what the branch on `origin` lacks: a push without a commit needs both.
  const waits = pushes && ahead > 0 && waiting(preflight) > 0;
  if (candidates === 0 && !waits) {
    return mode === "staged" ? "Nothing Is Staged." : "Nothing Changed Since The Last Commit.";
  }
  if (mode === "staged" && isStale(preflight)) {
    return "A Staged File Was Changed Again, And The Page Shows It As It Is Now. Stage It Again, Or Send Everything.";
  }
  if (candidates > 0 && message.trim() === "") return "The Commit Needs A Message.";
  if (screen.files.some(({ failed }) => failed)) {
    return "A File You Opened Could Not Be Read. Read It Again, Or Close It.";
  }
  if (isOld(preflight, screen)) {
    return screen.reads
      ? "Reading The Changes Again"
      : "The Changes Above Are Not What Would Be Sent Now. Read Them Again.";
  }
  return null;
}

/**
 * Why nothing can leave from here by `mode`, however long somebody waits or writes; null when a
 * message and a moment are all that a push may lack.
 */
export function whyNever(preflight: ShipPreflight, mode: StagingMode): string | null {
  const seal = preflight.seal ?? null;
  const count = commitPaths(preflight, mode).length;
  const screen: OnScreen = { list: seal, files: [], error: null, reads: false };
  const why = whyNot(preflight, mode, "x", screen, count, true);
  return why ?? whyNoHead(preflight);
}

/** A push names the commit that it stands on. */
export const whyNoHead = ({ headSha }: ShipPreflight): string | null =>
  headSha ? null : "This Branch Has No Commit To Stand On.";

/** Whether the index holds a file otherwise than the disk does, which is what the page shows. */
function isStale({ staged, unstaged, untracked, skipped }: ShipPreflight): boolean {
  const out = new Set(skipped.map(({ path }) => path));
  const disk = new Set([...unstaged, ...untracked]);
  return staged.some((path) => disk.has(path) && !out.has(path));
}
