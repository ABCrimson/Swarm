// What a person did to each thread: its title, whether it is put away, pinned or
// asleep, and how far it was read. It rests in the server's own config, so every
// window and every machine that opens this Swarm sees the same list.
//
// Pinned, settled and snoozed are one kind of act, and a name is another. A row says when the last
// act of each kind was done and in which browser, and below it the same of the other browsers.
// `judge` decides alone what becomes of an act, by the row that it meets:
//
// - An act that is done now stands. It writes the fields that the press changed, and no others.
// - Of the acts of one browser the last stands. One that waited for the server is sent whole, as the
//   person saw the thread after the press, so nothing hangs on which window is back first.
// - An act that waited gives way to one from another browser that its window did not know, whatever
//   the two clocks say, and the list says so.
//
// Each act carries what it is judged by, and this browser keeps it until the server has it: the next
// window saves what a closed one could not.

import * as z from "zod";
import { create } from "zustand";
import { errorMessage } from "#lib/is-error";
import { mayHaveArrived } from "#lib/lost-reply";
import { PAGE_ID, pageLives, tellsWindows, withPageLock } from "#lib/page-lock";
import { pageKeys, pageRead, pageStoreTakes, pageWrite } from "#lib/page-store";
import { readConfig, writeConfig } from "#lib/tauri";
import { NO_FACTS, type ThreadFacts } from "#lib/thread/threads";

const KEY = "thread_facts";
/** Where each window keeps what the server has not taken and what nobody was told yet, by its name. */
const UNSAVED = "swarm.facts.";
/** Changes that come together are one write. */
const WRITE_AFTER_MS = 400;
/** The config file is written whole each time, so what nobody touched for longest leaves it first. */
const MOST_ROWS = 2000;
/** Of how many other browsers a row says what they did last: where the storage takes nothing, each window is one. */
const MOST_BROWSERS = 8;
/** An act that is sent later than this after its press has waited. */
const WAITED_MS = 5000;
/** What a browser is called in the rows it writes, for every window of it. */
const BROWSER_KEY = "swarm.browser";
/** The time of the last act of each kind in this browser, for every window of it. */
const LAST = "swarm.last.";

/** The fields of each kind. How far a thread was read is no act: it only moves forward. */
const KINDS = {
  placed: ["pinned", "settledAt", "snoozedUntil"],
  named: ["title"],
  seen: ["seenSeq", "seenAt"],
} as const;
type Kind = keyof typeof KINDS;
const KindSchema = z.enum(["placed", "named", "seen"]);

const At = z.number().nullable().catch(null);
const RowSchema = z.object({
  title: z.string().nullable().catch(null),
  pinned: z.boolean().catch(false),
  settledAt: At,
  snoozedUntil: At,
  seenSeq: z.number().catch(0),
  seenAt: At,
  changedAt: z.number().catch(0),
});

const FieldsSchema = z.record(z.string(), z.unknown());
const ActSchema = z.object({
  id: z.string(),
  kind: KindSchema,
  /** Its place among the acts of this browser. */
  at: z.number(),
  /** When it was done, by the clock. */
  pressed: z.number(),
  /** The fields that the press changed. */
  part: FieldsSchema,
  /** What the window showed in the fields of its kind before. */
  was: FieldsSchema,
  /** The row that the window knew. */
  knew: FieldsSchema,
  /** What an undo takes back. Done now, it gives nothing back over another value: that came from somebody since. */
  took: FieldsSchema.optional(),
  /** Whether another window has judged it already (`noteTaken`). */
  isTaken: z.boolean().optional(),
});
const MeanwhileSchema = z.enum(["Settled", "Snoozed", "Pinned", "Renamed", "Changed"]);
const KeptSchema = z.object({
  acts: z.array(ActSchema),
  gaveWay: z.array(z.tuple([z.string(), MeanwhileSchema])),
});
/** What an earlier version kept, by thread: the fields it changed, and what the server held in them. */
const OldKeptSchema = z.record(z.string(), z.object({ change: FieldsSchema, was: FieldsSchema }));

/** What somebody did to a thread in another browser, that an act done here gave way to. */
export type Meanwhile = z.output<typeof MeanwhileSchema>;

type FactChange = Partial<Omit<ThreadFacts, "changedAt">>;

