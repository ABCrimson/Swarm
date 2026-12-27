// What the rail shows, and in which order: sections by need or by project, each
// thread with its sub-agents under it. Pure. `railOrder` (threads.ts) says who
// comes first, and this only cuts its order into groups.

import type { PermissionRequest, Turn } from "#lib/recorder/recording";
import { type Section, sectionOf, type ThreadRow } from "#lib/thread/threads";

/** The states in which a thread waits for a person. A sub-agent in one is shown although nobody opened its parent. */
const LOUD: ReadonlySet<string> = new Set(["needs_you", "failed", "limited"]);

/** So many sub-agents stand under their parent; one line stands for the others. */
const SHOWN_UNDER = 3;

/** A place in a worktree that the server made: `<repository>-<hash8>/w-<id8>` (`worker/lifecycle.rs`). */
const SWARM_WORKTREE = /-[0-9a-f]{8}[/\\]w-[0-9a-f]{8}(?:[/\\]|$)/;

/** `path`, unless Swarm made a worktree there: that one is never a project, or it would get worktrees of its own. */
export const asProject = (path: string | null): string | null =>
  path === null || SWARM_WORKTREE.test(path) ? null : path;

/**
 * The project of a thread: its repository, else the folder where it runs. The home folder is none, and
 * of a worktree whose repository is not known yet, only its branch or its path says what it is.
 */
export function projectOf({
  repoRoot,
  worktreePath,
  inHome,
  branch,
}: Pick<ThreadRow, "repoRoot" | "worktreePath" | "inHome" | "branch">): string | null {
  return asProject(repoRoot ?? (inHome || branch !== null ? null : worktreePath));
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
 * The way from `id` up to the thread that it stands under: the furthest parent
 * that has a row. Only itself when its parents go round in a ring.
 */
function wayUp(id: string, rows: ReadonlyMap<string, ThreadRow>): readonly string[] {
  const way = new Set([id]);
  for (let at = id; ; ) {
    const parent = rows.get(at)?.parent ?? null;
    if (parent === null || !rows.has(parent)) return [...way];
    if (way.has(parent)) return [id];
    way.add(parent);
    at = parent;
  }
}

const rootOf = (id: string, rows: ReadonlyMap<string, ThreadRow>): string =>
  wayUp(id, rows).at(-1) ?? id;

/** A thread and all that stand under it. */
const withAllUnder = (id: string, rows: ReadonlyMap<string, ThreadRow>): readonly ThreadRow[] =>
  [...rows.values()].filter((one) => wayUp(one.id, rows).includes(id));

/** Whether one of a family asks, or failed since: what a person put away has something new to say then. */
const stirs = (family: readonly ThreadRow[], since: (turn: Turn, at: number) => boolean): boolean =>
  family.some((one) => {
    const { status } = one;
    if (status.kind !== "failed" && status.kind !== "limited") return status.kind === "needs_you";
    return sectionOf(one) !== "settled" && since(status.turn, status.since);
  });

/** What a person did with a thread, while nothing has come up since in it or in any that stands under it. */
function awayAs(
  row: ThreadRow,
  family: readonly ThreadRow[],
  now: number,
): "settled" | "snoozed" | null {
  const { settledAt, snoozedUntil, seenSeq } = row.facts;
  if (sectionOf(row) === "settled") {
    return stirs(family, (_, at) => at > (settledAt ?? 0)) ? null : "settled";
  }
  if (snoozedUntil === null || now >= snoozedUntil) return null;
  return stirs(family, ({ endSeq, lastSeq }) => (endSeq ?? lastSeq) > seenSeq) ? null : "snoozed";
}

/**
 * Whether a thread sleeps: a person put it to sleep and nothing has come up
 * since, in it or in any that stands under it. A question wakes it, and so does
 * a turn that failed after it was put to sleep; work that goes on or ends well
 * does not. `now` is this computer's clock, by which it was put to sleep.
 */
export const isAsleep = (
  row: ThreadRow,
  rows: ReadonlyMap<string, ThreadRow>,
  now: number,
): boolean => awayAs(row, withAllUnder(row.id, rows), now) === "snoozed";

/** Whether a thread is put away as settled: it stands in the list again once one under it asks, or failed since. */
export const isPutAway = (row: ThreadRow, rows: ReadonlyMap<string, ThreadRow>): boolean =>
  awayAs(row, withAllUnder(row.id, rows), 0) === "settled";

/** Whether the thread or one that stands under it waits for an answer. */
export const asksUnder = (row: ThreadRow, rows: ReadonlyMap<string, ThreadRow>): boolean =>
  [row, ...withAllUnder(row.id, rows)].some(({ status }) => status.kind === "needs_you");

/**
 * How far the log goes for a thread and for all that stand under it: `seq` is what is seen of a thread that
 * is put to sleep, and one is settled no earlier than `at`. With less than that, something that is over
 * already brings it back: a sub-agent can fail after its parent said its last word, and the server's clock
 * can be ahead of this one.
 */
export function newestOf(
  row: ThreadRow,
  rows: ReadonlyMap<string, ThreadRow>,
): { readonly seq: number; readonly at: number } {
  const family = [row, ...withAllUnder(row.id, rows)];
  return {
    seq: Math.max(
      ...family.map(({ status, lastSeq }) =>
        status.kind === "failed" || status.kind === "limited"
          ? Math.max(lastSeq, status.turn.endSeq ?? status.turn.lastSeq)
          : lastSeq,
      ),
    ),
    at: Math.max(...family.flatMap(({ status, lastAt }) => [status.since, lastAt])),
  };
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
    if (row === undefined || !LOUD.has(row.status.kind)) return false;
    // It may be put away itself, or stand under one that is.
    const root = rows.get(rootOf(id, rows)) ?? row;
    return [row, root].every((one) => awayAs(one, withAllUnder(one.id, rows), now) === null);
  });
  const at = from === null ? -1 : needing.indexOf(from);
  return needing[at + 1] ?? needing[0] ?? null;
}

