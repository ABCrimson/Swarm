// What a thread is, as its beginning tells it: its name, where it works and what its agent was
// started as. The list of threads is made of the shared log, which can begin after a thread did.
// What the thread's own read brought of this is kept when its events are let go. Pure.

import { type Lane, modelAt } from "#lib/recorder/recording";

type Told = "name" | "kind" | "provider" | "models" | "tier" | "root" | "inHome" | "branch";

export interface Beginning extends Pick<Lane, Told | "repoRoot" | "baseCommit"> {
  /** The worker that started it, by the recorded cause. */
  readonly parent: string | null;
  /** Its last turn. A model that was for one turn only is kept while it is this one. */
  readonly turn: string | null;
}

/** Of a thread that nothing is known of. */
export const NOTHING: Beginning = {
  name: null,
  kind: "unknown",
  provider: null,
  models: [],
  tier: null,
  root: null,
  inHome: false,
  branch: null,
  repoRoot: null,
  baseCommit: null,
  parent: null,
  turn: null,
};

/** In the order in which the fold looks for a sign of each: a lane that lacks a part can miss one, and makes none up. */
const KINDS = ["chat", "agent", "terminal"] as const;

const newestModel = ({ models }: Beginning | Lane): number => models.at(-1)?.seq ?? -1;

/**
 * What `lane` tells, and `kept` where that tells nothing. `lane` is the thread in a log that may
 * lack its beginning, and `kept` what was known of it before. The newer of two models stands, and
 * with it the agent that it was named for.
 */
export function beginningOf(
  lane: Lane | null,
  parent: string | null,
  kept: Beginning = NOTHING,
): Beginning {
  const now = lane ?? NOTHING;
  const [newer, older] = newestModel(now) < newestModel(kept) ? [kept, now] : [now, kept];
  const { provider, tier } = newer.provider === null ? older : newer;
  const turn = lane?.turns.at(-1)?.id ?? kept.turn;
  const models = [...older.models, ...newer.models];
  const lasting = models.findLast((use) => use.turn === null);
  // A lane without its spawn may have only the folder that an agent was started in later.
  const { root, inHome } =
    (lane !== null && lane.spawn !== null) || kept.root === null ? now : kept;
  const once = models.findLast((use) => use.turn !== null && use.turn === turn);
  return {
    name: now.name ?? kept.name,
    kind:
      provider === null
        ? (KINDS.find((kind) => kind === now.kind || kind === kept.kind) ?? "unknown")
        : "agent",
    provider,
    models: models.filter((use) => use === lasting || use === once),
    tier,
    root,
    inHome,
    branch: now.branch ?? kept.branch,
    repoRoot: now.repoRoot ?? kept.repoRoot,
    baseCommit: now.baseCommit ?? kept.baseCommit,
    parent: parent ?? kept.parent,
    turn,
  };
}

/** The model that a thread answers with. */
export const modelOf = (beginning: Beginning): string | null =>
  modelAt(beginning, Number.POSITIVE_INFINITY, beginning.turn);
