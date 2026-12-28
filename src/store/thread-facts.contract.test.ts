// What becomes of an act on the list, judged over generated scripts by docs/threads.md, "The List":
// three browsers with a clock each, two of them with two windows, over one server whose replies can
// be lost.
//
// The oracle knows no mark that the store leaves in a row. It holds the list of what was pressed and
// the order in which the server took it, and says after each step what every window shows, what the
// server holds and what is told.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RpcConnectionLostError } from "#lib/transport";

/** The page whose code runs, also after an `await` and in a timer. */
const here = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return new AsyncLocalStorage<Page>();
});
const page = (): Page => {
  const running = here.getStore();
  if (running === undefined) throw new Error("No page runs");
  return running;
};
vi.mock("#lib/tauri", () => ({
  readConfig: () => page().read(),
  writeConfig: (_: string, value: unknown) => page().write(value),
}));
vi.mock("#lib/page-store", () => ({
  pageStoreTakes: () => true,
  pageRead: (key: string) => page().browser.storage.get(key) ?? null,
  pageKeys: (prefix: string) =>
    [...page().browser.storage.keys()].filter((key) => key.startsWith(prefix)),
  pageWrite: (key: string, value: string | null) => {
    if (value === null) page().browser.storage.delete(key);
    else page().browser.storage.set(key, value);
  },
}));
// Each window has a store of its own. What holds nothing of a window is loaded once.
vi.mock("zod", (original) => original());
vi.mock("zustand", (original) => original());
vi.mock("#lib/transport", (original) => original());
vi.mock("#lib/lost-reply", (original) => original());
vi.mock("#lib/thread/threads", (original) => original());

/** Each part takes about 2 s; a machine at its limit takes longer. */
const PATIENCE_MS = 30_000;
const THREAD = "aaaaaaaa-0000-4000-8000-000000000001";
const START = 1_798_117_260_000;
const TOMORROW = START + 40_000_000;
/** What the contract calls waiting. */
const WAITED_MS = 5000;

type Field = "title" | "pinned" | "settledAt" | "snoozedUntil";
type Values = Partial<Record<Field, unknown>>;
type Row = Readonly<Record<Field, unknown>> & { readonly seenSeq: number };
const KINDS: readonly (readonly Field[])[] = [["pinned", "settledAt", "snoozedUntil"], ["title"]];
const EMPTY: Row = {
  title: null,
  pinned: false,
  settledAt: null,
  snoozedUntil: null,
  seenSeq: 0,
};
const fieldsOf = (values: Values): Field[] =>
  KINDS.flat().filter((name) => Object.hasOwn(values, name));
const pick = (values: Values, names: readonly Field[]): Values =>
  Object.fromEntries(names.map((name) => [name, values[name]]));
const isEqual = (one: Values, other: Values, names: readonly Field[] = KINDS.flat()): boolean =>
  names.every((name) => one[name] === other[name]);
/** What the list shows of `values`: the name, and which of the three places it is, not since when. */
const looks = ({ title, pinned, settledAt, snoozedUntil }: Values): string =>
  JSON.stringify([title, pinned, settledAt !== null, snoozedUntil !== null]);

/** One press or undo, as far as it is of one kind. */
interface Act {
  /** Its place among all presses. */
  readonly n: number;
  readonly browser: Browser;
  readonly kind: readonly Field[];
  part: Values;
  /** What the window showed before and after it. */
  readonly before: Values;
  readonly saw: Values;
  /** How much of the server's history the window had read. */
  readonly knew: number;
  readonly at: number;
  readonly clock: number;
  /** What an undo takes back. */
  readonly takes: Values | null;
  /** Whether the server may have it, and what an undo then gives back. */
  sent: boolean;
  gives: Values | null;
  /** Whether another window took it from this one's store, and somebody was told what became of it. */
  isTaken: boolean;
}
/** How far the thread was read. `takes` is what the undo of a snooze takes back. */
interface Seen {
  readonly n: number;
  readonly to: number;
  readonly takes: number | null;
  readonly before: number;
  sent: boolean;
  gives: number | null;
}
interface Press {
  readonly acts: readonly Act[];
  readonly seen: Seen | null;
  readonly undo: () => void;
  isUndone: boolean;
}
/** An act that the server took, and what it did there. */
interface Taken {
  readonly act: Act;
  readonly did: string;
}
/** What is to be told, in any of these words. */
type Untold = ReadonlySet<string>;
/** What a window left when it was closed. */
interface Left {
  readonly acts: readonly Act[];
  readonly seen: readonly Seen[];
  readonly untold: Untold | null;
}

/** What the oracle expects of a read of the server and the write that may follow it. */
interface Plan {
  readonly row: Row;
  readonly history: readonly Taken[];
  readonly acts: readonly Act[];
  readonly seen: readonly Seen[];
  readonly left: readonly Left[];
  /** The open windows from which it takes something. */
  readonly others: readonly Page[];
  /** What each act or move was laid over. */
  readonly over: ReadonlyMap<Act, Values>;
  readonly from: ReadonlyMap<Seen, number>;
  readonly gaveWay: ReadonlySet<Act>;
  readonly untold: Untold | null;
  readonly read: { readonly row: Row; readonly history: number };
}

type Fate = "lost before" | "lost after" | "refused" | "slow";

