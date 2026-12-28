// The way out of the house: what a ship would send, by name, and the button that sends it.
//
// Its words come from the preflight alone, and a press sends what they name or nothing (`whyNot`).
// Whether an earlier ship may still run is asked of the log (`stand`), for another window may have
// begun it; what this window did is known here first (`ownStand`). Nothing here retries by itself.

import "#styles/ship.css";
import {
  Fragment,
  type RefObject,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Counts, NUMBER } from "#components/panel/Counts";
import { CausalRecord } from "#components/ship/CausalRecord";
import { ShipLead } from "#components/ship/ShipLead";
import {
  ERROR_TITLES,
  openComparePage,
  overflowTabStop,
  remedyInstructions,
  shellSafeBranch,
  useGitCopy,
} from "#components/ship/ShipPanel";
import { CodeText } from "#components/ui/CodeText";
import { Menu, type MenuEntry } from "#components/ui/Menu";
import { ARMING_DELAY_MS, useArmed } from "#hooks/useArmed";
import type { Changes } from "#hooks/useChanges";
import { useHandOff } from "#hooks/useHandOff";
import { type ShipProgressRow, stopAwaiting, type UseShipReturn, useShip } from "#hooks/useShip";
import { escapeForDisplay, escapePathForDisplay, spellInvisibleInCode } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clock } from "#lib/recorder/clock";
import { emptyRecordMessage } from "#lib/ship-causal";
import { plainLead, splitLead } from "#lib/ship-lead";
import { DESKTOP_ONLY_REASON, hasCapability } from "#lib/tauri";
import {
  commitPaths,
  ELSEWHERE_SOURCE,
  elsewhereLines,
  isOld,
  isOut,
  isUnstaged,
  type LeftStand,
  type LogLack,
  leavesRest,
  type OnScreen,
  type OwnShip,
  overBy,
  type ShipRecord,
  type ShipStand,
  stillTrue,
  waiting,
  whyNever,
  whyNoHead,
  whyNot,
} from "#lib/thread/ship";
import type { ThreadRow } from "#lib/thread/threads";
import { useCompose } from "#store/compose";
import { useLink } from "#store/link";
import { useOwnShips } from "#store/own-ships";
import type { ShipPreflight, ShipRemedy, StagingMode, UnpushedCommit } from "#store/types";

type Head = RefObject<HTMLHeadingElement | null>;

/** What a press asks for. */
type Deed = "commit" | "push" | "compare";

/** What stood on the screen when the button was pressed. */
interface Sent {
  readonly deed: Deed;
  readonly preflight: ShipPreflight;
  readonly mode: StagingMode;
  readonly message: string;
}

const NONE: ShipStand = { kind: "none" };

/** The row that stands for an attempt whose answer was lost (`useShip`). */
const LOST = "Awaiting Confirmation";

const READING = "Reading The Changes Again";

const TITLES: ReadonlyMap<string, string> = new Map(
  Object.entries({ ...ERROR_TITLES, workerNotFound: "Thread Not Found" }),
);

/** What a server and the Ship page call otherwise than this page does: a worker is a thread, and a button here reads again. */
const HERE: ReadonlyMap<string, string> = new Map([
  ["Worker", "Thread"],
  ["Refresh Preflight", "Read Again"],
]);

/** `text` in the words of this page. What stands in backticks is a name, and stays. */
const inOurWords = (text: string): string =>
  splitLead(text)
    .map((part) =>
      part.code
        ? `\`${part.text}\``
        : part.text.replace(/\b(?:Worker|Refresh Preflight)\b/g, (one) => HERE.get(one) ?? one),
    )
    .join("");

/** A sentence of the server, spelled, with its names as code. */
function Lead({ text }: { readonly text: string }): React.ReactElement {
  return <ShipLead text={inOurWords(text)} />;
}

const REMEDIES: ReadonlyMap<string, ShipRemedy> = new Map(
  (["fetchAndRebase", "reAuthenticate", "configureIdentity"] as const).map((one) => [one, one]),
);

const short = (sha: string): string => escapeForDisplay(sha.slice(0, 7));

const files = (count: number): string =>
  `${NUMBER.format(count)} ${count === 1 ? "File" : "Files"}`;

/** The words of a button are its deed, and come from what is there now. */
function wordsOf(deed: Deed, candidates: number, commits: number): string {
  const page = deed === "compare" ? " And Open Compare Page" : "";
  if (candidates === 0) return `Push ${pluralize("Commit", commits)}${page}`;
  if (deed === "commit") return `Commit ${files(candidates)}`;
  return `Commit ${files(candidates)}${deed === "compare" ? `, Push${page}` : " And Push"}`;
}

// ── The steps ──────────────────────────────────────

interface Step {
  /** The row of the log that tells how it goes. */
  readonly row: string;
  readonly label: string;
  /** What runs; null for what is no command. */
  readonly command: string | null;
}

/** What a press runs, in its order, with the commands git is given. */
function stepsOf({ deed, preflight, mode }: Omit<Sent, "message">): readonly Step[] {
  const { branch, headSha } = preflight;
  const commits = commitPaths(preflight, mode).length > 0;
  const steps: Step[] = [];
  if (commits && mode === "all")
    steps.push({ row: "staging", label: "Stage", command: "git add (Every File Not Skipped)" });
  if (commits) {
    const command = mode === "all" ? "git commit" : "git commit (Already-Staged Index)";
    steps.push({ row: "commit", label: "Commit", command });
  }
  if (deed !== "commit") {
    const sha = commits || !headSha ? "<commit>" : headSha.slice(0, 7);
    steps.push(
      { row: "push", label: "Push", command: `git push origin ${sha}:refs/heads/${branch}` },
      { row: "push", label: "Track", command: `git branch --set-upstream-to=origin/${branch}` },
    );
  }
  if (deed === "compare") steps.push({ row: "compare", label: "Compare Page Link", command: null });
  return steps;
}

const COUNTED = ["No", "One", "Two", "Three", "Four", "Five"];

type How = ShipProgressRow["status"] | "later";

const HOW: Readonly<Record<How, string>> = {
  later: "",
  running: " \u2014 In Progress",
  ok: " \u2014 Done",
  error: " \u2014 Failed",
};

/** A ring, a turning arc, a disc with a hook, a ring with a cross. */
function Mark({ how }: { readonly how: How }): React.ReactElement {
  return (
    <svg className="ship-mark" data-how={how} viewBox="0 0 14 14" aria-hidden="true">
      <circle cx="7" cy="7" r="5.25" />
      {how === "ok" && <path d="M4.5 7.25 6.25 9 9.5 5.25" />}
      {how === "error" && <path d="M5.25 5.25l3.5 3.5M8.75 5.25l-3.5 3.5" />}
    </svg>
  );
}

/** A long name that may go on in the next line after each of its parts, and is copied without a break. */
function Parts({ text }: { readonly text: string }): React.ReactElement {
  return (
    <>
      {text.split(/(?<=[/:])/).map((part, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a part has no other name than its place
        <Fragment key={index}>
          {index > 0 && <wbr />}
          {part}
        </Fragment>
      ))}
    </>
  );
}

