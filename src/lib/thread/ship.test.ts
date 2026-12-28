import { describe, expect, it } from "vitest";
import {
  commitPaths,
  ELSEWHERE_SOURCE,
  elsewhereLines,
  isAllShipped,
  longestStep,
  type OnScreen,
  type ShipRecord,
  shipStand,
  stillTrue,
  whyNot,
} from "#lib/thread/ship";
import { rpcDeadlineMs } from "#lib/transport";
import type { ShipPreflight } from "#store/types";

const A = "a";
const ship = (over: Partial<ShipRecord> = {}): ShipRecord => ({
  id: "s1",
  worker: A,
  seq: 10,
  at: 1000,
  end: null,
  endSeq: null,
  ok: null,
  sha: null,
  step: { name: "push", status: "running", at: 1000 },
  pushedRef: null,
  url: null,
  error: null,
  ...over,
});
const longest = (step: string): number => (step === "push" ? 735_000 : 100_000);
const standAt = (now: number, ...ships: readonly ShipRecord[]) =>
  shipStand(ships, A, now, longest).kind;

describe("shipStand", () => {
  it("waits for a push that nobody has heard of, as long as the push can take", () => {
    expect(standAt(1000 + 734_999, ship())).toBe("awaiting");
    expect(standAt(1000 + 735_000, ship())).toBe("unknown");
  });

  it("calls a ship stopped when its commit is made and no push follows", () => {
    const between = ship({ sha: "c0ffee", step: { name: "commit", status: "ok", at: 1000 } });
    expect(standAt(1000 + 29_999, between)).toBe("awaiting");
    expect(standAt(1000 + 30_000, between)).toBe("stopped");
  });

  it("asks the newest ship of this thread, wherever it was sent from", () => {
    const old = ship({ end: 1100, ok: false });
    const other = ship({ id: "s3", worker: "b", seq: 99 });
    expect(standAt(1200, ship({ id: "s2", seq: 20, end: 1150, ok: true }), old, other)).toBe(
      "shipped",
    );
    expect(standAt(1200, other)).toBe("none");
  });

  it("waits for a push of one window while another window was refused", () => {
    const refused = ship({ id: "s2", seq: 20, at: 1100, end: 1200, ok: false });
    expect(shipStand([ship(), refused], A, 1300, longest)).toMatchObject({
      kind: "awaiting",
      ship: { id: "s1" },
    });
    expect(standAt(1000 + 735_000, ship(), refused)).toBe("failed");
  });

  it("knows that a push arrived when git said so and the receipt never came", () => {
    const pushed = { pushedRef: "origin/x", sha: "c0ffee" };
    for (const step of [
      { name: "push", status: "ok", at: 1000 },
      { name: "compare", status: "running", at: 1000 },
      { name: "compare", status: "error", at: 1000 },
    ] as const) {
      for (const now of [1000, 5_000_000]) {
        expect(standAt(now, ship({ ...pushed, step }))).toBe("shipped");
      }
    }
  });

  it("has nothing to say of a ship that had nothing to commit and went no further", () => {
    const empty = ship({ step: { name: "commit", status: "error", at: 1000 } });
    expect(standAt(1000 + 29_999, empty)).toBe("awaiting");
    expect(standAt(1000 + 30_000, empty)).toBe("none");
  });

  it("gives a step as long as its command may take, and one it does not know the longest", () => {
    expect(longestStep("push")).toBe(rpcDeadlineMs("git_push"));
    expect(longestStep("staging")).toBe(rpcDeadlineMs("git_stage_commit"));
    expect(longestStep("constructor")).toBe(rpcDeadlineMs("git_stage_commit"));
  });

  it("never calls a ship without a word of its end a failure", () => {
    for (const status of ["running", "ok", "error"] as const) {
      const one = ship({ step: { name: "commit", status, at: 1000 } });
      for (const now of [1000, 50_000, 5_000_000]) expect(standAt(now, one)).not.toBe("failed");
    }
  });
});

const preflight = (over: Partial<ShipPreflight> = {}): ShipPreflight => ({
  workerId: "11111111-2222-4333-8444-555555555555",
  branch: "swarm/tides",
  baseBranch: "main",
  remote: "https://github.com/example/tides.git",
  host: "github.com",
  hostSupportsCompare: true,
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [],
  unstaged: ["fit.py"],
  untracked: [],
  skipped: [],
  diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
  canShip: true,
  blockers: [],
  headSha: "h1",
  seal: "s",
  gone: [],
  unpushed: [],
  unpushedMore: false,
  ...over,
});
const read = { seal: "s", failed: false };
const seen: OnScreen = { list: "s", files: [read], error: null };
const commit = { sha: "c", subject: "wip", message: "wip", files: 1, withheld: [] };
const ENV = { path: ".env", reason: "Looks Like A Credential" };
const why = (
  over: Partial<ShipPreflight> = {},
  screen = seen,
  message = "fix",
  files = 1,
  pushes = true,
) => whyNot(preflight(over), "all", message, screen, files, pushes);

