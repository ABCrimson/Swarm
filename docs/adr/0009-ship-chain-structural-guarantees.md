# ADR-0009: The ship chain's guarantees are structural, not conventional

- **Status:** Accepted
- **Date:** 2026-08-14 (hardened 2026-09-23)

## Context

A worker's finished work should become a real commit, a real upstream push and a prefilled GitHub
compare page, with no AI involved in the mechanics. The same code can also destroy things: push over
someone's branch, commit a secret, bypass the user's hooks, mutate the repo's primary checkout.
Promising not to is not enough, because a future caller, a stale preview or a refactor can break a
promise; the code should be unable to.

## Decision

The chain lives in `swarm_core::git::ship` (tauri-free); `commands/git.rs` is plumbing. The guarantees
hold because the code cannot express the unsafe thing:

- **Never `--force`, never `--no-verify`.** `push_args` is a fixed `push --end-of-options origin
  <sha>:refs/heads/<branch>` vector with no place for a force flag. The source is the commit id, so the
  push carries the commit that was read and an id never starts with `+`; git records an upstream only
  for a branch source, so `git branch --set-upstream-to=refs/remotes/origin/<branch>` follows the push.
  `commit_args` has no path that appends `-n` or `--no-verify`, so the user's hooks always run.
  Argv-shape unit tests pin both.
- **Never `-A`.** Staging is an explicit path list, sent on stdin as `:(top,literal)` pathspecs with
  `--pathspec-from-file` and NUL separation, so `app/[slug]/page.tsx` never globs and a large change
  set never hits an argv limit.
- **The primary-checkout guard fires twice.** Preflight reports it as one of its non-fatal
  `blockers`. `stage_and_commit` and `push` do not trust that anyone read `canShip`: each runs
  `guard_not_primary_checkout` before touching anything, so a stale preflight or a caller that skips
  preflight can never mutate the repo's primary checkout.
- **A deny list is enforced, not narrated.** A credential-shaped name (a case-insensitive heuristic over
  key, keystore and credential-file names, listed in the API reference under `SkippedFile`, or
  `secret` anywhere in the path), a file over 5 MiB, an untracked nested git repository (`git add`
  would commit it as a gitlink with no `.gitmodules`), or an
  untracked `.claude/settings.json` never reaches a commit SWARM makes. The size limit is measured on
  the bytes the commit would contain: the index blob in `staged` mode, the working-tree file `all`
  mode is about to stage, and the index blob again in the final pre-commit check in both modes. In
  `staged` mode a denied path already in the index is unstaged with `git restore --staged`, and if that
  fails nothing is committed. The index is checked again just before `git commit`. A deletion is never denied:
  it adds no bytes, and refusing it would keep a tracked secret in the tree.
- **Push resolves its own facts.** `git_push` takes no commit sha: it uses the branch checked out now
  (never the stored branch a rename would make stale), refuses a detached `HEAD`, resolves the sha
  from that branch's tip and pushes that exact commit, so a commit that lands on the branch meanwhile
  is not pushed and the receipt's `sha` is what the remote received. It therefore also works with no
  preceding commit, for work that is committed but unpushed. Every successful push is recorded in
  the worker registry (`PushRecord`: sha, remote, remote ref, `origin/<branch>`) by the push itself,
  independent of the event log; the compare page and its receipt read that record, never the caller or
  a live branch. The record is per worker, so interleaved ship attempts share the latest push.
- **A push rejection never becomes a force-push.** The remedy for non-fast-forward is a
  `git pull --rebase` the user runs in the worktree before shipping again.
- **Receipts.** Mutating commands emit `ship_progress` steps and end an attempt with exactly one
  `ship_settled`, on failure or on the call the client marked `finalStep`. `nothingToCommit` settles
  nothing, because the client recovers by pushing commits that already exist.
- **Commit metadata.** `Swarm-Seq-Range: <from>..<to>` and a configured `Co-Authored-By` are added
  with `git commit --trailer`, message on stdin. The seq trailer is omitted for an unknown (`0..0`) or
  degenerate range; a co-author containing a newline is dropped, not sanitised.
- **Ownership split.** Worktree creation, naming and removal belong to the worktree feature. Ship owns
  commit and push and is the only writer of `last_shipped_seq` and `last_shipped_commit`, set only
  after a successful push. The two meet at one accessor, `worktree_info_for_worker`.

## Consequences

- `last_shipped_*` is in memory only; after a restart the seq range falls back to the worker's
  `worktree_created` row.
- The deny list governs what SWARM commits. Commits the agent made itself are pushed as they are, and
  a process that stages a file between the final check and `git commit` is not seen.
- The frontend waits 30 s for the receipt (`SHIP_SETTLED_TIMEOUT_MS`), counted from when the final call
  resolves, so the wait never competes with the backend's 600 s commit and push budgets. When it expires
  the flow shows Awaiting Confirmation and reconciles from the persisted ship events, bounded by
  `rpcDeadlineMs`.

See [Ship Chain](../architecture.md#ship-chain).

## Limitation (2026-10-13)

The 5 MiB size guard is not absolute. The final check measures the index before `git commit` runs, and
a pre-commit hook runs inside `git commit`, so a hook can `git add` a file the guard never measured.
The guard holds for what SWARM stages, before hooks run. The statement above that a process staging a
file between the final check and `git commit` is not seen includes such hooks.