interface Browser {
  readonly name: string;
  readonly storage: Map<string, string>;
  readonly locks: Map<string, { readonly page: Page; readonly go: () => void }[]>;
  /** How far its clock is ahead. */
  ahead: number;
  left: Left[];
}
type Store = typeof import("#store/thread-facts");
interface Page {
  readonly browser: Browser;
  readonly read: () => Promise<unknown>;
  readonly write: (value: unknown) => Promise<void>;
  /** What its code calls it. */
  id: string;
  store: Store | null;
  isOnline: boolean;
  isHidden: boolean;
  fate: Fate | null;
  release: (() => void) | null;
  /** The oracle's own: what it knows the server to hold, and what it has not saved. */
  row: Row;
  history: number;
  acts: Act[];
  seen: Seen[];
  presses: Press[];
  plan: Plan | null;
  isWriting: boolean;
  untold: Untold | null;
}

const PRESSES = {
  settle: (at: number) => ({ settledAt: at, pinned: false, snoozedUntil: null }),
  "bring back": () => ({ settledAt: null }),
  pin: () => ({ pinned: true, settledAt: null }),
  unpin: () => ({ pinned: false }),
  snooze: (_: number, seq: number) => ({
    snoozedUntil: TOMORROW,
    settledAt: null,
    seenSeq: seq,
  }),
  wake: () => ({ snoozedUntil: null }),
  "name it Tides": () => ({ title: "Tides" }),
  "name it Buoys": () => ({ title: "Buoys" }),
  "unname it": () => ({ title: null }),
} as const;
type What = keyof typeof PRESSES;

/** `w` is a window: 0 and 1 are of one browser, 2 and 3 of another, 4 is alone in the third. */
type Op =
  | readonly [w: number, what: What]
  | readonly [w: number, what: "undo", back: number]
  | readonly [w: number, what: Fate]
  | readonly [
      w: number,
      what: "read" | "cut" | "join" | "hide" | "show" | "close" | "open" | "leave" | "release",
    ]
  | readonly ["pass", ms: number]
  | readonly ["clock", b: number, ahead: number];

const flush = () => new Promise<void>((done) => setImmediate(done));

function no(what: string): never {
  throw new Error(what);
}

let server: unknown;
/** The time, and what waits for it. */
let now = START;
const timers = new Map<number, { readonly at: number; readonly page: Page; run: () => void }>();

