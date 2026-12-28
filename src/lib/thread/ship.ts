// How the newest ship of a thread stands, and whether what is on screen may be
// sent. The log is asked and not this window's memory: another window may have
// shipped, and this one may have been closed while it did.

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

function mayRun(ship: ShipRecord, now: number, longest: (step: string) => number): boolean {
  if (ship.end !== null || arrived(ship)) return false;
  const { name, status, at } = ship.step ?? { name: "staging", status: "running", at: ship.at };
  return now - at < (status === "running" ? longest(name) : BETWEEN_STEPS_MS);
}

/**
 * How the ships of `thread` stand at `now`: one that may still run comes before
 * a newer one that ended, which another window may have been refused. `longest`
 * is the most that a step can take ({@link longestStep}).
 */
export function shipStand(
  ships: Iterable<ShipRecord>,
  thread: string,
  now: number,
  longest: (step: string) => number,
): ShipStand {
  const [ship, ...older] = [...ships]
    .filter((one) => one.worker === thread)
    .sort((a, b) => b.seq - a.seq);
  if (ship === undefined) return { kind: "none" };
  const running = [ship, ...older].find((one) => mayRun(one, now, longest));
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

/**
 * Whether what the ship sent is still all there is: its commit is the newest,
 * no commit waits, and no file differs from it but those that are never sent.
 * A ship whose compare page alone failed did send it.
 */
export function isAllShipped(stand: ShipStand, preflight: ShipPreflight | null): boolean {
  if (stand.kind !== "shipped" && stand.kind !== "failed") return false;
  if (stand.ship.pushedRef === null || preflight === null) return false;
  return !hasMore(preflight) && preflight.headSha === stand.ship.sha;
}

/** Whether there is a file to commit or a commit to push. */
function hasMore(preflight: ShipPreflight): boolean {
  return commitPaths(preflight, "all").length > 0 || waiting(preflight) > 0;
}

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
 */
export function stillTrue(stand: ShipStand, preflight: ShipPreflight): ShipStand {
  if (stand.kind === "none" || stand.kind === "awaiting") return stand;
  const { ship } = stand;
  if (isAllShipped(stand, preflight)) return { kind: "shipped", ship };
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
 * What a header can say of it in a word: what is left of the last ship; else, where nothing is in
 * the way, that there is something to send. `mayShip`: no turn runs, and no question is open.
 */
export function shipWord(
  stand: ShipStand,
  preflight: ShipPreflight | null,
  mayShip: boolean,
): "offer" | "shipped" | "rejected" | "failed" | "awaiting" | "committed" | null {
  if (stand.kind === "awaiting") return "awaiting";
  if (preflight === null) return null;
  const left = stillTrue(stand, preflight);
  switch (left.kind) {
    case "shipped":
      return "shipped";
    case "failed":
      return left.ship.error?.kind === "pushRejected" ? "rejected" : "failed";
    case "stopped":
      return "committed";
    default:
      return mayShip && hasMore(preflight) ? "offer" : null;
  }
}

/** What is on screen, by the seal that was taken before it was read. */
export interface OnScreen {
  readonly list: string | null;
  /** One for each open file. `failed`: it could not be read, and nothing reads it now. */
  readonly files: readonly { readonly seal: string | null; readonly failed: boolean }[];
  /** Why the preflight or the list could not be read; null while something reads. */
  readonly error: string | null;
}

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
  if (screen.list !== seal || screen.files.some((one) => one.seal !== seal)) {
    return "Reading The Changes Again";
  }
  return null;
}

/** Whether the index holds a file otherwise than the disk does, which is what the page shows. */
function isStale({ staged, unstaged, untracked, skipped }: ShipPreflight): boolean {
  const out = new Set(skipped.map(({ path }) => path));
  const disk = new Set([...unstaged, ...untracked]);
  return staged.some((path) => disk.has(path) && !out.has(path));
}
