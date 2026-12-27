// What a person did to each thread: its title, whether it is put away, pinned or
// asleep, and how far it was read. It rests in the server's own config, so every
// window and every machine that opens this Swarm sees the same list.
//
// Only what was changed here is written, field by field, over what the server
// holds at that moment: two windows that change two things of one thread keep both,
// and what this version cannot read stays as it is.

import * as z from "zod";
import { create } from "zustand";
import { errorMessage } from "#lib/is-error";
import { withPageLock } from "#lib/page-lock";
import { readConfig, writeConfig } from "#lib/tauri";
import { NO_FACTS, type ThreadFacts } from "#lib/thread/threads";

const KEY = "thread_facts";
/** Changes that come together are one write. */
const WRITE_AFTER_MS = 400;
/** The config file is written whole each time, so what nobody touched for longest leaves it first. */
const MOST_ROWS = 2000;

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

export type FactChange = Partial<Omit<ThreadFacts, "changedAt">>;

interface FactsStore {
  /** `failed`: what is changed here lasts as long as this window. */
  readonly status: "loading" | "ready" | "failed";
  readonly error: string | null;
  readonly facts: ReadonlyMap<string, ThreadFacts>;
  /**
   * Returns its own undo, which gives back only what it changed and nobody
   * changed since: what the server held when the change was saved.
   */
  readonly update: (id: string, change: FactChange) => () => void;
  /** Called when a thread is left, never when it is opened. It only moves forward. */
  readonly markSeen: (id: string, seq: number, at: number) => void;
}

/** A stored row, or fields of one: as they are, whatever a later version put there. */
type Fields = Readonly<Record<string, unknown>>;

const isRow = (row: unknown): row is Fields =>
  typeof row === "object" && row !== null && !Array.isArray(row);

/** What this window knows the server to hold. */
let rows: ReadonlyMap<string, unknown> = new Map();
/** What the server has not taken yet, by thread. A field that is undefined leaves the row: JSON has none. */
const unsaved = new Map<string, Fields>();
/** The threads whose `seenSeq` an undo set back, which nothing else may do. */
const setBack = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;

/** A change that can be undone, until it is saved. */
interface Step {
  readonly id: string;
  /** What it was laid over here: earlier changes that were not saved either. */
  readonly before: Fields;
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

/** `row` with what this window changed and has not saved. */
function laidOver(id: string, row: Fields, at: number): Fields {
  const change = unsaved.get(id) ?? {};
  const known = factsOf(row);
  const { seenSeq, seenAt: _, ...others } = change;
  const behind = typeof seenSeq === "number" && !setBack.has(id) && known.seenSeq >= seenSeq;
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

/** What is still to be saved of the thread `id`: `left`, and nothing else. */
function keepUnsaved(id: string, left: readonly (readonly [string, unknown])[]): void {
  if (left.length === 0) unsaved.delete(id);
  else unsaved.set(id, Object.fromEntries(left));
  if (left.every(([name]) => name !== "seenSeq")) setBack.delete(id);
}

/** The server has taken `sent` of the thread `id`; what was changed or undone here since has still to go. */
function taken(id: string, sent: Fields): void {
  const left = Object.entries(unsaved.get(id) ?? {}).filter(
    ([name, value]) => !(Object.hasOwn(sent, name) && Object.is(sent[name], value)),
  );
  keepUnsaved(id, left);
}

async function save(): Promise<void> {
  let laid: readonly Step[] = [];
  try {
    await withPageLock("swarm-thread-facts", async () => {
      const began = ++asked;
      const all = await stored();
      const sent = ready(all);
      if (sent.length === 0) {
        show(all, began);
        return;
      }
      const at = Date.now();
      const ids = new Set(sent.map(([id]) => id));
      laid = [...steps].filter(({ id, over }) => over === null && ids.has(id));
      const rowOf = (id: string): Fields => {
        const row = all.get(id);
        return isRow(row) ? row : { ...NO_FACTS };
      };
      for (const step of laid) step.over = rowOf(step.id);
      for (const id of ids) all.set(id, laidOver(id, rowOf(id), at));
      const next = kept(all);
      await writeConfig(KEY, Object.fromEntries(next));
      for (const step of laid) steps.delete(step);
      for (const [id, change] of sent) taken(id, change);
      // A read that began meanwhile waits for this lock: `loadThreadFacts` saves while anything is unsaved.
      show(next, began);
    });
  } catch (error) {
    for (const step of laid) step.over = null;
    useThreadFacts.setState({ status: "failed", error: errorMessage(error) });
  }
}

function later(): void {
  clearTimeout(timer);
  timer = setTimeout(() => void save(), WRITE_AFTER_MS);
}

/** A thread as it is shown: what the server holds of it, with what changed here since on top. */
function factsHere(id: string): ThreadFacts {
  const row = rows.get(id);
  if (!unsaved.has(id)) return factsOf(row);
  return factsOf(laidOver(id, isRow(row) ? row : { ...NO_FACTS }, Date.now()));
}

/** Shows what the server held at `when`, unless something newer is shown already. */
function show(all: ReadonlyMap<string, unknown>, when: number): void {
  if (when < shown) return;
  shown = when;
  rows = all;
  const ids = new Set([...rows.keys(), ...unsaved.keys()]);
  const facts = new Map([...ids].map((id) => [id, factsHere(id)]));
  useThreadFacts.setState({ status: "ready", error: null, facts });
}

export const useThreadFacts = create<FactsStore>()((set, get) => {
  /** Lays `part` over what waits to be saved of a thread, without the fields in `gone`. */
  const change = (id: string, part: Fields, gone: readonly string[] = []): void => {
    const left = Object.entries({ ...unsaved.get(id), ...part }).filter(
      ([name]) => !gone.includes(name),
    );
    keepUnsaved(id, left);
    set(({ facts }) => ({ facts: new Map(facts).set(id, factsHere(id)) }));
    later();
  };
  return {
    status: "loading",
    error: null,
    facts: new Map(),
    update(id, part) {
      const step: Step = { id, before: unsaved.get(id) ?? {}, over: null };
      steps.add(step);
      change(id, { ...part });
      return () => {
        const now = factsHere(id);
        const names = Object.entries(part).flatMap(([name, value]) =>
          Object.is(Reflect.get(now, name), value) ? [name] : [],
        );
        if (names.length === 0) return;
        const { before, over } = step;
        const from = (name: string): Fields | null => (Object.hasOwn(before, name) ? before : over);
        const back = names.flatMap((name) => {
          const row = from(name);
          return row === null ? [] : [[name, row[name]] as const];
        });
        if (over !== null && names.includes("seenSeq")) setBack.add(id);
        // What was never sent only leaves what is to be sent.
        change(
          id,
          Object.fromEntries(back),
          names.filter((name) => from(name) === null),
        );
      };
    },
    markSeen(id, seq, at) {
      if (seq <= (get().facts.get(id)?.seenSeq ?? 0)) return;
      change(id, { seenSeq: seq, seenAt: at });
    },
  };
});

/** Reads what every window did, and saves what this one could not. Called at the start and each time the window is shown. */
export async function loadThreadFacts(): Promise<void> {
  if (unsaved.size > 0) {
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
