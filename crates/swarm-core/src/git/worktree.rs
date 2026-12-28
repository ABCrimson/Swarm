//! `git worktree` add/lock/unlock/remove/prune, plus the safe delete of
//! a worker's isolation branch. `worker::lifecycle` drives add, lock,
//! unlock, remove and the branch delete, one call per
//! `RepoLocks::run_serialized`; `runtime` runs `prune` once at startup.
//!
//! # The no-`--force` guarantee
//!
//! `remove_args` is the only place a `git worktree remove` argv is
//! built, and it never appends `--force`/`-f`. That is load-bearing:
//! without `--force`, git itself refuses to remove a worktree with
//! uncommitted changes or untracked files, which is exactly the
//! "preserve on dirty" guarantee — SWARM never deletes work, it only
//! ever asks git, and git says no when it would lose something. The
//! test `test_remove_args_never_contains_force` pins this at the argv
//! level (not just "no caller passes --force today").

use std::path::Path;
use std::time::Duration;

use super::cli::{self, CREATE_TIMEOUT, READ_TIMEOUT, REMOVE_TIMEOUT, args_in};
use super::repo;
use crate::error::AppError;

// ── Argv builders ───────────────────────────────────────────────────
//
// Every builder starts from `cli::args_in` (see `cli::base_args`).

fn add_args(repo_root: &Path, worktree_path: &Path, branch: &str, base_sha: &str) -> Vec<String> {
    let path = worktree_path.display().to_string();
    args_in(
        repo_root,
        &["worktree", "add", "-b", branch, &path, base_sha],
    )
}

fn lock_args(repo_root: &Path, worktree_path: &Path, reason: &str) -> Vec<String> {
    let path = worktree_path.display().to_string();
    args_in(repo_root, &["worktree", "lock", "--reason", reason, &path])
}

fn unlock_args(repo_root: &Path, worktree_path: &Path) -> Vec<String> {
    let path = worktree_path.display().to_string();
    args_in(repo_root, &["worktree", "unlock", &path])
}

/// Argv for `git worktree remove <path>` — deliberately incapable of
/// ever carrying `--force`/`-f`. See the module doc.
fn remove_args(repo_root: &Path, worktree_path: &Path) -> Vec<String> {
    let path = worktree_path.display().to_string();
    args_in(repo_root, &["worktree", "remove", &path])
}

fn prune_args(repo_root: &Path) -> Vec<String> {
    args_in(repo_root, &["worktree", "prune", "--verbose"])
}

/// Argv for `git branch -d <branch>` — deliberately incapable of ever
/// carrying `-D`/`--delete --force`. `-d` (lowercase) is git's own
/// safe delete: it refuses if `branch` isn't fully merged. Both of
/// SWARM's callers (`worker::lifecycle::delete_isolation_branch_if_unchanged`,
/// on kill and on spawn rollback, and the rollback in [`add`])
/// additionally check the branch tip against the
/// base commit before even attempting this, so the two checks are
/// redundant defense in depth, not a substitute for one another.
fn branch_delete_args(repo_root: &Path, branch: &str) -> Vec<String> {
    args_in(repo_root, &["branch", "-d", branch])
}

// ── Operations ──────────────────────────────────────────────────────

/// Creates `worktree_path` as a new worktree of the repo rooted at
/// `repo_root`, on a fresh branch `branch` starting at `base_sha`.
/// Creates `worktree_path`'s parent directory first (git creates the
/// leaf directory itself, but not arbitrarily deep missing parents).
///
/// `git worktree add -b` creates `branch` before it validates the
/// target directory, so a refused add (an occupied, non-empty target)
/// can leave the branch behind. When git refuses the add (a non-zero
/// exit), a `branch` that did not exist before the call and still points
/// at `base_sha` is deleted with `git branch -d` (never `-D`); a branch
/// that already existed, or one that moved, is left alone.
///
/// A checkout that exceeds [`CREATE_TIMEOUT`] is killed mid-way, which
/// can leave the branch, a half-written directory and a worktree entry
/// that git locked `initializing` for the checkout and never unlocked
/// (`git worktree prune`, the startup sweep included, keeps a locked
/// entry). The timeout is rolled back the same way, plus the entry and
/// the directory the add created (see `clean_up_failed_add`).
///
/// git runs the repository's `post-checkout` hook after the full
/// checkout and returns the hook's exit code, so a failing hook leaves a
/// complete, registered worktree behind a refused add. It is rolled back
/// like the timeout.
///
/// # Errors
///
/// * [`AppError::Git`] — the parent directory could not be created, or
///   `git worktree add` failed (bad `base_sha`, branch already exists…).
///   The message is git's refusal; each rollback step that failed is
///   appended to it.
/// * [`AppError::GitTimeout`] — the checkout exceeded
///   [`CREATE_TIMEOUT`] and was rolled back; each rollback step that
///   failed is logged with `tracing::warn!` (see `timed_out_add`).
pub fn add(
    repo_root: &Path,
    worktree_path: &Path,
    branch: &str,
    base_sha: &str,
) -> Result<(), AppError> {
    add_within(repo_root, worktree_path, branch, base_sha, CREATE_TIMEOUT)
}

