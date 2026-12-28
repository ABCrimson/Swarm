//! [`stage_and_commit`]: deny-list enforcement, staging, and the commit
//! itself, with Swarm's trailers.

use std::collections::{BTreeSet, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::deny::{self, SizeBasis, SkippedFile};
use super::error::output_text;
use super::seal::{self, Seal, Unlike};
use super::status::{self, DiffStat, NUMSTAT_ARGS, StatusSnapshot};
use super::undo::Undo;
use super::{
    RepoLocks, ShipError, ShipErrorKind, ShipRemedy, ShipWorktreeInfo, current_branch, git,
    guard_not_primary_checkout, literal_pathspecs, mutate, resolve_live_branch,
    worktree_that_belongs,
};
use crate::error::AppError;
use crate::git::cli::{
    GitOutput, MUTATE_TIMEOUT, READ_TIMEOUT, SCAN_TIMEOUT, args_in, run_with_stdin,
};
use crate::git::repo;
use crate::worker::registry::{WorkerId, WorkerRegistry};

/// Staging strategy for [`stage_and_commit`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StagingMode {
    /// Stage every changed file except the deny list's (`git add` of an
    /// explicit path list, never `-A`) — the default.
    All,
    /// Commit exactly what's already in the index, minus the deny
    /// list's; nothing new is staged. Offered when preflight detects a
    /// pre-staged index.
    Staged,
}

/// What [`stage_and_commit`] commits.
#[derive(Debug, Clone)]
pub struct CommitRequest {
    /// The commit message, as the user or the AI wrote it.
    pub message: String,
    /// What to stage.
    pub mode: StagingMode,
    /// Exclusive start of the event-log seq range this commit covers
    /// (`0` with `seq_to == 0` means unknown).
    pub seq_from: u64,
    /// Inclusive end of that range.
    pub seq_to: u64,
    /// The configured `Co-Authored-By` identity, if any.
    pub co_authored_by: Option<String>,
    /// The `ShipPreflight.seal` the caller showed. `None` skips the comparison.
    pub expected_seal: Option<String>,
}

/// A commit [`stage_and_commit`] made — `git_stage_commit`'s IPC result,
/// which the frontend validates with `CommitOutcomeSchema`
/// (`src/store/types.ts`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitOutcome {
    /// The new commit.
    pub sha: String,
    /// Files the commit changed (`git show --numstat --no-renames`).
    pub files_changed: u32,
    /// Lines the commit added.
    pub insertions: u32,
    /// Lines the commit removed.
    pub deletions: u32,
    /// The request's `seq_from`, echoed.
    pub seq_from: u64,
    /// The request's `seq_to`, echoed.
    pub seq_to: u64,
    /// Files the deny list kept out of the commit.
    pub skipped: Vec<SkippedFile>,
    /// Whether the commit is what was shown: `false` when a hook changed the
    /// files or a word of the message, or another commit or branch came in between.
    /// `None` without `expected_seal`.
    pub as_shown: Option<bool>,
    /// The message as git kept it, without what looks like a secret; `None`
    /// without `expected_seal`, and when it could not be read.
    pub message: Option<String>,
    /// The branch checked out when the commit was made. Not part of the
    /// IPC result: `git_stage_commit` reports it in `commit_created`.
    #[serde(skip)]
    pub branch: String,
}

/// Deduplicated union of path lists, first occurrence first — the
/// candidate set of [`StagingMode::All`].
fn union_paths(lists: [&[String]; 3]) -> Vec<String> {
    let mut seen = HashSet::new();
    lists
        .into_iter()
        .flatten()
        .filter(|path| seen.insert(path.as_str()))
        .cloned()
        .collect()
}

/// The paths `mode` hands to the deny list: the union of index,
/// working-tree and untracked changes for "all", the index alone for
/// "staged". Shared with `preflight`, so the Ship tab previews exactly
/// the set `stage_and_commit` acts on.
pub(super) fn staging_candidates(
    classified: &status::Classified,
    mode: StagingMode,
) -> Vec<String> {
    match mode {
        StagingMode::All => union_paths([
            &classified.staged,
            &classified.unstaged,
            &classified.untracked,
        ]),
        StagingMode::Staged => classified.staged.clone(),
    }
}

/// The paths of `snapshot` that `mode` would commit as deletions, which
/// the deny list lets through.
pub(super) fn deletions(snapshot: &StatusSnapshot, mode: StagingMode) -> HashSet<&str> {
    match mode {
        StagingMode::All => snapshot.all_deletions(),
        StagingMode::Staged => snapshot.staged_deletions(),
    }
}

/// What the deny list's size limit measures for `mode`'s candidates:
/// staged-only commits the index as it stands, so the index blob is the
/// committed content; "all" screens before `git add` has replaced the
/// index entries with the working-tree files, so it measures those.
pub(super) fn size_basis(mode: StagingMode) -> SizeBasis {
    match mode {
        StagingMode::All => SizeBasis::WorkingCopy,
        StagingMode::Staged => SizeBasis::Index,
    }
}

/// Argv for `git add --pathspec-from-file=- --pathspec-file-nul` — the
/// explicit, deny-filtered path list arrives on stdin (see
/// `literal_pathspecs`); never `-A`/`--all`. With `sparse` also what a sparse
/// checkout leaves out: a file that is on the disk all the same is shown and sent.
fn add_args(worktree: &Path, sparse: bool) -> Vec<String> {
    let mut args = args_in(
        worktree,
        &["add", "--pathspec-from-file=-", "--pathspec-file-nul"],
    );
    if sparse {
        args.push("--sparse".to_owned());
    }
    args
}

