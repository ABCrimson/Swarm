import { describe, expect, it } from "vitest";
import {
  asksUnder,
  countdown,
  isAsleep,
  isPutAway,
  newestOf,
  nextNeeding,
  nextWake,
  nextWithout,
  projectNames,
  type RailView,
  railGroups,
  sameGroups,
  shownIds,
  stillThere,
} from "#lib/thread/rail";
import type { StatusKind } from "#lib/thread/status";
import { NO_FACTS, railOrder, type ThreadFacts, type ThreadRow } from "#lib/thread/threads";
import { NOW, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
function found<T>(one: T | undefined): T {
  if (one === undefined) throw new Error("The fixture has none");
  return one;
}
/** The turn of the fixture that failed. */
const turn = found(
  [...recording.lanes.values()]
    .flatMap(({ turns }) => turns)
    .find(({ outcome }) => outcome === "failed"),
);
const ended = turn.endSeq ?? turn.lastSeq;
const request = found([...recording.requests.values()].at(-1));
/** What a thread is itself that stands where it stands for its sub-agent. */
const rests = { status: { kind: "idle" as const, since: NOW } };

function rowOf(
  id: string,
  kind: StatusKind = "idle",
  more: Partial<ThreadRow> = {},
  facts: Partial<ThreadFacts> = {},
): ThreadRow {
  const status =
    kind === "failed"
      ? { kind, since: NOW, turn }
      : kind === "needs_you"
        ? { kind, since: NOW, request: { ...request, worker: id }, deadline: null }
        : kind === "working"
          ? { kind, since: NOW, sinceKnown: true, turn: null, call: null }
          : { kind: "idle" as const, since: NOW };
  return {
    id,
    title: id,
    titleFrom: "worker",
    kind: "agent",
    status,
    unheard: false,
    family: kind,
    parent: null,
    children: [],
    repoRoot: "/dev/tern",
    worktreePath: null,
    branch: null,
    inHome: false,
    baseCommit: null,
    provider: null,
    model: null,
    tier: null,
    open: true,
    lastSeq: 1,
    lastAt: NOW,
    ...more,
    facts: { ...NO_FACTS, ...facts },
  };
}
const VIEW: RailView = { now: NOW, byProject: false, onScreen: new Set(), opened: new Set() };
function groupsOf(all: readonly ThreadRow[], view: Partial<RailView> = {}) {
  const rows = new Map(all.map((row) => [row.id, row]));
  const order = railOrder(
    rows,
    all.map(({ id }) => id),
  );
  return railGroups(rows, order, { ...VIEW, ...view });
}
/** Each group's name and the threads in it. */
const drawn = (all: readonly ThreadRow[], view: Partial<RailView> = {}) =>
  groupsOf(all, view).map(({ name, families }) => [name, ...families.map(({ id }) => id)]);

describe("railGroups", () => {
  it("names no group that is empty, and folds what is put away under its count", () => {
    const settled = { settledAt: NOW };
    const all = [rowOf("a"), rowOf("b", "idle", {}, settled), rowOf("c", "idle", {}, settled)];
    expect(drawn(all)).toEqual([
      ["Quiet", "a"],
      ["Settled, 2", "b", "c"],
    ]);
    const groups = groupsOf(all);
    expect(shownIds(groups, new Set())).toEqual(["a"]);
    expect(shownIds(groups, new Set(["settled"]))).toEqual(["a", "b", "c"]);
  });

  it("folds a sub-agent that a person put away, until it asks or a person opens it", () => {
    const under = { parent: "p" };
    const settled = { settledAt: NOW + 1 };
    const failed = { ...under, status: { kind: "failed", since: NOW, turn } } as const;
    const all = [
      rowOf("p", "idle", { children: ["a", "b", "c"] }),
      rowOf("a", "idle", under, settled),
      rowOf("b", "failed", failed, { snoozedUntil: NOW + 1000, seenSeq: ended }),
      rowOf("c", "idle", under),
    ];
    const family = (view: Partial<RailView> = {}, rows = all) =>
      groupsOf(rows, view)[0]?.families[0];
    expect(family()).toMatchObject({ under: ["c"], more: ["b", "a"] });
    expect(family({ onScreen: new Set(["a"]) })).toMatchObject({ under: ["c", "a"], more: ["b"] });
    expect(family()).not.toHaveProperty("away");
    // What a person did to them shows also where they stand.
    const open = family({ opened: new Set(["p"]) });
    expect(open).toMatchObject({ more: [], fewer: true });
    expect(open?.away).toEqual({ a: "Settled", b: "Snoozed" });
    expect(family({ onScreen: new Set(["a"]) })?.away).toEqual({ a: "Settled" });
    const asks = all.map((row) => (row.id === "a" ? rowOf("a", "needs_you", under, settled) : row));
    expect(family({}, asks)).toMatchObject({ under: ["a", "c"], more: ["b"] });
    expect(family({}, asks)).not.toHaveProperty("away");
  });

  it("puts a pinned thread first in its group, and never before one that needs you", () => {
    const pinned = { pinned: true };
    expect(
      drawn([
        rowOf("a", "needs_you"),
        rowOf("b", "needs_you", {}, pinned),
        rowOf("c"),
        rowOf("d", "idle", {}, pinned),
      ]),
    ).toEqual([
      ["Needs You", "a", "b"],
      ["Quiet", "d", "c"],
    ]);
  });

  it("shows three sub-agents, first those that need you or are open, and the others in one line", () => {
    const under = { parent: "p" };
    const all = [
      rowOf("p", "needs_you", { ...rests, children: ["asks", "works", "rests", "naps", "dreams"] }),
      rowOf("asks", "needs_you", { ...under, status: { kind: "failed", since: NOW, turn } }),
      rowOf("works", "working", under),
      ...["rests", "naps", "dreams"].map((id) => rowOf(id, "idle", under)),
    ];
    const family = (view: Partial<RailView>) => groupsOf(all, view)[0]?.families;
    expect(family({})).toEqual([
      { id: "p", under: ["asks", "works", "rests"], more: ["naps", "dreams"], asks: [] },
    ]);
    expect(family({ onScreen: new Set(["dreams"]) })?.[0]).toMatchObject({
      under: ["asks", "works", "dreams"],
      more: ["rests", "naps"],
    });
    const [whole] = family({ opened: new Set(["p"]) }) ?? [];
    expect(whole).toMatchObject({ more: [], fewer: true });
    expect(family({})?.[0]).not.toHaveProperty("fewer");
  });

  it("gives every thread one place, whatever its parents say", () => {
    const all = [
      rowOf("a", "idle", { parent: "b" }),
      rowOf("b", "idle", { parent: "a" }),
      rowOf("into the ring", "idle", { parent: "a" }),
      rowOf("lost", "idle", { parent: "nowhere" }),
      rowOf("child", "idle", { parent: "root" }),
      rowOf("grandchild", "idle", { parent: "child" }),
      rowOf("root"),
    ];
    const placed = groupsOf(all).flatMap(({ families }) =>
      families.flatMap(({ id, under, more }) => [id, ...under, ...more]),
    );
    expect(placed.toSorted()).toEqual(all.map(({ id }) => id).toSorted());
    expect(groupsOf(all)[0]?.families.find(({ id }) => id === "root")?.under).toEqual([
      "child",
      "grandchild",
    ]);
  });

  it("asks once: not for a thread that stands in a tile, nor for a chat's own question", () => {
    const status = { kind: "needs_you" as const, since: NOW, request, deadline: null };
    const all = [
      rowOf("a", "needs_you", { status }),
      rowOf("b", "needs_you", { status, kind: "chat" }),
      rowOf("c", "needs_you", { status, kind: "terminal" }),
    ];
    const asks = (view: Partial<RailView>) =>
      groupsOf(all, view).flatMap(({ families }) => families.map((family) => family.asks.length));
    expect(asks({})).toEqual([1, 0, 0]);
    expect(asks({ onScreen: new Set(["a"]) })).toEqual([0, 0, 0]);
  });

  it("groups by project in the order of their names, whoever works", () => {
    const at = (repoRoot: string | null, worktreePath: string | null = null) => ({
      repoRoot,
      worktreePath,
    });
    expect(
      drawn(
        [
          rowOf("none", "needs_you", at(null)),
          rowOf("w", "working", at("/dev/harbor")),
          rowOf("q", "idle", at("/dev/harbor")),
          rowOf("checkout", "idle", at(null, "C:\\dev\\atlas")),
          rowOf("asleep", "idle", at("/dev/harbor"), { snoozedUntil: NOW + 1 }),
        ],
        { byProject: true },
      ),
    ).toEqual([
      ["atlas", "checkout"],
      ["harbor", "w", "q"],
      ["No Project", "none"],
      ["Snoozed, 1", "asleep"],
    ]);
  });

  it("counts the home folder as no project", () => {
    const home = { repoRoot: null, worktreePath: "/home/ada", inHome: true };
    const all = [rowOf("h", "idle", home), rowOf("z", "idle", { repoRoot: "/z" })];
    expect(drawn(all, { byProject: true })).toEqual([
      ["z", "z"],
      ["No Project", "h"],
    ]);
  });

  it("counts a worktree that Swarm made as no project, whoever names it", () => {
    const tree = "/home/ada/.swarm/worktrees/tide-tables-0a1b2c3d/w-4e5f6071";
    const inTree = { repoRoot: null, worktreePath: tree };
    const windows = "C:\\Users\\ada\\.swarm\\worktrees\\tide-0a1b2c3d\\w-4e5f6071\\docs";
    expect(
      drawn(
        [
          rowOf("alone", "idle", inTree),
          rowOf("below", "idle", { ...inTree, worktreePath: windows }),
          rowOf("of-a-worktree", "idle", { ...inTree, repoRoot: tree }),
          rowOf("elsewhere", "idle", { ...inTree, worktreePath: "/trees/a", branch: "swarm/a" }),
          rowOf("like-one", "idle", { ...inTree, worktreePath: "/dev/w-4e5f6071" }),
          rowOf("repo", "idle", { ...inTree, repoRoot: "/dev/tide-tables" }),
        ],
        { byProject: true },
      ),
    ).toEqual([
      ["tide-tables", "repo"],
      ["w-4e5f6071", "like-one"],
      ["No Project", "alone", "below", "of-a-worktree", "elsewhere"],
    ]);
  });

  it("puts the threads without a folder behind every project, whatever its name", () => {
    const all = [rowOf("none", "idle", { repoRoot: null }), rowOf("z", "idle", { repoRoot: "/z" })];
    expect(drawn(all, { byProject: true })).toEqual([
      ["z", "z"],
      ["No Project", "none"],
    ]);
  });
});

describe("a thread that sleeps", () => {
  const until = { snoozedUntil: NOW + 1000 };

  /** Whether `row` sleeps, with `under` in the list beside it. */
  const asleep = (row: ThreadRow, now = NOW, ...under: readonly ThreadRow[]) =>
    isAsleep(row, new Map([row, ...under].map((one) => [one.id, one])), now);
  /** A turn that failed `later` than the one of the fixture. */
  const failed = (later: number) => ({
    kind: "failed" as const,
    since: NOW + later,
    turn: { ...turn, endSeq: ended + later },
  });

  it("wakes for a question, for a turn that failed since, and when its time has come", () => {
    expect(asleep(rowOf("a", "idle", {}, until))).toBe(true);
    expect(asleep(rowOf("a", "working", {}, until))).toBe(true);
    expect(asleep(rowOf("a", "finished", {}, until))).toBe(true);
    expect(asleep(rowOf("a", "needs_you", {}, until))).toBe(false);
    expect(asleep(rowOf("a", "failed", {}, until))).toBe(false);
    expect(asleep(rowOf("a", "failed", {}, { ...until, seenSeq: ended }))).toBe(true);
    expect(asleep(rowOf("a", "idle", {}, until), NOW + 1000)).toBe(false);
    expect(asleep(rowOf("a"))).toBe(false);
  });

  it("wakes for a sub-agent that failed, though its own limit was seen before", () => {
    const status = { kind: "limited" as const, since: NOW, turn, resetsAt: null };
    const seen = { ...until, seenSeq: ended };
    const child = (later: number) => rowOf("c", "failed", { parent: "a", status: failed(later) });
    expect(asleep(rowOf("a", "limited", { status }, seen))).toBe(true);
    expect(asleep(rowOf("a", "failed", { status }, seen), NOW, child(50))).toBe(false);
    // One that had failed before does not keep it awake for ever.
    expect(asleep(rowOf("a", "failed", { status }, seen), NOW, child(0))).toBe(true);
    expect(asleep(rowOf("a", "failed", rests, seen), NOW, child(0))).toBe(true);
    // Nor does one that a person put away.
    const settled = rowOf(
      "c",
      "failed",
      { parent: "a", status: failed(50) },
      { settledAt: NOW + 50 },
    );
    expect(asleep(rowOf("a", "idle", {}, seen), NOW, settled)).toBe(true);
  });

  it("sleeps, and stays put away, with a sub-agent that failed after its own last word", () => {
    const wrong = rowOf("child", "failed", { parent: "a", lastSeq: ended, lastAt: NOW + 60_000 });
    const put = (facts: Partial<ThreadFacts>, family: StatusKind = "failed") => {
      const row = rowOf("a", family, { ...rests, children: ["child"], lastSeq: 1 }, facts);
      return { row, rows: new Map([row, wrong].map((one) => [one.id, one])) };
    };
    const { row, rows } = put({});
    const { seq, at } = newestOf(row, rows);
    expect([seq, at]).toEqual([ended, NOW + 60_000]);
    // By its own last word alone it would say that it sleeps, and stand in Needs You.
    const own = put({ snoozedUntil: NOW + 3_600_000, seenSeq: row.lastSeq });
    expect(isAsleep(own.row, own.rows, NOW)).toBe(false);
    // What brings it back is asked by the end of its turn, also where the row has heard of nothing so late.
    const unheard = {
      ...wrong,
      lastSeq: 1,
      lastAt: NOW,
      status: { ...wrong.status, since: NOW + 9 },
    };
    expect(newestOf(unheard, new Map())).toEqual({ seq: ended, at: NOW + 9 });
    const slept = put({ snoozedUntil: NOW + 3_600_000, seenSeq: seq });
    expect(isAsleep(slept.row, slept.rows, NOW)).toBe(true);
    // One that was put away has the state of its own again (`countsFor`, threads.ts).
    const settled = put({ settledAt: at }, "idle");
    expect(isPutAway(settled.row, settled.rows)).toBe(true);
  });

  it("knows that one further down asks, under a thread that was put away", () => {
    const row = rowOf("a", "idle", { children: ["b"] }, { settledAt: NOW });
    const between = rowOf("b", "idle", { parent: "a", children: ["c"] });
    const asks = rowOf("c", "needs_you", { parent: "b" });
    const rows = new Map([row, between, asks].map((one) => [one.id, one]));
    expect(asksUnder(row, rows)).toBe(true);
    expect(isPutAway(row, rows)).toBe(false);
    expect(asksUnder(row, new Map([["a", row]]))).toBe(false);
  });

  it("does not wake for one that stands beside it", () => {
    const beside = rowOf("b", "needs_you");
    expect(asleep(rowOf("a", "idle", {}, until), NOW, beside)).toBe(true);
  });

  it.each([
    ["settled", { settledAt: NOW }],
    ["snoozed", until],
  ])("shows what comes up two levels under one that is %s", (_, facts) => {
    const root = rowOf("root", "idle", { children: ["child"] }, facts);
    const under = (grand: ThreadRow) => [
      root,
      rowOf("child", "idle", { parent: "root", children: ["grand"] }),
      grand,
    ];
    const asking = rowOf("grand", "needs_you", { parent: "child" });
    const groups = groupsOf(under(asking));
    expect(groups.map(({ name }) => name)).toEqual(["Needs You"]);
    expect(groups[0]?.families[0]).toMatchObject({ id: "root", asks: [{ worker: "grand" }] });
    expect(shownIds(groups, new Set())).toEqual(["root", "grand", "child"]);
    const broken = rowOf("grand", "failed", { parent: "child", status: failed(50) });
    expect(drawn(under(broken))).toEqual([["Needs You", "root"]]);
    const rows = new Map(under(broken).map((row) => [row.id, row]));
    expect(nextNeeding(rows, railOrder(rows, []), null, NOW)).toBe("grand");
  });

  it("is looked at again when the next one wakes", () => {
    const rows = [
      rowOf("a", "idle", {}, { snoozedUntil: NOW - 1 }),
      rowOf("b", "idle", {}, { snoozedUntil: NOW + 9 }),
      rowOf("c", "idle", {}, { snoozedUntil: NOW + 5 }),
    ];
    expect(nextWake(rows, NOW)).toBe(NOW + 5);
    expect(nextWake([], NOW)).toBeNull();
  });
});

describe("nextNeeding", () => {
  it("goes down the list and round again, past those that sleep", () => {
    const failed = { kind: "failed" as const, since: NOW, turn };
    const all = [
      rowOf("a", "failed", { status: failed }),
      rowOf("b", "failed", { status: failed }, { snoozedUntil: NOW + 1, seenSeq: ended }),
      // It stands there for its sub-agent.
      rowOf("p", "failed", { status: { kind: "idle", since: NOW } }),
      rowOf("c", "failed", { status: failed, parent: "p" }),
      rowOf("d"),
      // Its failure was seen when what it stands under was put to sleep.
      rowOf("q", "failed", rests, { snoozedUntil: NOW + 1, seenSeq: ended }),
      rowOf("e", "failed", { status: failed, parent: "q" }),
      // One that failed before its parent was put away does not count for it.
      rowOf("r", "idle", {}, { settledAt: NOW }),
      rowOf("f", "failed", { status: failed, parent: "r" }),
    ];
    const rows = new Map(all.map((row) => [row.id, row]));
    const order = railOrder(rows, [...rows.keys()]);
    const next = (from: string | null) => nextNeeding(rows, order, from, NOW);
    expect([next(null), next("a"), next("c"), next("d")]).toEqual(["a", "c", "a", "a"]);
    expect(nextNeeding(new Map(), new Map(), null, NOW)).toBeNull();
    const status = { kind: "limited" as const, since: NOW, turn, resetsAt: null };
    const limited = new Map([["l", rowOf("l", "limited", { status })]]);
    expect(nextNeeding(limited, railOrder(limited, []), null, NOW)).toBe("l");
  });

  it("leads past what is put away with a thread, and nowhere when that is all", () => {
    const failed = { status: { kind: "failed" as const, since: NOW, turn } };
    const all = [
      rowOf("a", "failed", failed),
      rowOf("p", "failed", failed),
      rowOf("c", "failed", { ...failed, parent: "p" }),
      rowOf("g", "failed", { ...failed, parent: "c" }),
      rowOf("b", "failed", failed),
    ];
    const without = (away: string, some: readonly ThreadRow[]) => {
      const rows = new Map(some.map((row) => [row.id, row]));
      return nextWithout(rows, railOrder(rows, [...rows.keys()]), away, NOW);
    };
    expect(without("p", all)).toBe("b");
    expect(without("p", all.slice(0, 4))).toBe("a");
    expect(without("p", all.slice(1, 4))).toBeNull();
    expect(without("a", all.slice(0, 1))).toBeNull();
    // It needs nobody itself.
    expect(without("d", [...all, rowOf("d")])).toBe("a");
  });
});

describe("projectNames", () => {
  it("takes the last folder, and the one above it where two are the same", () => {
    const paths = ["/a/web", "/b/web", "C:\\dev\\tern\\", "/"];
    expect([...projectNames(paths).values()]).toEqual(["a/web", "b/web", "tern", "/"]);
  });
});

describe("a list that is held", () => {
  it("loses what is gone, and nothing else", () => {
    const all = [rowOf("a"), rowOf("b"), rowOf("c", "working")];
    const groups = groupsOf(all);
    const left = stillThere(groups, new Map([["b", rowOf("b")]]));
    expect(shownIds(left, new Set())).toEqual(["b"]);
    expect(left).toHaveLength(1);
    expect(sameGroups(groups, groupsOf(all))).toBe(true);
    expect(sameGroups(groups, left)).toBe(false);
  });

  it("keeps the sub-agents of one that is gone, and counts what is left in a line", () => {
    const working = (id: string) => rowOf(id, "working", { parent: "p" });
    const under = ["a", "b", "c", "d"].map(working);
    const all = [rowOf("p"), ...under, rowOf("x", "idle", {}, { settledAt: NOW })];
    const put = rowOf("y", "idle", {}, { settledAt: NOW });
    const groups = groupsOf([...all, put]);
    const left = stillThere(groups, new Map([...under, put].map((row) => [row.id, row])));
    expect(shownIds(left, new Set())).toEqual(["a", "b", "c"]);
    expect(left[0]?.families.at(-1)).toEqual({ id: "c", under: [], more: ["d"], asks: [] });
    expect(left.at(-1)?.name).toBe("Settled, 1");
    const last = stillThere(groups, new Map([["d", working("d")]]));
    expect(shownIds(last, new Set())).toEqual(["d"]);
  });

  it("loses a sub-agent that is gone with its question, and tells the two lists apart", () => {
    const under = { parent: "p" };
    const asking = (id: string, seq: number) =>
      rowOf(id, "needs_you", {
        ...under,
        status: {
          kind: "needs_you",
          since: NOW,
          request: { ...request, worker: id, seq },
          deadline: null,
        },
      });
    const quiet = ["d", "e"].map((id) => rowOf(id, "idle", under));
    const all = [
      rowOf("p", "needs_you", rests),
      asking("a", 1),
      asking("b", 2),
      asking("c", 3),
      ...quiet,
    ];
    const groups = groupsOf(all);
    const without = (...gone: readonly string[]) =>
      stillThere(
        groups,
        new Map(all.filter(({ id }) => !gone.includes(id)).map((row) => [row.id, row])),
      );
    const [family] = without("b", "d")[0]?.families ?? [];
    expect(family).toMatchObject({ id: "p", under: ["a", "c"], more: ["e"] });
    expect(family?.asks.map(({ worker }) => worker)).toEqual(["a", "c"]);
    expect(sameGroups(groups, without("d"))).toBe(false);
    const again = all.map((row) => (row.id === "a" ? asking("a", 9) : row));
    expect(sameGroups(groups, groupsOf(again))).toBe(false);
  });
});

describe("countdown", () => {
  it("promises no second that is not there", () => {
    expect([249_999, 60_000, 59_999, 0, -5000].map(countdown)).toEqual([
      "4:09",
      "1:00",
      "0:59",
      "0:00",
      "0:00",
    ]);
  });
});
