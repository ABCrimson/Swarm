# ADR-0009: The ship chain's guarantees are structural, not conventional

- **Status:** Accepted
- **Date:** 2026-08-14 (hardened 2026-09-23, 2026-12-27 and 2026-12-28)

## Context

A worker's finished work should become a real commit, a real upstream push and a prefilled GitHub
compare page, with no AI involved in the mechanics. The same code can also destroy things: push over
someone's branch, commit a secret, bypass the user's hooks, mutate the repo's primary checkout.
Promising not to is not enough, because a future caller, a stale preview or a refactor can break a
promise; the code should be unable to.

## Decision

The chain lives in `swarm_core::git::ship` (tauri-free); `commands/git.rs` is plumbing. The guarantees
hold because the code cannot express the unsafe thing:

- **Never `--force`, never `--no-verify`.** `push_args` is a fixed `push
  --no-follow-tags --no-recurse-submodules --end-of-options origin <sha>:refs/heads/<branch>` vector with
  no place for a force flag. The first two overrule a configuration (`push.followTags`,
  `push.recurseSubmodules`) that would send tags or the commits of submodules, which no preview has named. The source is the commit id, so the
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
- **No git runs in a worktree that left its repository.** The agent can write the worktree's `.git`, and git
  obeys the hooks, filters and configuration of the repository it names. Preflight, commit, push and the compare
  page reach the worktree only through `worktree_that_belongs`, which reads the files that tie it to the
  repository it was made from (`git/belongs.rs`) and refuses when they do not. The folder of a submodule is the
  agent's too, so no comparison looks at the files in it (`NOT_INTO_SUBMODULES`): a commit takes only the commit
  that is checked out there.
- **A deny list is enforced, not narrated.** A credential-shaped name (a case-insensitive heuristic over
  key, keystore and credential-file names, listed in the API reference under `SkippedFile`, or
  `secret` anywhere in the path, but not as the beginning of an ordinary word such as `secretary`), a file over 5 MiB, an untracked nested git repository (`git add`
  would commit it as a gitlink with no `.gitmodules`), an
  untracked `.claude/settings.json`, or on Windows a name that opens another file because it is its short
  name (`ENV~1` for `.env`) never reaches a commit Swarm makes. The size limit is measured on
  the bytes the commit would contain: the index blob in `staged` mode, the working-tree file `all`
  mode is about to stage, and the index blob again in the final pre-commit check in both modes. In
  `staged` mode a denied path already in the index is unstaged with `git restore --staged`, and if that
  fails nothing is committed. The index is checked again just before `git commit`. A deletion is not denied by its name:
  it adds no bytes, and refusing it would keep a tracked secret in the tree.
- **Nothing is sent that was not shown.** An agent can write one more file, or commit once more, between a
  person's look at the changes and the press of the button. Preflight answers a seal, the digest of what the
  commit would hold; `git_stage_commit` with `expectedSeal` refuses with `changed` when it no longer holds,
  before it stages anything and again when everything is staged, and says of the finished commit whether it is
  what was shown (`asShown`), because a hook runs last. A page shows files and a commit takes the index, so
  what would be committed is compared with the files themselves: `git status` calls a file unchanged by a mark,
  or by its size and time. Of a file that a sparse checkout leaves out, or that is marked "skip worktree" and not on
  the disk, both take the entry of the index; any other file that is not there is a deletion. A refusal
  names a way on that loses no text, and leaves the index as it was; only the objects that nothing names stay
  until `git gc`. The seal is an optional comparison and never an input, so an older client
  works as it did.
- **Push resolves its own facts.** `git_push` takes no sha to send. `expectedBranch` and `expectedSha` are
  compared with the branch checked out now and its tip, and only refuse. It uses the branch checked out now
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
  after a successful push. The two meet at one accessor, `worktree_info_for_worker`, which `worktree_that_belongs` asks.

## Consequences

- `last_shipped_*` is in memory only; after a restart the seq range falls back to the worker's
  `worktree_created` row.
- The deny list governs what Swarm commits. Commits the agent made itself are pushed as they are. They are
  listed in the preflight (`unpushed`) with what the deny list finds in each, also in one whose file a later
  commit took away, so that the page need not offer a push that sends a credential; the command itself does not refuse it.
  What `origin` has is what this repository last heard, because nobody is asked. A commit that another branch has
  by that word is not listed by name: a merge of `origin/develop` would bury the thread's own work under what
  others did. It is told by its branch and their number, which holds nothing. But whoever works in the clone can
  write a ref, so what those commits hold is looked through too, for up to 10,000 commits and one minute, and a
  page holds the push for a file that looks like a credential, and when not all were looked through. When a push
  goes to another repository than a fetch, the refs of `origin` count for nothing. A wrong ref for the branch
  itself or for the base branch is believed.
- A process that stages a file between the final check and `git commit` is not stopped. With a seal it is told
  afterwards: `asShown` is `false`, so that a page shows the commit before it pushes it.
- The preflight asks the repository itself, before anybody presses a button. So git starts the programs there that
  the repository names for reading a file: the clean filter of one that may have changed, but none in a submodule. A
  file system monitor (`core.fsmonitor`) is not asked, because it could call a file unchanged, and nothing is fetched. After the button git starts what
  it starts by hand: hooks, filters, a monitor, a program that signs, and on a push one that knows a password.
- The seal covers the attributes of the files, so one that gets a filter or another encoding between the look
  and the button is refused. It does not cover what a filter does that a file already had, of which a page
  shows nothing, nor the line ends that `core.autocrlf` and `core.eol` ask for.
- The frontend waits 30 s for the receipt (`SHIP_SETTLED_TIMEOUT_MS`), counted from when the final call
  resolves, so the wait never competes with the backend's 600 s commit and push budgets. When it expires
  the flow shows Awaiting Confirmation and reconciles from the persisted ship events, bounded by
  `rpcDeadlineMs`.

See [Ship Chain](../architecture.md#ship-chain).

## Limitation (2026-10-13)

The 5 MiB size guard is not absolute. The final check measures the index before `git commit` runs, and
a pre-commit hook runs inside `git commit`, so a hook can `git add` a file the guard never measured.
The guard holds for what Swarm stages, before hooks run. The statement above about a process that stages a
file between the final check and `git commit` includes such hooks.