/// What `git add` says when it does not take a file for being outside of a sparse
/// checkout. A git that says so knows `--sparse`; one before 2.34 does neither.
const OUTSIDE_THE_CHECKOUT: &str = "outside of your sparse-checkout definition";

/// Argv for `git update-index --force-remove` over a stdin path list: takes
/// files that are gone out of the index. `git add` is not told that a file is
/// gone, because it takes all that is below its path, which can be a directory
/// now that holds what the deny list keeps out.
fn remove_args(worktree: &Path) -> Vec<String> {
    args_in(
        worktree,
        &["update-index", "--force-remove", "-z", "--stdin"],
    )
}

/// Argv for `git restore --staged` over a stdin path list — unstages
/// denied paths without touching their working-tree copies.
fn restore_staged_args(worktree: &Path) -> Vec<String> {
    args_in(
        worktree,
        &[
            "restore",
            "--staged",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
        ],
    )
}

/// Argv for `git commit --file=- --cleanup=whitespace --trailer=…` — the
/// message arrives on stdin; `--trailer` merges Swarm's trailers into any
/// trailer block the message already ends with (and honors `trailer.*`
/// config) instead of starting a second one. `--cleanup=whitespace` is
/// what git already uses for a message it does not open in an editor;
/// pinning it keeps a user's `commit.cleanup=strip` from deleting the
/// message's `#` lines (a Markdown heading). Structurally incapable of
/// carrying `--no-verify`/`-n`: hooks always run, pinned by
/// `test_commit_args_never_contains_no_verify`.
fn commit_args(worktree: &Path, trailers: &[String]) -> Vec<String> {
    let mut args = args_in(worktree, &["commit", "--file=-", "--cleanup=whitespace"]);
    args.extend(
        trailers
            .iter()
            .map(|trailer| format!("--trailer={trailer}")),
    );
    args
}

/// Swarm's trailers for `request`: `Swarm-Seq-Range: <from>..<to>` and
/// `Co-Authored-By: <identity>`.
fn trailers(request: &CommitRequest) -> Vec<String> {
    let mut trailers = Vec::with_capacity(2);
    let (from, to) = (request.seq_from, request.seq_to);
    // DIRECTIVE (F10): never a degenerate range — `0..0` means "no seq
    // data", and `to < from` can only be a caller-side resolution bug. A
    // trailer that lies about the range is worse than none.
    if (from, to) != (0, 0) && to >= from {
        trailers.push(format!("Swarm-Seq-Range: {from}..{to}"));
    }
    // Single-line only: an embedded newline could forge extra
    // trailer-shaped lines, so such a value is dropped, not sanitized
    // into something the user never configured.
    if let Some(co_author) = request.co_authored_by.as_deref().map(str::trim)
        && !co_author.is_empty()
        && !co_author.contains(['\n', '\r'])
    {
        trailers.push(format!("Co-Authored-By: {co_author}"));
    }
    trailers
}

/// What became of a commit that was asked for with a seal.
struct Made {
    as_shown: bool,
    message: Option<String>,
}

/// Whether the commit `sha` is the one that was asked for: the `tree` that was
/// written, the sealed `head` as its one parent, `branch` still checked out, and
/// the message ([`keeps`]). The commit exists either way, and what cannot be
/// compared is not called shown.
fn made(
    worktree: &Path,
    sha: &str,
    (tree, head, branch): (&str, &str, &str),
    request: &CommitRequest,
) -> Made {
    let compare = || -> Result<Made, AppError> {
        let format = "--format=%T%x20%P%n%B";
        let args = ["show", "-s", "--encoding=UTF-8", format, sha];
        let made = answer(git(worktree, &args, READ_TIMEOUT)?)?;
        let (stands_on, message) = made.split_once('\n').unwrap_or((&made, ""));
        let (shown, asked) = composed(worktree, request)?;
        Ok(Made {
            as_shown: stands_on == format!("{tree} {head}")
                && current_branch(worktree)?.as_deref() == Some(branch)
                && keeps(message, &shown, &asked),
            message: Some(crate::redact::sanitize(message.trim_end())),
        })
    };
    compare().unwrap_or_else(|error| {
        tracing::warn!(%error, sha, "the new commit could not be compared with what was shown");
        Made {
            as_shown: false,
            message: None,
        }
    })
}

/// Whether `message` is still the one that was shown. `asked` is `shown` with the
/// trailers as git puts them. A hook may add whole lines behind either, a ticket
/// or a sign-off, and takes none of them away.
fn keeps(message: &str, shown: &str, asked: &str) -> bool {
    let begins_with = |text: &str| {
        let added = message.strip_prefix(text.trim_end());
        added.is_some_and(|added| added.is_empty() || added.starts_with('\n'))
    };
    begins_with(asked)
        || (begins_with(shown)
            && asked
                .strip_prefix(shown.trim_end())
                .is_some_and(|trailers| {
                    trailers
                        .lines()
                        .all(|line| message.lines().any(|kept| kept == line))
                }))
}