function StepList({
  steps,
  rows = null,
}: {
  readonly steps: readonly Step[];
  /** What the log said of them so far; null where nothing was sent. */
  readonly rows?: readonly ShipProgressRow[] | null;
}): React.ReactElement {
  const said = new Map(rows?.map((row) => [row.step, row]));
  // A step that this window does not know is one all the same.
  const known = new Set(["staging", "commit", "push", "compare", LOST]);
  const others = [...said.values()].filter(({ step }) => !known.has(step));
  const all = [...steps, ...others.map(({ step }) => ({ row: step, label: step, command: null }))];
  const commit = said.get("commit");
  // Once there is a commit the push has a name for it.
  const made = (commit?.status === "ok" && commit.detail?.slice(0, 7)) || "<commit>";
  // The first that has not ended is the one that runs, also before the log says so.
  const current =
    rows === null ? undefined : steps.find(({ row }) => said.get(row)?.status !== "ok");
  return (
    <ol className="ship-steps" aria-label="Steps">
      {all.map(({ row, label, command }) => {
        const { status = null, detail = null } = said.get(row) ?? {};
        // The branch follows its upstream only once the push has arrived.
        const isAfter = label === "Track";
        const waits = status === null || (isAfter && status === "running");
        const how: How = !waits ? status : label === current?.label ? "running" : "later";
        return (
          <li key={label}>
            <Mark how={how} />
            <span className="ship-step">
              {escapeForDisplay(label)}
              <span className="sr-only">{HOW[how]}</span>
            </span>
            {command !== null && (
              <code dir="ltr">
                <Parts text={escapeForDisplay(command.replace("<commit>", made))} />
              </code>
            )}
            {detail !== null && !isAfter && (
              <span className="said">
                {status === "error" ? <Lead text={detail} /> : detailOf(row, detail)}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

const detailOf = (row: string, detail: string): string =>
  row === "commit" ? short(detail) : escapeForDisplay(detail);

/** What the running step does, in words. */
function doing(steps: readonly Step[], rows: readonly ShipProgressRow[], sent: Sent): string {
  const said = new Map(rows.map(({ step, status }) => [step, status]));
  const at = steps.find(({ row }) => said.get(row) !== "ok") ?? steps.at(-1);
  const count = files(commitPaths(sent.preflight, sent.mode).length);
  switch (at?.row) {
    case "staging":
      return `Staging ${count}`;
    case "commit":
      return `Committing ${count}`;
    case "push":
      return `Pushing To ${escapeForDisplay(sent.preflight.host ?? "origin")}`;
    default:
      return "Making The Compare Page Link";
  }
}

// ── What a ship left ───────────────────────────────

/**
 * How the last ship of this window stands, as the log would tell it: git answered here before the log
 * did, and an error may have reached no log at all.
 */
function ownStand(
  { state, shipId, result, error, progress }: UseShipReturn,
  sent: Sent | null,
): ShipStand {
  if (shipId === null || sent === null || (state !== "settled" && state !== "failed")) return NONE;
  const told = (name: string): string | null =>
    progress.findLast(({ step, status }) => step === name && status === "ok")?.detail ?? null;
  const pushedRef = result?.pushedRef ?? told("push");
  const ship: ShipRecord = {
    id: shipId,
    worker: sent.preflight.workerId,
    seq: 0,
    at: 0,
    end: 0,
    endSeq: null,
    ok: state === "settled",
    sha: result?.commitSha ?? told("commit") ?? sent.preflight.headSha ?? null,
    step: null,
    pushedRef,
    url: result?.prUrl ?? null,
    error:
      state === "failed"
        ? (error ?? { kind: null, message: null, remedy: null, output: null })
        : null,
  };
  if (state === "failed") return { kind: "failed", ship };
  if (result?.asShown === false) return { kind: "stopped", ship };
  return pushedRef === null ? NONE : { kind: "shipped", ship };
}

/**
 * What of the last ship is still true. `isUnread`: nothing was read since it ended, so nobody knows
 * what stands there now; but `isWhole`, by git's own answer: all went out, and nothing came after it.
 */
function leftBy(
  own: ShipStand,
  stand: ShipStand,
  { preflight, isCurrent }: Pick<Changes, "preflight" | "isCurrent">,
  isUnread: boolean,
  isWhole: boolean,
): LeftStand {
  if (isUnread || preflight === null) {
    if (own.kind !== "none" && own.ship.pushedRef !== null)
      return { kind: isWhole ? "shipped" : "out", ship: own.ship };
    if (own.kind !== "none" || preflight === null) return own;
  }
  const known = { preflight, isCurrent };
  const logged = stand.kind === "awaiting" ? NONE : stillTrue(stand, known);
  const mine = stillTrue(own, known);
  if (logged.kind === "shipped" || mine.kind === "none") return logged;
  return mine;
}

/** A message as git tidies every one: no space at the end of a line, one blank line for several. */
const tidied = (message: string): string =>
  message
    .replaceAll(/[^\S\n]+$/gm, "")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();

/**
 * The message of a commit as git kept it, where that is another than was sent, with the words over it;
 * else null. Swarm's own trailers are named under the field, and are no surprise. Lines under all that
 * was sent are a hook's: git adds none by itself. Of any other change nobody here knows who made it.
 */
function keptMessage(
  kept: string | undefined,
  sent: string,
): { readonly words: string; readonly message: string } | null {
  if (kept === undefined) return null;
  const [now, was] = [tidied(kept), tidied(sent)];
  const isWhole = now.startsWith(was);
  const added = (isWhole ? now.slice(was.length) : now)
    .replace(/^Swarm-Seq-Range: .*$/m, "")
    .replace(/^Co-Authored-By: .*$/im, "");
  if (isWhole && added.trim() === "") return null;
  const words = isWhole ? "A Hook Of Git Added To Its Message. It Reads:" : "Git Kept It As:";
  return { words, message: kept };
}

/** The last step of a ship whose end nobody has told, with its time where the log has it. */
function lastWords({ step, at }: ShipRecord): string {
  const { name, status, at: when } = step ?? { name: "staging", status: "running", at };
  const words = new Map([
    ["staging", { running: "Staging Began", ok: "The Files Were Staged", error: "Staging Failed" }],
    [
      "commit",
      { running: "The Commit Began", ok: "The Commit Was Made", error: "The Commit Was Refused" },
    ],
    ["push", { running: "The Push Began", ok: "The Push Arrived", error: "The Push Was Refused" }],
  ]).get(name);
  const said = words?.[status] ?? `Its Last Step Was ${escapeForDisplay(name)}`;
  return `${said} At ${clock(when)}.`;
}

/** What may have happened by now, by the last step that was heard of. */
function mayHave(step: string | undefined, isDone: boolean): string {
  if (step === "push")
    return "The Push Was Sent And Nobody Has Said How It Ended. It May Have Arrived.";
  if (step === "compare")
    return "The Push Arrived. Nobody Has Said Whether The Compare Page Link Was Made.";
  return step === "commit" && isDone
    ? "A Push May Follow Any Moment."
    : "The Commit Was Asked For And Nobody Has Said How It Ended. It May Have Been Made.";
}

// ── The room ───────────────────────────────────────

/**
 * The room of the foot. What goes in it with the focus gives that to the heading (`keepInTab`);
 * the text box of a foot that goes as a whole has it again in the next one.
 */
function Room({
  thread,
  state,
  children,
}: {
  readonly thread: string;
  /** How it stands, for whoever does not see it. */
  readonly state: string;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const ref = useRef<HTMLElement>(null);
  useHandOff(ref, `ship:${thread}`);
  return (
    <section ref={ref} className="ship" aria-label="Ship">
      {children}
      <p role="status" className="sr-only">{`Shipping: ${state}`}</p>
    </section>
  );
}

// ── The notice ─────────────────────────────────────

function GitOutput({ output }: { readonly output: string }): React.ReactElement {
  const { copies, copy } = useGitCopy();
  return (
    <>
      <section aria-label="Git Output" ref={overflowTabStop} className="ship-output">
        <pre>
          <CodeText text={spellInvisibleInCode(output)} />
        </pre>
      </section>
      <button type="button" className="button ship-copy" onClick={() => void copy(output)}>
        {/* Both words take the room of the longer one, and the one that is not seen is not named. */}
        <span data-off={copies === null ? undefined : ""}>Copy Git Output</span>
        <span data-off={copies === null ? "" : undefined}>Copied</span>
      </button>
      <span role="status" className="sr-only">
        {copies !== null && <span key={copies}>Git Output Copied.</span>}
      </span>
    </>
  );
}

/** The way out of a rejected push, as a sentence for the thread. */
const askToRebase = (branch: string): string =>
  `The push was rejected because origin has commits this branch does not have. Fetch, rebase this branch onto origin/${branch}, run the tests, and tell me when it is ready. Do not push.`;

/** What failed, what git said of it, and what to do: from this window's memory or from the log. */
function Failure({
  error: { kind, message, remedy, output },
  thread,
  preflight,
  aimed,
  onDraft,
  onRead,
}: {
  readonly error: NonNullable<ShipRecord["error"]>;
  readonly thread: ThreadRow;
  readonly preflight: ShipPreflight | null;
  /** Where `origin` led when it was pressed; null for a ship of which only the log tells. */
  readonly aimed: string | null;
  readonly onDraft: () => void;
  readonly onRead: () => void;
}): React.ReactElement {
  const known = REMEDIES.get(remedy ?? "");
  const where = preflight?.remote ?? null;
  const way = known === undefined ? null : remedyInstructions(known, preflight);
  const ask = (): void => {
    const { drafts, setDraft } = useCompose.getState();
    const key = `thread:${thread.id}` as const;
    const [was, text] = [drafts.get(key) ?? "", askToRebase(shellSafeBranch(preflight?.branch))];
    if (!was.includes(text))
      setDraft(key, was.trim() === "" ? text : `${was.trimEnd()}\n\n${text}`);
    onDraft();
  };
  return (
    <>
      <strong>{TITLES.get(kind ?? "") ?? ERROR_TITLES.unknown}</strong>
      <p className="ship-lead">
        <Lead
          text={
            message ??
            "The Ship Failed Without Saying Why \u2014 Read The Changes Again To See What Landed."
          }
        />
      </p>
      {aimed !== null && where !== null && where !== aimed && (
        <p className="ship-lead">
          origin Leads To <code dir="ltr">{escapeForDisplay(where)}</code> Now.
        </p>
      )}
      {output !== null && <GitOutput output={output} />}
      {way !== null && (
        <>
          <p>
            <Lead text={way.hint} />
          </p>
          <code className="ship-command">{way.command}</code>
        </>
      )}
      <div className="acts">
        {known === "fetchAndRebase" && thread.open !== false && (
          <button type="button" className="button" onClick={ask}>
            Put This In The Message Box
          </button>
        )}
        <button type="button" className="button plain" onClick={onRead}>
          Read Again
        </button>
      </div>
    </>
  );
}

/**
 * What the last ship left, over what would be sent now. `fresh` is what this window just heard: the
 * notice comes into view once for it, and takes the focus that the press left on the heading.
 */
function Notice({
  title,
  isBad,
  fresh,
  headRef,
  children,
}: {
  readonly title: string;
  readonly isBad: boolean;
  readonly fresh: unknown;
  readonly headRef: Head;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const toldRef = useRef<unknown>(null);
  useLayoutEffect(() => {
    const notice = ref.current;
    if (notice === null || fresh === null || toldRef.current === fresh) return;
    toldRef.current = fresh;
    notice.scrollIntoView({ block: "nearest" });
    const at = document.activeElement;
    if (at === null || at === document.body || at === headRef.current)
      notice.focus({ preventScroll: true });
  }, [fresh, headRef]);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is for fields, and this holds words and at most three buttons
    <div
      ref={ref}
      role="group"
      aria-label={title}
      tabIndex={-1}
      className="ship-notice"
      data-bad={isBad ? "" : undefined}
    >
      {children}
    </div>
  );
}

/** What the last ship left, where it left something. */
type Leaving = Exclude<LeftStand, { readonly kind: "none" }>;

function noticeTitle({ kind, ship }: Leaving): string {
  switch (kind) {
    case "out":
      return "What Went Out";
    case "failed":
      return TITLES.get(ship.error?.kind ?? "") ?? ERROR_TITLES.unknown;
    case "stopped":
      return "Committed, Not Pushed";
    default:
      return "Nobody Recorded How The Last Push Ended.";
  }
}

/** The one notice of the last ship: its error, or how far it came. */
function LeftOver({
  stand: { kind, ship },
  stand,
  fresh,
  headRef,
  ...told
}: {
  readonly stand: Leaving;
  readonly fresh: unknown;
  readonly headRef: Head;
} & Omit<React.ComponentProps<typeof Failure>, "error">): React.ReactElement {
  return (
    <Notice title={noticeTitle(stand)} isBad={ship.error !== null} {...{ fresh, headRef }}>
      {ship.error !== null ? (
        <Failure error={ship.error} {...told} />
      ) : kind === "stopped" ? (
        <>
          <strong>Committed, Not Pushed</strong>
          {ship.sha !== null && <code>{short(ship.sha)}</code>}
          {fresh !== null && (
            <p className="ship-lead">
              A Commit Hook Changed The Files Or The Message. Read Them Again Before You Push.
            </p>
          )}
        </>
      ) : (
        <p className="ship-lead">
          Nobody Recorded How The Last Push Ended. What Stands Below Was Read Just Now.
        </p>
      )}
    </Notice>
  );
}

// ── What would be sent ─────────────────────────────

/** A path or a branch, which is read from the left whatever it is made of. */
function Name({ path }: { readonly path: string }): React.ReactElement {
  return <code dir="ltr">{escapePathForDisplay(path)}</code>;
}

/** The files of a commit that the list above does not show as they are sent, each with why. */
function unseenOf({ preflight, mode, list, open }: Changes): {
  readonly gone: readonly string[];
  readonly back: readonly string[];
  readonly dark: readonly { readonly path: string; readonly why: string }[];
} {
  const gone = preflight?.gone ?? [];
  const back: string[] = [];
  const dark: { path: string; why: string }[] = [];
  if (preflight === null || list === null) return { gone, back, dark };
  const listed = new Map(list.files.map((file) => [file.path, file]));
  const isBehindOne = (path: string): boolean =>
    [...path.matchAll(/\//g)].some(({ index }) => listed.has(path.slice(0, index)));
  const before = new Set(list.files.map(({ previousPath }) => previousPath));
  const taken = new Set(gone);
  for (const path of commitPaths(preflight, mode)) {
    if (taken.has(path)) continue;
    const file = listed.get(path);
    if (file !== undefined) {
      const one = open.get(path);
      if (file.withheld !== null) dark.push({ path, why: file.withheld });
      else if (file.binary) dark.push({ path, why: "Binary" });
      else if (one?.patch?.truncated === true)
        dark.push({ path, why: "Cut After Its First Lines" });
      continue;
    }
    if (before.has(path)) continue;
    const lack = list.notCompared.find(
      (one) => path === one.path || path.startsWith(`${one.path}/`),
    );
    if (lack !== undefined) dark.push({ path, why: lack.why });
    // A folder is no file of git's: what the list calls by its name is a link.
    else if (isBehindOne(path)) dark.push({ path, why: "Behind A Link" });
    else if (!list.truncated) back.push(path);
  }
  return { gone, back, dark };
}

/** A commit that goes along, its whole message behind its subject. */
function Waiting({
  commit: { sha, subject, message, files: count, withheld },
}: {
  readonly commit: UnpushedCommit;
}): React.ReactElement {
  const [isOpen, setOpen] = useState(false);
  const id = useId();
  const hasMore = message.trim() !== subject.trim();
  return (
    <li>
      <span className="ship-commit">
        <span dir="auto">{escapeForDisplay(subject)}</span>
        <span className="ship-one">
          <code>{short(sha)}</code>
          {count !== null && <span className="said">{files(count)}</span>}
          {hasMore && (
            <button
              type="button"
              aria-expanded={isOpen}
              aria-controls={isOpen ? id : undefined}
              aria-label={`Whole Message Of ${short(sha)}`}
              onClick={() => setOpen(!isOpen)}
            >
              {isOpen ? "Close Message" : "Whole Message"}
            </button>
          )}
        </span>
      </span>
      {isOpen && (
        <pre id={id} className="ship-words">
          <CodeText text={spellInvisibleInCode(message)} />
        </pre>
      )}
      {count === null && <p className="said">Its Files Are Not In This Clone</p>}
      <Credentials files={withheld} />
    </li>
  );
}

/** Files of a commit that is made already, which would have been kept out of one that is made here. */
function Credentials({
  files: held,
}: {
  readonly files: UnpushedCommit["withheld"];
}): React.ReactElement | null {
  if (held.length === 0) return null;
  return (
    <ul className="ship-bad">
      {held.map(({ path, reason }) => (
        <li key={path}>
          <Name path={path} />
          <span>{escapeForDisplay(reason.replace(/^Skipped \u2014 /, ""))}</span>
        </li>
      ))}
    </ul>
  );
}

function Holds({ changes }: { readonly changes: Changes }): React.ReactElement | null {
  const { preflight, mode } = changes;
  if (preflight === null) return null;
  const count = commitPaths(preflight, mode).length;
  const commits = waiting(preflight);
  const { diffStat, unpushed = [], unpushedElsewhere: elsewhere } = preflight;
  const { gone, back, dark } = unseenOf(changes);
  return (
    <>
      {count > 0 && (
        <p>
          {`${files(count)} `}
          <Counts {...diffStat} />
        </p>
      )}
      <ul>
        {gone.map((path) => (
          <li key={`gone ${path}`}>
            <Name path={path} />
            <span className="said">Deleted</span>
          </li>
        ))}
        {back.map((path) => (
          <li key={`back ${path}`}>
            <Name path={path} />
            <span className="said">Back To Where It Began</span>
          </li>
        ))}
      </ul>
      {dark.length > 0 && (
        <>
          <p>{`${NUMBER.format(dark.length)} Of Them Cannot Be Read Here`}</p>
          <ul>
            {dark.map(({ path, why }) => (
              <li key={path}>
                <Name path={path} />
                <span className="said">{`Not Shown Above: ${escapeForDisplay(why)}`}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {commits > 0 && (
        <p>
          {count === 0
            ? pluralize("Commit", commits)
            : `And ${pluralize("Earlier Commit", commits)}:`}
        </p>
      )}
      {unpushed.length > 0 && (
        <ul>
          {unpushed.map((commit) => (
            <Waiting key={commit.sha} commit={commit} />
          ))}
        </ul>
      )}
      {elsewhere !== undefined && elsewhere.waiting > 0 && (
        <>
          <p>{ELSEWHERE_SOURCE}</p>
          <ul>
            {elsewhereLines(elsewhere).map((line) => (
              <li key={line}>{escapeForDisplay(line)}</li>
            ))}
            {elsewhere.withheld.map(({ sha, subject, files: held }) => (
              <li key={sha}>
                <span className="ship-commit">
                  <span dir="auto">{escapeForDisplay(subject)}</span>
                  <code>{short(sha)}</code>
                </span>
                <Credentials files={held} />
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** What stays here, each file with its reason. */
function LeftOut({
  preflight: { skipped },
}: {
  readonly preflight: ShipPreflight;
}): React.ReactElement | null {
  if (skipped.length === 0) return null;
  return (
    <div>
      <dt>Left Out</dt>
      <dd>
        <ul>
          {skipped.map(({ path, reason }) => (
            <li key={path}>
              <Name path={path} />
              <span className="said">{escapeForDisplay(reason)}</span>
            </li>
          ))}
        </ul>
      </dd>
    </div>
  );
}

/** From where to where, what goes and what stays. */
function Names({ changes }: { readonly changes: Changes }): React.ReactElement | null {
  const { preflight } = changes;
  if (preflight === null) return null;
  const { branch, headSha, remote, host, upstream, behind } = preflight;
  return (
    <dl className="ship-names">
      <div>
        <dt>From</dt>
        <dd>
          <code dir="ltr">{escapeForDisplay(branch)}</code>
          {headSha && <code>{short(headSha)}</code>}
        </dd>
      </div>
      <div>
        <dt>To</dt>
        <dd>
          {remote === null ? (
            "No Remote"
          ) : (
            <>
              <span>{host === null ? "origin" : `origin, ${escapeForDisplay(host)}`}</span>
              <code dir="ltr">{escapeForDisplay(branch)}</code>
              {upstream === null && <span className="said">New There</span>}
              {/* `origin` can be made to lead elsewhere on the same host: the whole address tells. */}
              <p>
                <code dir="ltr">
                  <Parts text={escapeForDisplay(remote)} />
                </code>
              </p>
            </>
          )}
          {behind > 0 && (
            <p className="ship-behind">
              <strong>{`${pluralize("Commit", behind)} Behind`}</strong>{" "}
              <span>Origin Has Commits This Branch Does Not Have. The Push Will Be Refused.</span>
            </p>
          )}
        </dd>
      </div>
      <div>
        <dt>Holds</dt>
        <dd>
          <Holds changes={changes} />
        </dd>
      </div>
      <LeftOut preflight={preflight} />
    </dl>
  );
}

/** What goes in: everything, or what somebody staged by hand. */
function ModeChoice({ changes }: { readonly changes: Changes }): React.ReactElement | null {
  const name = useId();
  const { preflight, mode, setMode } = changes;
  // Also when nothing is staged any more: the way back has to stay.
  if (preflight === null || (preflight.staged.length === 0 && mode === "all")) return null;
  return (
    <fieldset className="ship-mode">
      <legend>What Goes In</legend>
      {(
        [
          ["all", "Everything"],
          ["staged", "Only What Is Staged"],
        ] as const
      ).map(([one, words]) => (
        <label key={one}>
          <input
            type="radio"
            name={name}
            className="sr-only"
            checked={mode === one}
            onChange={() => setMode(one)}
          />
          {words}
        </label>
      ))}
    </fieldset>
  );
}

/** How long the first line of a message may be before most lists of commits cut it. */
const FIRST_LINE = 72;

function Message({ ship }: { readonly ship: UseShipReturn }): React.ReactElement {
  const id = useId();
  const noteId = useId();
  const { length } = [...(ship.message.split("\n", 1)[0] ?? "")];
  return (
    <div className="ship-field">
      <label htmlFor={id}>Commit Message</label>
      {length > FIRST_LINE && <span>{`${length} Letters In The First Line`}</span>}
      <textarea
        id={id}
        rows={3}
        dir="auto"
        spellCheck
        aria-describedby={noteId}
        value={ship.message}
        onChange={({ currentTarget }) => ship.setMessage(currentTarget.value)}
      />
      <p id={noteId}>
        Swarm Adds Swarm-Seq-Range (When Determinable) And Co-Authored-By (When Configured).
      </p>
    </div>
  );
}

/** What the compare page would say, which waits for nobody. */
function Summary({ ship }: { readonly ship: UseShipReturn }): React.ReactElement {
  const id = useId();
  const whyId = useId();
  const { aiProse, aiProseState, aiProseError, context, contextState } = ship;
  // It goes from the page straight to Anthropic.
  const canWrite = hasCapability("localAiChat");
  const isWriting = aiProseState === "generating";
  return (
    <details className="ship-summary">
      <summary>Summary For The Compare Page</summary>
      <div className="ship-field">
        <label htmlFor={id}>What Changed And Why</label>
        <textarea
          id={id}
          rows={3}
          dir="auto"
          spellCheck
          value={aiProse ?? ""}
          placeholder="The Record Below Goes With It, Also Without A Word Here"
          onChange={({ currentTarget }) => ship.setAiProse(currentTarget.value)}
        />
      </div>
      <div className="acts">
        <button
          type="button"
          className="button"
          disabled={context === null || !canWrite}
          aria-disabled={context === null || !canWrite || isWriting}
          aria-describedby={canWrite ? undefined : whyId}
          onClick={() => {
            if (!isWriting) void ship.regenerateProse();
          }}
        >
          {isWriting
            ? "Writing The Summary"
            : aiProse === null
              ? "Write The Summary With Claude"
              : "Write It Again With Claude"}
        </button>
        {!canWrite && (
          <span id={whyId} className="said">
            {DESKTOP_ONLY_REASON}
          </span>
        )}
        <span role="status" className="sr-only">
          {aiProseState === "ready" && "The Summary Is Written"}
        </span>
        {aiProseState === "failed" && (
          <p role="alert" className="said">
            The Summary Could Not Be Written. The Record Goes Without It.
            {aiProseError !== null && ` ${escapeForDisplay(aiProseError.replace(/\.+$/, ""))}.`}
          </p>
        )}
      </div>
      {context?.turns.length === 0 && contextState !== "failed" ? (
        <p className="said">
          {context.hasUncapturedWebviewActivity
            ? inOurWords(emptyRecordMessage(context))
            : "No Turn Is Recorded For This Range. The Summary Is Written Without One."}
        </p>
      ) : (
        <CausalRecord
          {...{ context, contextState }}
          said="said"
          onRetry={() => void ship.retryContext()}
        />
      )}
    </details>
  );
}

// ── The button ─────────────────────────────────────

/** The other ways, over the button. An entry pressed as soon as it stands there was not read, and does nothing. */
function DoorMenu({
  entries,
  source,
  onClose,
}: {
  readonly entries: readonly MenuEntry[];
  readonly source: HTMLElement;
  readonly onClose: () => void;
}): React.ReactElement {
  const openedRef = useRef(Number.POSITIVE_INFINITY);
  useEffect(() => {
    openedRef.current = performance.now();
  }, []);
  const read = entries.map((entry) => ({
    ...entry,
    // The clock of `useArmed` cannot say it: the menu closes before it runs an entry, which starts that anew.
    run: () => {
      if (performance.now() - openedRef.current >= ARMING_DELAY_MS) entry.run();
    },
  }));
  return (
    <Menu
      label="More Ways To Ship"
      groups={[read]}
      anchor={source.parentElement}
      {...{ source, onClose }}
    />
  );
}

/**
 * The button and its menu. Its `key` is what it would do: another deed is another button, whose half
 * second begins anew, and what was open over the old one is gone with it.
 */
function Door({
  label,
  hold,
  entries,
  onSend,
  children,
}: {
  readonly label: string;
  /** Why it cannot be pressed; null when it can. */
  readonly hold: string | null;
  readonly entries: readonly MenuEntry[];
  readonly onSend: () => void;
  /** What stands beside the reason. */
  readonly children?: React.ReactNode;
}): React.ReactElement {
  const whyId = useId();
  const barRef = useRef<HTMLDivElement>(null);
  const [source, setSource] = useState<HTMLElement | null>(null);
  const { armed, armedNow, round } = useArmed(barRef);
  /** The round that a pointer's press began in. */
  const beganRef = useRef<number | null>(null);
  const isHeld = hold !== null;
  return (
    <div ref={barRef} className="ship-bar">
      {isHeld && (
        <p id={whyId} className="ship-why">
          <Lead text={hold} />
        </p>
      )}
      {children}
      <div className="acts">
        <button
          type="button"
          className="button main"
          disabled={isHeld}
          aria-disabled={isHeld || !armed}
          aria-describedby={isHeld ? whyId : undefined}
          onPointerDown={() => {
            beganRef.current = round.current;
          }}
          onClick={({ detail }) => {
            const began = beganRef.current;
            beganRef.current = null;
            const isOne = detail === 0 || began === round.current;
            if (armedNow.current && isOne) onSend();
          }}
        >
          {label}
        </button>
        <button
          type="button"
          className="quiet"
          aria-label="More Ways To Ship"
          aria-haspopup="menu"
          aria-expanded={source !== null}
          onClick={({ currentTarget }) => setSource(currentTarget)}
        >
          <svg className="ship-more" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 6l4 4 4-4" />
          </svg>
        </button>
      </div>
      {source !== null && <DoorMenu {...{ entries, source }} onClose={() => setSource(null)} />}
    </div>
  );
}

// ── The faces ──────────────────────────────────────

/** The steps of each command, by the one that ends it. */
const STEPS_OF: ReadonlyMap<string, readonly string[]> = new Map([
  ["git_stage_commit", ["commit", "staging"]],
  ["git_push", ["push"]],
  ["ship_compare_url", ["compare"]],
]);

/**
 * What is known of the command whose answer was lost, by what the log says of its steps. This window
 * sends no further one after it, so where the commit's was lost no push was sent.
 */
function lostWords(cmd: string | null, said: ReadonlyMap<string, How>): string {
  if (cmd === "ship_compare_url") return mayHave("compare", false);
  if (cmd === "git_push") {
    return said.get("push") === "ok"
      ? "The Push Arrived, And Its Receipt Did Not Come Yet."
      : mayHave("push", false);
  }
  const how = said.get("commit") ?? said.get("staging");
  const words =
    how === "error"
      ? "The Commit Was Refused."
      : said.get("commit") === "ok"
        ? "The Commit Was Made."
        : mayHave("commit", false);
  return `${words} No Push Was Sent.`;
}

/** A ship whose end nobody has told. There is no button: a second push must not follow a lost answer. */
function Awaiting({
  ship,
  rows,
  own,
  onStop,
}: {
  /** As the log has it; null where only this window knows of it. */
  readonly ship: ShipRecord | null;
  readonly rows: readonly ShipProgressRow[];
  /** What this window knows of it; null for a ship of another one. */
  readonly own: OwnShip | null;
  /** Waits no longer, and reads again. */
  readonly onStop: () => void;
}): React.ReactElement {
  const isUp = useLink(({ up }) => up);
  const step = ship?.step ?? null;
  // The log's own rows, then those that this view heard.
  const said = new Map([
    ...(step === null ? [] : [[step.name, step.status] as const]),
    ...rows.map((row) => [row.step, row.status] as const),
  ]);
  const isLost = own?.how === "lost";
  const isSilent = isLost && !STEPS_OF.get(own.cmd ?? "")?.some((one) => said.has(one));
  const until = own === null ? ship && overBy(ship) : own.until;
  return (
    <>
      {ship !== null && ship.seq > 0 && <p className="said">{lastWords(ship)}</p>}
      {isLost ? (
        <p className="ship-lead">{lostWords(own.cmd, said)}</p>
      ) : (
        own === null && <p className="ship-lead">{mayHave(step?.name, step?.status === "ok")}</p>
      )}
      {until != null && (
        <p className="said">
          {`If Nobody Says It Until ${clock(until)}, What Stands Here Can Be Shipped.`}
        </p>
      )}
      {isSilent && isUp && (
        <div className="acts">
          <p className="said">
            Nothing Was Heard Of It From The Server. If It Never Got There, Reading Again Shows
            That.
          </p>
          <button type="button" className="button" onClick={onStop}>
            Read Again
          </button>
        </div>
      )}
    </>
  );
}

/** What went out, where it stands, and the way to its page. */
function Shipped({
  ship: { sha, pushedRef, url, error },
  kept,
  ...told
}: {
  readonly ship: ShipRecord;
  readonly kept: ReturnType<typeof keptMessage>;
} & Omit<React.ComponentProps<typeof Failure>, "error">): React.ReactElement {
  return (
    <>
      <dl className="ship-names">
        {sha !== null && (
          <div>
            <dt>Commit</dt>
            <dd>
              <code title={escapeForDisplay(sha)}>{short(sha)}</code>
            </dd>
          </div>
        )}
        {pushedRef !== null && (
          <div>
            <dt>Pushed</dt>
            <dd>
              <code dir="ltr">{escapeForDisplay(pushedRef)}</code>
            </dd>
          </div>
        )}
      </dl>
      {kept !== null && (
        <>
          <p className="said">{kept.words}</p>
          <pre className="ship-words">
            <CodeText text={spellInvisibleInCode(kept.message)} />
          </pre>
        </>
      )}
      {url !== null && (
        <div className="acts">
          <button
            type="button"
            className="button"
            title={escapeForDisplay(url)}
            onClick={() => void openComparePage(url)}
          >
            Open Compare Page
          </button>
        </div>
      )}
      {/* What failed after the push. */}
      {error !== null && (
        <div className="ship-notice" data-bad="">
          <Failure error={error} {...told} />
        </div>
      )}
    </>
  );
}

/** Why nothing can be read here, and what to do about it. */
function Unread({
  reason,
  reading,
  onRead,
}: {
  readonly reason: string | null;
  readonly reading: boolean;
  readonly onRead: () => void;
}): React.ReactElement {
  return (
    <div className="acts">
      {reason !== null && (
        <p className="said">
          <Lead text={reason} />
        </p>
      )}
      <button type="button" className="button" aria-busy={reading} onClick={onRead}>
        Read Again
      </button>
    </div>
  );
}

const BUSY = {
  turn: "It Can Be Shipped Once This Turn Has Ended",
  question: "It Can Be Shipped Once You Have Answered",
};

/** Why nothing is read while the window or the server is away. */
function Unwatched(): React.ReactElement {
  const isUp = useLink(({ up }) => up);
  return (
    <p className="ship-lead">
      {isUp
        ? "What Stands There Now Is Read Once You Come Back To This Window."
        : "What Stands There Now Is Read Once The Server Is Back."}
    </p>
  );
}

const UNREADABLE = "What Would Be Sent Could Not Be Read. Read It Again.";

/** Why a log that does not say whether a ship runs holds the next one, and the button that leads on. */
const LACKS = {
  reading: { why: "Reading Whether A Ship Still Runs", way: null },
  short: {
    why: "The Log Is Not Loaded Far Enough Back To Tell Whether A Ship Still Runs.",
    way: "Load Earlier Turns",
  },
  failed: {
    why: "The Log Could Not Be Read, So Nobody Knows Whether A Ship Still Runs.",
    way: "Read The Log Again",
  },
};

/** Why this deed has to wait; null when it need not. */
function holdBy(
  deed: Deed,
  preflight: ShipPreflight,
  mode: StagingMode,
  message: string,
  screen: OnScreen,
): string | null {
  const count = commitPaths(preflight, mode).length;
  const why = whyNot(preflight, mode, message, screen, count, deed !== "commit");
  if (why !== null) return why;
  const lack = whyNoHead(preflight);
  if (lack !== null) return lack;
  return deed === "compare" && !preflight.hostSupportsCompare
    ? "Compare Links Require A GitHub Remote"
    : null;
}

const cutWords = (why: string | null | undefined): string =>
  `Not Every File Could Be Listed, So Nothing Can Be Sent From Here.${why ? ` ${escapeForDisplay(why).replace(/\.$/, "")}.` : ""}`;

/** Everything that would go, by name, and under it the button that sends it. */
function Ready({
  ship,
  changes,
  lack,
  isEnding,
  hasRead,
  onReadLog,
  onSend,
}: {
  readonly ship: UseShipReturn;
  readonly changes: Changes;
  readonly lack: Told["lack"];
  /** The last ship has ended, and the changes are still read again after it. */
  readonly isEnding: boolean;
  /** A notice above has its own way to read again. */
  readonly hasRead: boolean;
  readonly onReadLog: () => void;
  readonly onSend: (sent: Sent) => void;
}): React.ReactElement | null {
  const { preflight, mode, list, reading, read } = changes;
  if (preflight === null) return null;
  if (list?.truncated === true) {
    return (
      <>
        <p className="ship-lead">{cutWords(list.whyTruncated)}</p>
        <ModeChoice changes={changes} />
        <Names changes={changes} />
      </>
    );
  }
  const candidates = commitPaths(preflight, mode).length;
  const screen = onScreen(changes);
  // The button and the entries of its menu: one way out, and the same questions at it.
  const holdOf = (deed: Deed): string | null => {
    if (isEnding) return READING;
    if (lack !== null) return LACKS[lack].why;
    return holdBy(deed, preflight, mode, ship.message, screen);
  };
  const sentBy = (deed: Deed): Sent => ({ deed, preflight, mode, message: ship.message });
  const entryOf = (deed: Deed): MenuEntry => {
    const why = holdOf(deed);
    return {
      label: wordsOf(deed, candidates, waiting(preflight)),
      why: why === null ? undefined : plainLead(escapeForDisplay(inOurWords(why))),
      run: () => onSend(sentBy(deed)),
    };
  };
  const label = wordsOf("push", candidates, waiting(preflight));
  const steps = stepsOf(sentBy("push"));
  const hasFailed = screen.error !== null || screen.files.some(({ failed }) => failed);
  const wayOn = lack === null ? null : LACKS[lack].way;
  return (
    <div className="ship-ready">
      {candidates > 0 && <Message ship={ship} />}
      <ModeChoice changes={changes} />
      <Names changes={changes} />
      <p className="said">
        {`${COUNTED[steps.length] ?? steps.length} Steps, In This Order. Nothing Is Forced, And Nothing Leaves This Computer Before The Push.`}
      </p>
      <StepList steps={steps} />
      {preflight.hostSupportsCompare && <Summary ship={ship} />}
      <Door
        key={`${preflight.seal}|${candidates}|${mode}|${ship.message.trim() === ""}|${label}`}
        hold={holdOf("push")}
        label={label}
        entries={candidates > 0 ? [entryOf("commit"), entryOf("compare")] : [entryOf("compare")]}
        onSend={() => onSend(sentBy("push"))}
      >
        {wayOn !== null && (
          <div className="acts">
            <button type="button" className="button" onClick={onReadLog}>
              {wayOn}
            </button>
          </div>
        )}
        {(hasFailed || (!screen.reads && isOld(preflight, screen))) && !hasRead && (
          <Unread reason={screen.error} {...{ reading }} onRead={() => void read()} />
        )}
      </Door>
    </div>
  );
}

/** What a person can read of what would be sent, by the seals it was read under. */
function onScreen({ seal, open, reading, preflightError, error }: Changes): OnScreen {
  return {
    list: seal,
    files: [...open.values()].map((one) => ({
      seal: one.seal,
      failed: !reading && one.error !== null,
    })),
    error: reading ? null : (preflightError?.message ?? error),
    reads: reading || [...open.values()].some((one) => one.patch === null && one.error === null),
  };
}

/** Why there is nothing to send. */
function nothingWords(preflight: ShipPreflight, mode: StagingMode): string {
  const { staged, skipped } = preflight;
  if (isUnstaged(preflight, mode))
    return `${files(commitPaths(preflight, "all").length)} Not Committed. Stage What Should Go, Or Send Everything.`;
  if (mode === "staged" && staged.length === 0) return "Nothing Is Staged.";
  return skipped.length > 0
    ? "Every File That Changed Is Left Out."
    : "Nothing Changed Since The Last Commit, And No Commit Waits.";
}

function Nothing({ changes }: { readonly changes: Changes }): React.ReactElement | null {
  const { preflight, mode } = changes;
  if (preflight === null) return null;
  return (
    <>
      <p className="ship-lead">{nothingWords(preflight, mode)}</p>
      <ModeChoice changes={changes} />
      <dl className="ship-names">
        <LeftOut preflight={preflight} />
      </dl>
    </>
  );
}

const isEmpty = (preflight: ShipPreflight, mode: StagingMode): boolean =>
  commitPaths(preflight, mode).length === 0 && waiting(preflight) === 0;

/** The heading over what would be sent now: what a moment or a word mends does not make it unready. */
function headingOf(preflight: ShipPreflight, { mode, list }: Changes, lack: Told["lack"]): string {
  const [count, commits] = [commitPaths(preflight, mode).length, waiting(preflight)];
  if (isUnstaged(preflight, mode)) return "Nothing Is Staged";
  if (isEmpty(preflight, mode)) return "Nothing To Ship";
  const isHeld = lack !== null && LACKS[lack].way !== null;
  if (list?.truncated === true || isHeld || whyNever(preflight, mode) !== null)
    return "Not Ready To Ship";
  if (count > 0) return "Ready To Ship";
  return `${pluralize("Commit", commits)} ${commits === 1 ? "Waits" : "Wait"}`;
}

/** What the foot shows, and the words over it. */
type Face =
  | { readonly is: "running"; readonly head: string; readonly steps: readonly Step[] }
  | { readonly is: "awaiting"; readonly head: string; readonly ship: ShipRecord | null }
  | { readonly is: "shipped"; readonly head: string; readonly ship: ShipRecord }
  | {
      readonly is: "busy" | "reading" | "unread" | "unwatched" | "nothing" | "ready";
      readonly head: string;
    }
  | null;

/** The first that fits. `left` is what the last ship left. */
function faceOf(
  { changes, stand, busy, lack }: Pick<Told, "changes" | "stand" | "busy" | "lack">,
  ship: UseShipReturn,
  sent: Sent | null,
  left: LeftStand,
  isUnread: boolean,
  own: OwnShip | undefined,
): Face {
  // What the log brings later stands behind that row.
  const isLost = ship.progress.some(({ step }) => step === LOST);
  if (ship.state === "running" && sent !== null && !isLost) {
    const steps = stepsOf(sent);
    return { is: "running", head: doing(steps, ship.progress, sent), steps };
  }
  const logged = stand.kind === "awaiting" ? stand.ship : null;
  if (ship.state === "running" || (logged !== null && logged.id !== ship.shipId))
    return {
      is: "awaiting",
      head: own?.how === "runs" && own.id === logged?.id ? "Shipping" : LOST,
      ship: logged,
    };
  if (left.kind === "shipped") return { is: "shipped", head: "Shipped", ship: left.ship };
  const { preflight, preflightError, list, error, mode } = changes;
  if (list === null) return null;
  if (preflight === null)
    return preflightError !== null && error === null
      ? { is: "unread", head: "Not Ready To Ship" }
      : null;
  const hasNone = isEmpty(preflight, mode);
  if (hasNone && left.kind === "none" && mode === "all" && list.files.length === 0) return null;
  const head = "Not Ready To Ship";
  if (busy !== null) return hasNone && left.kind === "none" ? null : { is: "busy", head };
  // What went out is known, and what stands there now is not.
  if (left.kind === "out" && (isUnread || (hasNone && !changes.isCurrent))) {
    if (changes.reading) return { is: "reading", head };
    if (isUnread || preflightError !== null) return { is: "unread", head };
    return { is: "unwatched", head };
  }
  return { is: hasNone ? "nothing" : "ready", head: headingOf(preflight, changes, lack) };
}

interface Told {
  readonly thread: ThreadRow;
  readonly changes: Changes;
  /** How the newest ship of the thread stands by the log. */
  readonly stand: ShipStand;
  /** Why the log cannot say that no ship runs; null when it can. */
  readonly lack: LogLack | null;
  /** Reads what is missing: again where that failed, else further back. */
  readonly onReadLog: () => void;
  /** What the thread is at, which no ship may cut into. */
  readonly busy: "turn" | "question" | null;
  /** To the message box, where words now wait. */
  readonly onDraft: () => void;
  /** Somebody asked for the foot elsewhere, and has not been brought to it; `onShip` once they are. */
  readonly toShip: boolean;
  readonly onShip: () => void;
}

/**
 * What this window sent last, and the one way to send something. It asks nothing: only a button that is
 * not held calls it, and `useShip` lets one ship of a thread run at a time.
 */
function useSending(ship: UseShipReturn): {
  readonly sent: Sent | null;
  readonly isEnding: boolean;
  readonly send: (next: Sent) => void;
} {
  const [sent, setSent] = useState<Sent | null>(null);
  /** From the press until the changes were read again after the ship. */
  const [isEnding, setEnding] = useState(false);
  const send = (next: Sent): void => {
    const act = {
      commit: ship.commitOnly,
      push: ship.commitAndPush,
      compare: ship.commitPushAndOpenCompare,
    }[next.deed];
    setSent(next);
    setEnding(true);
    void act().then(() => setEnding(false));
  };
  return { sent, isEnding, send };
}

/**
 * How the work of `thread` stands on its way out, under the list of what it changed: a ship that runs or
 * may still run, what is out, or what would be sent now and the button that sends it.
 */
export function ShipFoot({
  thread,
  changes,
  stand,
  lack,
  onReadLog,
  busy,
  onDraft,
  toShip,
  onShip,
}: Told): React.ReactElement | null {
  const ship = useShip(thread.id, { shown: changes });
  const { sent, isEnding, send } = useSending(ship);
  /** What this window knows of the ship it sent last, also from a view that is gone. */
  const last = useOwnShips(({ ships }) => ships.get(thread.id));
  const headRef = useRef<HTMLHeadingElement>(null);
  const { preflight, read } = changes;

  const own = ownStand(ship, sent);
  // While the ship ends, what was read before its push may still come: then that commit is not the newest,
  // or it waits.
  const isTold = isEnding
    ? preflight !== null && own.kind !== "none" && isOut(own.ship, preflight)
    : preflight !== sent?.preflight;
  const isUnread = own.kind !== "none" && !isTold;
  const hasRest = sent !== null && leavesRest(sent.preflight, sent.mode);
  const left = leftBy(own, stand, changes, isUnread, isEnding && changes.isCurrent && !hasRest);
  const face = faceOf({ changes, stand, busy, lack }, ship, sent, left, isUnread, last);
  const bring = useEffectEvent(() => {
    const head = headRef.current;
    const room = head?.parentElement;
    // To what the header named: how the last ship failed or stopped, else what would be sent.
    const said = left.kind === "failed" || left.kind === "stopped";
    const notice = said ? room?.querySelector<HTMLElement>(".ship-notice") : null;
    (notice ?? head)?.focus({ preventScroll: true });
    room?.scrollIntoView({ block: "start" });
    onShip();
  });
  useEffect(() => {
    if (toShip) bring();
  }, [toShip]);
  if (face === null) return null;

  const isOwn = left.kind !== "none" && left.ship.id === ship.shipId;
  const again = (): void => void read();
  const notice =
    left.kind === "none" || ["running", "awaiting", "shipped"].includes(face.is) ? null : left;
  const told = {
    thread,
    preflight,
    aimed: (isOwn && sent?.preflight.remote) || null,
    onDraft,
    onRead: again,
  };
  const kept = isOwn ? keptMessage(ship.result?.message, sent?.message ?? "") : null;
  const isLast = face.is === "awaiting" && (face.ship === null || face.ship.id === last?.id);
  return (
    <Room
      thread={thread.id}
      state={notice === null || notice.kind === "out" ? face.head : noticeTitle(notice)}
    >
      {notice?.kind === "out" && (
        <Notice title={noticeTitle(notice)} isBad={false} fresh={null} headRef={headRef}>
          <strong>{noticeTitle(notice)}</strong>
          {isOwn && sent?.mode === "staged" && (
            <p className="ship-lead">Only What Was Staged Went Out.</p>
          )}
          <Shipped ship={notice.ship} {...{ kept, ...told }} />
        </Notice>
      )}
      {notice !== null && notice.kind !== "out" && (
        <LeftOver
          stand={notice}
          fresh={isOwn ? (ship.error ?? ship.result) : null}
          {...{ headRef, ...told }}
        />
      )}
      <h3 ref={headRef} tabIndex={-1}>
        {face.head}
      </h3>
      {face.is === "running" && <StepList steps={face.steps} rows={ship.progress} />}
      {face.is === "awaiting" && (
        <Awaiting
          ship={face.ship}
          rows={ship.progress}
          own={(isLast && last) || null}
          onStop={() => stopAwaiting(thread.id)}
        />
      )}
      {face.is === "shipped" && <Shipped ship={face.ship} {...{ kept, ...told }} />}
      {face.is === "busy" && <p className="ship-lead">{BUSY[busy ?? "turn"]}</p>}
      {face.is === "reading" && <p className="ship-lead">{READING}</p>}
      {face.is === "unwatched" && <Unwatched />}
      {face.is === "unread" && (
        <>
          <p className="ship-lead">{UNREADABLE}</p>
          <Unread
            reading={changes.reading}
            reason={changes.preflightError?.message ?? null}
            onRead={again}
          />
        </>
      )}
      {face.is === "nothing" && <Nothing changes={changes} />}
      {face.is === "ready" && (
        <Ready
          {...{ ship, changes, lack, isEnding, onReadLog }}
          hasRead={notice !== null && notice.ship.error !== null}
          onSend={send}
        />
      )}
    </Room>
  );
}