async function world(hasLocks: boolean) {
  tellsWindows(hasLocks);
  now = START;
  server = null;
  timers.clear();
  let count = 0;
  let row = EMPTY;
  let history: readonly Taken[] = [];
  const browsers = ["here", "there", "elsewhere"].map(
    (name): Browser => ({ name, storage: new Map(), locks: new Map(), ahead: 0, left: [] }),
  );
  const pages: (Page | null)[] = [null, null, null, null, null];

  const clockOf = ({ ahead }: Browser): number => now + ahead;
  const shownIn = ({ row, acts, seen }: Page): Row => {
    const values: Values = Object.assign({}, ...acts.map(({ part }) => part));
    const seenSeq = seen.reduce(
      (last, { to, takes }) => (takes === null ? Math.max(last, to) : last === takes ? to : last),
      row.seenSeq,
    );
    return { ...row, ...values, seenSeq };
  };

  /** The other open windows of its browser that keep something: without Web Locks nobody can tell that they live. */
  const othersOf = ({ id, browser }: Page): Page[] =>
    pages.filter(
      (other) =>
        other !== null &&
        other.id !== id &&
        other.browser === browser &&
        browser.storage.has(`swarm.facts.${other.id}`),
    ) as Page[];
  /** What is to become of `acts` of one browser, when a window of it reads the server. */
  const judge = (page: Page): Plan => {
    const { browser } = page;
    const others = hasLocks ? [] : othersOf(page);
    const left = [...browser.left, ...others.map(leftOf)];
    const closed = new Set(left.flatMap(({ acts }) => acts));
    const acts = [...closed, ...page.acts].toSorted((a, b) => a.n - b.n);
    const seen = [...left.flatMap((one) => one.seen), ...page.seen].toSorted((a, b) => a.n - b.n);
    const next = { ...row };
    const all = [...history];
    const over = new Map<Act, Values>();
    const from = new Map<Seen, number>();
    const gaveWay = new Set<Act>();
    for (const act of acts) {
      // Its reply was lost, and it is there.
      if (all.some((taken) => taken.act === act)) continue;
      const same = all.filter((taken) => taken.act.kind === act.kind);
      if (same.some((taken) => taken.act.browser === browser && taken.act.n > act.n)) continue;
      const elapsed = clockOf(browser) - act.clock;
      const waited =
        now - act.at > WAITED_MS || elapsed > WAITED_MS || (closed.has(act) && elapsed < 0);
      const isKnown = all
        .slice(act.knew)
        .every((taken) => taken.act.kind !== act.kind || taken.act.browser === browser);
      if (waited && !isKnown) {
        gaveWay.add(act);
        continue;
      }
      const { takes } = act;
      const names = fieldsOf(act.part).filter(
        (name) => waited || takes === null || next[name] === takes[name],
      );
      if (names.length === 0) continue;
      over.set(act, waited ? act.before : pick(next, act.kind));
      Object.assign(next, waited ? act.saw : pick(act.part, names));
      all.push({ act, did: wordFor(pick(act.part, names)) });
    }
    for (const move of seen) {
      if (move.takes === null ? move.to <= next.seenSeq : move.takes !== next.seenSeq) continue;
      from.set(move, next.seenSeq);
      next.seenSeq = move.to;
    }
    const told = KINDS.flatMap((kind): Untold[] => {
      const last = [...gaveWay].findLast((act) => act.kind === kind && !act.isTaken);
      if (last === undefined) return [];
      const since = acts.filter((act) => act.kind === kind && act.n > last.n);
      const saw: Values = Object.assign({}, last.saw, ...since.map(({ part }) => part));
      if (looks(pick(next, kind)) === looks(saw)) return [];
      const theirs = all.findLast(({ act }) => act.kind === kind && act.browser !== browser);
      return theirs === undefined ? [] : [new Set([theirs.did])];
    });
    const read = { row, history: history.length };
    const untold = merged([...told, page.untold, ...left.map((one) => one.untold)]);
    return { row: next, history: all, acts, seen, left, over, from, gaveWay, untold, read, others };
  };

  /** The server took what `page` sent. */
  const arrive = (plan: Plan): void => {
    ({ row, history } = plan);
  };
  /** What each thing was laid over, now that the server has it or may have it. A window from which it was taken knows only what it showed. */
  const noteSent = ({ acts, seen }: Page, plan: Plan): void => {
    const { over, from, others } = plan;
    for (const act of acts) {
      if (over.has(act)) Object.assign(act, { sent: true, gives: over.get(act) });
    }
    for (const move of seen) {
      if (from.has(move)) Object.assign(move, { sent: true, gives: from.get(move) });
    }
    for (const other of others) {
      for (const one of [...other.acts, ...other.seen]) {
        if (![...plan.acts, ...plan.seen].includes(one)) continue;
        Object.assign(one, { sent: true, gives: one.gives ?? one.before });
      }
    }
  };
  const finish = (page: Page, plan: Plan): void => {
    noteSent(page, plan);
    for (const act of page.acts) if (plan.gaveWay.has(act)) act.gives = null;
    page.acts = page.acts.filter((act) => !plan.acts.includes(act));
    page.seen = page.seen.filter((move) => !plan.seen.includes(move));
    page.browser.left = page.browser.left.filter((one) => !plan.left.includes(one));
    for (const other of plan.others) {
      for (const act of other.acts) if (plan.acts.includes(act)) act.isTaken = true;
      other.untold = null;
    }
    Object.assign(page, { row: plan.row, history: plan.history.length, untold: plan.untold });
  };
  const readOnly = (page: Page, { read }: Plan): void => {
    Object.assign(page, read);
  };

  const makePage = (browser: Browser): Page => {
    const page: Page = {
      browser,
      async read() {
        if (!page.isOnline) throw new Error("No Connection");
        page.plan = judge(page);
        return structuredClone(server);
      },
      async write(value) {
        const { plan, fate } = page;
        if (!page.isOnline || plan === null) throw new Error("No Connection");
        page.fate = null;
        if (fate === "refused" || fate === "lost before") {
          page.plan = null;
          readOnly(page, plan);
          if (fate === "refused") throw new Error("Refused");
          noteSent(page, plan);
          throw new RpcConnectionLostError("write_config");
        }
        server = structuredClone(value);
        arrive(plan);
        noteSent(page, plan);
        if (fate === "slow") {
          const { promise, resolve } = Promise.withResolvers<void>();
          page.isWriting = true;
          page.release = resolve;
          await promise;
          page.release = null;
          page.isWriting = false;
        }
        page.plan = null;
        if (fate === "lost after") {
          readOnly(page, plan);
          throw new RpcConnectionLostError("write_config");
        }
        finish(page, plan);
      },
      id: "",
      store: null,
      isOnline: true,
      isHidden: false,
      fate: null,
      release: null,
      row: EMPTY,
      history: 0,
      acts: [],
      seen: [],
      presses: [],
      plan: null,
      isWriting: false,
      untold: null,
    };
    return page;
  };

  /** Runs `run` in `page`, and all that follows from it at once. */
  const enter = async <T>(page: Page, run: (store: Store) => T): Promise<T> => {
    const { store } = page;
    if (store === null) throw new Error("It is not open");
    const result = here.run(page, () => run(store));
    await settled();
    return result;
  };
  const settled = async (): Promise<void> => {
    await flush();
    for (const page of pages) {
      // It read, and had nothing to write.
      if (page === null || page.plan === null || page.isWriting) continue;
      const { plan } = page;
      page.plan = null;
      if (plan.over.size > 0 || plan.row.seenSeq !== plan.read.row.seenSeq) {
        no(`it was to write ${JSON.stringify(plan.row)}, and wrote nothing`);
      }
      finish(page, plan);
    }
  };

  const open = async (w: number): Promise<void> => {
    const browser = browsers[w >> 1];
    if (browser === undefined) return;
    const page = makePage(browser);
    pages[w] = page;
    await here.run(page, async () => {
      vi.resetModules();
      const store = await import("#store/thread-facts");
      const { announcePage, PAGE_ID } = await import("#lib/page-lock");
      announcePage();
      Object.assign(page, { id: PAGE_ID, store });
      await store.loadThreadFacts();
    });
    await settled();
  };
  const close = (w: number, page: Page): void => {
    pages[w] = null;
    for (const [id, timer] of timers) if (timer.page === page) timers.delete(id);
    leaveLocks(page);
    const left = leftOf(page);
    if (left.acts.length + left.seen.length > 0 || left.untold !== null)
      page.browser.left.push(left);
  };

  const press = async (page: Page, what: What): Promise<void> => {
    const n = ++count;
    const { browser } = page;
    const clock = clockOf(browser);
    const { seenSeq, ...part }: Values & { seenSeq?: number } = PRESSES[what](clock, n * 10);
    const shown = shownIn(page);
    const acts = KINDS.filter((kind) => kind.some((name) => Object.hasOwn(part, name))).map(
      (kind) => makeAct(page, n, kind, part, null, shown),
    );
    page.acts.push(...acts);
    const seen: Seen | null =
      seenSeq === undefined
        ? null
        : { n, to: seenSeq, takes: null, before: shownIn(page).seenSeq, sent: false, gives: null };
    if (seen !== null) page.seen.push(seen);
    const change = seenSeq === undefined ? part : { ...part, seenSeq };
    const undo = await enter(page, ({ useThreadFacts }) =>
      useThreadFacts.getState().update(THREAD, change as Parameters<StoreUpdate>[1]),
    );
    page.presses.push({ acts, seen, undo, isUndone: false });
  };
  const makeAct = (
    page: Page,
    n: number,
    kind: readonly Field[],
    part: Values,
    takes: Values | null,
    shown: Row,
  ): Act => ({
    n,
    browser: page.browser,
    kind,
    part,
    before: pick(shown, kind),
    saw: { ...pick(shown, kind), ...part },
    knew: page.history,
    at: now,
    clock: clockOf(page.browser),
    takes,
    sent: false,
    gives: null,
    isTaken: false,
  });
  /** What a press that never went out leaves behind when it is undone. */
  const forget = (page: Page, act: Act, names: readonly Field[]): void => {
    const later = page.acts
      .slice(page.acts.indexOf(act) + 1)
      .filter(({ kind }) => kind === act.kind);
    for (const name of names) {
      act.saw[name] = act.before[name];
      for (const one of later) {
        one.before[name] = act.before[name];
        if (Object.hasOwn(one.part, name)) break;
        one.saw[name] = act.before[name];
      }
    }
    act.part = pick(
      act.part,
      fieldsOf(act.part).filter((name) => !names.includes(name)),
    );
    if (fieldsOf(act.part).length === 0) page.acts = page.acts.filter((one) => one !== act);
  };
  const undo = async (page: Page, back: number): Promise<void> => {
    const press = page.presses.at(-1 - back);
    if (press === undefined) return;
    const n = ++count;
    if (!press.isUndone) {
      press.isUndone = true;
      for (const act of press.acts) {
        const shown = shownIn(page);
        const names = fieldsOf(act.part).filter((name) => shown[name] === act.part[name]);
        const { gives } = act;
        if (page.acts.includes(act) && !act.sent) forget(page, act, names);
        else if (gives !== null) {
          const changed = names.filter((name) => gives[name] !== act.part[name]);
          if (changed.length === 0) continue;
          page.acts.push(makeAct(page, n, act.kind, pick(gives, changed), act.part, shown));
        }
      }
      const { seen } = press;
      if (seen !== null && shownIn(page).seenSeq === seen.to) {
        if (page.seen.includes(seen) && !seen.sent) {
          page.seen = page.seen.filter((one) => one !== seen);
        } else if (seen.gives !== null && seen.gives !== seen.to) {
          page.seen.push({
            n,
            to: seen.gives,
            takes: seen.to,
            before: seen.to,
            sent: false,
            gives: null,
          });
        }
      }
    }
    await enter(page, () => press.undo());
  };
  const leave = async (page: Page): Promise<void> => {
    const n = ++count;
    const to = n * 10 - 15;
    if (to > shownIn(page).seenSeq) {
      // It stands for all that was read before it.
      page.seen = page.seen.filter(({ takes }) => takes !== null);
      page.seen.push({
        n,
        to,
        takes: null,
        before: shownIn(page).seenSeq,
        sent: false,
        gives: null,
      });
    }
    await enter(page, ({ useThreadFacts }) =>
      useThreadFacts.getState().markSeen(THREAD, to, clockOf(page.browser)),
    );
  };
  const pass = async (ms: number): Promise<void> => {
    const until = now + ms;
    for (;;) {
      const [next] = [...timers].toSorted(([, a], [, b]) => a.at - b.at);
      if (next === undefined || next[1].at > until) break;
      const [id, { at, page, run }] = next;
      timers.delete(id);
      now = at;
      here.run(page, run);
      await settled();
    }
    now = until;
  };

  /** Everybody sees, holds and is told what the words of the contract say. */
  const look = async (): Promise<void> => {
    const held = { ...EMPTY, ...Object(Reflect.get(Object(server), THREAD)) } as Row;
    if (!isEqual(held, row))
      no(`the server holds ${JSON.stringify(held)}, not ${JSON.stringify(row)}`);
    if (held.seenSeq !== row.seenSeq) no(`it is read to ${held.seenSeq}, not to ${row.seenSeq}`);
    for (const [w, page] of pages.entries()) {
      if (page === null) continue;
      const { facts, gaveWay } = await enter(page, ({ useThreadFacts }) =>
        useThreadFacts.getState(),
      );
      const shows = { ...EMPTY, ...facts.get(THREAD) };
      const shown = shownIn(page);
      if (!isEqual(shows, shown) || shows.seenSeq !== shown.seenSeq) {
        no(`window ${w} shows ${JSON.stringify(shows)}, not ${JSON.stringify(shown)}`);
      }
      if (page.isHidden) continue;
      const word = gaveWay.get(THREAD);
      const { untold } = page;
      if (word === undefined ? untold !== null : !untold?.has(word)) {
        no(`window ${w} says ${word ?? "nothing"}, not ${[...(untold ?? ["nothing"])]}`);
      }
      // Somebody sees it, and it is said.
      page.untold = null;
      if (word !== undefined) {
        said.push(word);
        await enter(page, ({ useThreadFacts }) => useThreadFacts.setState({ gaveWay: new Map() }));
      }
    }
  };
  const said: string[] = [];

  const step = async (op: Op): Promise<void> => {
    if (op[0] === "pass") {
      await pass(op[1]);
      return;
    }
    if (op[0] === "clock") {
      const browser = browsers[op[1]];
      if (browser !== undefined) browser.ahead = op[2];
      return;
    }
    const [w, what] = op;
    const page = pages[w];
    if (page === null || page === undefined) {
      if (what === "open") await open(w);
      return;
    }
    const load = () => enter(page, ({ loadThreadFacts }) => void loadThreadFacts());
    if (what === "undo") await undo(page, op[2]);
    else if (what === "read") await load();
    else if (what === "cut") page.isOnline = false;
    else if (what === "join") {
      page.isOnline = true;
      await load();
    } else if (what === "hide") page.isHidden = true;
    else if (what === "show") {
      page.isHidden = false;
      await load();
    } else if (what === "close") {
      close(w, page);
      await settled();
    } else if (what === "leave") await leave(page);
    else if (what === "release") {
      page.release?.();
      await settled();
    } else if (what === "open") return;
    else if (what in PRESSES) await press(page, what as What);
    else page.fate = what as Fate;
  };

  /** Everybody is back, in the order of `order`, and all has settled. */
  const end = async (order: readonly number[]): Promise<void> => {
    const all = order.toSorted((a, b) => a - b);
    for (const w of all) {
      const page = pages[w];
      if (page === null || page === undefined) continue;
      page.fate = null;
      await step([w, "release"]);
    }
    for (let round = 0; round < 2; round++) {
      for (const w of order) {
        for (const what of ["open", "join", "show"] as const) await step([w, what]);
        await look();
      }
      await pass(1000);
      await look();
    }
    for (const w of all) {
      await step([w, "read"]);
      await look();
      const page = pages[w];
      if (page !== null && page !== undefined && !isEqual(shownIn(page), row)) no("not settled");
    }
    for (const { name, storage } of browsers) {
      const kept = [...storage.keys()].filter((key) => key.startsWith("swarm.facts."));
      if (kept.length > 0) no(`${name} still keeps ${kept.map((key) => storage.get(key))}`);
    }
  };

  for (const w of pages.keys()) await open(w);
  return { step, look, end, said, row: () => row };
}
type StoreUpdate = ReturnType<Store["useThreadFacts"]["getState"]>["update"];
/** What an act did that gave these values. */
function wordFor(values: Values): string {
  if (Object.hasOwn(values, "title")) return "Renamed";
  if (typeof values.settledAt === "number") return "Settled";
  if (typeof values.snoozedUntil === "number") return "Snoozed";
  return values.pinned === true ? "Pinned" : "Changed";
}