/**
 * The thread that needs you once `away` is put away. Null when none is left: what stands under
 * `away` goes with it, and nobody is led there.
 */
export function nextWithout(
  rows: ReadonlyMap<string, ThreadRow>,
  order: ReadonlyMap<Section, readonly string[]>,
  away: string,
  now: number,
): string | null {
  const others = (order.get("needs_you") ?? []).filter(
    (id) => id === away || !wayUp(id, rows).includes(away),
  );
  const next = nextNeeding(rows, new Map(order).set("needs_you", others), away, now);
  return next === away ? null : next;
}

/** One thread with the sub-agents that are shown under it, and those that one line stands for. */
export interface RailFamily {
  readonly id: string;
  readonly under: readonly string[];
  readonly more: readonly string[];
  /** Whether a person opened it and fewer of `under` would stand there if it was closed. */
  readonly fewer?: true;
  /** What a person did to those of `under` that are put away, in the word that their rows say, by id. */
  readonly away?: Readonly<Record<string, string>>;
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

const SNOOZED = "Snoozed";

/** The one line of a group that is put away. */
const counted = (name: string, of: readonly unknown[]): string => `${name}, ${of.length}`;

/** A built-in chat's question is answered in that chat, and a plain terminal asks none. */
const ANSWERED_ELSEWHERE: ReadonlySet<ThreadRow["kind"]> = new Set(["chat", "terminal"]);

/** The question that the rail shows under a thread's row; null when there is none. */
function askOf(row: ThreadRow | undefined): PermissionRequest | null {
  if (row?.status.kind !== "needs_you" || ANSWERED_ELSEWHERE.has(row.kind)) return null;
  return row.status.request;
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
    const away = new Map(
      members.flatMap((one) => {
        const row = rows.get(one);
        const how = row === undefined ? null : awayAs(row, withAllUnder(one, rows), now);
        return how === null ? [] : [[one, how === "snoozed" ? SNOOZED : NAMES.settled]];
      }),
    );
    const isAway = (one: string): boolean => away.has(one);
    const loud = (one: string): boolean =>
      onScreen.has(one) || (LOUD.has(rows.get(one)?.status.kind ?? "") && !isAway(one));
    // The first quiet ones fill what the loud ones leave of three. One that a person put away fills nothing.
    const room = Math.max(0, SHOWN_UNDER - members.filter(loud).length);
    const fill = new Set(members.filter((one) => !loud(one) && !isAway(one)).slice(0, room));
    const shows = (one: string): boolean => all || loud(one) || fill.has(one);
    const under = members.filter(shows);
    const seenAway = [...away].filter(([one]) => shows(one));
    return {
      id,
      under,
      more: members.filter((one) => !shows(one)),
      ...(members.some((one) => all && !loud(one) && !fill.has(one)) ? { fewer: true } : {}),
      ...(seenAway.length > 0 ? { away: Object.fromEntries(seenAway) } : {}),
      asks: [id, ...under].flatMap((one) =>
        onScreen.has(one) ? [] : (askOf(rows.get(one)) ?? []),
      ),
    };
  };
  const away = { settled: [] as ThreadRow[], snoozed: [] as ThreadRow[] };
  const awake = new Map([...order.keys()].map((section) => [section, [] as ThreadRow[]]));
  for (const [section, ids] of order) {
    for (const id of ids) {
      const row = rows.get(id);
      const family = families.get(id)?.flatMap((one) => rows.get(one) ?? []);
      if (row === undefined || family === undefined) continue;
      const how = awayAs(row, family, now);
      // `order` knows of a thread's own sub-agents, and not of theirs.
      const needs = family.some((one) => sectionOf(one) === "needs_you");
      const into = (needs ? awake.get("needs_you") : undefined) ?? awake.get(section);
      if (how !== null) away[how].push(row);
      else into?.push(row);
    }
  }
  const group = (
    key: string,
    name: string,
    of: readonly ThreadRow[],
    folds = false,
  ): RailGroup => ({
    key,
    name: folds ? counted(name, of) : name,
    families: of.map(({ id }) => familyOf(id)),
    folds,
  });
  // Pinned threads come first, but never before one whose time to answer runs out.
  const pinnedFirst = (of: readonly ThreadRow[]): ThreadRow[] => [
    ...of.filter(({ facts }) => facts.pinned),
    ...of.filter(({ facts }) => !facts.pinned),
  ];
  const sections = [...awake]
    .filter(([, of]) => of.length > 0)
    .map(([section, of]): [Section, ThreadRow[]] => [
      section,
      section === "needs_you" ? of : pinnedFirst(of),
    ]);
  const groups = byProject
    ? projectGroups(sections.flatMap(([, of]) => of)).map(({ key, name, of }) =>
        group(key, name, of),
      )
    : sections.map(([section, of]) => group(section, NAMES[section], of));
  if (away.snoozed.length > 0) groups.push(group("snoozed", SNOOZED, away.snoozed, true));
  if (away.settled.length > 0) groups.push(group("settled", NAMES.settled, away.settled, true));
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
      name: path === null ? "No Project" : (names.get(path) ?? path),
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

/** `groups` as they stood, without the threads that are gone. Sub-agents stay when only their parent is. */
export function stillThere(
  groups: readonly RailGroup[],
  rows: ReadonlyMap<string, ThreadRow>,
): readonly RailGroup[] {
  const there = (id: string): boolean => rows.has(id);
  return groups.flatMap((group) => {
    const families = group.families.flatMap((family): readonly RailFamily[] => {
      const asks = family.asks.filter(({ worker }) => there(worker));
      const under = family.under.filter(there);
      const more = family.more.filter(there);
      if (there(family.id)) return [{ ...family, under, more, asks }];
      // Each that is shown stands for itself; the line for the others stays below the last.
      const shown = under.length > 0 ? under : more;
      return shown.map((id, at) => ({
        id,
        under: [],
        more: shown === under && at === shown.length - 1 ? more : [],
        asks: asks.filter(({ worker }) => worker === id),
        ...(family.away === undefined ? {} : { away: family.away }),
      }));
    });
    if (families.length === 0) return [];
    const name = group.folds
      ? counted(group.key === "snoozed" ? SNOOZED : NAMES.settled, families)
      : group.name;
    return [{ ...group, name, families }];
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
