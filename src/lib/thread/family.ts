// Which threads belong together: those that the log says started one another.

import { URGENCY } from "#lib/thread/status";
import type { ThreadRow } from "#lib/thread/threads";

export interface Kin {
  readonly row: ThreadRow;
  readonly children: readonly Kin[];
}

/** The family of the thread `id`, from its first thread down, the most urgent first; null for one alone. */
export function familyOf(rows: ReadonlyMap<string, ThreadRow>, id: string): Kin | null {
  let first = rows.get(id);
  // An event can only cite an earlier one, but nobody promises that of a log that was written by hand.
  const met = new Set([id]);
  while (first !== undefined && first.parent !== null && !met.has(first.parent)) {
    met.add(first.parent);
    const parent = rows.get(first.parent);
    if (parent === undefined) break;
    first = parent;
  }
  if (first === undefined) return null;
  const drawn = new Set<string>();
  const kin = (row: ThreadRow): Kin => {
    drawn.add(row.id);
    const children: Kin[] = [];
    for (const child of row.children) {
      const found = rows.get(child);
      if (found !== undefined && !drawn.has(child)) children.push(kin(found));
    }
    const urgency = ({ row: { family } }: Kin) => URGENCY.indexOf(family);
    return { row, children: children.toSorted((a, b) => urgency(a) - urgency(b)) };
  };
  const family = kin(first);
  return family.children.length === 0 ? null : family;
}
