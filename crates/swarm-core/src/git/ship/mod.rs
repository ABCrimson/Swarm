//! Ship chain: preflight, staged commit, and push for a worker's
//! worktree — the Rust half of "commit → push → prefilled compare
//! page".
//!
//! # Ownership split
//!
//! The worktree feature ([`super::worktree`], driven by
//! `worker::lifecycle`) owns worktree **creation**, **branch naming**
//! and **removal**: every field of [`ShipWorktreeInfo`] except
//! `last_shipped_seq` and `last_shipped_commit` is set exactly once, at
//! spawn, by `worker::lifecycle::do_spawn_worker`. Ship owns **commit** and
//! **push**, and its `git_push` handler (`commands::git`) is the only
//! writer of the worker's `last_shipped_seq`/`last_shipped_commit` (through
//! [`WorkerRegistry::set_last_shipped`]). Ship never runs `git worktree
//! add`/`remove`; the worktree feature never runs `git add`/`commit`/
//! `push`.
//!
//! There is no separate worktree registry — the registry IS
//! [`WorkerRegistry`] plus [`crate::worker::handle::WorkerHandle`].
//! [`worktree_info_for_worker`] is the accessor ship reads it through.
//!
//! `created_seq` is deliberately **not** part of that accessor: the
//! single-writer [`crate::orchestration::OrchestrationEngine`] assigns
//! `worktree_created` its `seq` asynchronously, after `emit()` returns,
//! so `do_spawn_worker` cannot know it. When [`stage_and_commit`] needs
//! a starting seq for a worker that has never shipped, its caller (the
//! `git_stage_commit` handler, which can read the event log) resolves
//! it from that worker's `worktree_created` row.
//!
//! # Defense in depth: the primary-checkout guard
//!
//! [`preflight`] reports "primary checkout" (and eight other
//! conditions) as non-fatal `blockers` so the UI can explain *why*
//! shipping is disabled. [`stage_and_commit`] and [`push`] do **not**
//! trust that a caller checked `canShip` first: each runs the
//! primary-checkout guard before touching the working tree, so a stale
//! preflight (or a caller that skips it) can never turn into a commit
//! or push against the repository's primary checkout.
//!
//! # The deny list
//!
//! Secret-shaped and oversized files (see [`SkippedFile`]) never reach
//! a commit SWARM makes, in either [`StagingMode`]: a denied path
//! already in the index is unstaged first, and the index is checked
//! again right before `git commit` runs. A deletion is never denied, so
//! a ship can remove a tracked secret. Honest scope: the list governs
//! what [`stage_and_commit`] commits — commits the agent made on its
//! own are pushed as they are, and [`preflight()`] lists them with what the
//! list finds in them — and a process that stages a file in the worktree
//! between that final check and `git commit` is seen only after it: see
//! below.
//!
//! # What was shown
//!
//! An agent can write a file between a look at the changes and the press of
//! the button. So [`preflight()`] answers a seal (`seal`), the digest of what
//! the commit would hold, and [`stage_and_commit`] refuses once it no longer
//! holds ([`ShipErrorKind::Changed`]); [`push`] does the same with the branch
//! and its tip ([`Expected`]). What still comes in between, by a hook or while
//! `git commit` runs, is told by [`CommitOutcome::as_shown`]. A caller that
//! gives neither ships what is there, as one of an older version does.
//!
//! Every public function here except [`worktree_info_for_worker`] (a
//! pure registry read) blocks on `git`; async callers run them inside
//! `tokio::task::spawn_blocking`.

mod commit;
mod deny;
mod elsewhere;
mod error;
mod preflight;
mod push;
mod seal;
mod status;
#[cfg(test)]
mod tests;
mod undo;

use std::path::{Path, PathBuf};
use std::time::Duration;

pub use self::commit::{CommitOutcome, CommitRequest, StagingMode, stage_and_commit};
pub use self::deny::SkippedFile;
pub(in crate::git) use self::deny::{MAX_STAGED_FILE_BYTES, withheld};
pub use self::elsewhere::{BranchHas, Elsewhere, WithheldElsewhere};
use self::error::app_error_output;
pub use self::error::{ShipError, ShipErrorKind, ShipRemedy};
pub use self::preflight::{ShipPreflight, preflight};
pub use self::push::{
    Expected, PushOutcome, compare_url, compare_url_with_record, push, recorded_push,
};
pub use self::seal::UnpushedCommit;
pub use self::status::DiffStat;
pub(crate) use self::status::stays_on_this_machine;
use super::belongs;
use super::cli::{self, GitOutput, READ_TIMEOUT, args_in};
use super::repo;
use super::{RepoLocks, is_lock_contention_message};
use crate::error::AppError;
use crate::worker::registry::{WorkerId, WorkerRegistry};

