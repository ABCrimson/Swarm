import { act, render, renderHook } from "@testing-library/react";
import { Activity } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChanges } from "#hooks/useChanges";
import { ShipCommandError } from "#lib/tauri";
import type { ChangedFile, WorkerChanges } from "#lib/thread/changes";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { useLink } from "#store/link";
import type { ShipPreflight, StagingMode } from "#store/types";

const waiting = new Map<string, PromiseWithResolvers<never>[]>();
const order: string[] = [];
/** Answers in the order asked; `order` keeps what was asked. */
function ask<T>(name: string): Promise<T> {
  const one = Promise.withResolvers<never>();
  waiting.set(name, [...(waiting.get(name) ?? []), one]);
  order.push(name);
  return one.promise;
}

vi.mock(import("#lib/tauri"), async (original) => ({
  ...(await original()),
  gitShipPreflight: (id: string, mode?: StagingMode) =>
    ask(mode === "staged" ? "staged" : id === "b" ? "b preflight" : "preflight"),
}));
vi.mock(import("#lib/thread/changes"), async (original) => ({
  ...(await original()),
  workerChanges: (id) => ask(id === "b" ? "b changes" : "changes"),
  workerFileDiff: (_, path) => ask(path === "fit.py" ? "diff" : `diff ${path}`),
}));

const PATCH = "@@ -1 +1 @@\n-a\n+b\n";
const OTHER = "@@ -1 +1 @@\n-a\n+c\n";

const thread = (over: Partial<ThreadRow> = {}): ThreadRow => ({
  id: "a",
  title: "Tides",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "idle", since: 0 },
  unheard: false,
  family: "idle",
  parent: null,
  children: [],
  repoRoot: "/r",
  worktreePath: "/r/w",
  inHome: false,
  branch: null,
  baseCommit: null,
  provider: null,
  model: null,
  tier: null,
  open: true,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
  ...over,
});
const file = (path: string, over: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  previousPath: null,
  status: "modified",
  insertions: 1,
  deletions: 1,
  binary: false,
  untracked: false,
  withheld: null,
  ...over,
});
const listOf = (...files: readonly (string | ChangedFile)[]): WorkerChanges => ({
  baseCommit: "0",
  headCommit: "1",
  files: files.map((one) => (typeof one === "string" ? file(one) : one)),
  notCompared: [],
  truncated: false,
  whyTruncated: null,
});
const sealed = (seal: string | undefined): ShipPreflight => ({
  workerId: "a",
  branch: "swarm/a",
  baseBranch: "main",
  remote: "origin",
  host: null,
  hostSupportsCompare: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [],
  unstaged: [],
  untracked: [],
  skipped: [],
  diffStat: { filesChanged: 0, insertions: 0, deletions: 0 },
  canShip: true,
  blockers: [],
  ...(seal !== undefined && { seal }),
});

type Live = Parameters<typeof useChanges>[1];
interface Now {
  readonly of: ThreadRow;
  readonly live: Live;
}
const QUIET: Live = { turn: null, begun: "t0", ship: "none", wrote: null, seen: true };
let now: Now;
const open = (over: Partial<Live> = {}, of = thread()) => {
  now = { of, live: { ...QUIET, ...over } };
  const { result, rerender, unmount } = renderHook(
    (props: Now) => useChanges(props.of, props.live),
    {
      initialProps: now,
    },
  );
  const be = (next: Partial<Live>, row = now.of) => {
    now = { of: row, live: { ...now.live, ...next } };
    rerender(now);
  };
  return { result, be, unmount };
};
const next = (name: string) => {
  const one = waiting.get(name)?.shift();
  if (one === undefined) throw new Error(`Nobody asks for ${name}: ${order.join(", ")}`);
  return one;
};
const answer = (name: string, value: unknown) =>
  act(async () => next(name).resolve(value as never));