/// [`add`] with the checkout budget as a parameter, so a test can reach
/// the timeout path without a two-minute checkout.
fn add_within(
    repo_root: &Path,
    worktree_path: &Path,
    branch: &str,
    base_sha: &str,
    budget: Duration,
) -> Result<(), AppError> {
    if let Some(parent) = worktree_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            AppError::Git(format!(
                "failed to create worktree parent dir {}: {e}",
                parent.display()
            ))
        })?;
    }
    let branch_ref = format!("refs/heads/{branch}");
    let preexisting = Preexisting {
        branch: repo::rev_parse(repo_root, &branch_ref).is_ok(),
        path: worktree_path.exists(),
    };
    let output = match cli::run(
        &add_args(repo_root, worktree_path, branch, base_sha),
        budget,
    ) {
        Ok(output) => output,
        Err(AppError::GitTimeout { command, timeout }) => {
            let failures =
                clean_up_failed_add(repo_root, worktree_path, branch, base_sha, preexisting);
            return Err(timed_out_add(
                command,
                timeout,
                branch,
                worktree_path,
                &failures,
            ));
        }
        Err(e) => return Err(e),
    };
    if output.success() {
        return Ok(());
    }
    let mut message = format!(
        "git worktree add failed for branch `{branch}` at {}: {}",
        worktree_path.display(),
        output.stderr.trim()
    );
    // A directory that is there now and was not before is one this add
    // checked out. Without it the add made at most the branch, and the
    // full cleanup could unlock and prune an entry the add did not make
    // (git refuses the path of a locked worktree whose directory is gone).
    let failures = if !preexisting.path && worktree_path.exists() {
        clean_up_failed_add(repo_root, worktree_path, branch, base_sha, preexisting)
    } else {
        roll_back_branch(repo_root, branch, base_sha, preexisting)
            .err()
            .map(|e| e.to_string())
            .into_iter()
            .collect()
    };
    for failure in failures {
        message = format!("{message}; rollback of branch `{branch}` failed: {failure}");
    }
    Err(AppError::Git(message))
}

/// The error a timed-out [`add`] returns once [`clean_up_failed_add`]
/// has run: the timeout itself, whatever the cleanup reported. Each
/// cleanup step that failed is logged rather than folded into an
/// [`AppError::Git`], because `RepoLocks::run_serialized` reruns an op
/// whose `Git` message reads as lock contention: a `git branch -d` that
/// met a held ref lock ("cannot lock ref") would rerun the whole add, and
/// the rerun's "branch already exists" would replace the timeout.
fn timed_out_add(
    command: String,
    timeout: Duration,
    branch: &str,
    worktree_path: &Path,
    failures: &[String],
) -> AppError {
    for failure in failures {
        tracing::warn!(
            branch,
            path = %worktree_path.display(),
            %failure,
            "cleanup after a timed-out worktree add failed"
        );
    }
    AppError::GitTimeout { command, timeout }
}

/// What existed before an [`add`] ran, so its cleanup never removes
/// anything the add did not create.
#[derive(Debug, Clone, Copy)]
struct Preexisting {
    /// The branch `refs/heads/<branch>` already existed.
    branch: bool,
    /// The worktree directory already existed.
    path: bool,
}

/// Deletes the branch a failed [`add`] created, with `git branch -d`
/// (never `-D`): only when the add created it and it still points at
/// `base_sha`.
fn roll_back_branch(
    repo_root: &Path,
    branch: &str,
    base_sha: &str,
    preexisting: Preexisting,
) -> Result<(), AppError> {
    let branch_ref = format!("refs/heads/{branch}");
    if !preexisting.branch
        && repo::rev_parse(repo_root, &branch_ref).is_ok_and(|tip| tip == base_sha)
    {
        delete_branch(repo_root, branch)?;
    }
    Ok(())
}

