// What a person did to each thread: its title, whether it is put away, pinned or
// asleep, and how far it was read. It rests in the server's own config, so every
// window and every machine that opens this Swarm sees the same list.
//
// Only what was changed here is written, field by field, over what the server
// holds at that moment: two windows that change two things of one thread keep both,
// and what this version cannot read stays as it is. Until the server has taken a
// change this browser keeps it, and the next window saves what a closed one could not.
//
// Where a thread stands in the list is one act of three fields: whoever settles it lets its pin
// go. The row has the time of the last one (`placedAt`), and an act that waited gives way to one
// that it knew nothing of.

import * as z from "zod";
import { create } from "zustand";
import { errorMessage } from "#lib/is-error";
import { mayHaveArrived } from "#lib/lost-reply";
import { PAGE_ID, pageLives, withPageLock } from "#lib/page-lock";
import { pageKeys, pageRead, pageStoreTakes, pageWrite } from "#lib/page-store";
import { readConfig, writeConfig } from "#lib/tauri";
import { NO_FACTS, type ThreadFacts } from "#lib/thread/threads";

const KEY = "thread_facts";
/** Where each window keeps what the server has not taken yet, by its name. */
const UNSAVED = "swarm.facts.";
/** Changes that come together are one write. */
const WRITE_AFTER_MS = 400;
/** The config file is written whole each time, so what nobody touched for longest leaves it first. */
const MOST_ROWS = 2000;
/** An act that waited longer than this gives way to one that this window knew nothing of. One that is done now stands. */
const WAITED_MS = 5000;
/** The fields that say where a thread stands, and beside them the time at which somebody put it there. */
const PLACING: readonly string[] = ["pinned", "settledAt", "snoozedUntil"];
const PLACED_AT = "placedAt";
const PLACE: ReadonlySet<string> = new Set([...PLACING, PLACED_AT]);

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
/** What a window keeps under `UNSAVED`, by thread: the fields it changed, and what the server held in them as far as it knew. */
const UnsavedSchema = z.record(z.string(), z.object({ change: FieldsSchema, was: FieldsSchema }));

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
  /**
   * Returns its own undo, which gives back only what it changed and nobody
   * changed since: what the server held when the change was saved.
   */
  readonly update: (id: string, change: FactChange) => () => void;
  /**
   * Called when a thread is left, never when it is opened. It only moves forward: a visit in which
   * nothing came writes nothing, and `seenAt` stays the time of the one that saw `seq` first.
   */
  readonly markSeen: (id: string, seq: number, at: number) => void;
}

/** A stored row, or fields of one: as they are, whatever a later version put there. */
type Fields = Readonly<Record<string, unknown>>;

const placedAt = (fields: Fields): number => At.parse(fields[PLACED_AT] ?? null) ?? 0;
const places = (fields: Fields): boolean => PLACING.some((name) => Object.hasOwn(fields, name));
const withoutPlace = (fields: Fields): Fields =>
  Object.fromEntries(Object.entries(fields).filter(([name]) => !PLACE.has(name)));
/** `fields` without a time that no act of theirs has. */
const timed = (fields: Fields): Fields => (places(fields) ? fields : withoutPlace(fields));
/** Whether nobody placed the thread between `was` and `row`. What an earlier version kept may lack fields, and has no time. */
const isPlacedAs = (row: Fields, was: Fields): boolean =>
  [...PLACE].every(
    (name) =>
      (name !== PLACED_AT && !Object.hasOwn(was, name)) ||
      Object.is(row[name] ?? null, was[name] ?? null),
  );

const isRow = (row: unknown): row is Fields =>
  typeof row === "object" && row !== null && !Array.isArray(row);

/** What this window knows the server to hold. */
let rows: ReadonlyMap<string, unknown> = new Map();
/** What the server has not taken yet, by thread. A field that is undefined leaves the row: JSON has none. */
const unsaved = new Map<string, Fields>();
/**
 * The fields of those that an undo gives back, each with the value that it takes
 * back. It gives nothing back over another one: that came from somebody since.
 */