/// The message as it was shown, cleaned (`--cleanup=whitespace`), and then with
/// the trailers, as `git commit` writes it when no hook touches it: by the two
/// commands git itself uses.
fn composed(worktree: &Path, request: &CommitRequest) -> Result<(String, String), AppError> {
    let cleaned = answer(run_with_stdin(
        &args_in(worktree, &["stripspace"]),
        request.message.as_bytes(),
        READ_TIMEOUT,
    )?)?;
    let trailers = trailers(request);
    if trailers.is_empty() {
        return Ok((cleaned.clone(), cleaned));
    }
    let mut args = args_in(worktree, &["interpret-trailers", "--no-divider"]);
    args.extend(
        trailers
            .iter()
            .map(|trailer| format!("--trailer={trailer}")),
    );
    let asked = answer(run_with_stdin(&args, cleaned.as_bytes(), READ_TIMEOUT)?)?;
    Ok((cleaned, asked))
}

fn answer(output: GitOutput) -> Result<String, AppError> {
    if output.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(AppError::Git(output.stderr.trim().to_owned()))
    }
}

/// The refusal when the worktree is no longer what the caller was shown.
fn changed() -> ShipError {
    ShipError::new(
        ShipErrorKind::Changed,
        "The Files Changed While You Read Them, So Nothing Was Committed — Read The Changes Again, Then Ship.",
    )
}

/// The refusal when `path` would be staged and nobody could look at it, so nobody
/// can say that it is what was shown.
fn unread(path: &str) -> ShipError {
    ShipError::new(
        ShipErrorKind::Unknown,
        format!(
            "`{path}` Could Not Be Read As A File Of This Worktree, So Nothing Was Committed — Make It Readable Or Move It Out Of The Worktree, Then Read The Changes Again."
        ),
    )
}

/// The refusal when what is staged for `path` is not what stands on the disk, where
/// the page shows it. The seal still holds, so to read again changes nothing. The
/// way on is one that loses neither text.
fn unlike(worktree: &Path, after: &StatusSnapshot, path: &str) -> Result<ShipError, AppError> {
    let is_seen = after
        .entries
        .iter()
        .any(|entry| entry.path == path && entry.worktree != b'.');
    let lead = if is_seen {
        format!(
            "`{path}` Changed On Disk After It Was Staged, And The Page Shows It As It Is There, So Nothing Was Committed — Ship Everything, Or Commit What Is Staged By Hand With `git commit`."
        )
    } else if let Some(mark) = seal::mark(worktree, path)? {
        format!(
            "Git Is Told Not To Look At `{path}`, Which Is Another On Disk Than It Is Staged, So Nothing Was Committed — Run `git update-index --no-{mark}` On It, Then Read The Changes Again."
        )
    } else {
        format!(
            "`{path}` Is Another On Disk Than It Is Staged, And Git Does Not See It, So Nothing Was Committed — Save The File Once More, Then Read The Changes Again."
        )
    };
    Ok(ShipError::new(ShipErrorKind::Unknown, lead))
}

/// The refusal when to stage a file would take `path` out of the index, which is
/// rightly not on the disk and which the page does not call deleted.
fn displaced(path: &str) -> ShipError {
    ShipError::new(
        ShipErrorKind::Unknown,
        format!(
            "`{path}` Is Left Out Of This Checkout, And A File Stands Where Its Folder Would Be, So Nothing Was Committed — Move That File To Another Name, Then Read The Changes Again."
        ),
    )
}

/// Writes the index as a tree, and returns its id.
fn write_tree(repo_locks: &RepoLocks, repo_root: &Path, wt: &Path) -> Result<String, AppError> {
    let args = args_in(wt, &["write-tree"]);
    let output = mutate(repo_locks, repo_root, &args, None, READ_TIMEOUT)?;
    Ok(answer(output)?.trim().to_owned())
}

/// Maps a failed `git commit` to a [`ShipError`]. Hook output reaches
/// git's stderr; "nothing to commit" is printed on stdout, so both are
/// matched. A rejected commit's `output` is [`commit_detail`].
fn classify_commit_error(output: &GitOutput) -> ShipError {
    let stdout = String::from_utf8_lossy(&output.stdout);
    classify_commit_failure(
        &format!("{}\n{stdout}", output.raw_stderr()),
        &commit_detail(&output.stderr, &output.stdout),
    )
}

/// The excerpt a rejected commit carries as its `output`: `stderr`
/// (git's redacted stderr) trimmed, or, when that is empty, `stdout`
/// sanitized by [`crate::redact::sanitize`], since git's stdout is raw.
fn commit_detail(stderr: &str, stdout: &[u8]) -> String {
    if stderr.trim().is_empty() {
        crate::redact::sanitize(String::from_utf8_lossy(stdout).trim())
    } else {
        stderr.trim().to_owned()
    }
}

/// [`classify_commit_error`]'s decision: `output` is git's raw text,
/// `detail` the redacted excerpt a rejected commit carries as its
/// `output`.
fn classify_commit_failure(output: &str, detail: &str) -> ShipError {
    let text = output.to_lowercase();
    if text.contains("nothing to commit") || text.contains("no changes added to commit") {
        return ShipError::new(
            ShipErrorKind::NothingToCommit,
            "The Working Tree Matches HEAD — Make A Change, Then Refresh Preflight.",
        );
    }
    if text.contains("please tell me who you are")
        || text.contains("unable to auto-detect email address")
        || text.contains("empty ident name")
    {
        return ShipError::new(
            ShipErrorKind::IdentityMissing,
            "Git Has No `user.name` Or `user.email` For This Worktree.",
        )
        .with_remedy(ShipRemedy::ConfigureIdentity);
    }
    let output = output_text(detail);
    let lead = if output.is_some() {
        "Git Rejected The Commit — Fix What It Reports Below, Then Ship Again."
    } else {
        "Git Rejected The Commit Without Saying Why — Check The Repository's Commit Hooks, Then Ship Again."
    };
    ShipError::new(ShipErrorKind::HookFailed, lead).with_output(output)
}