/// Undoes what a timed-out `git worktree add`, or one whose
/// `post-checkout` hook failed, may have left: the worktree entry, its
/// directory and its branch. Returns one message per step that failed,
/// empty when the repository is clean again.
///
/// git locks an entry `initializing` for the whole checkout and a killed
/// add never unlocks it; `git worktree prune` keeps a locked entry, and
/// `git branch -d` refuses a branch a registered worktree uses. So the
/// steps run in this order:
///
/// 1. `git worktree unlock`, which finds the entry by path even when the
///    directory is gone. "Is not a working tree" (git's own signal
///    handler already removed the entry, as on Unix) and "is not locked"
///    (the checkout finished, so only its hook failed) mean there is
///    nothing to unlock.
/// 2. The directory, when the add created it.
/// 3. `git worktree prune`, which drops the entry now that it is
///    unlocked and its directory is gone.
/// 4. The branch (see [`roll_back_branch`]).
fn clean_up_failed_add(
    repo_root: &Path,
    worktree_path: &Path,
    branch: &str,
    base_sha: &str,
    preexisting: Preexisting,
) -> Vec<String> {
    let mut failures = Vec::new();
    match cli::run(&unlock_args(repo_root, worktree_path), READ_TIMEOUT) {
        Ok(output) if output.success() || is_nothing_to_unlock(output.raw_stderr()) => {}
        Ok(output) => failures.push(format!(
            "git worktree unlock failed: {}",
            output.stderr.trim()
        )),
        Err(e) => failures.push(format!("git worktree unlock failed: {e}")),
    }
    if !preexisting.path
        && let Err(e) = std::fs::remove_dir_all(worktree_path)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        failures.push(format!("removing {} failed: {e}", worktree_path.display()));
    }
    if let Err(e) = prune(repo_root) {
        failures.push(e.to_string());
    }
    if let Err(e) = roll_back_branch(repo_root, branch, base_sha, preexisting) {
        failures.push(e.to_string());
    }
    failures
}

/// Whether a failed `git worktree unlock` says there was nothing to
/// unlock: no entry at that path, or an entry that is not locked.
fn is_nothing_to_unlock(stderr: &str) -> bool {
    stderr.contains("is not a working tree") || stderr.contains("is not locked")
}

/// Locks `worktree_path` so `git worktree prune` (and a casual `git
/// worktree remove`) leaves it alone. `reason` should identify the
/// owning worker (e.g. `"swarm worker <uuid>"`), so anyone running `git
/// worktree list` can attribute the lock.
///
/// # Errors
///
/// * [`AppError::Git`] — `git worktree lock` failed.
/// * [`AppError::GitTimeout`] — it exceeded [`READ_TIMEOUT`].
pub fn lock(repo_root: &Path, worktree_path: &Path, reason: &str) -> Result<(), AppError> {
    let output = cli::run(&lock_args(repo_root, worktree_path, reason), READ_TIMEOUT)?;
    if !output.success() {
        return Err(AppError::Git(format!(
            "git worktree lock failed for {}: {}",
            worktree_path.display(),
            output.stderr.trim()
        )));
    }
    Ok(())
}

/// Unlocks a previously-[`lock`]ed worktree so it becomes eligible for
/// [`remove`].
///
/// # Errors
///
/// * [`AppError::Git`] — `git worktree unlock` failed (including "not
///   locked", which git itself treats as an error).
/// * [`AppError::GitTimeout`] — it exceeded [`READ_TIMEOUT`].
pub fn unlock(repo_root: &Path, worktree_path: &Path) -> Result<(), AppError> {
    let output = cli::run(&unlock_args(repo_root, worktree_path), READ_TIMEOUT)?;
    if !output.success() {
        return Err(AppError::Git(format!(
            "git worktree unlock failed for {}: {}",
            worktree_path.display(),
            output.stderr.trim()
        )));
    }
    Ok(())
}

/// Outcome of a [`remove`] call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoveOutcome {
    /// `git worktree remove` succeeded — the directory is gone.
    Removed,
    /// git refused specifically because the worktree has uncommitted
    /// changes or untracked files. This IS the preserve-on-dirty
    /// guarantee: SWARM never overrides this refusal with `--force`
    /// (see the module doc). Any *other* refusal (still locked,
    /// permission error, missing path) is an [`AppError::Git`] from
    /// [`remove`], not this variant.
    Preserved {
        /// git's own refusal, redacted and trimmed.
        reason: String,
    },
}