interface FactsStore {
  /**
   * `failed`: what is changed here is written with the next read. `unknown`: the
   * reply to a write was lost, and it is written once more then.
   */
  readonly status: "loading" | "ready" | "failed" | "unknown";
  /** False when this browser does not take it either: what is not saved lasts as long as this window. */
  readonly keeps: boolean;
  readonly error: string | null;
  readonly facts: ReadonlyMap<string, ThreadFacts>;
  /** The threads on which an act done here gave way, until somebody was told (`sayWhatGaveWay`). */
  readonly gaveWay: ReadonlyMap<string, Meanwhile>;
  /** Returns its own undo, which gives back only what it changed and nobody changed since. */
  readonly update: (id: string, change: FactChange) => () => void;
  /**
   * Called when a thread is left, never when it is opened. It only moves forward: a visit in which
   * nothing came writes nothing, and `seenAt` stays the time of the one that saw `seq` first.
   */
  readonly markSeen: (id: string, seq: number, at: number) => void;
}

/** A stored row, or fields of one: as they are, whatever a later version put there. */
type Fields = Readonly<Record<string, unknown>>;

/** What was done here and the server has not taken yet. */
interface Act extends z.output<typeof ActSchema> {
  /** When it was done, by a clock that nobody sets; missing in a window that is gone. */
  readonly since?: number;
  /** What an undo gives back, once the server may have it. */
  back?: Fields | undefined;
}

const isRow = (row: unknown): row is Fields =>
  typeof row === "object" && row !== null && !Array.isArray(row);
/** The fields `names` of `row`, as far as it has them. */
const pick = (row: Fields, names: readonly string[]): Fields =>
  Object.fromEntries(Object.entries(row).filter(([name]) => names.includes(name)));
/** What the press of an act changed, as the window showed it before. */
const beforeIt = ({ was, part }: Act): Fields => pick(was, Object.keys(part));
/** JSON has no undefined: a field that is missing holds nothing. */
const holds = (row: Fields, name: string, other: Fields): boolean =>
  Object.is(row[name] ?? null, other[name] ?? null);
/** Where a row says when the last act of `kind` was done and in which browser, and the same of the last one in each other browser. */
const marksOf = (kind: Kind) =>
  ({ at: `${kind}At`, by: `${kind}By`, over: `${kind}Over` }) as const;
/** Where it says what the last act was that placed the thread. */
const PLACED_AS = "placedAs";

function browserId(): string {
  const own = PAGE_ID.slice(0, 8);
  if (pageRead(BROWSER_KEY) === null) pageWrite(BROWSER_KEY, own);
  // Where the storage takes nothing, each window is one of its own.
  return pageRead(BROWSER_KEY) ?? own;
}
const BROWSER = browserId();

