// What the rail shows, and in which order: sections by need or by project, each
// thread with its sub-agents under it. Pure. `railOrder` (threads.ts) says who
// comes first, and this only cuts its order into groups.

import type { PermissionRequest } from "#lib/recorder/recording";
import type { Section, ThreadRow } from "#lib/thread/threads";

/** The states in which a thread waits for a person. A sub-agent in one is shown although nobody opened its parent. */
const LOUD: ReadonlySet<string> = new Set(["needs_you", "failed", "limited"]);

/** So many sub-agents stand under their parent; one line stands for the others. */
const SHOWN_UNDER = 3;

/** The folder a thread belongs to: its repository, else where it runs. */
export function projectOf({
  repoRoot,
  worktreePath,
}: Pick<ThreadRow, "repoRoot" | "worktreePath">): string | null {
  return repoRoot ?? worktreePath;
}

const segments = (path: string): string[] => path.split(/[/\\]/).filter((name) => name !== "");

/** A name for each of `paths`, its last folder; with the one above it where two would read the same. */
export function projectNames(paths: Iterable<string>): ReadonlyMap<string, string> {
  const all = [...new Set(paths)].map((path) => ({ path, parts: segments(path) }));
  const last = (parts: readonly string[]): string => parts.at(-1) ?? "/";
  const same = Map.groupBy(all, ({ parts }) => last(parts));
  return new Map(
    all.map(({ path, parts }) => {
      const alone = same.get(last(parts))?.length === 1;
      return [path, alone ? last(parts) : parts.slice(-2).join("/") || path];
    }),
  );
}

/**
 * Whether a person put the thread to sleep and nothing has come up since. A
 * question wakes it, and so does a turn that failed after it was put to sleep;
 * work that goes on or ends well does not.
 */
export function isAsleep(row: ThreadRow, now: number): boolean {
  const { facts, family, status } = row;
  if (facts.snoozedUntil === null || now >= facts.snoozedUntil || family === "needs_you") {
    return false;
  }
  if ((status.kind === "failed" || status.kind === "limited") && status.kind === family) {
    return (status.turn.endSeq ?? status.turn.lastSeq) <= facts.seenSeq;
  }
  // One of its sub-agents: which turn that was, its own row says.
  return family !== "failed" && family !== "limited";
}

/** The next time at which a sleeping thread wakes by itself. */
export function nextWake(rows: Iterable<ThreadRow>, now: number): number | null {
  let next = Number.POSITIVE_INFINITY;
  for (const { facts } of rows) {
    if (facts.snoozedUntil !== null && facts.snoozedUntil > now) {
      next = Math.min(next, facts.snoozedUntil);
    }
  }
  return Number.isFinite(next) ? next : null;
}

/**
 * The thread that needs you after `from`: the next one down, then from the top
 * again. Null when none does. `from` itself when it is the only one.
 */
export function nextNeeding(
  rows: ReadonlyMap<string, ThreadRow>,
  order: ReadonlyMap<Section, readonly string[]>,
  from: string | null,
  now: number,
): string | null {
  const needing = (order.get("needs_you") ?? []).filter((id) => {
    const row = rows.get(id);
    return row !== undefined && LOUD.has(row.status.kind) && !isAsleep(row, now);
  });
  const at = from === null ? -1 : needing.indexOf(from);
  return needing[at + 1] ?? needing[0] ?? null;
}

/** One thread with the sub-agents that are shown under it, and those that one line stands for. */
export interface RailFamily {
  readonly id: string;
  readonly under: readonly string[];
  readonly more: readonly string[];
  /** The questions that stand open under these rows, each by its `worker`. */
  readonly asks: readonly PermissionRequest[];
}

export interface RailGroup {
  /** A section's name, `snoozed`, or `in:` and a project's path. */
  readonly key: string;
  readonly name: string;
  readonly families: readonly RailFamily[];
  /** Put away: one line until it is opened. */
  readonly folds: boolean;
}

const NAMES: Readonly<Record<Section, string>> = {
  needs_you: "Needs You",
  working: "Working",
  finished: "Finished",
  quiet: "Quiet",
  settled: "Settled",
};

/** A built-in chat's question is answered in that chat, and a plain terminal asks none. */
const ANSWERED_ELSEWHERE: ReadonlySet<ThreadRow["kind"]> = new Set(["chat", "terminal"]);

/** The question that the rail shows under a thread's row; null when there is none. */
function askOf(row: ThreadRow | undefined): PermissionRequest | null {
  if (row?.status.kind !== "needs_you" || ANSWERED_ELSEWHERE.has(row.kind)) return null;
  return row.status.request;
}

/** The thread that `id` stands under: the furthest parent that has a row, or itself, also when its parents go round in a ring. */
function rootOf(id: string, rows: ReadonlyMap<string, ThreadRow>): string {
  const been = new Set<string>();
  let at = id;
  for (;;) {
    been.add(at);
    const parent = rows.get(at)?.parent ?? null;
    if (parent === null || !rows.has(parent)) return at;
    if (been.has(parent)) return id;
    at = parent;
  }
}

export interface RailView {
  readonly now: number;
  readonly byProject: boolean;
  /** The threads that stand in a tile: their question is asked there, and nowhere twice. */
  readonly onScreen: ReadonlySet<string>;
  /** The groups and the families that a person opened, by key and by id. */
  readonly opened: ReadonlySet<string>;
}

