// A patch of the real Codex (0.181.0-alpha.18 on Linux, 2026-12-26) as the
// adapter records it, with shorter paths: under `on-request` with
// `workspace-write` it wrote its first file in the sandbox, failed at the
// second, and asked to try again without one.

export const PATCH = {
  changes: [
    { path: "/w/a.txt", kind: { type: "add" }, diff: "AAA\n" },
    {
      path: "/w/d/old.txt",
      kind: { type: "update", move_path: null, movePathUri: null },
      diff: "@@ -1 +1 @@\n-old\n+new\n",
    },
  ],
};

/** What its question holds, in the turn `turnId` of the thread `threadId`. */
export const retryOf = (threadId: string, turnId: string) => ({
  ...PATCH,
  grantRoot: null,
  itemId: "call_0",
  reason: "command failed; retry without sandbox?",
  startedAtMs: 1_798_328_844_251,
  threadId,
  turnId,
});

/** What came back once that was denied: the first file is on the disk. */
export const DECLINED = {
  ...PATCH,
  completedAtMs: 1_798_328_845_189,
  id: "call_0",
  startedAtMs: 1_798_328_843_432,
  status: "declined",
  type: "fileChange",
};
