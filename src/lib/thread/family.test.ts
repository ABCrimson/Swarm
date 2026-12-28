import { describe, expect, it } from "vitest";
import { familyOf, type Kin } from "#lib/thread/family";
import type { StatusKind } from "#lib/thread/status";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";

const row = (
  id: string,
  parent: string | null,
  children: readonly string[] = [],
  family: StatusKind = "idle",
): ThreadRow => ({
  id,
  title: id,
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "idle", since: 0 },
  unheard: false,
  family,
  parent,
  children,
  repoRoot: null,
  worktreePath: null,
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
});
const rowsOf = (...all: readonly ThreadRow[]) => new Map(all.map((one) => [one.id, one]));
const shape = (kin: Kin | null): unknown =>
  kin && [kin.row.id, ...kin.children.map((child) => shape(child))];

describe("familyOf", () => {
  it("is null for a thread that is alone, also when its parent is not in the list", () => {
    expect(familyOf(rowsOf(row("a", null)), "a")).toBeNull();
    expect(familyOf(rowsOf(row("a", "gone")), "a")).toBeNull();
    expect(familyOf(rowsOf(), "a")).toBeNull();
  });

  it("begins at the first thread, wherever it is asked, the most urgent child first", () => {
    const rows = rowsOf(
      row("top", null, ["quiet", "asks"]),
      row("quiet", "top"),
      row("asks", "top", ["deep"], "needs_you"),
      row("deep", "asks"),
    );
    const family = ["top", ["asks", ["deep"]], ["quiet"]];
    for (const id of ["top", "quiet", "deep"]) expect(shape(familyOf(rows, id))).toEqual(family);
  });

  it("ends, and shows each thread once, when a log says that two threads started each other", () => {
    const rows = rowsOf(row("a", "b", ["b"]), row("b", "a", ["a"]));
    expect(shape(familyOf(rows, "a"))).toEqual(["b", ["a"]]);
  });
});