/// Ship's read-only view of a worker's worktree — see the module doc's
/// ownership split.
#[derive(Debug, Clone)]
pub struct ShipWorktreeInfo {
    /// The repository toplevel the worktree belongs to, as recorded at
    /// spawn — the canonical [`RepoLocks`] key.
    pub repo_root: PathBuf,
    /// The worktree's toplevel.
    pub worktree_path: PathBuf,
    /// The isolation branch recorded at spawn. Actions resolve the
    /// branch checked out *now* instead (see [`push`]).
    pub branch: String,
    /// The commit the worktree was created from.
    pub base_commit: String,
    /// The event-log seq recorded by the last successful push.
    pub last_shipped_seq: Option<u64>,
    /// The commit sha recorded by that same push — the pushed commit, as
    /// [`PushOutcome::sha`] reported it.
    pub last_shipped_commit: Option<String>,
}

/// Resolves [`ShipWorktreeInfo`] for `id` from `registry`. A pure
/// registry read — no `git` runs, and the registry shard is released
/// before this returns — so it is safe on an async thread.
///
/// # Errors
///
/// * [`ShipErrorKind::WorkerNotFound`] — no worker with `id` exists.
/// * [`ShipErrorKind::NoWorktree`] — the worker exists but was spawned
///   without worktree isolation (no `repoRoot` at spawn, or
///   `isolation: "none"`).
pub fn worktree_info_for_worker(
    registry: &WorkerRegistry,
    id: WorkerId,
) -> Result<ShipWorktreeInfo, ShipError> {
    // Clone the fields out in a block so the shard guard drops here.
    let (worktree_path, repo_root, branch, base_commit, last_shipped_seq, last_shipped_commit) = {
        let handle = registry
            .workers
            .get(&id)
            .ok_or_else(ShipError::worker_not_found)?;
        (
            handle.worktree_path.clone(),
            handle.repo_root.clone(),
            handle.branch.clone(),
            handle.base_commit.clone(),
            handle.last_shipped_seq,
            handle.last_shipped_commit.clone(),
        )
    };
    let (Some(worktree_path), Some(repo_root), Some(branch), Some(base_commit)) =
        (worktree_path, repo_root, branch, base_commit)
    else {
        return Err(ShipError::no_worktree());
    };
    Ok(ShipWorktreeInfo {
        repo_root: repo_root.into(),
        worktree_path: worktree_path.into(),
        branch,
        base_commit,
        last_shipped_seq,
        last_shipped_commit,
    })
}

/// [`worktree_info_for_worker`] for whoever is about to run git there, which every
/// operation of this module begins with.
///
/// # Errors
///
/// Those of [`worktree_info_for_worker`]; and [`ShipErrorKind::Unknown`] for a
/// worktree that does not belong to its repository any more, or whose repository is
/// not at its path ([`belongs`]); or [`ShipErrorKind::Unknown`] /
/// [`ShipErrorKind::Timeout`] when git could not say which one that is.
fn worktree_that_belongs(
    registry: &WorkerRegistry,
    id: WorkerId,
) -> Result<ShipWorktreeInfo, ShipError> {
    let info = worktree_info_for_worker(registry, id)?;
    match belongs::astray(&info.repo_root, &info.worktree_path)? {
        None => Ok(info),
        Some(why) => Err(ShipError::new(ShipErrorKind::Unknown, why.to_string())),
    }
}

// ── git plumbing (argv vectors, `-C`-scoped) ─────────────────────────

/// Argv for a question to the repository: `args` in `worktree`, with every
/// object as it is. Git otherwise shows what `git replace` names in place of an
/// object, while a push sends the object itself and a commit stands on it. And
/// no file system monitor is asked, a program that the repository names and that
/// says which files did not change.
fn reads(worktree: &Path, args: &[&str]) -> Vec<String> {
    args_in(
        worktree,
        &[
            &[
                "-c",
                "core.useReplaceRefs=false",
                "-c",
                "core.fsmonitor=false",
            ],
            args,
        ]
        .concat(),
    )
}

/// Runs `git -C <worktree> args…` as a question ([`reads`]).
fn git(worktree: &Path, args: &[&str], timeout: Duration) -> Result<GitOutput, AppError> {
    cli::run(&reads(worktree, args), timeout)
}

/// stdout of a successful single-value query (a branch name, a URL),
/// or `None` when the query failed or printed nothing.
fn single_value(output: &GitOutput) -> Option<String> {
    output
        .success()
        .then(|| output.stdout_trimmed())
        .filter(|value| !value.is_empty())
}

/// Runs one mutating git call under `repo_root`'s [`RepoLocks`] entry —
/// [`run_mutation`] with the lock taken for it.
fn mutate(
    repo_locks: &RepoLocks,
    repo_root: &Path,
    args: &[String],
    stdin: Option<&[u8]>,
    timeout: Duration,
) -> Result<GitOutput, AppError> {
    repo_locks.run_serialized(repo_root, || run_mutation(args, stdin, timeout))
}