/// The refusal when `git restore --staged` could not unstage the denied
/// files; its output is git's redacted stderr.
fn unstage_failure(output: &GitOutput) -> ShipError {
    let output = output_text(&output.stderr);
    let lead = if output.is_some() {
        "Ship Could Not Unstage The Skipped Files, So It Committed Nothing — Fix What Git Reports Below, Then Refresh Preflight."
    } else {
        "Ship Could Not Unstage The Skipped Files, So It Committed Nothing — Refresh Preflight, Then Ship Again."
    };
    ShipError::new(ShipErrorKind::Unknown, lead).with_output(output)
}

/// The failure when `git add` could not stage the survivors; its output
/// is git's redacted stderr.
fn stage_failure(output: &GitOutput) -> ShipError {
    let output = output_text(&output.stderr);
    let lead = if output.is_some() {
        "Git Could Not Stage The Changes — Fix What It Reports Below, Then Ship Again."
    } else {
        "Git Could Not Stage The Changes — Refresh Preflight, Then Ship Again."
    };
    ShipError::new(ShipErrorKind::Unknown, lead).with_output(output)
}

/// The refusal when denied `paths` (never empty) are still in the index
/// right before the commit, and stay there because the caller gave no seal: the
/// paths are the output as written, one per line, capped at
/// [`crate::redact::MAX_OUTPUT_BYTES`].
fn still_staged(paths: &[&str]) -> ShipError {
    let lead = match paths.len() {
        1 => "1 Skipped File Is Still Staged, So Nothing Was Committed — Unstage The File Listed Below, Then Refresh Preflight.".to_owned(),
        count => format!(
            "{count} Skipped Files Are Still Staged, So Nothing Was Committed — Unstage The Files Listed Below, Then Refresh Preflight."
        ),
    };
    ShipError::new(ShipErrorKind::Unknown, lead).with_output(Some(listed(paths)))
}

/// The refusal when `paths` (never empty) are over the size limit as git stores them
/// and not on the disk, as with a filter or another encoding, so that it shows only
/// when they are staged. [`Undo`] takes that back, so there is nothing to unstage.
/// To ignore such a file is no way on when git has it already.
fn stored_too_large(paths: &[&str]) -> ShipError {
    let lead = match paths.len() {
        1 => "1 File Is Larger Than 5 MB As Git Stores It, So Nothing Was Committed — Commit It By Hand, Or Move The File Listed Below Out Of The Worktree (The Next Commit Then Deletes It, If Git Has It Already), And Read The Changes Again.".to_owned(),
        count => format!(
            "{count} Files Are Larger Than 5 MB As Git Stores Them, So Nothing Was Committed — Commit Them By Hand, Or Move The Files Listed Below Out Of The Worktree (The Next Commit Then Deletes Those That Git Has Already), And Read The Changes Again."
        ),
    };
    ShipError::new(ShipErrorKind::Unknown, lead).with_output(Some(listed(paths)))
}

fn listed(paths: &[&str]) -> String {
    crate::redact::truncate(&paths.join("\n"), crate::redact::MAX_OUTPUT_BYTES)
}

