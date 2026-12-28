// A thread that is ready to ship, and how its last ship may stand, for the suites of the foot.

import type { Changes } from "#hooks/useChanges";
import type { ChangedFile, WorkerChanges } from "#lib/thread/changes";
import type { ShipRecord, ShipStand } from "#lib/thread/ship";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import type { ShipContext, ShipError, ShipPreflight, UnpushedCommit } from "#store/types";

export const ID = "aaaaaaaa-1111-4222-8333-444444444444";
export const COMPARE_URL = "https://github.com/example/repo/compare/main...swarm/tides";
/** When the last step of a ship was heard of, 07:41 where the test runs. */
const AT = new Date(2026, 11, 24, 7, 41).getTime();

export const TIDES: ThreadRow = {
  id: ID,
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
  branch: "swarm/tides",
  baseCommit: "0",
  provider: "claude",
  model: null,
  tier: null,
  open: true,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
};

/** A commit that waits, with nothing in it that has to stay. */
export const CLEAN: UnpushedCommit = {
  sha: "beef",
  subject: "wip",
  message: "wip\n\nmore of it",
  files: 1,
  withheld: [],
};

export const file = (path: string, over: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  previousPath: null,
  status: "modified",
  insertions: 15,
  deletions: 6,
  binary: false,
  untracked: false,
  withheld: null,
  ...over,
});

export const listOf = (...paths: readonly string[]): WorkerChanges => ({
  baseCommit: "0",
  headCommit: "1",
  files: paths.map((path) => file(path)),
  notCompared: [],
  truncated: false,
  whyTruncated: null,
});

/** The changes as they were read under `seal`: one file that is not committed. */
export function at(
  seal: string,
  over: Partial<ShipPreflight> = {},
  list: WorkerChanges = listOf("fit.py"),
): Changes {
  return {
    list,
    seal,
    preflight: {
      workerId: ID,
      branch: "swarm/tides",
      baseBranch: "main",
      remote: "https://github.com/example/repo.git",
      host: "github.com",
      hostSupportsCompare: true,
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: ["fit.py"],
      untracked: [],
      skipped: [],
      diffStat: { filesChanged: 1, insertions: 15, deletions: 6 },
      canShip: true,
      blockers: [],
      headSha: "0123456789abcdef",
      seal,
      gone: [],
      unpushed: [],
      unpushedMore: false,
      ...over,
    },
    preflightError: null,
    isCurrent: true,
    isAfterShip: true,
    mode: "all",
    setMode: () => {},
    open: new Map(),
    toggle: () => {},
    reading: false,
    error: null,
    offered: true,
    read: () => Promise.resolve(),
  };
}

const record = (over: Partial<ShipRecord>): ShipRecord => ({
  id: "elsewhere",
  worker: ID,
  seq: 7,
  at: AT,
  end: null,
  endSeq: null,
  ok: null,
  sha: "c0ffee",
  step: null,
  pushedRef: null,
  url: null,
  error: null,
  ...over,
});

/** Of one without a `name` nobody has heard anything. */
export const awaiting = (
  name?: string,
  status: "running" | "ok" | "error" = "running",
): ShipStand => ({
  kind: "awaiting",
  ship: record({ step: name === undefined ? null : { name, status, at: AT } }),
});
export const stopped: ShipStand = {
  kind: "stopped",
  ship: record({ step: { name: "commit", status: "ok", at: AT } }),
};
export const unknown: ShipStand = {
  kind: "unknown",
  ship: record({ step: { name: "push", status: "running", at: AT } }),
};
export const shippedAs = (over: Partial<ShipRecord> = {}): ShipStand => ({
  kind: "shipped",
  ship: record({ end: AT, ok: true, pushedRef: "origin/swarm/tides", ...over }),
});
/** A ship that failed, as the log has it. */
export const failedWith = (
  error: ShipRecord["error"],
  over: Partial<ShipRecord> = {},
): ShipStand => ({
  kind: "failed",
  ship: record({ end: AT, ok: false, error, ...over }),
});

export const PUSH_REJECTED: ShipError = {
  kind: "pushRejected",
  message: "`origin` Has Commits This Branch Doesn't.",
  remedy: "fetchAndRebase",
  output: " ! [rejected]        swarm/tides -> swarm/tides (non-fast-forward)",
};
export const rejected = (remedy: string | null): ShipStand =>
  failedWith({ ...PUSH_REJECTED, remedy });

export const makeContext = (workerId = ID): ShipContext => ({
  workerId,
  seqFrom: 0,
  seqTo: 0,
  turns: [],
  commits: [],
  omittedTurnCount: 0,
  eventsTruncated: false,
  hasUncapturedWebviewActivity: false,
});
