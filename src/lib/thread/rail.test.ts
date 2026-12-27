import { describe, expect, it } from "vitest";
import {
  countdown,
  isAsleep,
  nextNeeding,
  nextWake,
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

function rowOf(
  id: string,
  kind: StatusKind = "idle",
  more: Partial<ThreadRow> = {},
  facts: Partial<ThreadFacts> = {},
): ThreadRow {
  const status =
    kind === "failed"
      ? { kind, since: NOW, turn }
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
      rowOf("p", "needs_you", { children: ["asks", "works", "rests", "naps", "dreams"] }),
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
    expect(family({ opened: new Set(["p"]) })?.[0]?.more).toEqual([]);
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
    const request = found([...recording.requests.values()].at(-1));
    const status = { kind: "needs_you" as const, since: NOW, request, deadline: null };
    const all = [
      rowOf("a", "needs_you", { status }),
      rowOf("b", "needs_you", { status, kind: "chat" }),
    ];
    const asks = (view: Partial<RailView>) =>
      groupsOf(all, view).flatMap(({ families }) => families.map((family) => family.asks.length));
    expect(asks({})).toEqual([1, 0]);
    expect(asks({ onScreen: new Set(["a"]) })).toEqual([0, 0]);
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
      ["No Folder Recorded", "none"],
      ["Snoozed, 1", "asleep"],
    ]);
  });

  it("puts the threads without a folder behind every project, whatever its name", () => {
    const all = [rowOf("none", "idle", { repoRoot: null }), rowOf("z", "idle", { repoRoot: "/z" })];
    expect(drawn(all, { byProject: true })).toEqual([
      ["z", "z"],
      ["No Folder Recorded", "none"],
    ]);
  });
});

describe("a thread that sleeps", () => {
  const until = { snoozedUntil: NOW + 1000 };

  it("wakes for a question, for a turn that failed since, and when its time has come", () => {
    expect(isAsleep(rowOf("a", "idle", {}, until), NOW)).toBe(true);
    expect(isAsleep(rowOf("a", "working", {}, until), NOW)).toBe(true);
    expect(isAsleep(rowOf("a", "finished", {}, until), NOW)).toBe(true);
    expect(isAsleep(rowOf("a", "needs_you", {}, until), NOW)).toBe(false);
    expect(isAsleep(rowOf("a", "failed", {}, until), NOW)).toBe(false);
    expect(isAsleep(rowOf("a", "failed", {}, { ...until, seenSeq: ended }), NOW)).toBe(true);
    expect(isAsleep(rowOf("a", "idle", {}, until), NOW + 1000)).toBe(false);
    expect(isAsleep(rowOf("a"), NOW)).toBe(false);
  });

  it("wakes for a sub-agent that failed, though its own limit was seen before", () => {
    const status = { kind: "limited" as const, since: NOW, turn, resetsAt: null };
    const seen = { ...until, seenSeq: ended };
    expect(isAsleep(rowOf("a", "limited", { status }, seen), NOW)).toBe(true);
    expect(isAsleep(rowOf("a", "failed", { status }, seen), NOW)).toBe(false);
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
    ];
    const rows = new Map(all.map((row) => [row.id, row]));
    const order = railOrder(rows, [...rows.keys()]);
    const next = (from: string | null) => nextNeeding(rows, order, from, NOW);
    expect([next(null), next("a"), next("c"), next("d")]).toEqual(["a", "c", "a", "a"]);
    expect(nextNeeding(new Map(), new Map(), null, NOW)).toBeNull();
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

  it("loses a sub-agent that is gone with its question, and tells the two lists apart", () => {
    const request = found([...recording.requests.values()].at(-1));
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
    const all = [rowOf("p", "needs_you"), asking("a", 1), asking("b", 2), asking("c", 3), ...quiet];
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