/// Removes `worktree_path` from the repo rooted at `repo_root` —
/// **never** with `--force` (see the module doc).
///
/// Classification is deliberately narrow: only git's specific refusal
/// for a dirty/untracked working tree (`"contains modified or
/// untracked files"`) becomes [`RemoveOutcome::Preserved`] — the one
/// case that is a *safe, expected* outcome of the no-`--force`
/// guarantee, not a failure. Every other non-zero exit (a still-locked
/// worktree, a permission error mid-delete, an already-missing path,
/// or any unrecognized stderr) is an [`AppError::Git`] — it must never
/// be laundered into "preserved", which would tell a caller "your work
/// is safe on disk" when the truth might be "half-deleted" or "still
/// locked and untouched". Callers map this `Err` to `disposition:
/// "failed"` and surface the message as `reason`.
///
/// The budget, [`REMOVE_TIMEOUT`], is sized for a recursive delete of
/// ignored build output (`node_modules`, `target`) so a slow delete is
/// never cut off halfway.
///
/// # Errors
///
/// * [`AppError::Git`] — anything other than success or the dirty-tree
///   refusal: `"cannot remove a locked working tree"` (unlock did not
///   actually take), a permission error (a process that outlived the
///   worker still has the directory open — see
///   `worker::lifecycle::do_kill_worker`), a path that isn't a valid
///   worktree, or `git` could not be spawned.
/// * [`AppError::GitTimeout`] — the delete exceeded [`REMOVE_TIMEOUT`].
pub fn remove(repo_root: &Path, worktree_path: &Path) -> Result<RemoveOutcome, AppError> {
    let output = cli::run(&remove_args(repo_root, worktree_path), REMOVE_TIMEOUT)?;
    if output.success() {
        return Ok(RemoveOutcome::Removed);
    }
    let stderr = output.stderr.trim().to_owned();
    if is_dirty_tree_refusal(output.raw_stderr()) {
        return Ok(RemoveOutcome::Preserved { reason: stderr });
    }
    Err(AppError::Git(format!(
        "git worktree remove refused for {}: {stderr}",
        worktree_path.display()
    )))
}

/// Whether `stderr` from a failed `git worktree remove` is git's
/// specific refusal for a dirty/untracked working tree — the *only*
/// refusal [`remove`] classifies as [`RemoveOutcome::Preserved`]. A
/// pure predicate so the classification boundary is unit-testable
/// against realistic git stderr without reproducing every failure mode
/// against a live process.
fn is_dirty_tree_refusal(stderr: &str) -> bool {
    stderr
        .to_lowercase()
        .contains("contains modified or untracked files")
}

/// Prunes stale worktree administrative files (e.g. ones whose
/// directory was deleted out-of-band) for the repo rooted at
/// `repo_root`. Returns the number of entries pruned, for startup
/// logging.
///
/// # Errors
///
/// * [`AppError::Git`] — `git worktree prune` failed.
/// * [`AppError::GitTimeout`] — it exceeded [`READ_TIMEOUT`].
pub fn prune(repo_root: &Path) -> Result<usize, AppError> {
    let output = cli::run(&prune_args(repo_root), READ_TIMEOUT)?;
    if !output.success() {
        return Err(AppError::Git(format!(
            "git worktree prune failed for {}: {}",
            repo_root.display(),
            output.stderr.trim()
        )));
    }
    Ok(count_pruned(output.raw_stderr()))
}

/// Counts the `Removing worktrees/<name>: <why>` lines `git worktree
/// prune --verbose` reports — on **stderr**; its stdout is empty.
fn count_pruned(stderr: &str) -> usize {
    stderr
        .lines()
        .filter(|line| line.starts_with("Removing "))
        .count()
}