/// Stages (per `request.mode`) and commits, with Swarm's trailers (see
/// `trailers`). In order:
///
/// 1. Whether the worktree still belongs to its repository
///    ([`crate::git::belongs`]) and the primary-checkout guard — before
///    anything touches the tree — then the branch checked out now, which
///    the commit lands on (never the branch recorded at spawn, which the
///    agent may have left).
/// 2. One status snapshot; refuses unresolved merge conflicts ("all"
///    mode would otherwise stage conflict markers as resolved).
///    Before it, `status::stays_on_this_machine`.
/// 3. The deny list over the mode's candidates. A deletion is never
///    denied. A denied path that is already staged is unstaged (`git
///    restore --staged`) in **either** mode; if that fails, nothing is
///    committed.
///    With `expected_seal`, the seal of what is left is taken before that, and
///    another one than the expected is [`ShipErrorKind::Changed`].
/// 4. "all" mode stages the survivors that still differ from the index: those
///    that are gone from the disk, and the source of each one that is a
///    working-tree rename, are taken out of it (`git update-index
///    --force-remove`), and the others are added (`git add`). A change that is
///    only staged is already in the index, and `git add` refuses the path of a
///    staged deletion.
/// 5. A second snapshot: an empty index is
///    [`ShipErrorKind::NothingToCommit`], and a denied path still in the
///    index aborts the commit. With `expected_seal` the index is written as a
///    tree before it, what the seal covers is compared once more, and then the
///    tree with what was shown (`seal::unlike_what_was_shown`).
/// 6. `git commit`, hooks and all. With `expected_seal` the commit is then
///    compared with that tree: [`CommitOutcome::as_shown`].
///
/// With `expected_seal` a refusal leaves the index as it was (`undo`). Without
/// one, from an older client, what steps 3 and 4 did to it stays.
///
/// `on_staged` is called at most once, with the number of skipped files,
/// when staging has ended: just before `git commit` runs (its hooks can
/// take minutes), or before the empty index of step 5 is returned. A
/// failure without that call happened while staging.
///
/// Each mutating call (`restore`, `add`, `commit`) runs under
/// `repo_locks` — per-repo serialization with one retry when git
/// reports lock contention; read-only queries don't take the lock.
/// Pathspecs are literal (`:(top,literal)`) and travel on stdin.
///
/// # Errors
///
/// * [`ShipErrorKind::WorkerNotFound`] / [`ShipErrorKind::NoWorktree`] —
///   as [`super::worktree_info_for_worker`].
/// * [`ShipErrorKind::PrimaryCheckout`] — the guard fired.
/// * [`ShipErrorKind::InvalidBranch`] — `HEAD` is detached, so the
///   commit would land on no branch.
/// * [`ShipErrorKind::Changed`] — the worktree is no longer the one of
///   `expected_seal`.
/// * [`ShipErrorKind::NothingToCommit`] — every candidate was denied,
///   or there are no changes.
/// * [`ShipErrorKind::IdentityMissing`] / [`ShipErrorKind::HookFailed`]
///   — `git commit` itself failed.
/// * [`ShipErrorKind::Timeout`] — a git call exceeded its budget.
/// * [`ShipErrorKind::Unknown`] — a worktree that does not belong to its
///   repository any more, merge conflicts, a repository in the worktree that
///   leads git to another machine, a sealed file that cannot be read or that
///   is staged with another text than it has, a failed unstage or stage, a
///   denied file still staged, or any other git failure.
pub fn stage_and_commit(
    registry: &WorkerRegistry,
    repo_locks: &RepoLocks,
    id: WorkerId,
    request: &CommitRequest,
    on_staged: impl FnOnce(usize),
) -> Result<CommitOutcome, ShipError> {
    let info = worktree_that_belongs(registry, id)?;
    let mut undo = None;
    let result = commit_in(&info, repo_locks, request, on_staged, &mut undo);
    result.map_err(|mut error| {
        if let Some(undo) = undo {
            undo.after(&mut error, repo_locks, &info.repo_root);
        }
        error
    })
}