/** What is told of one thread at once: one of the words stands for all. */
function merged(all: readonly (Untold | null)[]): Untold | null {
  const some = all.filter((one) => one !== null);
  return some.length === 0 ? null : new Set(some.flatMap((words) => [...words]));
}

/** Gives each browser locks of its own, or none, as over plain http. */
function tellsWindows(hasLocks: boolean): void {
  Reflect.deleteProperty(navigator, "locks");
  if (!hasLocks) return;
  const request = async (
    name: string,
    _: unknown,
    run: () => Promise<unknown>,
  ): Promise<unknown> => {
    const { locks } = page().browser;
    const line = locks.get(name) ?? [];
    locks.set(name, line);
    const { promise, resolve } = Promise.withResolvers<void>();
    const mine = { page: page(), go: resolve };
    line.push(mine);
    if (line[0] === mine) resolve();
    await promise;
    try {
      return await run();
    } finally {
      const at = line.indexOf(mine);
      if (at >= 0) line.splice(at, 1);
      if (at === 0) line[0]?.go();
    }
  };
  const query = async () => ({
    held: [...page().browser.locks].flatMap(([name, line]) => (line.length > 0 ? [{ name }] : [])),
  });
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request, query } });
}

/** How far it was read goes back only in a window that is open. */
const leftOf = ({ acts, seen, untold }: Page): Left => ({
  acts,
  seen: seen.filter(({ takes }) => takes === null),
  untold,
});