/// Deletes `branch` from the repo rooted at `repo_root` with `git
/// branch -d` (**never** `-D`) — see `branch_delete_args`. Intended
/// for the one narrow case where it's safe: a `swarm/*` isolation
/// branch whose tip the caller has already confirmed equals the
/// commit the worktree was created from (the agent made no commits, or
/// the [`add`] that created it failed). git's own `-d` safety check (refuses an unmerged branch)
/// is a second, independent guard on top of that caller-side check.
///
/// # Errors
///
/// * [`AppError::Git`] — `git branch -d` refused (not fully merged,
///   already deleted, checked out elsewhere…).
/// * [`AppError::GitTimeout`] — it exceeded [`READ_TIMEOUT`].
pub fn delete_branch(repo_root: &Path, branch: &str) -> Result<(), AppError> {
    let output = cli::run(&branch_delete_args(repo_root, branch), READ_TIMEOUT)?;
    if !output.success() {
        return Err(AppError::Git(format!(
            "git branch -d failed for {branch}: {}",
            output.stderr.trim()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::assert_matches;
    use std::path::PathBuf;

    use super::*;
    use crate::git::cli::base_args;
    use crate::git::test_support::{TempRepo, install_hook, write_file};

    // ── Argv builders (no-force proof) ───────────────────────────────

    #[test]
    fn test_remove_args_never_contains_force() {
        let repo = PathBuf::from("/tmp/repo");
        let wt = PathBuf::from("/tmp/repo-wt");
        let args = remove_args(&repo, &wt);
        assert!(
            !args.iter().any(|a| a == "--force" || a == "-f"),
            "remove_args must never construct a --force/-f token: {args:?}"
        );
        let wt_arg = wt.display().to_string();
        assert_eq!(args[..4], base_args(&repo)[..]);
        assert_eq!(args[4..], ["worktree", "remove", wt_arg.as_str()]);
    }

    #[test]
    fn test_every_builder_carries_the_shared_prefix() {
        let repo = PathBuf::from("/tmp/repo");
        let wt = PathBuf::from("/tmp/repo-wt");
        for args in [
            add_args(&repo, &wt, "swarm/x-abcd1234", "deadbeef"),
            lock_args(&repo, &wt, "swarm worker abcd"),
            unlock_args(&repo, &wt),
            remove_args(&repo, &wt),
            prune_args(&repo),
            branch_delete_args(&repo, "swarm/x-abcd1234"),
        ] {
            assert_eq!(args[..4], base_args(&repo)[..], "{args:?}");
        }
    }

    #[test]
    fn test_add_args_never_contains_force() {
        let repo = PathBuf::from("/tmp/repo");
        let wt = PathBuf::from("/tmp/repo-wt");
        let args = add_args(&repo, &wt, "swarm/x-abcd1234", "deadbeef");
        assert!(!args.iter().any(|a| a == "--force" || a == "-f"));
        assert!(args.iter().any(|a| a == "-b"));
    }

    /// -D is not constructible for branch deletion —
    /// same style as `test_remove_args_never_contains_force`.
    #[test]
    fn test_branch_delete_args_never_contains_capital_d() {
        let repo = PathBuf::from("/tmp/repo");
        let args = branch_delete_args(&repo, "swarm/x-abcd1234");
        assert!(
            !args.iter().any(|a| a == "-D" || a == "--delete"),
            "branch_delete_args must never construct -D/--delete: {args:?}"
        );
        assert_eq!(args[4..], ["branch", "-d", "swarm/x-abcd1234"]);
    }

    // ── remove() classification (no real git needed) ─────────────────

    /// "preserved_dirty" is reserved strictly for
    /// git's dirty/untracked-files refusal.
    #[test]
    fn test_is_dirty_tree_refusal_matches_real_git_message() {
        assert!(is_dirty_tree_refusal(
            "fatal: 'C:\\wt' contains modified or untracked files, use --force to delete it"
        ));
    }

    /// A still-locked worktree is a genuine failure,
    /// never "preserved_dirty".
    #[test]
    fn test_is_dirty_tree_refusal_false_for_locked_working_tree() {
        assert!(!is_dirty_tree_refusal(
            "fatal: 'C:\\wt' is a locked working tree\nuse 'remove -f -f' to override or unlock first"
        ));
    }

    /// A permission error mid-delete (a process that
    /// outlived the worker holds the directory) may already have
    /// half-deleted the tree, so reporting "preserved" would be a lie.
    #[test]
    fn test_is_dirty_tree_refusal_false_for_permission_denied() {
        assert!(!is_dirty_tree_refusal(
            "error: failed to delete 'C:\\wt\\some\\file': Permission denied"
        ));
    }

    /// Any unrecognized stderr is a genuine failure,
    /// never a silent "preserved".
    #[test]
    fn test_is_dirty_tree_refusal_false_for_unrecognized_message() {
        assert!(!is_dirty_tree_refusal(
            "fatal: some entirely unrecognized git error"
        ));
    }

    #[test]
    fn test_count_pruned_counts_removing_lines() {
        let stderr = "Removing worktrees/a: gitdir file points to non-existent location\n\
                      Removing worktrees/b: gitdir file points to non-existent location\n";
        assert_eq!(count_pruned(stderr), 2);
        assert_eq!(count_pruned(""), 0);
    }

    // ── Real-git integration ──────────────────────────────────────────

    /// End to end against a real repo: `add` checks the branch out,
    /// `lock` shows in `git worktree list`, an untracked file makes
    /// `remove` preserve the tree, and a clean tree is removed.
    #[test]
    fn test_worktree_lifecycle_against_real_git_repo() {
        let repo = TempRepo::new("wt-lifecycle");
        let head = crate::git::repo::head_sha(repo.root()).unwrap();
        let worktree = repo.base().join("wt");

        add(repo.root(), &worktree, "swarm/lifecycle-test", &head).unwrap();
        assert!(worktree.join("README.md").exists());

        lock(repo.root(), &worktree, "swarm worker test-lifecycle").unwrap();
        let listing = repo.git(&["worktree", "list", "--porcelain"]);
        assert!(
            String::from_utf8_lossy(&listing.stdout).contains("locked swarm worker test-lifecycle"),
            "lock must be visible to `git worktree list`"
        );
        unlock(repo.root(), &worktree).unwrap();

        write_file(&worktree, "scratch.txt", "untracked");
        let outcome = remove(repo.root(), &worktree).unwrap();
        assert_matches!(outcome, RemoveOutcome::Preserved { .. });
        assert!(worktree.exists(), "a preserved worktree stays on disk");

        std::fs::remove_file(worktree.join("scratch.txt")).unwrap();
        assert_eq!(
            remove(repo.root(), &worktree).unwrap(),
            RemoveOutcome::Removed
        );
        assert!(!worktree.exists(), "a removed worktree is gone from disk");
    }

    /// Against real git: a still-locked worktree makes
    /// `remove()` return `Err`, never `Ok(Preserved)`.
    #[test]
    fn test_remove_returns_err_not_preserved_for_still_locked_worktree() {
        let repo = TempRepo::new("wt-locked");
        let worktree = repo.add_worktree("wt", "swarm/locked-test");
        lock(repo.root(), &worktree, "swarm worker locked-test").unwrap();

        let result = remove(repo.root(), &worktree);
        assert!(result.is_err(), "expected Err, got {result:?}");
        assert!(worktree.exists(), "a locked worktree stays untouched");

        unlock(repo.root(), &worktree).unwrap();
    }

    /// `git worktree prune --verbose` reports on stderr; the count must
    /// come from there.
    #[test]
    fn test_prune_counts_what_it_removed() {
        let repo = TempRepo::new("wt-prune");
        let worktree = repo.add_worktree("gone", "swarm/prune-test");
        std::fs::remove_dir_all(&worktree).unwrap();

        assert_eq!(prune(repo.root()).unwrap(), 1);
        assert_eq!(prune(repo.root()).unwrap(), 0);
    }

    /// `git worktree add -b` creates the branch before it checks the
    /// target directory, so an occupied, non-empty target used to leave
    /// an orphan `swarm/*` branch behind. `add` returns git's own
    /// refusal, leaves no branch, and the next attempt succeeds.
    #[test]
    fn test_add_into_an_occupied_directory_rolls_the_branch_back() {
        let repo = TempRepo::new("wt-occupied");
        let head = crate::git::repo::head_sha(repo.root()).unwrap();
        let worktree = repo.base().join("occupied");
        write_file(&worktree, "squatter.txt", "not a worktree");

        let err = add(repo.root(), &worktree, "swarm/occupied-test", &head).unwrap_err();
        let message = err.to_string();
        assert!(
            message.contains("git worktree add failed for branch `swarm/occupied-test`"),
            "the original add error comes back: {message}"
        );
        assert!(
            !message.contains("rollback"),
            "a clean rollback appends nothing: {message}"
        );
        let listing = repo.git(&["branch", "--list", "swarm/occupied-test"]);
        assert_eq!(
            listing.stdout_trimmed(),
            "",
            "the branch the failed add created is gone"
        );

        std::fs::remove_dir_all(&worktree).unwrap();
        add(repo.root(), &worktree, "swarm/occupied-test", &head).unwrap();
        assert!(worktree.join("README.md").exists());
    }

    /// A branch that existed before the call is never the add's to
    /// delete, even when it still points at `base_sha`.
    #[test]
    fn test_add_failure_keeps_a_branch_that_already_existed() {
        let repo = TempRepo::new("wt-preexisting");
        let head = crate::git::repo::head_sha(repo.root()).unwrap();
        repo.git(&["branch", "swarm/preexisting-test"]);
        let worktree = repo.base().join("wt");

        assert!(add(repo.root(), &worktree, "swarm/preexisting-test", &head).is_err());
        assert_eq!(
            crate::git::repo::rev_parse(repo.root(), "refs/heads/swarm/preexisting-test").unwrap(),
            head
        );
    }

    /// Whether git still registers the worktree whose admin entry is
    /// `.git/worktrees/<name>` (the worktree directory's base name). The
    /// entry is checked instead of `git worktree list`'s paths, which Git
    /// for Windows prints with forward slashes and macOS git as the
    /// realpath (`/private/var/...`), so no `Path` would ever match them.
    fn is_registered(repo: &TempRepo, name: &str) -> bool {
        repo.root()
            .join(".git")
            .join("worktrees")
            .join(name)
            .exists()
    }

    /// A checkout that outlives its budget (a smudge filter that never
    /// returns stands in for a huge tree or a slow LFS fetch) is killed
    /// mid-way. `add` returns the timeout and leaves no branch, no
    /// directory and no registered worktree, so the same spawn can run
    /// again.
    #[test]
    fn test_add_that_times_out_leaves_no_branch_directory_or_entry() {
        let (dir, _guard) = crate::test_support::temp_dir("wt-timeout");
        let pidfile = dir.join("filter.pid");
        let smudge = format!("{}; :", crate::test_support::sleeper_command(&pidfile));
        // A repository for each try: one that ended before the checkout can
        // leave a broken entry on Windows, where git is killed at once.
        let mut tried = None;
        let filter = crate::test_support::pid_of_a_timed_out(&pidfile, |budget| {
            let repo = TempRepo::new("wt-timeout");
            repo.write(".gitattributes", "slow.txt filter=slow\n");
            repo.write("slow.txt", "slow\n");
            repo.git(&["add", ".gitattributes", "slow.txt"]);
            repo.git(&["commit", "-m", "slow checkout"]);
            repo.git(&["config", "filter.slow.smudge", &smudge]);
            let head = crate::git::repo::head_sha(repo.root()).unwrap();
            let worktree = repo.base().join("worktrees").join("w-timeout");
            let result = add_within(repo.root(), &worktree, "swarm/timeout-test", &head, budget);
            assert_matches!(result, Err(AppError::GitTimeout { .. }), "{result:?}");
            tried = Some((repo, head, worktree));
        });
        let (repo, head, worktree) = tried.expect("it was tried");

        assert!(
            crate::git::repo::rev_parse(repo.root(), "refs/heads/swarm/timeout-test").is_err(),
            "the branch the killed add created is gone"
        );
        assert!(!worktree.exists(), "the half checkout is gone");
        assert!(
            !is_registered(&repo, "w-timeout"),
            "no worktree entry is left"
        );
        crate::test_support::assert_gone_blocking(filter, "the filter");

        repo.git(&["config", "--unset", "filter.slow.smudge"]);
        add(repo.root(), &worktree, "swarm/timeout-test", &head).unwrap();
        assert!(worktree.join("slow.txt").exists());
    }

    /// git runs the `post-checkout` hook once the checkout is complete and
    /// returns its exit code, so a failing hook fails an add whose
    /// worktree, entry and branch all exist. `add` removes the three, and
    /// the same add succeeds once the hook is gone.
    #[test]
    fn test_add_with_a_failing_post_checkout_hook_leaves_nothing_behind() {
        let repo = TempRepo::new("wt-hook");
        let head = crate::git::repo::head_sha(repo.root()).unwrap();
        let worktree = repo.base().join("worktrees").join("w-hook");
        let hook = install_hook(&repo, "post-checkout", "#!/bin/sh\nexit 2\n");

        let result = add(repo.root(), &worktree, "swarm/hook-test", &head);
        assert_matches!(result, Err(AppError::Git(_)), "{result:?}");
        let message = result.unwrap_err().to_string();
        assert!(
            !message.contains("rollback"),
            "a clean rollback appends nothing: {message}"
        );
        assert!(!worktree.exists(), "the finished checkout is gone");
        assert!(!is_registered(&repo, "w-hook"), "no worktree entry is left");
        assert!(
            crate::git::repo::rev_parse(repo.root(), "refs/heads/swarm/hook-test").is_err(),
            "the branch the failed add created is gone"
        );

        std::fs::remove_file(hook).unwrap();
        add(repo.root(), &worktree, "swarm/hook-test", &head).unwrap();
        assert!(worktree.join("README.md").exists());
    }

    /// The state a killed add leaves where git gets no chance to clean up
    /// (the end of its job on Windows): the entry still locked `initializing`, its
    /// directory gone or half written, the branch made. `prune` alone
    /// keeps a locked entry and `branch -d` refuses a branch a worktree
    /// uses, so the cleanup unlocks first.
    #[test]
    fn test_clean_up_failed_add_unlocks_prunes_and_deletes_the_branch() {
        let repo = TempRepo::new("wt-killed-add");
        let head = crate::git::repo::head_sha(repo.root()).unwrap();
        let worktree = repo.add_worktree("w-killed", "swarm/killed-test");
        std::fs::write(
            repo.root()
                .join(".git")
                .join("worktrees")
                .join("w-killed")
                .join("locked"),
            "initializing",
        )
        .unwrap();
        std::fs::remove_file(worktree.join("README.md")).unwrap();
        assert!(is_registered(&repo, "w-killed"));

        let failures = clean_up_failed_add(
            repo.root(),
            &worktree,
            "swarm/killed-test",
            &head,
            Preexisting {
                branch: false,
                path: false,
            },
        );
        assert_eq!(failures, Vec::<String>::new());
        assert!(!worktree.exists());
        assert!(!is_registered(&repo, "w-killed"));
        assert!(crate::git::repo::rev_parse(repo.root(), "refs/heads/swarm/killed-test").is_err());
    }

    /// A directory that existed before the add is never the cleanup's to
    /// delete, so its entry survives `prune` and the branch stays in use:
    /// the cleanup says what it could not undo instead of claiming success.
    #[test]
    fn test_clean_up_failed_add_reports_what_it_could_not_undo() {
        let repo = TempRepo::new("wt-killed-kept");
        let head = crate::git::repo::head_sha(repo.root()).unwrap();
        let worktree = repo.add_worktree("w-kept", "swarm/kept-test");

        let failures = clean_up_failed_add(
            repo.root(),
            &worktree,
            "swarm/kept-test",
            &head,
            Preexisting {
                branch: false,
                path: true,
            },
        );
        assert!(worktree.exists(), "a pre-existing directory is kept");
        assert_eq!(failures.len(), 1, "{failures:?}");
        assert!(
            failures[0].contains("swarm/kept-test"),
            "the failure names the branch: {failures:?}"
        );
    }

    /// A timed-out add whose cleanup failed on a held ref lock still
    /// reports the timeout, and `RepoLocks::run_serialized` does not
    /// rerun the add: a cleanup failure is logged, never folded into an
    /// [`AppError::Git`] that reads as lock contention.
    #[test]
    fn test_timed_out_add_with_a_failed_cleanup_is_the_timeout_and_is_not_retried() {
        let locks = crate::git::RepoLocks::new();
        let mut attempts = 0_u32;

        let result = locks.run_serialized(Path::new("/tmp/timed-out-add-repo"), || {
            attempts += 1;
            Err::<(), _>(timed_out_add(
                "worktree".to_owned(),
                CREATE_TIMEOUT,
                "swarm/timed-out-test",
                Path::new("/tmp/timed-out-add-repo/w-test"),
                &["git branch -d failed: error: cannot lock ref 'refs/heads/swarm/timed-out-test'"
                    .to_owned()],
            ))
        });

        assert_matches!(result, Err(AppError::GitTimeout { .. }), "{result:?}");
        assert_eq!(attempts, 1, "the timed-out add is not rerun");
    }

    #[test]
    fn test_delete_branch_refuses_an_unmerged_branch() {
        let repo = TempRepo::new("wt-branch-d");
        let worktree = repo.add_worktree("wt", "swarm/unmerged-test");
        write_file(&worktree, "work.txt", "work");
        crate::git::test_support::git_in(&worktree, &["add", "work.txt"]);
        crate::git::test_support::git_in(&worktree, &["commit", "-m", "work"]);
        assert_eq!(
            remove(repo.root(), &worktree).unwrap(),
            RemoveOutcome::Removed
        );

        assert!(delete_branch(repo.root(), "swarm/unmerged-test").is_err());
        assert!(crate::git::repo::rev_parse(repo.root(), "swarm/unmerged-test").is_ok());
    }
}
