import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";

/** A thread that is idle and of which nothing else is known. */
export function threadRow(id: string, title: string, over: Partial<ThreadRow> = {}): ThreadRow {
  return {
    id,
    title,
    titleFrom: "worker",
    kind: "agent",
    status: { kind: "idle", since: 0 },
    unheard: false,
    family: "idle",
    parent: null,
    children: [],
    repoRoot: null,
    worktreePath: null,
    inHome: false,
    branch: null,
    baseCommit: null,
    provider: null,
    model: null,
    tier: null,
    open: true,
    lastSeq: 1,
    lastAt: 0,
    facts: NO_FACTS,
    ...over,
  };
}