describe("whyNot", () => {
  it("lets go what was read under the seal that will be sent", () => {
    expect(why()).toBeNull();
    expect(whyNot(null, "all", "fix", seen, 1, true)).toBe("Reading What Would Be Sent");
  });

  it("holds while the list, or one open file, is older than the seal", () => {
    expect(why({ seal: "t" })).toBe("Reading The Changes Again");
    for (const seal of ["r", null]) {
      const files = [read, { seal, failed: false }];
      expect(why({}, { ...seen, files })).toBe("Reading The Changes Again");
      expect(why({}, { ...seen, list: seal, files: [] })).toBe("Reading The Changes Again");
    }
  });

  it("does not say that it reads what could not be read", () => {
    const failed = { ...seen, error: "No." };
    expect(why({}, failed)).toBe("What Would Be Sent Could Not Be Read. Read It Again.");
    expect(whyNot(null, "all", "fix", failed, 1, true)).toMatch(/^What Would Be Sent/);
    const files = [read, { seal: "r", failed: true }];
    expect(why({}, { ...seen, files })).toMatch(/^A File You Opened Could Not Be Read/);
  });

  it("holds a staged file that the page shows otherwise", () => {
    const both = preflight({ staged: ["a"], unstaged: ["a"] });
    expect(whyNot(both, "staged", "fix", seen, 1, true)).toMatch(/^A Staged File Was Changed/);
    expect(whyNot(both, "all", "fix", seen, 1, true)).toBeNull();
    const out = preflight({ staged: ["a", ".env"], unstaged: [".env"], skipped: [ENV] });
    expect(whyNot(out, "staged", "fix", seen, 1, true)).toBeNull();
  });

  it("holds a push that would carry a credential, or commits that nobody can see", () => {
    const bad = { ...commit, withheld: [ENV] };
    expect(why({ unpushed: [bad] })).toMatch(/^An Earlier Commit Holds A File/);
    expect(why({ unpushedMore: true })).toMatch(/^More Commits Are Waiting/);
    expect(why({ unpushed: [{ ...commit, files: null }] })).toMatch(/^This Clone Does Not Have/);
    const { unpushed: _, ...old } = preflight();
    expect(whyNot(old, "all", "fix", seen, 1, true)).toMatch(/^This Server Does Not Say Which/);
    expect(whyNot(old, "all", "fix", seen, 1, false)).toBeNull();
    // A commit sends nothing, so it may still be made.
    expect(why({ unpushed: [bad] }, seen, "fix", 1, false)).toBeNull();
    const waiting = { ahead: 2, unpushed: [commit, commit] };
    expect(why(waiting, seen, "", 0, false)).toBe("Nothing Changed Since The Last Commit.");
  });

  it("holds what another branch has for what is in it, and never for its number", () => {
    const branches = [{ branch: "origin/develop", commits: 63 }];
    const there = { branches, moreBranches: 0, waiting: 63, withheld: [], allRead: true };
    expect(why({ unpushedElsewhere: there })).toBeNull();
    expect(why({ ahead: 63, unpushedElsewhere: there }, seen, "", 0)).toBeNull();
    // Of what the base branch has nothing waits.
    expect(why({ ahead: 63, unpushedElsewhere: { ...there, waiting: 0 } }, seen, "", 0)).toBe(
      "Nothing Changed Since The Last Commit.",
    );
    const bad = { sha: "0123456789", subject: "wip", branch: "origin/develop", files: [ENV] };
    const held = { ...there, withheld: [bad] };
    expect(why({ unpushedElsewhere: held })).toBe(
      "By What This Clone Says Of origin, origin/develop Has Commit 0123456. It Holds `.env`: Looks Like A Credential. If It May Go Out, Push It By Hand.",
    );
    const nameless = { ...there, withheld: [{ ...bad, branch: null }] };
    expect(why({ unpushedElsewhere: nameless })).toMatch(
      /^By What This Clone Says Of origin, Another Branch Has Commit 0123456\./,
    );
    const cut = { ...there, allRead: false };
    expect(why({ unpushedElsewhere: cut })).toMatch(
      /^By What This Clone Says Of origin, Other Branches Have .* Not All Were Looked Through/,
    );
    expect(why({ unpushedElsewhere: held }, seen, "fix", 1, false)).toBeNull();
  });

  it("holds without a seal, a message or anything to send", () => {
    const { seal: _, ...old } = preflight();
    expect(whyNot(old, "all", "fix", seen, 1, true)).toMatch(/^This Server Cannot Promise/);
    expect(why({}, seen, "  ")).toBe("The Commit Needs A Message.");
    expect(why({}, seen, "", 0)).toBe("Nothing Changed Since The Last Commit.");
    // Commits that wait need no new message.
    expect(why({ ahead: 2, unpushed: [commit, commit] }, seen, "", 0)).toBeNull();
    // Ahead of its base, and `origin` has them all under another name.
    expect(why({ ahead: 2 }, seen, "", 0)).toBe("Nothing Changed Since The Last Commit.");
    expect(why({ blockers: ["No `origin` Remote."] })).toBe("No `origin` Remote.");
  });
});