/// Runs one mutating git call; the caller holds the repo's [`RepoLocks`]
/// entry. A failure that is lock contention (another git process holding
/// `index.lock` or a ref lock) becomes `Err`, which `RepoLocks` retries
/// once; any other exit comes back as `Ok` for the caller to classify.
fn run_mutation(
    args: &[String],
    stdin: Option<&[u8]>,
    timeout: Duration,
) -> Result<GitOutput, AppError> {
    let output = match stdin {
        Some(bytes) => cli::run_with_stdin(args, bytes, timeout)?,
        None => cli::run(args, timeout)?,
    };
    if !output.success() && is_lock_contention_message(output.raw_stderr()) {
        return Err(AppError::Git(output.stderr));
    }
    Ok(output)
}

/// `paths` as NUL-terminated `:(top,literal)` pathspecs, the stdin
/// payload for `--pathspec-from-file=- --pathspec-file-nul`. `literal`
/// switches off glob and magic matching — a Next.js route file
/// `app/[slug]/page.tsx` must never also match `app/s/page.tsx` — and
/// `top` anchors each path at the worktree root. Reading paths from
/// stdin also keeps a large change set off the command line.
fn literal_pathspecs<'a>(paths: impl IntoIterator<Item = &'a str>) -> Vec<u8> {
    let mut payload = Vec::new();
    for path in paths {
        payload.extend_from_slice(b":(top,literal)");
        payload.extend_from_slice(path.as_bytes());
        payload.push(0);
    }
    payload
}

// ── Guards and branch resolution ─────────────────────────────────────

/// [`preflight()`]'s blockers for a path that is not a worktree's toplevel
/// and for the primary checkout. The guard's refusals lead with their
/// own sentences.
const NOT_A_WORKTREE: &str = "Refusing To Ship — This Path Is Not A Valid, Isolated Worktree.";
const PRIMARY_CHECKOUT: &str =
    "Refusing To Ship From The Primary Checkout — This Is Not A Worker's Isolated Worktree.";

/// The hard, pre-mutation guard [`stage_and_commit`] and [`push`] run
/// before touching the working tree — see the module doc. One `git
/// rev-parse` resolves both checks; any uncertainty (the query itself
/// failing) blocks shipping rather than proceeding.
fn guard_not_primary_checkout(worktree: &Path) -> Result<(), ShipError> {
    let refuse = |message: &str| ShipError::new(ShipErrorKind::PrimaryCheckout, message);
    let location = match repo::locate(worktree) {
        Ok(location) => location,
        // A timeout says nothing about the path itself, so it surfaces as
        // `Timeout`; any other failure leaves the path unverifiable, and
        // git's own (redacted) reason is the output, so a missing `git` or
        // a dubious-ownership refusal does not read as a bare path problem.
        Err(err @ AppError::GitTimeout { .. }) => return Err(err.into()),
        Err(err) => {
            return Err(refuse(
                "Ship Could Not Confirm This Path Is An Isolated Worktree, So It Changed Nothing — Refresh Preflight Once The Worktree Is Back.",
            )
            .with_output(app_error_output(&err)));
        }
    };
    if !location.is_toplevel(worktree) {
        return Err(refuse(
            "This Path Is Not The Top Of An Isolated Worktree, So Ship Changed Nothing — Refresh Preflight Once The Worktree Is Back.",
        ));
    }
    if location.is_primary_checkout() {
        return Err(refuse(
            "This Is The Repository's Primary Checkout, And Ship Only Commits From A Worker's Isolated Worktree.",
        ));
    }
    Ok(())
}

/// The branch checked out in `worktree` right now, or `None` on a
/// detached `HEAD` (exit 1 under `-q`). Reads the full ref and strips
/// `refs/heads/`, because `--short` prints the shortest unambiguous name:
/// a tag that shares the branch's name turns `swarm/a` into
/// `heads/swarm/a`. Any other failed exit (128 for a
/// missing directory, a non-repository or a broken config) is an error,
/// never "detached".
fn current_branch(worktree: &Path) -> Result<Option<String>, AppError> {
    let output = git(worktree, &["symbolic-ref", "-q", "HEAD"], READ_TIMEOUT)?;
    if output.status.code() == Some(1) {
        return Ok(None);
    }
    if !output.success() {
        return Err(AppError::Git(format!(
            "`git symbolic-ref HEAD` failed: {}",
            output.stderr.trim()
        )));
    }
    Ok(single_value(&output).and_then(|full| full.strip_prefix("refs/heads/").map(str::to_owned)))
}