/// [`stage_and_commit`] in the worktree of `info`. `undo` is there from before the
/// first change to the index, when the caller gave a seal and there is one to make.
fn commit_in(
    info: &ShipWorktreeInfo,
    repo_locks: &RepoLocks,
    request: &CommitRequest,
    on_staged: impl FnOnce(usize),
    undo: &mut Option<Undo>,
) -> Result<CommitOutcome, ShipError> {
    let wt = info.worktree_path.as_path();
    let repo_root = info.repo_root.as_path();

    guard_not_primary_checkout(wt)?;
    let branch = resolve_live_branch(wt)?;

    status::stays_on_this_machine(wt)?;
    let before = StatusSnapshot::read(wt)?;
    if before.unmerged().next().is_some() {
        return Err(ShipError::new(
            ShipErrorKind::Unknown,
            "The Worktree Has Unresolved Merge Conflicts — Resolve Them, Then Refresh Preflight.",
        ));
    }
    let classified = before.classify();
    let untracked: HashSet<&str> = classified.untracked.iter().map(String::as_str).collect();
    let candidates = staging_candidates(&classified, request.mode);
    let deletions = deletions(&before, request.mode);
    let (survivors, skipped) = deny::partition(
        wt,
        candidates,
        &untracked,
        &deletions,
        size_basis(request.mode),
    )?;
    let pending: HashSet<&str> = classified
        .unstaged
        .iter()
        .chain(&classified.untracked)
        .map(String::as_str)
        .collect();

    let paths = seal::sealed_paths(&before, &survivors);
    let seal = match &request.expected_seal {
        Some(expected) => {
            let seal = Seal::take(wt, &before, request.mode, &paths)?;
            if seal.to_string() != *expected {
                return Err(changed());
            }
            if request.mode == StagingMode::All
                && let Some(path) = seal.displaced()
            {
                return Err(displaced(path));
            }
            if request.mode == StagingMode::All
                && let Some(path) = seal
                    .unread()
                    .find(|path| pending.contains(path) && !deletions.contains(path))
            {
                return Err(unread(path));
            }
            Some(seal)
        }
        None => None,
    };

    // DIRECTIVE (B3), in both modes: a denied path already in the index
    // (a human's or the agent's own `git add`) is unstaged — the
    // "Skipped" label must never be a lie. A staged deletion stays: the
    // copy still on disk is what was skipped, and unstaging the deletion
    // would track the file again.
    let staged: HashSet<&str> = classified.staged.iter().map(String::as_str).collect();
    let staged_deletions = before.staged_deletions();
    let denied_staged: Vec<&str> = skipped
        .iter()
        .map(|file| file.path.as_str())
        .filter(|path| staged.contains(path) && !staged_deletions.contains(path))
        .collect();
    let gone_from_disk: HashSet<&str> = before
        .entries
        .iter()
        .filter(|entry| entry.worktree == b'D')
        .map(|entry| entry.path.as_str())
        .collect();
    // In "staged" mode the index has them already.
    let to_stage = survivors
        .iter()
        .map(String::as_str)
        .filter(|path| request.mode == StagingMode::All && pending.contains(path));
    let (mut to_remove, to_add): (Vec<&str>, Vec<&str>) =
        to_stage.partition(|path| gone_from_disk.contains(path));
    let adding: HashSet<&str> = to_add.iter().copied().collect();
    to_remove.extend(before.worktree_rename_sources_of(&adding));

    if let Some(seal) = &seal {
        let touched = [&denied_staged, &to_remove, &to_add].into_iter().flatten();
        let touched: BTreeSet<String> = touched.map(|&path| path.to_owned()).collect();
        // Otherwise whatever changes in the index is somebody else's.
        if !touched.is_empty() {
            *undo = Some(Undo::keep(wt, seal.head(), touched)?);
        }
    }
    if !denied_staged.is_empty() {
        let output = mutate(
            repo_locks,
            repo_root,
            &restore_staged_args(wt),
            Some(&literal_pathspecs(denied_staged.iter().copied())),
            MUTATE_TIMEOUT,
        )?;
        if !output.success() {
            return Err(unstage_failure(&output));
        }
    }

    if !to_remove.is_empty() {
        let paths: Vec<&str> = to_remove.iter().flat_map(|&path| [path, "\0"]).collect();
        let output = mutate(
            repo_locks,
            repo_root,
            &remove_args(wt),
            Some(paths.concat().as_bytes()),
            SCAN_TIMEOUT,
        )?;
        if !output.success() {
            return Err(stage_failure(&output));
        }
    }
    if !to_add.is_empty() {
        let paths = literal_pathspecs(to_add);
        let add = |sparse| {
            let args = add_args(wt, sparse);
            mutate(repo_locks, repo_root, &args, Some(&paths), MUTATE_TIMEOUT)
        };
        let mut output = add(false)?;
        if !output.success() && output.raw_stderr().contains(OUTSIDE_THE_CHECKOUT) {
            output = add(true)?;
        }
        if !output.success() {
            return Err(stage_failure(&output));
        }
    }

    // The tree first: what is compared below can then only be what was written,
    // or something later that the check after the commit finds.
    let tree = match &seal {
        Some(_) => Some(write_tree(repo_locks, repo_root, wt)?),
        None => None,
    };
    let after = StatusSnapshot::read(wt)?;
    if let (Some(seal), Some(tree)) = (&seal, &tree) {
        if seal::strange(&after, &paths, &seal::gone(&before), request.mode)
            || !seal.still_holds(wt, &after, &paths)?
        {
            return Err(changed());
        }
        match seal::unlike_what_was_shown(wt, seal, tree, &paths)? {
            Some(Unlike::Index) => return Err(changed()),
            Some(Unlike::Disk(path)) => return Err(unlike(wt, &after, &path)?),
            None => {}
        }
    }
    let staged_now = after.classify().staged;
    if staged_now.is_empty() {
        on_staged(skipped.len());
        return Err(ShipError::new(
            ShipErrorKind::NothingToCommit,
            "Every Changed File Was Skipped, Or There Are No Changes — Review The Skipped Files, Then Refresh Preflight.",
        ));
    }
    // The commit is the index, so this last check measures index blobs in
    // both modes (see `SizeBasis`).
    let (_, still_denied) = deny::partition(
        wt,
        staged_now,
        &HashSet::new(),
        &after.staged_deletions(),
        SizeBasis::Index,
    )?;
    if !still_denied.is_empty() {
        let paths: Vec<&str> = still_denied.iter().map(|file| file.path.as_str()).collect();
        let is_size = |file: &SkippedFile| file.reason == deny::OVERSIZED_REASON;
        return Err(match &seal {
            None => still_staged(&paths),
            Some(_) if still_denied.iter().all(is_size) => stored_too_large(&paths),
            // No name on the list was sealed, so somebody staged it meanwhile.
            Some(_) => changed(),
        });
    }

    on_staged(skipped.len());
    let output = mutate(
        repo_locks,
        repo_root,
        &commit_args(wt, &trailers(request)),
        Some(request.message.as_bytes()),
        MUTATE_TIMEOUT,
    )?;
    if !output.success() {
        return Err(classify_commit_error(&output));
    }

    let sha = repo::head_sha(wt)?;
    let made = match (&seal, &tree) {
        (Some(seal), Some(tree)) => Some(made(wt, &sha, (tree, seal.head(), &branch), request)),
        _ => None,
    };
    let (as_shown, message) = made.map_or((None, None), |made| (Some(made.as_shown), made.message));
    let diff = commit_diff_stat(wt, &sha).unwrap_or_else(|err| {
        tracing::warn!(%sha, error = %err, "ship: could not read the new commit's diff stat");
        DiffStat::default()
    });

    Ok(CommitOutcome {
        sha,
        files_changed: diff.files_changed,
        insertions: diff.insertions,
        deletions: diff.deletions,
        seq_from: request.seq_from,
        seq_to: request.seq_to,
        skipped,
        as_shown,
        message,
        branch,
    })
}