export function railGroups(
  rows: ReadonlyMap<string, ThreadRow>,
  order: ReadonlyMap<Section, readonly string[]>,
  { now, byProject, onScreen, opened }: RailView,
): readonly RailGroup[] {
  const families = Map.groupBy([...order.values()].flat(), (id) => rootOf(id, rows));
  const familyOf = (id: string): RailFamily => {
    const members = (families.get(id) ?? []).filter((one) => one !== id);
    const all = opened.has(id);
    const loud = (one: string): boolean =>
      onScreen.has(one) || LOUD.has(rows.get(one)?.status.kind ?? "");
    // The first quiet ones fill what the loud ones leave of three.
    const room = Math.max(0, SHOWN_UNDER - members.filter(loud).length);
    const fill = new Set(members.filter((one) => !loud(one)).slice(0, room));
    const shows = (one: string): boolean => all || loud(one) || fill.has(one);
    const under = members.filter(shows);
    return {
      id,
      under,
      more: members.filter((one) => !shows(one)),
      asks: [id, ...under].flatMap((one) =>
        onScreen.has(one) ? [] : (askOf(rows.get(one)) ?? []),
      ),
    };
  };
  const asleep: ThreadRow[] = [];
  const settled: ThreadRow[] = [];
  const awake = new Map<Section, ThreadRow[]>();
  for (const [section, ids] of order) {
    for (const id of ids) {
      const row = rows.get(id);
      if (row === undefined || !families.has(id) || rootOf(id, rows) !== id) continue;
      if (section === "settled") settled.push(row);
      else if (isAsleep(row, now)) asleep.push(row);
      else awake.set(section, [...(awake.get(section) ?? []), row]);
    }
  }
  const group = (
    key: string,
    name: string,
    of: readonly ThreadRow[],
    folds = false,
  ): RailGroup => ({
    key,
    name: folds ? `${name}, ${of.length}` : name,
    families: of.map(({ id }) => familyOf(id)),
    folds,
  });
  // Pinned threads come first, but never before one whose time to answer runs out.
  const pinnedFirst = (of: readonly ThreadRow[]): ThreadRow[] => [
    ...of.filter(({ facts }) => facts.pinned),
    ...of.filter(({ facts }) => !facts.pinned),
  ];
  const sections = [...awake].map(([section, of]): [Section, ThreadRow[]] => [
    section,
    section === "needs_you" ? of : pinnedFirst(of),
  ]);
  const groups = byProject
    ? projectGroups(sections.flatMap(([, of]) => of)).map(({ key, name, of }) =>
        group(key, name, of),
      )
    : sections.map(([section, of]) => group(section, NAMES[section], of));
  if (asleep.length > 0) groups.push(group("snoozed", "Snoozed", asleep, true));
  if (settled.length > 0) groups.push(group("settled", NAMES.settled, settled, true));
  return groups;
}

/** By name, so that a group never moves for what its threads do. */
function projectGroups(
  all: readonly ThreadRow[],
): { readonly key: string; readonly name: string; readonly of: readonly ThreadRow[] }[] {
  const by = Map.groupBy(all, projectOf);
  const names = projectNames([...by.keys()].filter((path) => path !== null));
  return [...by]
    .map(([path, of]) => ({
      key: `in:${path ?? ""}`,
      name: path === null ? "No Folder Recorded" : (names.get(path) ?? path),
      last: path === null ? 1 : 0,
      of,
    }))
    .toSorted(
      (a, b) => a.last - b.last || a.name.localeCompare(b.name) || (a.key < b.key ? -1 : 1),
    );
}

/** Whether a group's threads are on screen. */
export const isOpen = ({ folds, key }: RailGroup, opened: ReadonlySet<string>): boolean =>
  !folds || opened.has(key);

/** The threads that have a row on screen, from top to bottom. */
export function shownIds(
  groups: readonly RailGroup[],
  opened: ReadonlySet<string>,
): readonly string[] {
  return groups.flatMap((group) =>
    isOpen(group, opened) ? group.families.flatMap(({ id, under }) => [id, ...under]) : [],
  );
}

/** `groups` as they stood, without the threads that are gone. */
export function stillThere(
  groups: readonly RailGroup[],
  rows: ReadonlyMap<string, ThreadRow>,
): readonly RailGroup[] {
  const there = (id: string): boolean => rows.has(id);
  return groups.flatMap((group) => {
    const families = group.families.flatMap((family) =>
      there(family.id)
        ? [
            {
              ...family,
              under: family.under.filter(there),
              more: family.more.filter(there),
              asks: family.asks.filter(({ worker }) => there(worker)),
            },
          ]
        : [],
    );
    return families.length === 0 ? [] : [{ ...group, families }];
  });
}

/** What a list draws, in one text. A request is known by its seq. */
const traced = (groups: readonly RailGroup[]): string =>
  JSON.stringify(
    groups.map(({ families, ...group }) => [
      group,
      families.map(({ asks, ...family }) => [family, asks.map(({ seq }) => seq)]),
    ]),
  );

/** Whether both draw the same list. */
export function sameGroups(a: readonly RailGroup[], b: readonly RailGroup[]): boolean {
  return a === b || traced(a) === traced(b);
}

/** What is left of a time limit, "4:09", rounded down: nobody is promised a second that is not there. */
export function countdown(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${`${seconds % 60}`.padStart(2, "0")}`;
}