/** What this window knows the server to hold. */
let rows: ReadonlyMap<string, unknown> = new Map();
/** What the server has not taken yet, in the order in which it was done. */
let queue: readonly Act[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;

/** The reads of the server in the order they began, and the newest one that is shown. */
let asked = 0;
let shown = 0;

/** The last time that this window gave to an act: the storage may take nothing. */
const given = new Map<Kind, number>();
const lastTime = (kind: Kind): number =>
  Math.max(given.get(kind) ?? 0, Number(pageRead(LAST + kind)) || 0);
/** A time for an act, after `last` and after that of every other in this browser, also where its clock was put back. */
function timeAfter(kind: Kind, last: number): number {
  const at = Math.max(Date.now(), lastTime(kind) + 1, last + 1);
  given.set(kind, at);
  pageWrite(LAST + kind, String(at));
  return at;
}
const timeIn = (kind: Kind, row: Fields): number => At.parse(row[marksOf(kind).at] ?? null) ?? 0;

/** What `row` says of the last act of `kind` in this browser, and of the last one in each other browser, the newest first. */
function lastOf(kind: Kind, row: Fields) {
  const { by, over } = marksOf(kind);
  const below: unknown = row[over];
  const all: readonly Fields[] = [row, ...(Array.isArray(below) ? below : [])];
  const others = all.filter((one) => one[by] !== BROWSER);
  const [theirs = {}] = others;
  return { mine: all.find((one) => one[by] === BROWSER) ?? {}, theirs, others };
}

function factsOf(row: unknown): ThreadFacts {
  const parsed = RowSchema.safeParse(row);
  return parsed.success ? parsed.data : NO_FACTS;
}

/** A computer that slept has a clock that nobody sets which stood still, so either one may say it. */
const hasWaited = ({ pressed, since }: Act, now: number): boolean =>
  now - pressed > WAITED_MS ||
  (since === undefined ? now < pressed : performance.now() - since > WAITED_MS);

/** Whether the window of an act knew what was last done in another browser. Where an earlier version did it, which leaves no time, the values say it. */
function knew({ kind, knew: known }: Act, row: Fields): boolean {
  const { at, by } = marksOf(kind);
  const { theirs } = lastOf(kind, row);
  return (
    [at, by].every((name) => holds(theirs, name, lastOf(kind, known).theirs)) &&
    (theirs !== row ||
      KINDS[kind].every((name) => !Object.hasOwn(known, name) || holds(row, name, known)))
  );
}

/** What becomes of `act`, which meets `row` on the server at `now`. */
function judge(act: Act, row: Fields, now: number): "stands" | "own later one" | "gives way" {
  const { mine } = lastOf(act.kind, row);
  const last = timeIn(act.kind, mine);
  // A time after the present that this browser never gave is of a clock that was put right.
  if (last > act.at && last <= Math.max(now, lastTime(act.kind))) return "own later one";
  return hasWaited(act, now) && !knew(act, row) ? "gives way" : "stands";
}

/** What the list shows of `row` in the fields of `kind`: which of the three places it is, not since when. */
function looksOf(kind: Kind, row: Fields): string {
  const { title, pinned, settledAt, snoozedUntil } = factsOf(row);
  return kind === "named"
    ? (title ?? "")
    : `${pinned} ${settledAt !== null} ${snoozedUntil !== null}`;
}

/** What an act of `kind` did that left or gave `values`. */
function wordFor(kind: Kind, values: Fields): Meanwhile {
  if (kind === "named") return "Renamed";
  const { settledAt, snoozedUntil, pinned } = factsOf(values);
  if (settledAt !== null) return "Settled";
  if (snoozedUntil !== null) return "Snoozed";
  return pinned ? "Pinned" : "Changed";
}

/** `row` with `act` laid over it; the same `row` where nothing of it is left to do. */
function laidOver(row: Fields, act: Act, now: number): Fields {
  const { kind, part, was, took } = act;
  if (kind === "seen") {
    const isDue = took ? holds(row, "seenSeq", took) : factsOf(part).seenSeq > factsOf(row).seenSeq;
    return isDue ? { ...row, ...part } : row;
  }
  const isWhole = hasWaited(act, now);
  const names = Object.keys(part).filter(
    (name) => isWhole || took === undefined || holds(row, name, took),
  );
  if (names.length === 0) return row;
  const { at, by, over } = marksOf(kind);
  const { mine, others } = lastOf(kind, row);
  const last = timeIn(kind, mine);
  if (last >= act.at) act.at = timeAfter(kind, last);
  const values = pick(part, names);
  const below = others.filter((one) => timeIn(kind, one) > 0).slice(0, MOST_BROWSERS);
  return {
    ...row,
    ...(isWhole && was),
    ...values,
    ...(below.length > 0 && { [over]: below.map((one) => pick(one, [at, by, PLACED_AS])) }),
    [at]: act.at,
    [by]: BROWSER,
    ...(kind === "placed" && { [PLACED_AS]: wordFor(kind, values) }),
  };
}

/** What was last done in another browser, by the `row` that an act gave way to. */
function meanwhile(kind: Kind, row: Fields): Meanwhile {
  const { theirs } = lastOf(kind, row);
  // What an earlier version did has left no word.
  const word = MeanwhileSchema.safeParse(kind === "placed" ? theirs[PLACED_AS] : null);
  return word.success ? word.data : wordFor(kind, theirs);
}

/** The stored rows as they are, whatever a later version put into them. */
async function stored(): Promise<Map<string, unknown>> {
  const raw = await readConfig(KEY, z.unknown());
  if (raw === null || raw === undefined) return new Map();
  if (!isRow(raw)) {
    // Writing over it would lose what it was.
    throw new Error("The Saved List Is Not In A Form This Version Reads");
  }
  return new Map(Object.entries(raw));
}

/** The newest rows; one that a person named or pinned, or that cannot be read, stays whatever its age. */
function kept(all: ReadonlyMap<string, unknown>): ReadonlyMap<string, unknown> {
  if (all.size <= MOST_ROWS) return all;
  const weight = (row: unknown): number => {
    if (!isRow(row)) return Number.POSITIVE_INFINITY;
    const { title = null, pinned = false } = row;
    return title !== null || pinned !== false ? Number.POSITIVE_INFINITY : factsOf(row).changedAt;
  };
  const byAge = [...all].map(([id, row]) => ({ id, row, weight: weight(row) }));
  byAge.sort((a, b) => (a.weight === b.weight ? 0 : b.weight - a.weight));
  return new Map(byAge.slice(0, MOST_ROWS).map(({ id, row }) => [id, row]));
}

/** Stands behind what a window keeps, for JSON to pass over, while the server may have it from another one. */
const SENT = " ";
/** What this window keeps for the next one, as far as it knows, and as which text; null when that is nothing. */
let keptHere: { readonly acts: readonly Act[]; readonly text: string } | null = null;
/**
 * Without Web Locks no window can tell that another one still lives, and saves what that one keeps
 * too. This one sees by it that its acts may be on the server, and that somebody was told.
 */
function noteTaken(): void {
  if (keptHere === null || tellsWindows()) return;
  const { acts, text: before } = keptHere;
  const text = pageRead(UNSAVED + PAGE_ID);
  if (text === before) return;
  for (const act of acts) act.back ??= beforeIt(act);
  keptHere = text === null ? null : { acts, text };
  if (text !== null) return;
  for (const act of acts) act.isTaken = true;
  useThreadFacts.setState({ gaveWay: new Map() });
}

/** Keeps in this browser what the server has not taken yet: the window may be closed before it does. */
function remember(): void {
  noteTaken();
  const { gaveWay } = useThreadFacts.getState();
  const kept: z.input<typeof KeptSchema> = {
    // How far a thread was read goes back only while the window is open.
    acts: queue.filter(({ kind, took }) => kind !== "seen" || took === undefined),
    gaveWay: [...gaveWay],
  };
  const isNothing = kept.acts.length === 0 && kept.gaveWay.length === 0;
  const text = isNothing ? null : JSON.stringify(kept, (_, value: unknown) => value ?? null);
  pageWrite(UNSAVED + PAGE_ID, text);
  keptHere = text === null || !pageStoreTakes() ? null : { acts: queue, text };
  useThreadFacts.setState({ keeps: pageStoreTakes() });
}

function keptIn(text: string): z.output<typeof KeptSchema> {
  try {
    const raw: unknown = JSON.parse(text);
    const kept = KeptSchema.safeParse(raw);
    if (kept.success) return kept.data;
    const acts = Object.entries(OldKeptSchema.parse(raw)).flatMap(([id, { change, was }]) =>
      KindSchema.options.flatMap((kind) => {
        const part = pick(change, KINDS[kind]);
        const at = timeIn(kind, change);
        const isNothing = Object.keys(part).length === 0;
        return isNothing ? [] : [{ id, kind, at, pressed: at, part, was, knew: was }];
      }),
    );
    return { acts, gaveWay: [] };
  } catch {
    return { acts: [], gaveWay: [] };
  }
}

/** What windows that are gone could not save, or could not say. */
async function leftHere() {
  const texts = new Map<string, string>();
  for (const key of pageKeys(UNSAVED)) {
    if (!(await pageLives(key.slice(UNSAVED.length)))) texts.set(key, pageRead(key) ?? "");
  }
  const kept = [...texts.values()].map(keptIn);
  /** Leaves what a window that lives after all has kept there since. */
  const change = (to: (text: string) => string | null): void => {
    for (const [key, text] of texts) {
      if (pageRead(key)?.trimEnd() === text.trimEnd()) pageWrite(key, to(text));
    }
  };
  return {
    acts: kept.flatMap(({ acts }): readonly Act[] => acts),
    gaveWay: kept.flatMap(({ gaveWay }) => gaveWay),
    /** The server may have it from now on. */
    send: () => change((text) => text.trimEnd() + SENT),
    /** The server did not take it. */
    keep: () => change((text) => text),
    /** It is saved. */
    clear: () => change(() => null),
  };
}

/** Lays `acts` over `all`, in the order in which they were done, and says what gave way. */
function layAll(all: ReadonlyMap<string, unknown>, acts: readonly Act[]) {
  const now = Date.now();
  const next = new Map(all);
  /** What each one was laid over, for its undo. */
  const backs = new Map<Act, Fields | undefined>();
  /** The last act of each kind that gave way, and what to. */
  const gaveWay = new Map<string, readonly [Act, Meanwhile]>();
  for (const act of acts) {
    const { id, kind, at, part } = act;
    const row = rowIn(id, next);
    if (kind !== "seen") {
      // Its reply was lost, and the server has it.
      if (at > 0 && timeIn(kind, lastOf(kind, row).mine) === at) continue;
      const verdict = judge(act, row, now);
      if (verdict === "gives way") {
        if (act.isTaken !== true) gaveWay.set(`${kind} ${id}`, [act, meanwhile(kind, row)]);
        backs.set(act, undefined);
      }
      if (verdict !== "stands") continue;
    }
    const laid = laidOver(row, act, now);
    if (laid === row) continue;
    const isWhole = kind !== "seen" && hasWaited(act, now);
    backs.set(act, isWhole ? beforeIt(act) : pick(row, Object.keys(part)));
    next.set(id, { ...laid, changedAt: Math.max(factsOf(row).changedAt, now) });
  }
  const told = new Map<string, Meanwhile>();
  for (const [{ id, kind, at, was, part }, what] of gaveWay.values()) {
    // The person knows what they did after it.
    const since = acts.filter((act) => act.id === id && act.at > at);
    const saw: Fields = Object.assign({ ...was, ...part }, ...since.map((act) => act.part));
    if (looksOf(kind, saw) !== looksOf(kind, rowIn(id, next))) told.set(id, what);
  }
  return { next, backs, told };
}

async function save(): Promise<void> {
  /** Shows what was read although the write failed, and forgets what was not sent. */
  let failed = (_isUnknown: boolean): void => {};
  /** Only a write leaves a doubt: a read whose answer was lost has changed nothing. */
  let wrote = false;
  try {
    await withPageLock("swarm-thread-facts", async () => {
      const began = ++asked;
      const all = await stored();
      const left = await leftHere();
      noteTaken();
      const found = [...left.acts, ...queue].toSorted((a, b) => a.at - b.at);
      // A row that cannot be read is not written over, and what was done to it waits here.
      const waits = found.filter(({ id }) => all.has(id) && !isRow(all.get(id)));
      const acts = found.filter((act) => !waits.includes(act));
      const { next, backs, told } = layAll(all, acts);
      const backsBefore = acts.map(({ back }) => back);
      for (const [act, back] of backs) act.back = back;
      failed = (isUnknown) => {
        if (!isUnknown) {
          for (const [i, act] of acts.entries()) act.back = backsBefore[i];
          left.keep();
        }
        show(all, began);
      };
      wrote = [...next].some(([id, row]) => row !== all.get(id));
      const rest = wrote ? kept(next) : all;
      if (wrote) {
        left.send();
        await writeConfig(KEY, Object.fromEntries(rest));
      }
      left.clear();
      queue = [...waits, ...queue.filter((act) => !found.includes(act))];
      if (told.size + left.gaveWay.length > 0) {
        useThreadFacts.setState(({ gaveWay }) => ({
          gaveWay: new Map([...left.gaveWay, ...gaveWay, ...told]),
        }));
      }
      // A read that began meanwhile waits for this lock: `loadThreadFacts` saves while anything is unsaved.
      show(rest, began);
    });
  } catch (error) {
    const isUnknown = wrote && mayHaveArrived(error);
    failed(isUnknown);
    useThreadFacts.setState({
      status: isUnknown ? "unknown" : "failed",
      error: errorMessage(error),
    });
  }
}

function later(): void {
  clearTimeout(timer);
  timer = setTimeout(() => void save(), WRITE_AFTER_MS);
}

/** What `all` holds of a thread; by default what this window knows the server to hold. */
function rowIn(id: string, all = rows): Fields {
  const row = all.get(id);
  return isRow(row) ? row : { ...NO_FACTS };
}

/** A thread as it is shown: what the server holds of it, with what was done here since on top. */
function rowHere(id: string): Fields {
  const acts = queue.filter((act) => act.id === id);
  let row = rowIn(id);
  if (acts.length === 0) return row;
  for (const act of acts) {
    row = act.kind === "seen" ? laidOver(row, act, 0) : { ...row, ...act.part };
  }
  return { ...row, changedAt: Math.max(factsOf(row).changedAt, Date.now()) };
}

/** Shows what the server held at `when`, unless something newer is shown already. */
function show(all: ReadonlyMap<string, unknown>, when: number): void {
  if (when < shown) return;
  shown = when;
  rows = all;
  remember();
  const ids = new Set([...rows.keys(), ...queue.map(({ id }) => id)]);
  const facts = new Map([...ids].map((id) => [id, factsOf(rowHere(id))]));
  useThreadFacts.setState({ status: "ready", error: null, facts });
}

/** `part`, done to the thread `id` now. */
function actOf(id: string, kind: Kind, part: Fields, took?: Fields): Act {
  const known = rowIn(id);
  return {
    id,
    kind,
    at: timeAfter(kind, kind === "seen" ? 0 : timeIn(kind, lastOf(kind, known).mine)),
    pressed: Date.now(),
    since: performance.now(),
    part,
    was: pick(rowHere(id), KINDS[kind]),
    knew: pick(known, [...KINDS[kind], ...Object.values(marksOf(kind))]),
    ...(took !== undefined && { took }),
  };
}

/** Takes the fields `names` out of `act`, which was never sent, as if they had not been pressed. */
function forget(act: Act, names: readonly string[]): void {
  let left = names;
  for (const later of queue.slice(queue.indexOf(act) + 1)) {
    if (later.id !== act.id || later.kind !== act.kind) continue;
    later.was = { ...later.was, ...pick(act.was, left) };
    left = left.filter((name) => !Object.hasOwn(later.part, name));
  }
  const rest = Object.keys(act.part).filter((name) => !names.includes(name));
  act.part = pick(act.part, rest);
  if (rest.length === 0) queue = queue.filter((one) => one !== act);
}

/** Takes `act` back, as far as the thread still stands as it left it. */
function takeBack(act: Act): void {
  const { id, kind, part, back } = act;
  const row = rowHere(id);
  const names = Object.keys(part).filter((name) => holds(row, name, part));
  if (back === undefined) {
    if (queue.includes(act)) forget(act, names);
    return;
  }
  const changed = names.filter((name) => !holds(back, name, part));
  if (changed.length === 0) return;
  const values = Object.fromEntries(changed.map((name) => [name, back[name]]));
  queue = [...queue, actOf(id, kind, values, part)];
}

export const useThreadFacts = create<FactsStore>()((set, get) => {
  /** Shows and keeps what was done to the thread `id`, and sends it soon. */
  const changed = (id: string): void => {
    remember();
    set(({ facts }) => ({ facts: new Map(facts).set(id, factsOf(rowHere(id))) }));
    later();
  };
  return {
    status: "loading",
    keeps: true,
    error: null,
    facts: new Map(),
    gaveWay: new Map(),
    update(id, change) {
      const acts = KindSchema.options.flatMap((kind) => {
        const part = pick(change, KINDS[kind]);
        return Object.keys(part).length === 0 ? [] : [actOf(id, kind, part)];
      });
      queue = [...queue, ...acts];
      changed(id);
      let isUndone = false;
      return () => {
        if (isUndone) return;
        isUndone = true;
        noteTaken();
        for (const act of acts) takeBack(act);
        changed(id);
      };
    },
    markSeen(id, seq, at) {
      if (seq <= (get().facts.get(id)?.seenSeq ?? 0)) return;
      const isPassed = (act: Act): boolean =>
        act.id === id && act.kind === "seen" && act.took === undefined;
      const part = { seenSeq: seq, seenAt: at };
      queue = [...queue.filter((act) => !isPassed(act)), actOf(id, "seen", part)];
      changed(id);
    },
  };
});
// Whoever tells of it takes it out, and then no other window has to.
useThreadFacts.subscribe(({ gaveWay }, before) => {
  if (gaveWay !== before.gaveWay) remember();
});

/** Reads what every window did, and saves what this one could not, or one that is closed. Called at the start, and each time the window is shown or the stream attaches again. */
export async function loadThreadFacts(): Promise<void> {
  if (queue.length > 0 || pageKeys(UNSAVED).length > 0) {
    clearTimeout(timer);
    await save();
    return;
  }
  const began = ++asked;
  try {
    show(await stored(), began);
  } catch (error) {
    if (began < shown) return;
    useThreadFacts.setState({ status: "failed", error: errorMessage(error) });
  }
}