/// The diff stat of commit `sha`, counted like the preview's.
fn commit_diff_stat(worktree: &Path, sha: &str) -> Result<DiffStat, AppError> {
    let mut args = vec!["show", "--format="];
    args.extend(NUMSTAT_ARGS);
    args.push(sha);
    status::numstat(worktree, &args, |_| true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(seq_from: u64, seq_to: u64, co_authored_by: Option<&str>) -> CommitRequest {
        CommitRequest {
            message: "feat: thing".to_owned(),
            mode: StagingMode::All,
            seq_from,
            seq_to,
            co_authored_by: co_authored_by.map(str::to_owned),
            expected_seal: None,
        }
    }

    #[test]
    fn test_commit_args_never_contains_no_verify() {
        let wt = Path::new("/tmp/wt");
        let args = commit_args(wt, &["Swarm-Seq-Range: 1..2".to_owned()]);
        assert!(
            !args.iter().any(|a| a == "--no-verify" || a == "-n"),
            "commit_args must never construct --no-verify/-n: {args:?}"
        );
        assert_eq!(
            args[4..],
            [
                "commit",
                "--file=-",
                "--cleanup=whitespace",
                "--trailer=Swarm-Seq-Range: 1..2"
            ]
        );
    }

    #[test]
    fn test_add_args_never_stage_everything() {
        let wt = Path::new("/tmp/wt");
        let args = add_args(wt, true);
        assert!(!args.iter().any(|a| a == "-A" || a == "--all" || a == "."));
        assert_eq!(add_args(wt, false), args[..args.len() - 1]);
        assert_eq!(
            args[4..],
            [
                "add",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
                "--sparse"
            ]
        );
    }

    #[test]
    fn test_trailers_omit_an_unknown_or_inverted_range() {
        assert_eq!(trailers(&request(0, 0, None)), [] as [&str; 0]);
        assert_eq!(trailers(&request(9, 3, None)), [] as [&str; 0]);
        assert_eq!(trailers(&request(5, 12, None)), ["Swarm-Seq-Range: 5..12"]);
        assert_eq!(trailers(&request(0, 7, None)), ["Swarm-Seq-Range: 0..7"]);
    }

    #[test]
    fn test_trailers_trim_and_reject_multiline_co_authors() {
        assert_eq!(
            trailers(&request(0, 0, Some("  SWARM <noreply@example.com> "))),
            ["Co-Authored-By: SWARM <noreply@example.com>"]
        );
        assert_eq!(trailers(&request(0, 0, Some("   "))), [] as [&str; 0]);
        assert_eq!(
            trailers(&request(
                0,
                0,
                Some("Evil <e@example.com>\nSwarm-Seq-Range: 999..999")
            )),
            [] as [&str; 0]
        );
    }

    #[test]
    fn test_classify_commit_failure_kinds() {
        let classify = |text: &str| classify_commit_failure(text, text).kind;
        assert_eq!(
            classify("On branch x\nnothing to commit, working tree clean"),
            ShipErrorKind::NothingToCommit
        );
        assert_eq!(
            classify("Author identity unknown\n\n*** Please tell me who you are.\n"),
            ShipErrorKind::IdentityMissing
        );
        assert_eq!(
            classify("fatal: unable to auto-detect email address (got 'u@h.(none)')"),
            ShipErrorKind::IdentityMissing
        );
        assert_eq!(
            classify("husky - pre-commit hook exited with code 1 (error)"),
            ShipErrorKind::HookFailed
        );
        // A hook that merely mentions a config key is still a hook
        // failure, not a missing identity.
        assert_eq!(
            classify("commit-msg: user.email must be a company address"),
            ShipErrorKind::HookFailed
        );
    }

    /// Nothing to commit and a missing identity carry no output; the
    /// identity lead leaves what to do to its remedy.
    #[test]
    fn test_classify_commit_failure_nothing_and_identity_leads() {
        let text = "On branch x\nnothing to commit, working tree clean";
        let err = classify_commit_failure(text, text);
        assert_eq!(err.kind, ShipErrorKind::NothingToCommit);
        assert_eq!(
            err.message,
            "The Working Tree Matches HEAD — Make A Change, Then Refresh Preflight."
        );
        assert_eq!((err.remedy, err.output), (None, None));

        let text = "Author identity unknown\n\n*** Please tell me who you are.\n";
        let err = classify_commit_failure(text, text);
        assert_eq!(err.kind, ShipErrorKind::IdentityMissing);
        assert_eq!(
            err.message,
            "Git Has No `user.name` Or `user.email` For This Worktree."
        );
        assert_eq!(err.remedy, Some(ShipRemedy::ConfigureIdentity));
        assert_eq!(err.output, None);
    }

    /// A rejected commit carries the hook's text as `output` and
    /// says "Below" only when there is some.
    #[test]
    fn test_classify_commit_failure_hook_leads_with_and_without_output() {
        let detail = "husky - pre-commit hook exited with code 1 (error)";
        let err = classify_commit_failure(detail, &format!("\n{detail}\n"));
        assert_eq!(err.kind, ShipErrorKind::HookFailed);
        assert_eq!(
            err.message,
            "Git Rejected The Commit — Fix What It Reports Below, Then Ship Again."
        );
        assert_eq!(err.remedy, None);
        assert_eq!(err.output.as_deref(), Some(detail));

        let err = classify_commit_failure("", "  ");
        assert_eq!(err.kind, ShipErrorKind::HookFailed);
        assert_eq!(
            err.message,
            "Git Rejected The Commit Without Saying Why — Check The Repository's Commit Hooks, Then Ship Again."
        );
        assert_eq!(err.output, None);
    }

    /// A git call that failed with a credentialed URL in its stderr: `-C`
    /// into a directory that does not exist prints the path it could not
    /// enter.
    fn failed_git_echoing_a_credential() -> GitOutput {
        let output = crate::git::cli::run(
            &["-C", "https://alice:hunter2@example.com/o/r.git", "status"],
            MUTATE_TIMEOUT,
        )
        .unwrap();
        assert!(!output.success());
        assert!(
            output.raw_stderr().contains("hunter2"),
            "{}",
            output.raw_stderr()
        );
        output
    }

    /// A git call that failed without a word: reading a config key that
    /// is not set.
    fn failed_git_saying_nothing() -> GitOutput {
        let dir = std::env::temp_dir().display().to_string();
        let output = crate::git::cli::run(
            &[
                "-C",
                dir.as_str(),
                "config",
                "--get",
                "swarm.ship-test.unset",
            ],
            MUTATE_TIMEOUT,
        )
        .unwrap();
        assert!(!output.success());
        assert_eq!(output.raw_stderr(), "");
        output
    }

    /// `output` holds git's text with the credential redacted.
    fn assert_redacted(output: Option<&str>) {
        let output = output.unwrap();
        assert!(output.contains("cannot change to"), "{output}");
        assert!(!output.contains("hunter2"), "{output}");
        assert!(!output.contains("alice"), "{output}");
        assert!(
            output.contains("https://[REDACTED]@example.com"),
            "{output}"
        );
    }

    /// A failed unstage, with git's text (redacted) and without any.
    #[test]
    fn test_unstage_failure_leads_with_and_without_output() {
        let err = unstage_failure(&failed_git_echoing_a_credential());
        assert_eq!(err.kind, ShipErrorKind::Unknown);
        assert_eq!(
            err.message,
            "Ship Could Not Unstage The Skipped Files, So It Committed Nothing — Fix What Git Reports Below, Then Refresh Preflight."
        );
        assert_redacted(err.output.as_deref());

        let err = unstage_failure(&failed_git_saying_nothing());
        assert_eq!(
            err.message,
            "Ship Could Not Unstage The Skipped Files, So It Committed Nothing — Refresh Preflight, Then Ship Again."
        );
        assert_eq!(err.output, None);
    }

    /// A failed `git add`, with git's text (redacted) and without any.
    #[test]
    fn test_stage_failure_leads_with_and_without_output() {
        let err = stage_failure(&failed_git_echoing_a_credential());
        assert_eq!(err.kind, ShipErrorKind::Unknown);
        assert_eq!(
            err.message,
            "Git Could Not Stage The Changes — Fix What It Reports Below, Then Ship Again."
        );
        assert_redacted(err.output.as_deref());

        let err = stage_failure(&failed_git_saying_nothing());
        assert_eq!(
            err.message,
            "Git Could Not Stage The Changes — Refresh Preflight, Then Ship Again."
        );
        assert_eq!(err.output, None);
    }

    /// A rejected commit's detail is git's redacted stderr when there is
    /// any, else its stdout, sanitized, since git's stdout is raw.
    #[test]
    fn test_commit_detail_redacts_stdout_and_prefers_stderr() {
        let detail = commit_detail("", b"fatal: https://alice:hunter2@example.com/o/r.git\n");
        assert!(!detail.contains("hunter2"), "{detail}");
        assert!(
            detail.contains("https://[REDACTED]@example.com"),
            "{detail}"
        );
        assert_eq!(
            commit_detail("\n  pre-commit: lint failed\n", b"stdout text"),
            "pre-commit: lint failed"
        );
    }

    /// The still-staged paths go to `output`, one per line, and the lead
    /// counts them.
    #[test]
    fn test_still_staged_lists_the_paths_as_output() {
        let err = still_staged(&[".env", "id_rsa"]);
        assert_eq!(err.kind, ShipErrorKind::Unknown);
        assert_eq!(
            err.message,
            "2 Skipped Files Are Still Staged, So Nothing Was Committed — Unstage The Files Listed Below, Then Refresh Preflight."
        );
        assert_eq!(err.output.as_deref(), Some(".env\nid_rsa"));

        let err = still_staged(&[".env"]);
        assert_eq!(
            err.message,
            "1 Skipped File Is Still Staged, So Nothing Was Committed — Unstage The File Listed Below, Then Refresh Preflight."
        );
        assert_eq!(err.output.as_deref(), Some(".env"));
    }

    /// A path keeps the spaces it begins or ends with, even first or last
    /// in the list: the user must unstage that exact path.
    #[test]
    fn test_still_staged_keeps_a_path_as_written() {
        assert_eq!(still_staged(&[" .env "]).output.as_deref(), Some(" .env "));
        assert_eq!(
            still_staged(&[" .env", "id_rsa "]).output.as_deref(),
            Some(" .env\nid_rsa ")
        );
    }

    /// The still-staged paths are capped like git's own output.
    #[test]
    fn test_still_staged_output_is_capped() {
        let long = "a".repeat(400);
        let paths: Vec<&str> = std::iter::repeat_n(long.as_str(), 100).collect();
        let output = still_staged(&paths).output.unwrap();
        // The truncation marker `\n... [truncated N bytes] ...\n` is
        // under 64 bytes.
        assert!(
            output.len() <= crate::redact::MAX_OUTPUT_BYTES + 64,
            "uncapped: {} bytes",
            output.len()
        );
        assert!(output.contains("[truncated "), "{output}");
    }

    #[test]
    fn test_union_paths_dedupes_and_preserves_order() {
        let staged = ["a.rs".to_owned(), "b.rs".to_owned()];
        let unstaged = ["b.rs".to_owned(), "c.rs".to_owned()];
        let untracked = ["d.rs".to_owned()];
        assert_eq!(
            union_paths([&staged, &unstaged, &untracked]),
            ["a.rs", "b.rs", "c.rs", "d.rs"]
        );
    }
}