const takesBack = new Map<string, Fields>();
/**
 * When each act of this window was done, by the time that it has (`placedAt`), which is later where a
 * clock that is ahead placed the thread before. The server may hold one although its reply was lost.
 */
const mine = new Map<number, number>();
let timer: ReturnType<typeof setTimeout> | undefined;

/** A change that can be undone, until it is saved. */
interface Step {
  readonly id: string;
  /** What it was laid over here: earlier changes that were not saved either, and what those take back. */
  readonly before: Fields;
  readonly beforeTook: Fields;
  /** The server's row that it was laid over; null while it was not sent. */
  over: Fields | null;
}
const steps = new Set<Step>();

/** The reads of the server in the order they began, and the newest one that is shown. */
let asked = 0;
let shown = 0;

function factsOf(row: unknown): ThreadFacts {
  const parsed = RowSchema.safeParse(row);
  return parsed.success ? parsed.data : NO_FACTS;
}

/** Whether `row` still holds the value that the undo of its field `name` takes back; undefined when none does. */
function stands(id: string, row: Fields, name: string): boolean | undefined {
  const took = takesBack.get(id) ?? {};
  return Object.hasOwn(took, name) ? Object.is(row[name], took[name]) : undefined;
}

/** `row` with `change` over it. How far a thread was read goes back only by an undo of just that. */
function laidOver(id: string, row: Fields, at: number, change: Fields): Fields {
  const known = factsOf(row);
  const { seenSeq, seenAt: _, ...others } = change;
  const back = stands(id, row, "seenSeq") === true;
  const behind = typeof seenSeq === "number" && !back && known.seenSeq >= seenSeq;
  return {
    ...row,
    ...(behind ? others : change),
    changedAt: Math.max(known.changedAt, at),
  };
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

/** The changes that `all` can take: a row that cannot be read is not written over, and what was changed of it waits here. */
const ready = (all: ReadonlyMap<string, unknown>): [string, Fields][] =>
  [...unsaved].filter(([id]) => !all.has(id) || isRow(all.get(id)));

/** What is still to be saved of the thread `id`: `all`, and nothing else. `took` is what its undos take back. */
function keepUnsaved(
  id: string,
  all: readonly (readonly [string, unknown])[],
  took: Fields = takesBack.get(id) ?? {},
): void {
  const left = timed(Object.fromEntries(all));
  const names = new Set(Object.keys(left));
  if (names.size === 0) unsaved.delete(id);
  else unsaved.set(id, left);
  const still = Object.entries(took).filter(([name]) => names.has(name));
  if (still.length === 0) takesBack.delete(id);
  else takesBack.set(id, Object.fromEntries(still));
}

/**
 * `change` without what an undo would give back over a newer value of `row`, or an act that waited
 * over one that was done meanwhile. `row` is `held`, what the server holds, with what closed windows
 * of this browser left. Those have the clock of this one, and the later act stands. The clock of
 * another machine may differ, so there it counts that this window knew nothing of the act.
 */
function fitting(id: string, held: Fields, row: Fields, change: Fields, at: number): Fields {
  const time = placedAt(change);
  const isKnown = isPlacedAs(held, rowIn(id)) || mine.has(placedAt(held));
  const waited = at - (mine.get(time) ?? at);
  const isOld = waited > WAITED_MS && (!isKnown || placedAt(row) > time);
  return timed(
    Object.fromEntries(
      Object.entries(isOld ? withoutPlace(change) : change).filter(
        // One that was read further since keeps that (`laidOver`).
        ([name]) => name === "seenSeq" || stands(id, row, name) !== false,
      ),
    ),
  );
}

/**
 * The server has answered for `asked` of the thread `id`, and has taken `sent` of
 * it. What was changed or undone here since has still to go, and an undo takes
 * back what the server holds now.
 */
function taken(id: string, asked: Fields, sent: Fields): void {
  const left = Object.entries(unsaved.get(id) ?? {}).filter(
    ([name, value]) => !(Object.hasOwn(asked, name) && Object.is(asked[name], value)),
  );
  const took = Object.entries(takesBack.get(id) ?? {}).map(([name, value]) => [
    name,
    Object.hasOwn(sent, name) ? sent[name] : value,
  ]);
  keepUnsaved(id, left, Object.fromEntries(took));
}

/** Keeps in this browser what the server has not taken yet: the window may be closed before it does. */
function remember(): void {
  const left = [...unsaved].map(([id, change]) => {
    const known = rowIn(id);
    const names = new Set([...Object.keys(change), ...(places(change) ? PLACE : [])]);
    const was = [...names].map((name) => [name, Reflect.get(known, name)]);
    return [id, { change, was: Object.fromEntries(was) }];
  });
  const text = JSON.stringify(Object.fromEntries(left), (_, value: unknown) => value ?? null);
  pageWrite(UNSAVED + PAGE_ID, left.length === 0 ? null : text);
  useThreadFacts.setState({ keeps: pageStoreTakes() });
}

/**
 * Lays over `all` what windows that are gone could not save, but nothing over what somebody changed
 * since. Where the thread stands goes whole or not at all: an act that was taken back since has left
 * the values as they were, and another time.
 */
async function takeOver(all: Map<string, unknown>, at: number) {
  const keys: string[] = [];
  const left: { readonly id: string; readonly change: Fields; readonly was: Fields }[] = [];
  for (const key of pageKeys(UNSAVED)) {
    if (await pageLives(key.slice(UNSAVED.length))) continue;
    keys.push(key);
    for (const [id, one] of Object.entries(keptUnder(key))) left.push({ id, ...one });
  }
  let changed = false;
  // The later of two acts comes first, and the other one finds the thread changed.
  for (const { id, change, was } of left.toSorted(
    (a, b) => placedAt(b.change) - placedAt(a.change),
  )) {
    const row = all.get(id) ?? { ...NO_FACTS };
    if (!isRow(row)) continue;
    const same = (name: string): boolean => Object.is(row[name] ?? null, was[name] ?? null);
    // An earlier version kept no time with it.
    const acts =
      places(change) && isPlacedAs(row, was)
        ? { [PLACED_AT]: at, ...change }
        : withoutPlace(change);
    const part = Object.entries(acts).filter(([name]) => PLACE.has(name) || same(name));
    if (part.length === 0) continue;
    all.set(id, laidOver(id, row, at, Object.fromEntries(part)));
    changed = true;
  }
  return { keys, changed };
}

function keptUnder(key: string): z.output<typeof UnsavedSchema> {
  try {
    return UnsavedSchema.parse(JSON.parse(pageRead(key) ?? "{}"));
  } catch {
    return {};
  }
}

async function save(): Promise<void> {
  let laid: readonly Step[] = [];
  /** Only a write leaves a doubt: a read whose answer was lost has changed nothing. */
  let wrote = false;
  try {
    await withPageLock("swarm-thread-facts", async () => {
      const began = ++asked;
      const held = await stored();
      const all = new Map(held);
      const at = Date.now();
      const left = await takeOver(all, at);
      const asks = ready(all).map(([id, change]) => ({
        id,
        change,
        sent: fitting(id, rowIn(id, held), rowIn(id, all), change, at),
      }));
      const writes = asks.filter(({ sent }) => Object.keys(sent).length > 0);
      const ids = new Set(writes.map(({ id }) => id));
      laid = [...steps].filter(({ id, over }) => over === null && ids.has(id));
      for (const step of laid) step.over = rowIn(step.id, all);
      for (const { id, sent } of writes) all.set(id, laidOver(id, rowIn(id, all), at, sent));
      wrote = left.changed || writes.length > 0;
      const next = wrote ? kept(all) : all;
      if (wrote) await writeConfig(KEY, Object.fromEntries(next));
      for (const key of left.keys) pageWrite(key, null);
      for (const step of laid) steps.delete(step);
      for (const { id, change, sent } of asks) taken(id, change, sent);
      // A read that began meanwhile waits for this lock: `loadThreadFacts` saves while anything is unsaved.
      show(next, began);
    });
  } catch (error) {
    for (const step of laid) step.over = null;
    const status = wrote && mayHaveArrived(error) ? "unknown" : "failed";
    useThreadFacts.setState({ status, error: errorMessage(error) });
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

/** A thread as it is shown: what the server holds of it, with what changed here since on top. */
function factsHere(id: string): ThreadFacts {
  const change = unsaved.get(id);
  if (change === undefined) return factsOf(rows.get(id));
  return factsOf(laidOver(id, rowIn(id), Date.now(), change));
}

/** Shows what the server held at `when`, unless something newer is shown already. */
function show(all: ReadonlyMap<string, unknown>, when: number): void {
  if (when < shown) return;
  shown = when;
  rows = all;
  remember();
  const ids = new Set([...rows.keys(), ...unsaved.keys()]);
  const facts = new Map([...ids].map((id) => [id, factsHere(id)]));
  useThreadFacts.setState({ status: "ready", error: null, facts });
}

export const useThreadFacts = create<FactsStore>()((set, get) => {
  /**
   * Lays `part` over what waits to be saved of a thread, without the fields in
   * `gone`. `took` is what an undo takes back with it; what a person changes anew
   * takes nothing back, but to read on does not make the undo of `seenSeq` another one.
   */
  const change = (
    id: string,
    part: Fields,
    gone: readonly string[] = [],
    took: Fields = {},
  ): void => {
    const known = { ...rowIn(id), ...unsaved.get(id) };
    // Later than what this window knows of, whatever clock that one was made by.
    const time = Math.max(Date.now(), placedAt(known) + 1);
    if (places(part)) mine.set(time, Date.now());
    const placed = places(part) ? { [PLACED_AT]: time } : {};
    const left = Object.entries({ ...unsaved.get(id), ...part, ...placed }).filter(
      ([name]) => !gone.includes(name),
    );
    const still = Object.entries(takesBack.get(id) ?? {}).filter(
      ([name]) => name === "seenSeq" || !Object.hasOwn(part, name),
    );
    keepUnsaved(id, left, { ...Object.fromEntries(still), ...took });
    remember();
    set(({ facts }) => ({ facts: new Map(facts).set(id, factsHere(id)) }));
    later();
  };
  return {
    status: "loading",
    keeps: true,
    error: null,
    facts: new Map(),
    update(id, part) {
      const before = unsaved.get(id) ?? {};
      const step: Step = { id, before, beforeTook: takesBack.get(id) ?? {}, over: null };
      steps.add(step);
      change(id, { ...part });
      return () => {
        const now = factsHere(id);
        const names = Object.entries(part).flatMap(([name, value]) =>
          Object.is(Reflect.get(now, name), value) ? [name] : [],
        );
        if (names.length === 0) return;
        const { before, beforeTook, over } = step;
        const from = (name: string): Fields | null => (Object.hasOwn(before, name) ? before : over);
        const back = names.flatMap((name) => {
          const row = from(name);
          return row === null ? [] : [[name, row[name]] as const];
        });
        // Where an earlier undo waits here, the server holds what that one takes back.
        const waits: Fields = over === null ? beforeTook : { ...part, ...takesBack.get(id) };
        const took = back.flatMap(([name]) =>
          Object.hasOwn(waits, name) ? [[name, waits[name]] as const] : [],
        );
        // What was never sent only leaves what is to be sent.
        change(
          id,
          Object.fromEntries(back),
          names.filter((name) => from(name) === null),
          Object.fromEntries(took),
        );
      };
    },
    markSeen(id, seq, at) {
      if (seq <= (get().facts.get(id)?.seenSeq ?? 0)) return;
      change(id, { seenSeq: seq, seenAt: at });
    },
  };
});

/** Reads what every window did, and saves what this one could not, or one that is closed. Called at the start, and each time the window is shown or the stream attaches again. */
export async function loadThreadFacts(): Promise<void> {
  if (unsaved.size > 0 || pageKeys(UNSAVED).length > 0) {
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