describe("elsewhereLines", () => {
  it("tells the commits of each branch by its name and their number, and whose word that is", () => {
    expect(ELSEWHERE_SOURCE).toBe("By What This Clone Says Of origin");
    const branches = [
      { branch: "origin/develop", commits: 63 },
      { branch: "origin/x", commits: 1 },
    ];
    const there = { branches, moreBranches: 0, waiting: 63, withheld: [], allRead: true };
    const lines = ["63 Commits That origin/develop Has", "1 Commit That origin/x Has"];
    expect(elsewhereLines(there)).toEqual(lines);
    expect(elsewhereLines({ ...there, moreBranches: 1 })[2]).toBe("1 More Branch Has Some Of Them");
    expect(elsewhereLines({ ...there, moreBranches: 2 })[2]).toBe(
      "2 More Branches Have Some Of Them",
    );
  });
});

describe("commitPaths", () => {
  it("names what the commit holds, and what it takes away of a file that is left out", () => {
    const lists = { staged: [".env", "a"], unstaged: ["b"], untracked: [".env"] };
    const one = preflight({ ...lists, skipped: [ENV], gone: [".env"] });
    expect(commitPaths(one, "all")).toEqual(["a", "b", ".env"]);
    expect(commitPaths(one, "staged")).toEqual(["a", ".env"]);
  });
});

describe("isAllShipped", () => {
  it("is true only while the pushed commit is all there is", () => {
    const done = shipStand(
      [ship({ end: 1, ok: true, sha: "h1", pushedRef: "origin/x" })],
      A,
      2,
      longest,
    );
    expect(isAllShipped(done, preflight({ unstaged: [] }))).toBe(true);
    expect(isAllShipped(done, preflight())).toBe(false);
    expect(isAllShipped(done, preflight({ unstaged: [], headSha: "h2" }))).toBe(false);
    expect(isAllShipped(done, preflight({ unstaged: [], unpushed: [commit] }))).toBe(false);
    expect(isAllShipped(done, preflight({ unstaged: [], gone: [".env"] }))).toBe(false);
    // What is never sent does not wait.
    const left = { unstaged: [], untracked: [".env"], skipped: [ENV] };
    expect(isAllShipped(done, preflight(left))).toBe(true);
    const committed = shipStand([ship({ end: 1, ok: true, sha: "h1" })], A, 2, longest);
    expect(isAllShipped(committed, preflight({ unstaged: [] }))).toBe(false);
    const failed = ship({ end: 1, ok: false, sha: "h1", pushedRef: "origin/x" });
    const noPage = shipStand([failed], A, 2, longest);
    expect(isAllShipped(noPage, preflight({ unstaged: [] }))).toBe(true);
  });
});

describe("stillTrue", () => {
  const LATER = 5_000_000;
  const now = (one: ShipRecord, over: Partial<ShipPreflight>) =>
    stillTrue(shipStand([one], A, LATER, longest), preflight({ unstaged: [], ...over })).kind;
  const waiting = { unpushed: [{ ...commit, sha: "h1" }], ahead: 1 };

  it("calls a commit unpushed only as long as origin does not have it", () => {
    const stopped = ship({ sha: "h1", step: { name: "commit", status: "ok", at: 1000 } });
    expect(now(stopped, waiting)).toBe("stopped");
    expect(now(stopped, { unpushed: [] })).toBe("none");
    expect(now(ship({ sha: "h1" }), waiting)).toBe("unknown");
    expect(now(ship({ sha: "h1" }), { unpushed: [] })).toBe("none");
    // Nobody knows which commit it was.
    expect(now(ship(), { unpushed: [] })).toBe("unknown");
  });

  it("does not say that a commit arrived that only another branch has", () => {
    const stopped = ship({ sha: "h1", step: { name: "commit", status: "ok", at: 1000 } });
    const branches = [{ branch: "origin/x", commits: 1 }];
    const there = { branches, moreBranches: 0, waiting: 1, withheld: [], allRead: true };
    expect(now(stopped, { unpushedElsewhere: there })).toBe("stopped");
    expect(now(stopped, { headSha: "h2", unpushedElsewhere: there })).toBe("none");
  });

  it("does not say that a commit arrived when the list of those that wait was cut before it", () => {
    const stopped = ship({ sha: "h0", step: { name: "commit", status: "ok", at: 1000 } });
    expect(now(stopped, { ...waiting, unpushedMore: true })).toBe("stopped");
    expect(now(ship({ sha: "h0" }), { ...waiting, unpushedMore: true })).toBe("unknown");
  });

  it("keeps an error while there is something to send, and Shipped while there is not", () => {
    const failed = ship({ end: 1100, ok: false, sha: "h1" });
    expect(now(failed, waiting)).toBe("failed");
    expect(now(failed, {})).toBe("none");
    const shipped = ship({ end: 1100, ok: true, sha: "h1", pushedRef: "origin/x" });
    expect(now(shipped, {})).toBe("shipped");
    expect(now(shipped, { unstaged: ["fit.py"] })).toBe("none");
  });
});
