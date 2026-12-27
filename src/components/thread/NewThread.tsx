import { open as openFolderPicker } from "@tauri-apps/plugin-dialog";
import {
  type SubmitEvent,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { focusTile } from "#hooks/useHandOff";
import type { Threads } from "#hooks/useThreads";
import { PROVIDER_LABELS, type TrustTier } from "#lib/agent-events";
import { escapeForDisplay, nameInSentence } from "#lib/display-escape";
import { onAttached } from "#lib/event-bus";
import { errorMessage } from "#lib/is-error";
import { getPersistedRepoRoot } from "#lib/project-root";
import { hasCapability, validateRepoRoot } from "#lib/tauri";
import { nameOf } from "#lib/thread/actions";
import {
  AGENT_PROVIDERS,
  type AgentProvider,
  DEFAULT_MODEL,
  MODEL_PLACEHOLDER,
  type Probe,
  probe,
  sharedRead,
  TRUST_TIERS,
} from "#lib/thread/providers";
import { asProject, projectNames, projectOf } from "#lib/thread/rail";
import type { ThreadRow } from "#lib/thread/threads";
import { useCompose } from "#store/compose";
import { useNotices } from "#store/notices";
import type { Place } from "#store/places";
import { beginThread, useStarts } from "#store/starts";

const TIERS = ["restricted", "standard", "write_enabled"] as const satisfies readonly TrustTier[];

/** The values of the three choices that are no folder; a path is never one of them. */
const UNDECIDED = "\0";
const HOME = "";
const ANOTHER = "\n";

/** How long the page waits for the folder of a thread that had just begun when it was opened. */
export const FOLDER_WAIT_MS = 5000;

/** What stands in a folder: the top level of its repository, or null and why none is known. */
interface Folder {
  readonly path: string;
  readonly root: string | null;
  /** Git said that there is none. Anything else it says, or no answer, leaves that open. */
  readonly hasNone: boolean;
  readonly why: string;
}

function readFolder(path: string): Promise<Folder> {
  return sharedRead(`folder:${path}`, () =>
    validateRepoRoot(path).then(
      (root) => ({ path, root, hasNone: false, why: "" }),
      (error: unknown) => {
        const why = errorMessage(error);
        const hasNone = /not (?:inside )?a git repository/.test(why);
        return { path, root: null, hasNone, why: escapeForDisplay(why) };
      },
    ),
  );
}

/** The folder that is saved in the settings, null for none, or why nobody knows whether there is one. */
interface Saved {
  readonly root: string | null;
  readonly why: string | null;
}

const savedRoot = (): Promise<Saved> =>
  sharedRead("new-thread:root", () =>
    getPersistedRepoRoot().then(
      (root) => ({ root, why: null }),
      (error: unknown) => ({ root: null, why: errorMessage(error) }),
    ),
  );

/** The project of the thread that was heard last, and the threads heard since that have not said theirs. */
function lastFolder(rows: readonly ThreadRow[]): {
  readonly path: string | null;
  readonly silent: readonly string[];
} {
  const newest = rows.toSorted((a, b) => b.lastSeq - a.lastSeq);
  const at = newest.findIndex((row) => projectOf(row) !== null);
  const first = newest[at];
  const since = at === -1 ? newest : newest.slice(0, at);
  return {
    path: first === undefined ? null : projectOf(first),
    silent: since.filter(({ inHome }) => !inHome).map(({ id }) => id),
  };
}

const agentOf = (row: ThreadRow | undefined): AgentProvider | null =>
  AGENT_PROVIDERS.find((one) => one === row?.provider) ?? null;

const tierOf = (row: ThreadRow | undefined): TrustTier | null =>
  TIERS.find((one) => one === row?.tier) ?? null;

/** Codex answers with its own name before the number, and Claude Code with its name after it. */
const numberOf = (version: string): string => /(?<!\d)\d+\.\d\S*/.exec(version)?.[0] ?? version;

/** What is known of the thread that this one goes on from. */
function GoesOnFrom({ row }: { readonly row: ThreadRow }): React.ReactElement {
  const { title, branch, model } = row;
  return (
    <p className="new-from">
      Goes On From <bdi>{escapeForDisplay(title)}</bdi>. It Has Not Read That Thread. Branch:{" "}
      {branch === null ? "Not Recorded" : <code dir="ltr">{escapeForDisplay(branch)}</code>}. Model:{" "}
      {model === null ? "Not Recorded, The Default Is Used" : escapeForDisplay(model)}
    </p>
  );
}

/** Whether a key still belongs to the character that is being composed. */
const isComposed = ({ isComposing, keyCode }: KeyboardEvent): boolean =>
  isComposing || keyCode === 229;

function Choice({
  name,
  label,
  checked,
  onChoose,
  offBy,
  inputRef,
}: {
  readonly name: string;
  readonly label: string;
  readonly checked: boolean;
  readonly onChoose: () => void;
  /** What says why it cannot be chosen now; without it, it can. */
  readonly offBy?: string | undefined;
  readonly inputRef?: React.Ref<HTMLInputElement>;
}): React.ReactElement {
  return (
    <label className="new-choice">
      <input
        ref={inputRef}
        type="radio"
        name={name}
        checked={checked}
        disabled={offBy !== undefined}
        aria-describedby={offBy}
        onChange={onChoose}
        // On the one that shows as chosen a press changes nothing, and Space is no click. Both are a choice too.
        onClick={onChoose}
        onKeyDown={({ key }) => {
          if (key === " ") onChoose();
        }}
      />
      {label}
    </label>
  );
}

/** The page that starts a thread. The start itself lives in `starts.ts`: this page may be left while it runs. */
export function NewThread({
  threads,
  place,
  onStarted,
  onBack,
}: {
  readonly threads: Threads;
  readonly place: Extract<Place, { readonly kind: "new" }>;
  readonly onStarted: (id: string) => void;
  readonly onBack: () => void;
}): React.ReactElement {
  const { status, error: logWhy, retry, rows } = threads;
  const from = place.from === null ? undefined : rows.get(place.from);
  const key = `new:${place.from ?? ""}` as const;
  const text = useCompose(({ drafts }) => drafts.get(key) ?? "");
  const setDraft = useCompose((compose) => compose.setDraft);
  const start = useStarts(({ starts }) => starts.get(key));
  const id = useId();
  const mainRef = useRef<HTMLElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const agentRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLSelectElement>(null);
  /** Whether the page is still on screen: a thread never opens under a person who went elsewhere. */
  const hereRef = useRef(false);

  const [pickedAgent, setAgent] = useState<AgentProvider>();
  const provider = pickedAgent ?? agentOf(from) ?? "claude_code";
  const [probes, setProbes] = useState<Partial<Record<AgentProvider, Probe>>>({});
  const found = probes[provider];

  const [saved, setSaved] = useState<Saved>();
  const [project, setProject] = useState<string | null>();
  /** Whether the folder stands: a person chose it or went on with it, or a thread or the place names it. */
  const [isSettled, setSettled] = useState(false);
  /** Whether a person has done anything on the page: then the folder that stands there is theirs. */
  const [isTouched, setTouched] = useState(false);
  /**
   * The threads that had not said where they work when another folder was put in: that of a thread that was
   * heard before them, the saved one or the home folder. A thread says it a moment after it began, and for
   * that moment, and for these alone, the other one stands in.
   */
  const [nameless, setNameless] = useState<ReadonlySet<string>>();
  /** Why the folder that was used last is not known. The home folder is not taken for it: a person chooses. */
  let unread: string | null = null;
  // Settled once, as soon as it can be: a thread that begins later must not change the folder.
  if (!isSettled && !(isTouched && project !== undefined) && start?.state !== "starting") {
    const known = asProject(place.project) ?? (from === undefined ? null : projectOf(from));
    const heard = [...rows.values()].filter(({ id }) => nameless?.has(id) ?? true);
    const last = lastFolder(heard);
    /** Which of them this page waits for; it waits once. */
    const awaited = known === null && nameless === undefined ? last.silent : [];
    const wait = (): void => {
      if (awaited.length > 0) setNameless(new Set(awaited));
      else setSettled(true);
    };
    // The home folder is no project, so no other place says that the thread before stood there.
    const goesHome = known === null && from?.inHome === true;
    const first = known ?? (goesHome || status === "loading" ? null : last.path);
    if (goesHome) {
      setProject(null);
      setSettled(true);
    } else if (first !== null) {
      setProject(first);
      wait();
    } else if (project === undefined && status !== "loading" && saved !== undefined) {
      unread = saved.why ?? (saved.root === null && status === "failed" ? (logWhy ?? "") : null);
      if (unread === null) {
        setProject(saved.root);
        wait();
      }
    }
  }
  const [folders, setFolders] = useState<ReadonlyMap<string, Folder>>(new Map());
  const read = project == null ? undefined : folders.get(project);
  const [where, setWhere] = useState<"worktree" | "checkout">("worktree");
  const [asking, setAsking] = useState(false);
  const [typedPath, setTypedPath] = useState("");
  const [pickerWhy, setPickerWhy] = useState<string | null>(null);

  const [typedModels, setModels] = useState<Partial<Record<AgentProvider, string>>>({});
  const ofFrom = agentOf(from) === provider ? (from?.model ?? null) : null;
  const model = typedModels[provider] ?? ofFrom ?? DEFAULT_MODEL[provider];
  const [pickedTier, setTier] = useState<TrustTier>();
  const wantedTier = pickedTier ?? tierOf(from) ?? "standard";
  /** There the server refuses the tier that writes unasked. It comes back with another folder. */
  const isHome = project === null;
  const tier = isHome && wantedTier === "write_enabled" ? "standard" : wantedTier;
  const tiersRef = useRef<HTMLDivElement>(null);

  const starting = start?.state === "starting";
  const ready = text.trim() !== "" && found?.reason === null && project !== undefined && !starting;

  useLayoutEffect(() => {
    // A dialog over both frames gives its focus back by itself.
    if (document.activeElement?.closest('dialog, [role="dialog"]')) return;
    focusTile(mainRef.current);
    // Where a finger presses no box is given the focus, and this page has no transcript.
    if (mainRef.current?.contains(document.activeElement) !== true) {
      mainRef.current?.focus({ preventScroll: true });
    }
  }, []);

  useLayoutEffect(() => {
    // A choice that goes off must not take the focus with it.
    const off = tiersRef.current?.querySelector<HTMLInputElement>("input:disabled");
    if (!isHome || off == null || off !== document.activeElement) return;
    tiersRef.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
  }, [isHome]);

  useEffect(() => {
    hereRef.current = true;
    return () => {
      hereRef.current = false;
    };
  }, []);

  const look = (which: AgentProvider): void => {
    void probe(which).then((answer) => setProbes((all) => ({ ...all, [which]: answer })));
  };
  useEffect(() => {
    void probe(provider).then((answer) => setProbes((all) => ({ ...all, [provider]: answer })));
  }, [provider]);
  useEffect(() => {
    void savedRoot().then(setSaved);
  }, []);
  useEffect(() => {
    if (nameless === undefined) return;
    const timer = setTimeout(() => setSettled(true), FOLDER_WAIT_MS);
    return () => clearTimeout(timer);
  }, [nameless]);
  const lookInto = (path: string): void => {
    void readFolder(path).then((one) => setFolders((all) => new Map(all).set(path, one)));
  };
  useEffect(() => {
    if (project == null) return;
    void readFolder(project).then((one) => setFolders((all) => new Map(all).set(project, one)));
  }, [project]);

  const readFailed = useEffectEvent(() => {
    if (found !== undefined && found.reason !== null) look(provider);
    if (read !== undefined && read.root === null && !read.hasNone) lookInto(read.path);
    if (saved !== undefined && saved.why !== null) void savedRoot().then(setSaved);
  });
  // What could not be read while the server was away is read as soon as it is back.
  useEffect(() => onAttached(readFailed), []);

  const roots = [...rows.values()].map(projectOf);
  const names = projectNames(
    [...roots, project ?? null].filter((path): path is string => path !== null),
  );

  const choose = (path: string | null): void => {
    setProject(path);
    setSettled(true);
    setAsking(false);
    setPickerWhy(null);
  };

  const takePath = (): void => {
    if (typedPath.trim() === "") return;
    choose(typedPath.trim());
    // The field goes, and must not take the focus with it.
    folderRef.current?.focus();
  };

  const pickAnother = async (): Promise<void> => {
    if (!hasCapability("workspaceBrowsing")) {
      setAsking(true);
      return;
    }
    try {
      const title = "Choose A Folder";
      const picked = await openFolderPicker({ title, directory: true, multiple: false });
      if (picked !== null) choose(picked);
    } catch (error) {
      setPickerWhy(escapeForDisplay(errorMessage(error)));
      setAsking(true);
    }
  };

  const begin = async (): Promise<void> => {
    setTouched(true);
    if (!ready || project === undefined) return;
    const prompt = text.trim();
    const { root } = project === null ? { root: null } : (read ?? (await readFolder(project)));
    // Nobody has read yet that no worktree can be made: the page says it now, and the next press starts.
    if (project !== null && read === undefined && root === null && where === "worktree") return;
    // Another press began it while the folder was read, and says how it ends.
    if (useStarts.getState().starts.get(key)?.state === "starting") return;
    const started = await beginThread(key, {
      project: root ?? project,
      place: root === null ? "checkout" : where,
      provider,
      model: model.trim() || null,
      tier,
      prompt,
    });
    const { say } = useNotices.getState();
    if (started !== null) {
      if (hereRef.current) onStarted(started);
      else say(`Started: ${nameInSentence(nameOf(prompt))}`);
    } else if (!hereRef.current) {
      say(`Not Started, As Far As Is Known: ${nameInSentence(nameOf(prompt))}`);
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLFormElement>): void => {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (isComposed(event.nativeEvent)) return;
    const inBox = event.target instanceof HTMLTextAreaElement;
    // A held Enter is one press, on the button and in every field.
    if (inBox || event.repeat) event.preventDefault();
    if (inBox && !event.repeat) void begin();
  };

  return (
    <main ref={mainRef} className="tile" data-tile={key} tabIndex={-1}>
      <form
        className="new-thread"
        aria-labelledby={`${id}title`}
        onChange={() => setTouched(true)}
        onKeyDown={onKeyDown}
        onSubmit={(event: SubmitEvent<HTMLFormElement>) => {
          event.preventDefault();
          void begin();
        }}
      >
        <button type="button" className="quiet back" aria-label="Back To Threads" onClick={onBack}>
          <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10 3 5 8l5 5" />
          </svg>
        </button>
        <div className="new-head">
          <h1 id={`${id}title`}>
            {status === "ready" && rows.size === 0 ? "Start Your First Thread" : "New Thread"}
          </h1>
          {from !== undefined && <GoesOnFrom row={from} />}
        </div>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a press beside the text is a press on its box */}
        <div
          className="composer"
          onMouseDown={(event) => {
            if (event.target === boxRef.current) return;
            event.preventDefault();
            boxRef.current?.focus();
          }}
        >
          <textarea
            ref={boxRef}
            aria-label="What Should Be Done?"
            placeholder="What Should Be Done?"
            dir="auto"
            rows={3}
            value={text}
            readOnly={starting}
            onChange={({ currentTarget }) => setDraft(key, currentTarget.value)}
          />
        </div>
        <div className="new-below">
          {/* Beside the text that is kept: the foot of the page can be out of sight. */}
          {start?.state === "failed" && (
            <p role="alert" className="refused">
              {`The Thread Was Not Started. ${escapeForDisplay(start.why).replace(/\.$/, "")}.${start.left ? " A Terminal Without An Agent Is Left In Workers" : ""}`}
            </p>
          )}
          {start?.state === "unknown" && (
            <p role="alert">
              No Answer Came. The Thread May Still Start, And Then It Stands In The List. Your Text
              Is Kept Here.
            </p>
          )}
          <div className="new-rows">
            <fieldset>
              <legend>Agent</legend>
              <div className="new-track">
                {AGENT_PROVIDERS.map((one) => (
                  <Choice
                    key={one}
                    name={`${id}agent`}
                    label={PROVIDER_LABELS[one]}
                    checked={provider === one}
                    onChoose={() => setAgent(one)}
                    {...(provider === one && { inputRef: agentRef })}
                  />
                ))}
              </div>
            </fieldset>
            <div className="new-note">
              <p id={`${id}found`} role="status">
                {found === undefined
                  ? `Looking For ${PROVIDER_LABELS[provider]}`
                  : (found.reason ??
                    `${PROVIDER_LABELS[provider]} ${found.version === null ? "Is There" : numberOf(found.version)}`)}
              </p>
              {found !== undefined && found.reason !== null && (
                <button
                  type="button"
                  className="button"
                  onClick={() => {
                    // The button goes when the program is there, and must not take the focus with it.
                    agentRef.current?.focus();
                    look(provider);
                  }}
                >
                  Look Again
                </button>
              )}
            </div>

            <label>
              Folder
              <span className="new-select">
                <select
                  className="new-field"
                  ref={folderRef}
                  value={project === undefined ? UNDECIDED : (project ?? HOME)}
                  onChange={({ currentTarget: { value } }) => {
                    if (value === ANOTHER) void pickAnother();
                    else choose(value === HOME ? null : value);
                  }}
                >
                  {[...names].map(([path, name]) => (
                    <option key={path} value={path} title={escapeForDisplay(path)}>
                      {escapeForDisplay(name)}
                    </option>
                  ))}
                  {project === undefined && (
                    <option value={UNDECIDED} disabled>
                      {unread === null ? "Reading" : "Not Chosen"}
                    </option>
                  )}
                  <option value={HOME}>Home Folder</option>
                  <option value={ANOTHER}>Another Folder…</option>
                </select>
                <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="m4.5 6.5 3.5 3.5 3.5-3.5" />
                </svg>
              </span>
            </label>
            {unread !== null && (
              <div className="new-note">
                <p id={`${id}unread`} role="alert">
                  The Folder You Used Last Could Not Be Read, So Choose One.{" "}
                  {escapeForDisplay(unread)}
                </p>
                <button
                  type="button"
                  className="button"
                  onClick={() => {
                    folderRef.current?.focus();
                    if (status === "failed") retry();
                    void savedRoot().then(setSaved);
                  }}
                >
                  Read It Again
                </button>
              </div>
            )}
            {asking && (
              <div className="new-path">
                {pickerWhy !== null && (
                  <p role="alert">The Folder Picker Did Not Open. {pickerWhy}</p>
                )}
                <label>
                  A Folder On The Machine That Runs Swarm
                  <input
                    className="new-field"
                    // The person asked for this field with the press before.
                    ref={focusField}
                    value={typedPath}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    onChange={({ currentTarget }) => setTypedPath(currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter") return;
                      // It would send the form, and start in the folder that was chosen before.
                      event.preventDefault();
                      if (!event.repeat && !isComposed(event.nativeEvent)) takePath();
                    }}
                  />
                </label>
                <button type="button" className="button" onClick={takePath}>
                  Use It
                </button>
              </div>
            )}
            {read !== undefined && read.root === null && (
              <div className="new-note">
                <p>
                  {read.hasNone
                    ? "No Repository Was Found There"
                    : "Whether A Repository Is There Could Not Be Read"}
                  , So The Agent Works In The Folder Itself. {read.why}
                </p>
                {!read.hasNone && (
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      folderRef.current?.focus();
                      lookInto(read.path);
                    }}
                  >
                    Read It Again
                  </button>
                )}
              </div>
            )}
            {read !== undefined && read.root !== null && (
              <fieldset>
                <legend>Where It Works</legend>
                <div className="new-track">
                  <Choice
                    name={`${id}where`}
                    label="New Worktree"
                    checked={where === "worktree"}
                    onChoose={() => setWhere("worktree")}
                  />
                  <Choice
                    name={`${id}where`}
                    label="This Checkout"
                    checked={where === "checkout"}
                    onChoose={() => setWhere("checkout")}
                  />
                </div>
              </fieldset>
            )}

            <label>
              Model
              <input
                className="new-field"
                value={model}
                placeholder={MODEL_PLACEHOLDER[provider]}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                onChange={({ currentTarget: { value } }) =>
                  setModels((all) => ({ ...all, [provider]: value }))
                }
              />
            </label>

            <fieldset aria-describedby={`${id}tier`}>
              <legend>Trust</legend>
              <div ref={tiersRef} className="new-track">
                {TIERS.map((one) => (
                  <Choice
                    key={one}
                    name={`${id}trust`}
                    label={TRUST_TIERS[provider][one].label}
                    checked={tier === one}
                    onChoose={() => setTier(one)}
                    offBy={isHome && one === "write_enabled" ? `${id}off` : undefined}
                  />
                ))}
              </div>
            </fieldset>
            {isHome && (
              <p id={`${id}off`} className="new-note" role="status">
                In The Home Folder Every Change Asks You First, So Write-Enabled Is Off
              </p>
            )}
            <p id={`${id}tier`} className="new-note">
              {TRUST_TIERS[provider][tier].explanation}
            </p>
          </div>
        </div>

        {/* Drawn in the foot of the box, and reached after what it starts with. */}
        <button
          type="submit"
          className="button main"
          aria-disabled={!ready}
          aria-describedby={unread === null ? `${id}found` : `${id}found ${id}unread`}
        >
          {starting ? "Starting" : "Start"}
        </button>
      </form>
    </main>
  );
}

function focusField(field: HTMLInputElement | null): void {
  field?.focus();
}
