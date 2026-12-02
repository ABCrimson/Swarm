import { describe, expect, it } from "vitest";
import { plainLead, splitLead } from "#lib/ship-lead";

// Each case: the lead as sent, its code runs, and its plain text. The leads
// are the backend's own (crates/swarm-core/src/git/ship and commands/git.rs),
// plus branch names git accepts (`git check-ref-format --branch`) that hold a
// backtick before a full stop, a comma or a space other than the ASCII one.
const CASES: readonly (readonly [string, string, readonly string[], string])[] = [
  ["no run", "Nothing To Commit.", [], "Nothing To Commit."],
  [
    "a run before a comma and a space",
    "The Branch Resolved To `HEAD`, Which Is Not A Commit ID, So Nothing Was Pushed — Refresh Preflight.",
    ["HEAD"],
    "The Branch Resolved To HEAD, Which Is Not A Commit ID, So Nothing Was Pushed — Refresh Preflight.",
  ],
  [
    "a run before the closing full stop",
    "Git Could Not Authenticate With `origin`.",
    ["origin"],
    "Git Could Not Authenticate With origin.",
  ],
  [
    "two runs",
    "Git Has No `user.name` Or `user.email` For This Worktree.",
    ["user.name", "user.email"],
    "Git Has No user.name Or user.email For This Worktree.",
  ],
  [
    "a run holding spaces",
    "`git push` Ran Longer Than 600 Seconds And Was Stopped — Refresh Preflight To See What Landed, Then Ship Again.",
    ["git push"],
    "git push Ran Longer Than 600 Seconds And Was Stopped — Refresh Preflight To See What Landed, Then Ship Again.",
  ],
  [
    "a branch holding a backtick",
    "Branch `release/v1`rc` Is Protected — Ship Refuses To Push Directly To It.",
    ["release/v1`rc"],
    "Branch release/v1`rc Is Protected — Ship Refuses To Push Directly To It.",
  ],
  [
    "a branch holding a backtick and a full stop",
    "Branch `release/fix`.v2` Is Protected — Ship Refuses To Push Directly To It.",
    ["release/fix`.v2"],
    "Branch release/fix`.v2 Is Protected — Ship Refuses To Push Directly To It.",
  ],
  [
    "a branch holding a backtick and a comma",
    "Branch `feat`,x` Is Protected — Ship Refuses To Push Directly To It.",
    ["feat`,x"],
    "Branch feat`,x Is Protected — Ship Refuses To Push Directly To It.",
  ],
  [
    "a branch ending in a backtick and a comma",
    "Branch `x`,` Is Protected — Ship Refuses To Push Directly To It.",
    ["x`,"],
    "Branch x`, Is Protected — Ship Refuses To Push Directly To It.",
  ],
  [
    "a branch holding a backtick and a no-break space",
    "Branch `a`\u00A0b` Is Protected — Ship Refuses To Push Directly To It.",
    ["a`\u00A0b"],
    "Branch a`\u00A0b Is Protected — Ship Refuses To Push Directly To It.",
  ],
  [
    "a branch holding a backtick and a zero-width no-break space",
    "Branch `a`\uFEFFb` Is Protected — Ship Refuses To Push Directly To It.",
    ["a`\uFEFFb"],
    "Branch a`\uFEFFb Is Protected — Ship Refuses To Push Directly To It.",
  ],
  [
    "a backtick without a partner",
    "Git Could Not Authenticate With `origin.",
    [],
    "Git Could Not Authenticate With `origin.",
  ],
];

describe("splitLead and plainLead", () => {
  it.each(CASES)("cut a lead with %s", (_name, lead, runs, plain) => {
    const parts = splitLead(lead);
    expect(parts.filter((part) => part.code).map((part) => part.text)).toEqual(runs);
    expect(parts.map((part) => part.text).join("")).toBe(plain);
    expect(plainLead(lead)).toBe(plain);
  });

  it("records where each part starts in the lead as sent", () => {
    expect(splitLead("No `origin` Remote.")).toEqual([
      { text: "No ", code: false, at: 0 },
      { text: "origin", code: true, at: 3 },
      { text: " Remote.", code: false, at: 11 },
    ]);
  });
});