const refuse = (name: string, reason: unknown) => act(async () => next(name).reject(reason));
const pass = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const read = async (seal: string, paths: readonly string[], over: Partial<Live> = {}) => {
  const hook = open(over);
  await answer("preflight", sealed(seal));
  await answer("changes", listOf(...paths));
  for (const path of paths) {
    act(() => hook.result.current.toggle(path));
    await answer(path === "fit.py" ? "diff" : `diff ${path}`, { patch: PATCH, truncated: false });
  }
  order.length = 0;
  return hook;
};

/** Who shows the changes, in a frame that may be hidden. */
function Tab({ tell }: { readonly tell: (changes: ReturnType<typeof useChanges>) => void }) {
  tell(useChanges(thread(), QUIET));
  return null;
}

const leave = () => act(async () => void window.dispatchEvent(new Event("blur")));
const comeBack = () => act(async () => void window.dispatchEvent(new Event("focus")));
const link = (up: boolean) => act(async () => useLink.setState({ up }));

beforeEach(() => {
  useLink.setState({ up: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  waiting.clear();
  order.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

it("takes the seal before the list, and the list before the patches", async () => {
  const { result } = open();
  expect(order).toEqual(["preflight"]);
  await answer("preflight", sealed("s1"));
  expect(order).toEqual(["preflight", "changes"]);
  await answer("changes", listOf("fit.py"));
  expect(result.current.seal).toBe("s1");
  act(() => result.current.toggle("fit.py"));
  await answer("diff", { patch: PATCH, truncated: false });
  expect(result.current.open.get("fit.py")).toMatchObject({ seal: "s1", error: null });
});

it("keeps the old lines under their old seal until the new ones are there", async () => {
  const { result } = await read("s1", ["fit.py"]);
  act(() => void result.current.read());
  await answer("preflight", sealed("s2"));
  expect(result.current.preflight?.seal).toBe("s2");
  expect(result.current.seal).toBe("s1");
  await answer("changes", listOf("fit.py"));
  expect([result.current.seal, result.current.open.get("fit.py")?.seal]).toEqual(["s2", "s1"]);
  await answer("diff", { patch: OTHER, truncated: false });
  expect(result.current.open.get("fit.py")?.seal).toBe("s2");
});

it("reads once more, and only once more, for any number of wishes during a reading", async () => {
  const { result } = open();
  let isOver = false;
  act(() => {
    for (let wish = 0; wish < 5; wish += 1) void result.current.read();
    void result.current.read().then(() => {
      isOver = true;
    });
  });
  expect(order).toEqual(["preflight"]);
  await answer("preflight", sealed("s1"));
  await answer("changes", listOf());
  expect(order).toEqual(["preflight", "changes", "preflight"]);
  // Whoever wished is answered by the reading that began after the wish.
  expect(isOver).toBe(false);
  expect(result.current.reading).toBe(true);
  await answer("preflight", sealed("s2"));
  await answer("changes", listOf());
  expect(order).toHaveLength(4);
  expect([isOver, result.current.reading, result.current.seal]).toEqual([true, false, "s2"]);
});

it("drops an answer that a newer reading has overtaken", async () => {
  const { result } = open();
  await answer("preflight", sealed("s1"));
  await answer("changes", listOf("fit.py"));
  act(() => result.current.toggle("fit.py"));
  act(() => void result.current.read());
  await answer("preflight", sealed("s2"));
  await answer("changes", listOf("fit.py"));
  const late = next("diff");
  await answer("diff", { patch: OTHER, truncated: false });
  await act(async () => late.resolve({ patch: PATCH, truncated: false } as never));
  expect(result.current.open.get("fit.py")).toEqual({
    patch: { text: OTHER, truncated: false },
    error: null,
    seal: "s2",
  });
});

it("drops what was read of a thread that is not shown any more", async () => {
  const { result, be } = await read("s1", ["fit.py"]);
  const { read: readA } = result.current;
  act(() => void readA());
  be({}, thread({ id: "b" }));
  expect(result.current).toMatchObject({ list: null, seal: null, preflight: null, error: null });
  expect(result.current.open.size).toBe(0);
  await answer("preflight", sealed("s2"));
  // Nobody reads on for it.
  expect(order).toEqual(["preflight", "b preflight"]);
  expect([result.current.list, result.current.preflight]).toEqual([null, null]);
  await answer("b preflight", sealed("b1"));
  await answer("b changes", listOf("b.py"));
  expect(result.current.list?.files.map(({ path }) => path)).toEqual(["b.py"]);
  // A ship of the other thread that ends now has nothing to read any more, and waits for nothing.
  order.length = 0;
  await act(() => readA());
  expect(order).toEqual([]);
});

describe("is current", () => {
  it("until a turn begins, and again once what it left was read", async () => {
    const { result, be } = open();
    expect(result.current.isCurrent).toBe(false);
    await answer("preflight", sealed("s1"));
    await answer("changes", listOf());
    expect(result.current.isCurrent).toBe(true);
    be({ turn: "t1", begun: "t1" });
    expect(result.current.isCurrent).toBe(false);
    // What is read while it runs may be old by the time it is there.
    act(() => void result.current.read());
    await answer("preflight", sealed("s2"));
    await answer("changes", listOf());
    expect(result.current.isCurrent).toBe(false);
    be({ turn: null });
    expect(result.current.isCurrent).toBe(false);
    await answer("preflight", sealed("s3"));
    expect(result.current.isCurrent).toBe(true);
  });

  it("not by a reading that a whole turn overtook", async () => {
    const { result, be } = open();
    be({ turn: "t1", begun: "t1" });
    be({ turn: null });
    await answer("preflight", sealed("s1"));
    expect(result.current.isCurrent).toBe(false);
    await answer("changes", listOf());
    await answer("preflight", sealed("s2"));
    expect(result.current.isCurrent).toBe(true);
  });

  it("not after a turn that was over before anybody heard of it, which is read", async () => {
    const { result, be } = await read("s1", []);
    expect(result.current.isCurrent).toBe(true);
    be({ begun: "t1" });
    expect(result.current.isCurrent).toBe(false);
    expect(order).toEqual(["preflight"]);
    await answer("preflight", sealed("s2"));
    expect(result.current.isCurrent).toBe(true);
  });

  it.each([
    ["the window is left", leave, comeBack],
    ["the server is away", () => link(false), () => link(true)],
  ])("not from when %s, until what is read after it is there", async (_, go, back) => {
    const { result } = await read("s1", []);
    act(() => void result.current.read());
    expect(result.current.isCurrent).toBe(true);
    await go();
    expect(result.current.isCurrent).toBe(false);
    // It was asked before, and may say what stood there before.
    await answer("preflight", sealed("s2"));
    await answer("changes", listOf());
    expect(result.current.isCurrent).toBe(false);
    act(() => void result.current.read());
    await answer("preflight", sealed("s3"));
    await answer("changes", listOf());
    expect(result.current.isCurrent).toBe(false);
    order.length = 0;
    // However soon that is.
    await back();
    expect(order).toEqual(["preflight"]);
    expect(result.current.isCurrent).toBe(false);
    await answer("preflight", sealed("s4"));
    expect(result.current.isCurrent).toBe(true);
  });

  it("not by what was asked before the window was left and came after it was back", async () => {
    const { result } = await read("s1", []);
    act(() => void result.current.read());
    await leave();
    await comeBack();
    await answer("preflight", sealed("s2"));
    expect(result.current.isCurrent).toBe(false);
    await answer("changes", listOf());
    await answer("preflight", sealed("s3"));
    expect(result.current.isCurrent).toBe(true);
  });

  it("not in a window that nobody has come to yet", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const { result } = await read("s1", []);
    expect(result.current.isCurrent).toBe(false);
    await comeBack();
    expect(order).toEqual(["preflight"]);
    await answer("preflight", sealed("s2"));
    expect(result.current.isCurrent).toBe(true);
  });

  it.each([
    ["somebody left the window", leave, comeBack],
    ["the server was away", () => link(false), () => link(true)],
    ["nothing happened that this window hears of", async () => {}, async () => {}],
  ])("not by what was read before the classic view hid it, while %s", async (_, go, back) => {
    let changes: ReturnType<typeof useChanges> | undefined;
    const tell = (next: ReturnType<typeof useChanges>) => {
      changes = next;
    };
    const frame = (mode: "visible" | "hidden") => (
      <Activity mode={mode}>
        <Tab tell={tell} />
      </Activity>
    );
    const { rerender } = render(frame("visible"));
    await answer("preflight", sealed("s1"));
    await answer("changes", listOf());
    expect(changes?.isCurrent).toBe(true);
    order.length = 0;
    await act(async () => rerender(frame("hidden")));
    await go();
    await back();
    expect(order).toEqual([]);
    await act(async () => rerender(frame("visible")));
    expect(changes?.isCurrent).toBe(false);
    expect(order).toEqual(["preflight"]);
    await answer("preflight", sealed("s2"));
    expect(changes?.isCurrent).toBe(true);
    await answer("changes", listOf());
    // Shown again in a window that nobody has come back to.
    await act(async () => rerender(frame("hidden")));
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    await act(async () => rerender(frame("visible")));
    expect(changes?.isCurrent).toBe(false);
    order.length = 0;
    await comeBack();
    expect(order).toEqual(["preflight"]);
  });

  it("not while the last reading of it failed", async () => {
    const { result } = await read("s1", []);
    act(() => void result.current.read());
    await refuse("preflight", new Error("Git Timed Out"));
    await answer("changes", listOf());
    expect(result.current.preflight?.seal).toBe("s1");
    expect(result.current.isCurrent).toBe(false);
  });
});

it("says nothing to a thread that was left and is shown again", async () => {
  const { result, be } = await read("s1", ["fit.py"]);
  act(() => void result.current.read());
  await answer("preflight", sealed("s2"));
  const [old] = waiting.get("changes")?.splice(0) ?? [];
  be({}, thread({ id: "b" }));
  be({}, thread());
  expect(result.current.open.size).toBe(0);
  act(() => result.current.toggle("fit.py"));
  await answer("preflight", sealed("s3"));
  await answer("changes", listOf("fit.py"));
  // The list that was asked for before the thread was left comes after the new one.
  await act(async () => old?.resolve(listOf("fit.py") as never));
  await answer("diff", { patch: PATCH, truncated: false });
  await answer("diff", { patch: OTHER, truncated: false });
  expect(result.current.open.get("fit.py")).toEqual({
    patch: { text: OTHER, truncated: false },
    error: null,
    seal: "s3",
  });
  expect([result.current.seal, result.current.reading]).toEqual(["s3", false]);
});

/** Numbers between 0 and 1 that are the same for one `seed` every time. */
function dice(seed: number): () => number {
  let state = seed;
  return () => {
    state = Math.imul(state ^ (state >>> 15), 2_246_822_519) + 1_831_565_813;
    return ((state ^ (state >>> 13)) >>> 0) / 2 ** 32;
  };
}

it("ends every open file with its lines or an error, in whatever order the answers come", async () => {
  const paths = ["fit.py", "1.py"];
  for (let seed = 1; seed <= 100; seed += 1) {
    waiting.clear();
    const roll = dice(seed);
    const pick = <T,>(from: readonly T[]): T => from[Math.floor(roll() * from.length)] as T;
    let seals = 0;
    const { result, be, unmount } = open();
    const reply = (): void => {
      const asked = [...waiting].filter(([, all]) => all.length > 0);
      if (asked.length === 0) return;
      const [name, all] = pick(asked);
      const [one] = all.splice(Math.floor(roll() * all.length), 1);
      if (one === undefined) return;
      if (roll() < 0.15) one.reject("Git Timed Out");
      else if (/changes$/.test(name)) one.resolve(listOf(...paths) as never);
      else if (name.startsWith("diff")) one.resolve({ patch: PATCH, truncated: false } as never);
      else {
        seals += 1;
        one.resolve(sealed(`s${seals}`) as never);
      }
    };
    for (let step = 0; step < 40; step += 1) {
      // Two of them may fall into one moment, before anything is drawn.
      await act(async () => {
        for (let part = 0; part < 1 + roll() * 2; part += 1) {
          const what = roll();
          if (what < 0.6) reply();
          else if (what < 0.8) result.current.toggle(pick(paths));
          else if (what < 0.9) void result.current.read();
          else result.current.setMode(pick(["all", "staged"]));
        }
      });
      if (roll() < 0.3) be({}, thread({ id: pick(["a", "b"]), worktreePath: "/r/w" }));
    }
    while ([...waiting.values()].some((all) => all.length > 0)) await act(async () => reply());
    const { open: files, seal, error, preflightError, reading } = result.current;
    const stuck = [...files].filter(([, one]) => one.patch === null && one.error === null);
    expect([seed, reading, stuck]).toEqual([seed, false, []]);
    if (error === null && preflightError === null) {
      const old = [...files].filter(([, one]) => one.error === null && one.seal !== seal);
      expect([seed, old]).toEqual([seed, []]);
    }
    unmount();
  }
});

it("keeps the list when a later reading fails, and says why", async () => {
  const { result } = await read("s1", ["fit.py"]);
  act(() => void result.current.read());
  await refuse("preflight", new Error("Gone"));
  expect(result.current.preflightError).toMatchObject({ kind: "unknown", output: "Gone" });
  await refuse("changes", "Git Timed Out");
  const { list, seal, error, reading } = result.current;
  expect([list?.files.length, seal, error, reading]).toEqual([1, "s1", "Git Timed Out", false]);
  act(() => void result.current.read());
  const shipError = { kind: "unknown", message: "No", remedy: null, output: null } as const;
  await refuse("preflight", new ShipCommandError(shipError));
  expect(result.current.preflightError).toBe(shipError);
  await answer("changes", listOf("fit.py"));
  // Read under no seal: nobody may call it what would be sent.
  expect([result.current.error, result.current.seal]).toEqual([null, null]);
  await answer("diff", { patch: PATCH, truncated: false });
});

it("says why one file is not shown, and keeps the lines of one that only failed", async () => {
  const { result } = await read("s1", ["fit.py"]);
  const again = async () => {
    act(() => void result.current.read());
    await answer("preflight", sealed("s2"));
    await answer("changes", listOf("fit.py"));
  };
  await again();
  await refuse("diff", "Git Timed Out");
  expect(result.current.open.get("fit.py")).toMatchObject({
    patch: { text: PATCH },
    error: "Git Timed Out",
    seal: "s1",
  });
  await again();
  await refuse("diff", "Not Shown: It Could Not Be Read.");
  expect(result.current.open.get("fit.py")).toMatchObject({
    patch: null,
    error: "Not Shown: It Could Not Be Read.",
  });
});

it("reads again when a turn ends and when a ship stands otherwise", async () => {
  const { be } = await read("s1", []);
  be({ turn: "t1" });
  expect(order).toEqual([]);
  be({ turn: null });
  expect(order).toEqual(["preflight"]);
  await answer("preflight", sealed("s2"));
  await answer("changes", listOf());
  be({ ship: "awaiting x" });
  expect(order).toEqual(["preflight", "changes", "preflight"]);
});

it("has no seal from the moment the mode or the ship changes, and keeps the lines", async () => {
  const { result, be } = await read("s1", ["fit.py"]);
  be({ ship: "awaiting x" });
  expect([result.current.seal, result.current.list?.files.length]).toEqual([null, 1]);
  await answer("preflight", sealed("s2"));
  await answer("changes", listOf("fit.py"));
  await answer("diff", { patch: PATCH, truncated: false });
  expect(result.current.seal).toBe("s2");
  act(() => result.current.setMode("staged"));
  expect([result.current.mode, result.current.seal]).toEqual(["staged", null]);
  expect(result.current.open.get("fit.py")?.patch?.text).toBe(PATCH);
});

it("a mode changed during a reading takes the seal of its own preflight", async () => {
  const { result } = open();
  act(() => result.current.setMode("staged"));
  await answer("preflight", sealed("s1"));
  expect(result.current.preflight).toBeNull();
  await answer("changes", listOf("fit.py"));
  expect([result.current.list?.files.length, result.current.seal]).toEqual([1, null]);
  await answer("staged", sealed("s2"));
  await answer("changes", listOf("fit.py"));
  expect([result.current.preflight?.seal, result.current.seal]).toEqual(["s2", "s2"]);
  expect(order).toEqual(["preflight", "changes", "staged", "changes"]);
});

it("waits 2 s after the last step that wrote, and never longer than 5 s", async () => {
  const { be } = await read("s1", [], { turn: "t1" });
  await pass(60_000);
  be({ wrote: 1 });
  await pass(1900);
  expect(order).toEqual([]);
  await pass(100);
  expect(order).toEqual(["preflight"]);
  await answer("preflight", sealed("s2"));
  await answer("changes", listOf());
  await pass(60_000);
  order.length = 0;
  for (let wrote = 2; wrote < 6; wrote += 1) {
    be({ wrote });
    await pass(1200);
  }
  expect(order).toEqual([]);
  await pass(200);
  expect(order).toEqual(["preflight"]);
  await answer("preflight", sealed("s3"));
  await answer("changes", listOf());
  // The next one begins 5 s after this one began, however soon somebody writes.
  be({ wrote: 9 });
  await pass(4900);
  expect(order).toEqual(["preflight", "changes"]);
  await pass(100);
  expect(order).toHaveLength(3);
});

it("reads nothing by itself while the tab is away or no turn runs", async () => {
  const { be } = await read("s1", [], { turn: "t1", seen: false });
  await pass(60_000);
  be({ wrote: 1 });
  await pass(60_000);
  expect(order).toEqual([]);
  // It is late already: whoever opens the tab reads it now.
  be({ seen: true });
  await pass(0);
  expect(order).toEqual(["preflight"]);
  await answer("preflight", sealed("s2"));
  await answer("changes", listOf());
  be({ turn: null });
  await answer("preflight", sealed("s3"));
  await answer("changes", listOf());
  order.length = 0;
  be({ wrote: 2 });
  await pass(60_000);
  expect(order).toEqual([]);
});

it("reads nothing for a window that was not left, nor for a thread that is not shown any more", async () => {
  const { unmount } = await read("s1", []);
  await pass(60_000);
  await comeBack();
  expect(order).toEqual([]);
  unmount();
  await leave();
  await comeBack();
  expect(order).toEqual([]);
});

it("does not read a thread without a worktree twice", async () => {
  const none = "This Thread Has No Worktree Of Its Own, So There Is Nothing To Compare.";
  const { result, be } = open({ turn: "t1" }, thread({ worktreePath: null }));
  expect(order).toEqual(["changes"]);
  await refuse("changes", none);
  expect([result.current.error, result.current.list, result.current.offered]).toEqual([
    none,
    null,
    true,
  ]);
  be({ turn: null, ship: "failed x", wrote: 4 });
  await pass(60_000);
  await leave();
  await comeBack();
  expect(order).toEqual(["changes"]);
  // Its worktree may only be known later.
  be({}, thread());
  expect(order).toEqual(["changes", "preflight"]);
});

it("asks nobody about a chat, which has no worktree", () => {
  const { result } = open({}, thread({ kind: "chat", worktreePath: null }));
  expect(order).toEqual([]);
  expect(result.current.error).toMatch(/^This Thread Has No Worktree Of Its Own/);
});

it("is not offered by a server that does not know the command", async () => {
  const { result } = open();
  expect(result.current.offered).toBe(true);
  await answer("preflight", sealed(undefined));
  await answer("changes", null);
  expect(result.current).toMatchObject({ offered: false, list: null, seal: null, error: null });
});

it("has no seal from a server that gives none", async () => {
  const { result } = open();
  await answer("preflight", sealed(undefined));
  await answer("changes", listOf("fit.py"));
  expect([result.current.seal, result.current.list?.files.length]).toEqual([null, 1]);
});

it("a path called __proto__ or constructor is a file like any other", async () => {
  const { result } = await read("s1", ["__proto__", "constructor"]);
  expect([...result.current.open.keys()]).toEqual(["__proto__", "constructor"]);
  expect(result.current.open.get("__proto__")?.patch?.text).toBe(PATCH);
  act(() => result.current.toggle("constructor"));
  expect(result.current.open.get("constructor")).toBeUndefined();
});

it("a file that left the list closes, one that stays stays open", async () => {
  const { result } = await read("s1", ["fit.py", "gone.py", "kept.env"]);
  act(() => void result.current.read());
  await answer("preflight", sealed("s2"));
  const withheld = "Looks Like A Credential";
  await answer("changes", listOf("fit.py", file("kept.env", { withheld })));
  expect([...result.current.open.keys()]).toEqual(["fit.py"]);
  expect(order).toEqual(["preflight", "changes", "diff"]);
});

it("an open file of a thread that was left is not opened in the next", async () => {
  const { result, be } = await read("s1", ["fit.py"]);
  // a is read again, and b is opened before its list is here.
  act(() => void result.current.read());
  await answer("preflight", sealed("s2"));
  be({}, thread({ id: "b", worktreePath: "/r/b" }));
  await answer("b preflight", sealed("b1"));
  await answer("b changes", listOf("fit.py"));
  await answer("changes", listOf("fit.py"));
  expect([...result.current.open]).toEqual([]);
  // Nobody would see its lines.
  expect(order).not.toContain("diff");
});

it("a wish for a thread that was left does not become what the next one changed", async () => {
  const { result, be } = open();
  act(() => void result.current.read());
  be({}, thread({ id: "b", worktreePath: "/r/b" }));
  await answer("preflight", sealed("a1"));
  await answer("b preflight", sealed("b1"));
  await answer("b changes", listOf("of-b.py"));
  expect(result.current.list?.files.map(({ path }) => path)).toEqual(["of-b.py"]);
  expect(result.current.preflight?.seal).toBe("b1");
  expect(order.filter((name) => name === "preflight")).toHaveLength(1);
});

it("a file opened in a thread that was left is not asked for once its turn comes", async () => {
  const { result, be } = open();
  await answer("preflight", sealed("s1"));
  const paths = Array.from({ length: 6 }, (_, i) => `${i}.py`);
  await answer("changes", listOf(...paths));
  for (const path of paths) act(() => result.current.toggle(path));
  be({}, thread({ id: "b", worktreePath: "/r/b" }));
  for (const path of paths.slice(0, 4)) {
    await answer(`diff ${path}`, { patch: PATCH, truncated: false });
  }
  expect(order).not.toContain("diff 4.py");
  expect(result.current.open.size).toBe(0);
});

it("reads many open files a few at a time, in the order of the list", async () => {
  const paths = Array.from({ length: 12 }, (_, i) => `${i}.py`);
  const { result } = await read("s1", paths);
  act(() => void result.current.read());
  await answer("preflight", sealed("s2"));
  await answer("changes", listOf(...paths, "new.py"));
  const asked = () => order.filter((name) => name.startsWith("diff"));
  const first = (count: number) => paths.slice(0, count).map((path) => `diff ${path}`);
  expect(asked()).toEqual(first(4));
  // A press waits for its turn, and its file is open at once.
  act(() => result.current.toggle("new.py"));
  expect(result.current.open.has("new.py")).toBe(true);
  expect(asked()).toHaveLength(4);
  for (const [i, path] of [...paths, "new.py"].entries()) {
    await answer(`diff ${path}`, { patch: OTHER, truncated: false });
    expect(asked()).toHaveLength(Math.min(13, i + 5));
  }
  expect(asked().at(-1)).toBe("diff new.py");
  expect(result.current.open.get("11.py")).toMatchObject({ seal: "s2", patch: { text: OTHER } });
  expect(result.current.reading).toBe(false);
});