function leaveLocks(page: Page): void {
  for (const line of page.browser.locks.values()) {
    const [first] = line;
    const others = line.filter((one) => one.page !== page);
    line.splice(0, line.length, ...others);
    if (first !== line[0]) line[0]?.go();
  }
}

/** Numbers that are the same for the same seed (mulberry32). */
function dice(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (most: number): number => Math.floor(next() * most);
  const one = <T>(of: readonly T[]): T => of[below(of.length)] ?? no("nothing to choose from");
  const mixed = <T>(of: readonly T[]): T[] =>
    of
      .map((value) => ({ value, by: next() }))
      .toSorted((a, b) => a.by - b.by)
      .map(({ value }) => value);
  return { below, one, mixed };
}
const WHATS = Object.keys(PRESSES) as What[];
const PLACES = WHATS.filter((what) => !what.includes("name"));

/** A script of anything. What is done next is mostly done in the same window. */
function script(seed: number): readonly Op[] {
  const { below, one } = dice(seed);
  let w = below(2);
  return Array.from({ length: 6 + below(16) }, (): Op => {
    if (below(10) < 4) w = below(5) < 3 ? below(2) : below(5);
    const at = below(100);
    if (at < 32) return [w, one(below(4) > 0 ? PLACES : WHATS)];
    if (at < 47) return [w, "undo", below(4) === 0 ? 1 + below(2) : 0];
    if (at < 61) return ["pass", one([100, 400, 400, 1000, 6000, 6000, 60_000])];
    if (at < 68) return [w, "cut"];
    if (at < 76) return [w, "join"];
    if (at < 80) return [w, "read"];
    if (at < 88)
      return [w, one<Fate>(["lost before", "lost after", "lost after", "refused", "slow"])];
    if (at < 90) return [w, "release"];
    if (at < 92) return [w, "close"];
    if (at < 94) return [w, "open"];
    if (at < 96) return [w, "leave"];
    if (at < 98) return [w, one(["hide", "show"])];
    return ["clock", below(3), one([0, 3_600_000, -3_600_000])];
  });
}

