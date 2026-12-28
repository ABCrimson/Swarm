// The way out of the house: what a ship would send, by name, and the button that sends it.
//
// Its words come from the preflight alone, and a press sends what they name or nothing (`whyNot`).
// Whether an earlier ship may still run is asked of the log (`stand`), for another window may have
// begun it; what this window did is known here first (`ownStand`). Nothing here retries by itself.

import "#styles/ship.css";
import {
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
import { type ShipProgressRow, type UseShipReturn, useShip } from "#hooks/useShip";
import { escapeForDisplay, escapePathForDisplay, spellInvisibleInCode } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { clock } from "#lib/recorder/clock";
import { plainLead } from "#lib/ship-lead";
import { DESKTOP_ONLY_REASON, hasCapability } from "#lib/tauri";
import {
  commitPaths,
  ELSEWHERE_SOURCE,
  elsewhereLines,
  type OnScreen,
  type ShipRecord,
  type ShipStand,
  stillTrue,
  waiting,
  whyNot,
} from "#lib/thread/ship";
import type { ThreadRow } from "#lib/thread/threads";
import { useCompose } from "#store/compose";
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

const TITLES: ReadonlyMap<string, string> = new Map(Object.entries(ERROR_TITLES));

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
            {command !== null && <code dir="ltr">{escapeForDisplay(command)}</code>}
            {detail !== null && !isAfter && (
              <span className="said">
                {status === "error" ? <ShipLead text={detail} /> : detailOf(row, detail)}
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

/** What of the last ship is still true: that it is all out, or the one notice that it left. */
function leftBy(
  own: ShipStand,
  stand: ShipStand,
  preflight: ShipPreflight | null,
  isEnding: boolean,
): ShipStand {
  // What is there now was not read since: what git answered holds.
  if (isEnding || preflight === null) {
    if (own.kind !== "none" && own.ship.pushedRef !== null)
      return { kind: "shipped", ship: own.ship };
    if (own.kind !== "none" || preflight === null) return own;
  }
  const logged = stand.kind === "awaiting" ? NONE : stillTrue(stand, preflight);
  const mine = stillTrue(own, preflight);
  if (logged.kind === "shipped" || mine.kind === "none") return logged;
  return mine;
}

/**
 * The message of a commit where a hook of git added lines to it, as git kept it; else null. Swarm's own
 * trailers are named under the field, and are no surprise.
 */
function keptMessage(kept: string | undefined, sent: string): string | null {
  if (kept === undefined || kept.trimEnd() === sent.trimEnd()) return null;
  if (!kept.startsWith(sent.trimEnd())) return kept;
  const added = kept
    .slice(sent.trimEnd().length)
    .replace(/^Swarm-Seq-Range: .*$/m, "")
    .replace(/^Co-Authored-By: .*$/im, "");
  return added.trim() === "" ? null : kept;
}

/** The last step of a ship whose end nobody has told, with its time where the log has it. */
function lastWords({ step, at }: ShipRecord): string {
  const [name, status, when] = step
    ? [step.name, step.status, step.at]
    : ["staging", "running", at];
  const words = new Map([
    ["staging", ["Staging Began", "The Files Were Staged"]],
    ["commit", ["The Commit Began", "The Commit Was Made"]],
    ["push", ["The Push Began", "The Push Arrived"]],
  ]).get(name);
  const said =
    words?.[status === "running" ? 0 : 1] ?? `Its Last Step Was ${escapeForDisplay(name)}`;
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

// ── Focus ──────────────────────────────────────────

/** What leaves with the focus in it gives it to the heading, which says what stands there now. */
function useToHead(leavingRef: RefObject<HTMLElement | null>, headRef: Head): void {
  useLayoutEffect(() => {
    const leaving = leavingRef.current;
    return () => {
      if (leaving?.contains(document.activeElement)) headRef.current?.focus();
    };
  }, [leavingRef, headRef]);
}

/** The room of the foot. Whoever is in it when it goes is not left on `<body>`. */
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
  onDraft,
  onRead,
}: {
  readonly error: NonNullable<ShipRecord["error"]>;
  readonly thread: ThreadRow;
  readonly preflight: ShipPreflight | null;
  readonly onDraft: () => void;
  readonly onRead: () => void;
}): React.ReactElement {
  const known = REMEDIES.get(remedy ?? "");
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
        <ShipLead
          text={
            message ??
            "The Ship Failed Without Saying Why \u2014 Read The Changes Again To See What Landed."
          }
        />
      </p>
      {output !== null && <GitOutput output={output} />}
      {way !== null && (
        <>
          <p>{way.hint}</p>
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
  fresh,
  headRef,
  children,
}: {
  readonly title: string;
  readonly fresh: unknown;
  readonly headRef: Head;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const toldRef = useRef<unknown>(null);
  useToHead(ref, headRef);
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
    <div ref={ref} role="group" aria-label={title} tabIndex={-1} className="ship-notice">
      {children}
    </div>
  );
}

const noticeTitle = ({ kind, ship }: Exclude<ShipStand, { readonly kind: "none" }>): string =>
  kind === "failed"
    ? (TITLES.get(ship.error?.kind ?? "") ?? ERROR_TITLES.unknown)
    : kind === "stopped"
      ? "Committed, Not Pushed"
      : "Nobody Recorded How The Last Push Ended.";

/** The one notice of the last ship: its error, or how far it came. */
function LeftOver({
  stand: { kind, ship },
  stand,
  fresh,
  headRef,
  ...told
}: {
  readonly stand: Exclude<ShipStand, { readonly kind: "none" }>;
  readonly fresh: unknown;
  readonly headRef: Head;
} & Omit<React.ComponentProps<typeof Failure>, "error">): React.ReactElement {
  return (
    <Notice title={noticeTitle(stand)} {...{ fresh, headRef }}>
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
        <code>{short(sha)}</code>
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
              <span title={escapeForDisplay(remote)}>
                {host === null ? "origin" : `origin, ${escapeForDisplay(host)}`}
              </span>
              <code dir="ltr">{escapeForDisplay(branch)}</code>
              {upstream === null && <span className="said">New There</span>}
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
      <CausalRecord {...{ context, contextState }} onRetry={() => void ship.retryContext()} />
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
  return <Menu label="More Ways To Ship" groups={[read]} {...{ source, onClose }} />;
}

/**
 * The button and its menu. Its `key` is what it would do: another deed is another button, whose half
 * second begins anew, and what was open over the old one is gone with it.
 */
function Door({
  label,
  hold,
  entries,
  headRef,
  onSend,
  children,
}: {
  readonly label: string;
  /** Why it cannot be pressed; null when it can. */
  readonly hold: string | null;
  readonly entries: readonly MenuEntry[];
  readonly headRef: Head;
  readonly onSend: () => void;
  /** What stands beside the reason. */
  readonly children?: React.ReactNode;
}): React.ReactElement {
  const whyId = useId();
  const barRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLButtonElement>(null);
  const [source, setSource] = useState<HTMLElement | null>(null);
  const { armed, armedNow, round } = useArmed(barRef);
  /** The round that a pointer's press began in. */
  const beganRef = useRef<number | null>(null);
  useToHead(barRef, headRef);
  const isHeld = hold !== null;
  // A button that is held keeps no focus, and the page would have it.
  useLayoutEffect(() => {
    if (isHeld && document.activeElement === mainRef.current) headRef.current?.focus();
  }, [isHeld, headRef]);
  return (
    <div ref={barRef} className="ship-bar">
      {isHeld && (
        <p id={whyId} className="ship-why">
          <ShipLead text={hold} />
        </p>
      )}
      {children}
      <div className="acts">
        <button
          ref={mainRef}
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

/** A ship whose end nobody has told. There is no button: a second push must not follow a lost answer. */
function Awaiting({
  ship,
  rows,
  sent,
}: {
  /** As the log has it; null where only this window knows of it. */
  readonly ship: ShipRecord | null;
  readonly rows: readonly ShipProgressRow[];
  /** What this window asked for. */
  readonly sent: Sent | null;
}): React.ReactElement {
  if (ship !== null)
    return (
      <>
        <p className="said">{lastWords(ship)}</p>
        <p className="ship-lead">{mayHave(ship.step?.name, ship.step?.status === "ok")}</p>
      </>
    );
  const { step, status } = rows.findLast((row) => row.step !== LOST) ?? {};
  const isHalf = step !== "push" && step !== "compare" && sent !== null && sent.deed !== "commit";
  if (!isHalf) return <p className="ship-lead">{mayHave(step, status === "ok")}</p>;
  // With the answer the rows may be lost too: how far it came is not known.
  const holds = commitPaths(sent.preflight, sent.mode).length > 0;
  return (
    <p className="ship-lead">
      {holds
        ? "The Commit And The Push Were Asked For And Nobody Has Said How They Ended. The Push May Have Arrived."
        : mayHave("push", false)}
    </p>
  );
}

/** What went out, where it stands, and the way to its page. */
function Shipped({
  ship: { sha, pushedRef, url },
  kept,
  children,
}: {
  readonly ship: ShipRecord;
  readonly kept: string | null;
  /** What failed after the push. */
  readonly children: React.ReactNode;
}): React.ReactElement {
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
          <p className="said">A Hook Of Git Added To Its Message. It Reads:</p>
          <pre className="ship-words">
            <CodeText text={spellInvisibleInCode(kept)} />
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
      {children}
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
          <ShipLead text={reason} />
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

const UNREADABLE = "What Would Be Sent Could Not Be Read. Read It Again.";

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
  if (!preflight.headSha) return "This Branch Has No Commit To Stand On.";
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
  isEnding,
  hasRead,
  headRef,
  onSend,
}: {
  readonly ship: UseShipReturn;
  readonly changes: Changes;
  /** The last ship has ended, and what it left is still being read. */
  readonly isEnding: boolean;
  /** A notice above has its own way to read again. */
  readonly hasRead: boolean;
  readonly headRef: Head;
  readonly onSend: (sent: Sent) => void;
}): React.ReactElement | null {
  const ref = useRef<HTMLDivElement>(null);
  useToHead(ref, headRef);
  const { preflight, mode, list, reading, read } = changes;
  if (preflight === null) return null;
  const candidates = commitPaths(preflight, mode).length;
  const screen = onScreen(changes);
  const holdOf = (deed: Deed): string | null =>
    isEnding ? READING : holdBy(deed, preflight, mode, ship.message, screen);
  const sentBy = (deed: Deed): Sent => ({ deed, preflight, mode, message: ship.message });
  // The button and the entries of its menu: one way out, and the same questions at it.
  const send = (deed: Deed): void => {
    if (holdOf(deed) === null) onSend(sentBy(deed));
  };
  const entryOf = (deed: Deed): MenuEntry => {
    const why = holdOf(deed);
    return {
      label: wordsOf(deed, candidates, waiting(preflight)),
      why: why === null ? undefined : plainLead(escapeForDisplay(why)),
      run: () => send(deed),
    };
  };
  const label = wordsOf("push", candidates, waiting(preflight));
  const steps = stepsOf(sentBy("push"));
  const hasFailed = screen.error !== null || screen.files.some(({ failed }) => failed);
  return (
    <div ref={ref} className="ship-ready">
      {candidates > 0 && <Message ship={ship} />}
      <ModeChoice changes={changes} />
      <Names changes={changes} />
      <p className="said">
        {`${COUNTED[steps.length] ?? steps.length} Steps, In This Order. Nothing Is Forced, And Nothing Leaves This Computer Before The Push.`}
      </p>
      <StepList steps={steps} />
      {preflight.hostSupportsCompare && <Summary ship={ship} />}
      {list?.truncated === true ? (
        <p className="ship-why">{cutWords(list.whyTruncated)}</p>
      ) : (
        <Door
          key={`${preflight.seal}|${candidates}|${mode}|${ship.message.trim() === ""}|${label}`}
          hold={holdOf("push")}
          {...{ label, headRef }}
          entries={candidates > 0 ? [entryOf("commit"), entryOf("compare")] : [entryOf("compare")]}
          onSend={() => send("push")}
        >
          {hasFailed && !hasRead && (
            <Unread reason={screen.error} {...{ reading }} onRead={() => void read()} />
          )}
        </Door>
      )}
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
  };
}

/** Why there is nothing to send. */
function nothingWords({ staged, skipped }: ShipPreflight, mode: StagingMode): string {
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

/** The heading over what would be sent now. */
function headingOf(preflight: ShipPreflight, { mode, list }: Changes): string {
  const [count, commits] = [commitPaths(preflight, mode).length, waiting(preflight)];
  if (count === 0 && commits === 0) return "Nothing To Ship";
  if (preflight.blockers.length > 0 || list?.truncated === true) return "Not Ready To Ship";
  if (count > 0) return "Ready To Ship";
  return `${pluralize("Commit", commits)} ${commits === 1 ? "Waits" : "Wait"}`;
}

/** What the foot shows, and the words over it. */
type Face =
  | { readonly is: "running"; readonly head: string; readonly steps: readonly Step[] }
  | { readonly is: "awaiting"; readonly head: string; readonly ship: ShipRecord | null }
  | { readonly is: "shipped"; readonly head: string; readonly ship: ShipRecord }
  | { readonly is: "busy" | "unread" | "nothing" | "ready"; readonly head: string }
  | null;

/** The first that fits. `left` is what the last ship left. */
function faceOf(
  { changes, stand, busy }: Pick<Told, "changes" | "stand" | "busy">,
  ship: UseShipReturn,
  sent: Sent | null,
  left: ShipStand,
): Face {
  const isLost = ship.progress.at(-1)?.step === LOST;
  if (ship.state === "running" && sent !== null && !isLost) {
    const steps = stepsOf(sent);
    return { is: "running", head: doing(steps, ship.progress, sent), steps };
  }
  const logged = stand.kind === "awaiting" ? stand.ship : null;
  if (ship.state === "running" || (logged !== null && logged.id !== ship.shipId))
    return { is: "awaiting", head: LOST, ship: logged };
  if (left.kind === "shipped") return { is: "shipped", head: "Shipped", ship: left.ship };
  const { preflight, preflightError, list, error, mode } = changes;
  if (list === null) return null;
  if (preflight === null)
    return preflightError !== null && error === null
      ? { is: "unread", head: "Not Ready To Ship" }
      : null;
  const head = headingOf(preflight, changes);
  const isEmpty = head === "Nothing To Ship";
  if (isEmpty && left.kind === "none" && mode === "all" && list.files.length === 0) return null;
  if (busy !== null)
    return isEmpty && left.kind === "none" ? null : { is: "busy", head: "Not Ready To Ship" };
  return { is: isEmpty ? "nothing" : "ready", head };
}

interface Told {
  readonly thread: ThreadRow;
  readonly changes: Changes;
  /** How the newest ship of the thread stands by the log. */
  readonly stand: ShipStand;
  /** What the thread is at, which no ship may cut into. */
  readonly busy: "turn" | "question" | null;
  /** To the message box, where words now wait. */
  readonly onDraft: () => void;
  /** Somebody asked for the foot elsewhere, and has not been brought to it; `onShip` once they are. */
  readonly toShip: boolean;
  readonly onShip: () => void;
}

/** What this window sent last, and the one way to send something. */
function useSending(
  ship: UseShipReturn,
  busy: Told["busy"],
): { readonly sent: Sent | null; readonly isEnding: boolean; readonly send: (next: Sent) => void } {
  const [sent, setSent] = useState<Sent | null>(null);
  /** From the press until all that the ship changed was read again. */
  const [isEnding, setEnding] = useState(false);
  const send = (next: Sent): void => {
    if (busy !== null || ship.state === "running" || isEnding) return;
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
  busy,
  onDraft,
  toShip,
  onShip,
}: Told): React.ReactElement | null {
  const ship = useShip(thread.id, { shown: changes });
  const { sent, isEnding, send } = useSending(ship, busy);
  const headRef = useRef<HTMLHeadingElement>(null);
  const { preflight, read } = changes;

  const own = ownStand(ship, sent);
  const left = leftBy(own, stand, preflight, isEnding || preflight === sent?.preflight);
  const face = faceOf({ changes, stand, busy }, ship, sent, left);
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
    left.kind === "none" || !["busy", "ready", "nothing", "unread"].includes(face.is) ? null : left;
  const failure = left.kind !== "none" && left.ship.error;
  return (
    <Room thread={thread.id} state={notice === null ? face.head : noticeTitle(notice)}>
      {notice !== null && (
        <LeftOver
          stand={notice}
          fresh={isOwn ? (ship.error ?? ship.result) : null}
          {...{ thread, preflight, headRef, onDraft }}
          onRead={again}
        />
      )}
      <h3 ref={headRef} tabIndex={-1}>
        {face.head}
      </h3>
      {face.is === "running" && <StepList steps={face.steps} rows={ship.progress} />}
      {face.is === "awaiting" && <Awaiting ship={face.ship} rows={ship.progress} sent={sent} />}
      {face.is === "shipped" && (
        <Shipped
          ship={face.ship}
          kept={isOwn ? keptMessage(ship.result?.message, sent?.message ?? "") : null}
        >
          {failure && (
            <div className="ship-notice">
              <Failure error={failure} {...{ thread, preflight, onDraft }} onRead={again} />
            </div>
          )}
        </Shipped>
      )}
      {face.is === "busy" && <p className="ship-lead">{BUSY[busy ?? "turn"]}</p>}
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
          {...{ ship, changes, isEnding, headRef }}
          hasRead={notice !== null && notice.ship.error !== null}
          onSend={send}
        />
      )}
    </Room>
  );
}
