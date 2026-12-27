// What a person did to each thread: its title, whether it is put away, pinned or
// asleep, and how far it was read. It rests in the server's own config, so every
// window and every machine that opens this Swarm sees the same list.
//
// Only what was changed here is written, field by field, over what the server
// holds at that moment: two windows that change two things of one thread keep both.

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
  /** Returns its own undo, which gives back only what it changed and nobody changed since. */
  readonly update: (id: string, change: FactChange) => () => void;
  /** Called when a thread is left, never when it is opened. It only moves forward. */
  readonly markSeen: (id: string, seq: number, at: number) => void;
}

/** What the server has not taken yet, by thread. */
const unsaved = new Map<string, FactChange>();
/** The threads whose `seenSeq` an undo set back, which nothing else may do. */
const setBack = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;

function changed(id: string, row: ThreadFacts, change: FactChange, at: number): ThreadFacts {
  const seenSeq = setBack.has(id)
    ? (change.seenSeq ?? row.seenSeq)
    : Math.max(row.seenSeq, change.seenSeq ?? 0);
  return { ...row, ...change, seenSeq, changedAt: Math.max(row.changedAt, at) };
}

/** The stored rows as they are, whatever a later version put into them. */
async function stored(): Promise<Map<string, unknown>> {
  const raw = await readConfig(KEY, z.unknown());
  if (raw === null || raw === undefined) return new Map();
  if (typeof raw !== "object" || Array.isArray(raw)) {
    // Writing over it would lose what it was.
    throw new Error("The Saved List Is Not In A Form This Version Reads");
  }
  return new Map(Object.entries(raw));
}

function factsOf(row: unknown): ThreadFacts {
  const parsed = RowSchema.safeParse(row);
  return parsed.success ? parsed.data : NO_FACTS;
}

/** The newest rows; what a person named or pinned stays whatever its age. */
function kept(rows: ReadonlyMap<string, unknown>): ReadonlyMap<string, unknown> {
  if (rows.size <= MOST_ROWS) return rows;
  const weight = (row: unknown): number => {
    const { title, pinned, changedAt } = factsOf(row);
    return pinned || title !== null ? Number.POSITIVE_INFINITY : changedAt;
  };
  const byAge = [...rows].map(([id, row]) => ({ id, row, weight: weight(row) }));
  byAge.sort((a, b) => (a.weight === b.weight ? 0 : b.weight - a.weight));
  return new Map(byAge.slice(0, MOST_ROWS).map(({ id, row }) => [id, row]));
}

/** `rows` with what this window changed and has not saved. */
function withUnsaved(rows: ReadonlyMap<string, unknown>, at: number): Map<string, unknown> {
  const all = new Map(rows);
  for (const [id, change] of unsaved) {
    const before = all.get(id);
    const past = typeof before === "object" ? before : null;
    all.set(id, { ...past, ...changed(id, factsOf(before), change, at) });
  }
  return all;
}

async function save(): Promise<void> {
  const sent = new Map(unsaved);
  try {
    const rows = await withPageLock("swarm-thread-facts", async () => {
      const all = kept(withUnsaved(await stored(), Date.now()));
      await writeConfig(KEY, Object.fromEntries(all));
      return all;
    });
    for (const [id, change] of sent) {
      if (unsaved.get(id) !== change) continue;
      unsaved.delete(id);
      setBack.delete(id);
    }
    show(rows);
    if (unsaved.size > 0) later();
  } catch (error) {
    useThreadFacts.setState({ status: "failed", error: errorMessage(error) });
  }
}

function later(): void {
  clearTimeout(timer);
  timer = setTimeout(() => void save(), WRITE_AFTER_MS);
}

/** `rows` from the server, with what changed here since on top. */
function show(rows: ReadonlyMap<string, unknown>): void {
  const all = withUnsaved(rows, Date.now());
  const facts = new Map([...all].map(([id, row]) => [id, factsOf(row)]));
  useThreadFacts.setState({ status: "ready", error: null, facts });
}

export const useThreadFacts = create<FactsStore>()((set, get) => {
  const change = (id: string, part: FactChange): void => {
    const { facts } = get();
    const row = changed(id, facts.get(id) ?? NO_FACTS, part, Date.now());
    set({ facts: new Map(facts).set(id, row) });
    unsaved.set(id, { ...unsaved.get(id), ...part });
    later();
  };
  return {
    status: "loading",
    error: null,
    facts: new Map(),
    update(id, part) {
      const before = get().facts.get(id) ?? NO_FACTS;
      change(id, part);
      return () => {
        const now = get().facts.get(id) ?? NO_FACTS;
        const back = Object.entries(part).flatMap(([name, value]) =>
          Object.is(Reflect.get(now, name), value) ? [[name, Reflect.get(before, name)]] : [],
        );
        if (back.length === 0) return;
        if (back.some(([name]) => name === "seenSeq")) setBack.add(id);
        change(id, Object.fromEntries(back));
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
  try {
    show(await stored());
  } catch (error) {
    useThreadFacts.setState({ status: "failed", error: errorMessage(error) });
  }
}