/** Plays `ops`, and says what is wrong; null when all is as the contract says. */
async function wrong(
  ops: readonly Op[],
  order: readonly number[],
  hasLocks: boolean,
): Promise<string | null> {
  try {
    const { step, look, end } = await world(hasLocks);
    for (const op of ops) {
      // Two windows that write at once without Web Locks are outside the contract.
      if (!hasLocks && op[1] === "slow") continue;
      await step(op);
      await look();
    }
    await end(order);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The fewest steps of `ops` that still fail. */
async function shortest(
  ops: readonly Op[],
  fails: (ops: readonly Op[]) => Promise<string | null>,
): Promise<string> {
  let left = ops;
  for (let size = Math.ceil(ops.length / 2); size >= 1; ) {
    let isCut = false;
    for (let at = 0; at < left.length; ) {
      const less = left.toSpliced(at, size);
      if ((await fails(less)) === null) at += size;
      else {
        left = less;
        isCut = true;
      }
    }
    if (!isCut) size = size === 1 ? 0 : Math.ceil(size / 2);
  }
  return `${await fails(left)}\n${left.map((op) => `  ${JSON.stringify(op)},`).join("\n")}`;
}

beforeEach(() => {
  let last = 0;
  vi.stubGlobal("setTimeout", (run: () => void, ms = 0) => {
    last += 1;
    timers.set(last, { at: now + ms, page: page(), run });
    return last;
  });
  vi.stubGlobal("clearTimeout", (id: number) => timers.delete(id));
  vi.spyOn(Date, "now").mockImplementation(() => now + (here.getStore()?.browser.ahead ?? 0));
  vi.spyOn(performance, "now").mockImplementation(() => now - START);
});
afterEach(() => {
  Reflect.deleteProperty(navigator, "locks");
});

/** The windows of one browser act while they are away, and somebody in the other two before or meanwhile. */
function awayScript(seed: number): readonly Op[] {
  const { below, one } = dice(seed);
  const some = (most: number, op: () => Op): Op[] => Array.from({ length: below(most) }, op);
  const theirs = (): Op => [2 * (1 + below(2)), one(WHATS)];
  const ours = (): Op => {
    const at = below(12);
    const w = below(2);
    if (at === 0) return ["clock", 0, one([0, 3_600_000, -3_600_000])];
    if (at === 1) return [w, "leave"];
    if (at < 5) return [w, "undo", below(3) === 0 ? 1 : 0];
    return at < 7 ? ["pass", one([1000, 6000])] : [w, one(below(4) > 0 ? PLACES : WHATS)];
  };
  return [
    ...some(3, theirs),
    ["pass", 1000],
    ...some(3, (): Op => [below(2), "read"]),
    ...some(3, ours),
    ["pass", 1000],
    [0, "cut"],
    ...some(3, theirs),
    ["pass", 1000],
    ...some(2, (): Op => [1, "read"]),
    [1, "cut"],
    ...some(6, ours),
    ...some(3, theirs),
    ...some(4, ours),
    ["pass", 6000],
  ];
}
/** Every way in which two windows can come back, where one was closed or a write goes wrong first. */
const RETURNS: readonly (readonly Op[])[] = [
  ...[0, 1].flatMap((w): (readonly Op[])[] => {
    const back: readonly Op[] = [
      [w, "join"],
      [1 - w, "join"],
    ];
    const fates = ["lost before", "lost after", "refused"] as const;
    return [back, [[w, "close"], ...back], ...fates.map((fate) => [[w, fate], ...back] as const)];
  }),
  [
    [0, "close"],
    [1, "close"],
    [0, "open"],
  ],
];

/** Every other one is of windows that were away, and of what is undone after that. */
const SCRIPTS = 600;
it(
  "keeps the contract in every script",
  async () => {
    for (let seed = 1; seed <= SCRIPTS; seed++) {
      const { below, one, mixed } = dice(-seed);
      const undos = Array.from({ length: 2 }, (): Op => [below(2), "undo", below(2)]);
      const back = [...one(RETURNS), ["pass", one([1000, 6000])], ...undos] as const;
      const ops = seed % 2 === 0 ? script(seed) : [...awayScript(seed), ...back];
      const order = mixed([0, 1, 2, 3, 4]);
      const hasLocks = below(5) > 0;
      if ((await wrong(ops, order, hasLocks)) === null) continue;
      const least = await shortest(ops, (less) => wrong(less, order, hasLocks));
      const how = hasLocks ? "" : ", without Web Locks";
      expect.fail(`seed ${seed}, back in the order ${order}${how}: ${least}`);
    }
  },
  PATIENCE_MS,
);

/** What the server ends with after `ops`, for each way back; null when all are one. */
async function differs(ops: readonly Op[]): Promise<string | null> {
  const ends = new Map<string, readonly Op[]>();
  for (const back of RETURNS) {
    try {
      const { step, end, row } = await world(true);
      for (const op of [...ops, ...back]) await step(op);
      await end([0, 1, 2, 3, 4]);
      const { seenSeq: _, ...values } = row();
      ends.set(JSON.stringify(values), back);
    } catch (error) {
      return `${error} after ${JSON.stringify(back)}`;
    }
  }
  if (ends.size === 1) return null;
  return [...ends].map(([values, back]) => `${values} after ${JSON.stringify(back)}`).join("\n");
}

it(
  "ends with the same, whichever window is back first, was closed or tried again",
  async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const ops = awayScript(seed);
      if ((await differs(ops)) === null) continue;
      expect.fail(`seed ${seed}: ${await shortest(ops, differs)}`);
    }
  },
  PATIENCE_MS,
);