/// Resolves the branch **currently** checked out in `worktree`,
/// hard-failing on a detached `HEAD` — never falling back to the
/// possibly-stale `WorkerHandle.branch`. Every action that acts on the
/// branch ([`stage_and_commit`], [`push`], [`compare_url`]) resolves it
/// here, once, so what it operates on or reports can never drift from
/// what the worktree has checked out.
/// [`preflight`] reads the same fact from its status snapshot and
/// reports a detached `HEAD` as a blocker instead.
fn resolve_live_branch(worktree: &Path) -> Result<String, ShipError> {
    current_branch(worktree)?.ok_or_else(|| {
        ShipError::new(
            ShipErrorKind::InvalidBranch,
            "The Worktree Has A Detached HEAD, So A Commit Would Land On No Branch — Check Out A Branch, Then Refresh Preflight.",
        )
    })
}

/// Branches ship refuses to push onto directly: exact `main`/`master`/
/// `develop`, and anything under `release/`.
fn is_protected_branch(branch: &str) -> bool {
    matches!(branch, "main" | "master" | "develop") || branch.starts_with("release/")
}

/// Every URL `git push <remote_name>` sends to, raw (credentials
/// included — the caller redacts): `git remote get-url --push --all`,
/// which applies `remote.<name>.pushurl` and `url.<base>.pushInsteadOf`
/// as the push itself does. The fetch URL (`get-url` without `--push`)
/// can name a different host than the one the push reaches. Empty only
/// for "no such remote" (exit 2) or empty output; a timeout or any other
/// failure is an error.
fn push_urls(worktree: &Path, remote_name: &str) -> Result<Vec<String>, AppError> {
    let output = git(
        worktree,
        &["remote", "get-url", "--push", "--all", remote_name],
        READ_TIMEOUT,
    )?;
    if output.status.code() == Some(2) {
        return Ok(Vec::new());
    }
    if !output.success() {
        return Err(AppError::Git(format!(
            "`git remote get-url --push --all {remote_name}` failed: {}",
            output.stderr.trim()
        )));
    }
    Ok(output
        .stdout_trimmed()
        .lines()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .map(str::to_owned)
        .collect())
}

/// [`preflight()`]'s blocker for an `origin` that pushes to more than one
/// URL: no single host can show where the push goes. A push or compare
/// refusal for the same state leads with its own sentence.
fn many_push_urls(count: usize) -> String {
    format!("Remote `origin` Has {count} Push URLs — Git Pushes To All Of Them.")
}

/// What a preview shows for `urls` ([`push_urls`] of `origin`): every
/// URL redacted, comma-separated, or `None` when there is none. This is
/// `ShipPreflight.remote`, and the value [`push`] holds a caller's
/// `expected_remote` to.
fn preview_remote(urls: &[String]) -> Option<String> {
    (!urls.is_empty()).then(|| {
        urls.iter()
            .map(|url| crate::redact::redact(url))
            .collect::<Vec<_>>()
            .join(", ")
    })
}

/// The branch a worker's isolation branch is compared against. Only the
/// base *commit* is recorded at spawn, so this is a live lookup, and
/// **never** the primary checkout's current `HEAD` (a human can check
/// out anything there at any time). Resolution order, each step run
/// only when the one before found nothing:
///
/// 1. `git symbolic-ref refs/remotes/origin/HEAD` minus its
///    `refs/remotes/origin/` prefix (the full ref, because `--short`
///    prints `remotes/origin/<name>` when a local branch or tag is named
///    `origin/<name>`) — the remote's own default branch (set by `git
///    clone`, or `git remote set-head origin -a`).
/// 2. The repository's `init.defaultBranch`.
/// 3. The literal `"main"`.
fn resolve_base_branch(repo_root: &Path) -> String {
    choose_base_branch(
        || origin_head_branch(repo_root),
        || configured_default_branch(repo_root),
    )
}

/// The resolution order of [`resolve_base_branch`], separated from the
/// git queries so it is testable without depending on the host's global
/// `init.defaultBranch`.
fn choose_base_branch(
    origin_head: impl FnOnce() -> Option<String>,
    configured_default: impl FnOnce() -> Option<String>,
) -> String {
    origin_head()
        .or_else(configured_default)
        .unwrap_or_else(|| "main".to_owned())
}

fn origin_head_branch(repo_root: &Path) -> Option<String> {
    let output = git(
        repo_root,
        &["symbolic-ref", "-q", "refs/remotes/origin/HEAD"],
        READ_TIMEOUT,
    )
    .ok()?;
    single_value(&output)
        .and_then(|head| head.strip_prefix("refs/remotes/origin/").map(str::to_owned))
}

fn configured_default_branch(repo_root: &Path) -> Option<String> {
    let output = git(
        repo_root,
        &["config", "--get", "init.defaultBranch"],
        READ_TIMEOUT,
    )
    .ok()?;
    single_value(&output)
}