describe("an act on the list", () => {
  /** What the server holds after `ops`, and what was told of it. */
  const play = async (ops: readonly Op[], hasLocks = true) => {
    const { step, look, said, row } = await world(hasLocks);
    for (const op of ops) {
      await step(op);
      await look();
    }
    return { ...row(), said };
  };

  it.each([
    ["snoozed", "pin", "snooze", { pinned: true, snoozedUntil: TOMORROW }],
    ["pinned", "snooze", "pin", { pinned: true, snoozedUntil: TOMORROW }],
  ] as const)(
    "that is saved is not told as lost, and can be undone, where a thread is %s that somebody did more to",
    async (_, theirs, ours, both) => {
      const saved = [
        [2, theirs],
        ["pass", 1000],
        [0, ours],
        ["pass", 1000],
      ] as const;
      expect(await play(saved)).toMatchObject({ ...both, said: [] });
      const undone = await play([...saved, [0, "undo", 0], ["pass", 1000]]);
      expect(undone).toMatchObject({
        pinned: theirs === "pin",
        snoozedUntil: theirs === "pin" ? null : TOMORROW,
        said: [],
      });
    },
  );

  it.each([
    ["the one that snoozed", [0, 1]],
    ["the one that pinned", [1, 0]],
  ] as const)("is the later of a snooze and a pin, where %s is back first", async (_, order) => {
    const back = order.map((w): Op => [w, "join"]);
    const away: Op[] = [
      [0, "cut"],
      [1, "cut"],
      [0, "snooze"],
      ["pass", 6000],
      [1, "pin"],
    ];
    expect(await play([...away, ["pass", 6000], ...back])).toMatchObject({
      pinned: true,
      snoozedUntil: null,
      said: [],
    });
  });

  it.each([
    ["the one that settled", [0, 1]],
    ["the one that pinned", [1, 0]],
  ] as const)(
    "is undone to what the person saw before it, where %s is back first",
    async (_, order) => {
      const away: Op[] = [
        [0, "cut"],
        [1, "cut"],
        [0, "settle"],
        ["pass", 1000],
        [1, "pin"],
      ];
      const back = order.map((w): Op => [w, "join"]);
      const undone = [
        [1, "undo", 0],
        ["pass", 1000],
      ] as const;
      expect(await play([...away, ["pass", 6000], ...back, ...undone])).toMatchObject({
        pinned: false,
        settledAt: null,
      });
    },
  );

  it("is undone whole where the undo waited, over what another window did before it", async () => {
    const settled: Op[] = [
      [0, "settle"],
      ["pass", 1000],
      [0, "cut"],
      [1, "pin"],
      ["pass", 1000],
    ];
    expect(await play([...settled, [0, "undo", 0], ["pass", 6000], [0, "join"]])).toMatchObject({
      pinned: false,
      settledAt: null,
      said: [],
    });
  });

  it("leaves nothing to undo once it gave way, also where the other one did the same", async () => {
    const lost: Op[] = [
      [0, "lost before"],
      [0, "pin"],
      ["pass", 1000],
      [0, "cut"],
      [2, "pin"],
    ];
    const back: Op[] = [
      ["pass", 6000],
      [0, "join"],
      [0, "undo", 0],
      ["pass", 1000],
    ];
    expect(await play([...lost, ...back])).toMatchObject({ pinned: true, said: [] });
  });

  it("is told by what an undo elsewhere gave back, and not by all that it was to give back", async () => {
    const both: Op[] = [
      [2, "pin"],
      ["pass", 1000],
      [2, "snooze"],
      ["pass", 1000],
      [3, "read"],
    ];
    // The undo of the settle finds the thread snoozed again, so that only the pin comes back.
    const settled: Op[] = [
      [2, "settle"],
      ["pass", 1000],
      [3, "snooze"],
      ["pass", 1000],
    ];
    const ours: Op[] = [
      [0, "cut"],
      [0, "settle"],
      ["pass", 6000],
      [2, "undo", 0],
      ["pass", 1000],
    ];
    expect(await play([...both, ...settled, ...ours, [0, "join"]])).toMatchObject({
      pinned: true,
      snoozedUntil: TOMORROW,
      said: ["Pinned"],
    });
  });

  it.each([
    ["a snooze", "pin", "snooze", { pinned: false, snoozedUntil: TOMORROW }, ["Settled"]],
    ["a pin", "snooze", "pin", { pinned: true, snoozedUntil: null }, ["Settled"]],
    ["an unpin", "snooze", "unpin", { settledAt: START + 1000 }, ["Settled"]],
    // The thread stands as the person has it on the screen.
    ["what takes it back", "settle", "bring back", { settledAt: null }, []],
  ] as const)(
    "that gave way is told also under %s that stands, where that leaves out what the person saw",
    async (_, away, now, stands, said) => {
      const ops: Op[] = [
        [0, "cut"],
        [0, away],
        ["pass", 1000],
        [2, "settle"],
        ["pass", 6000],
        [0, now],
        [0, "join"],
      ];
      expect(await play([...ops, ["pass", 1000]])).toMatchObject({ ...stands, said });
    },
  );

  it.each([
    ["at once, where its reply was lost", ["lost after"], [], []],
    ["at once, where the write was lost", ["lost before"], [], []],
    ["later, where its reply was lost", ["lost after"], [["pass", 1000]], []],
    ["at once, while the reply is on its way", ["slow"], [], [[1, "release"]]],
  ] as const)(
    "that another window sent without Web Locks can be undone %s",
    async (_, [fate], before, after) => {
      const sent: Op[] = [
        [0, "pin"],
        [1, fate],
        [1, "read"],
      ];
      const undone: Op[] = [...before, [0, "undo", 0], ...after, ["pass", 1000]];
      expect(await play([...sent, ...undone], false)).toMatchObject({ pinned: false, said: [] });
      expect(Reflect.get(Object(server), THREAD)).toMatchObject({ pinned: false });
    },
  );

  it("is told once, where the window it was taken from without Web Locks keeps it and is closed", async () => {
    const ops: Op[] = [
      [0, "cut"],
      [0, "pin"],
      ["pass", 1000],
      [2, "settle"],
      ["pass", 6000],
      [1, "read"],
      [0, "name it Tides"],
      [0, "close"],
      [1, "read"],
    ];
    expect(await play(ops, false)).toMatchObject({ title: "Tides", said: ["Settled"] });
  });

  it("leaves nothing to undo once it gave way, where another window without Web Locks lost it first", async () => {
    const ops: Op[] = [
      [0, "cut"],
      [0, "pin"],
      ["pass", 1000],
      [2, "pin"],
      ["pass", 6000],
      [1, "lost before"],
      [1, "name it Tides"],
      ["pass", 1000],
      [0, "join"],
      [0, "undo", 0],
      ["pass", 1000],
    ];
    expect(await play(ops, false)).toMatchObject({ pinned: true, title: "Tides", said: [] });
  });

  it("leaves nothing to send once it is undone, where the server refused it from another window", async () => {
    const refused: Op[] = [
      [0, "pin"],
      [1, "refused"],
      [1, "read"],
      [0, "undo", 0],
      ["pass", 1000],
    ];
    await play(refused, false);
    expect(server).toBeNull();
  });

  it("is kept where it is done while another window saves without Web Locks what was kept before", async () => {
    const ops: Op[] = [
      [0, "pin"],
      [1, "slow"],
      [1, "read"],
      [0, "name it Tides"],
      [0, "close"],
      [1, "release"],
      [1, "read"],
    ];
    expect(await play(ops, false)).toMatchObject({ pinned: true, title: "Tides" });
  });

  it.each([
    ["at once", 1000],
    ["after it waited", 6000],
  ] as const)(
    "that is saved is known again %s, where its reply was lost and two other browsers did more since",
    async (_, ms) => {
      const ops: Op[] = [
        [0, "lost after"],
        [0, "settle"],
        ["pass", 400],
        [2, "pin"],
        ["pass", 400],
        [4, "snooze"],
        ["pass", ms],
        [0, "read"],
      ];
      expect(await play(ops)).toMatchObject({ pinned: true, snoozedUntil: TOMORROW, said: [] });
    },
  );

  it("does not set back how far a thread was read twice, and takes it back after a lost reply", async () => {
    const ops: Op[] = [
      [0, "lost after"],
      [0, "snooze"],
      ["pass", 400],
      [0, "read"],
      [0, "undo", 0],
      ["pass", 1000],
    ];
    expect(await play(ops)).toMatchObject({ snoozedUntil: null, seenSeq: 0 });
  });

  it("stands where another window acted while the clock was ahead", async () => {
    const ops: Op[] = [
      ["clock", 0, 600_000],
      [1, "pin"],
      ["pass", 1000],
      ["clock", 0, 0],
    ];
    expect(await play([...ops, [0, "settle"], ["pass", 1000]])).toMatchObject({
      pinned: false,
      settledAt: START + 1000,
    });
  });
});
