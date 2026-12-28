//! [`preflight`]: everything the Ship tab shows before anything is
//! staged, and whether shipping is allowed at all.

use std::collections::HashSet;
use std::path::Path;

use serde::Serialize;
use uuid::Uuid;

use super::commit::{StagingMode, deletions, size_basis, staging_candidates};
use super::deny::{self, SkippedFile};
use super::elsewhere::Elsewhere;
use super::seal::{self, Has, Seal, Unpushed, UnpushedCommit};
use super::status::{self, DiffStat, NUMSTAT_ARGS, StatusSnapshot};
use super::{
    NOT_A_WORKTREE, PRIMARY_CHECKOUT, ShipError, git, is_protected_branch, many_push_urls,
    preview_remote, push_urls, resolve_base_branch, single_value, worktree_that_belongs,
};
use crate::error::AppError;
use crate::git::cli::{READ_TIMEOUT, SCAN_TIMEOUT};
use crate::git::{remote, repo};
use crate::worker::registry::{WorkerId, WorkerRegistry};

/// The ship preflight for one worker — `git_ship_preflight`'s IPC result,
/// which the frontend validates with `ShipPreflightSchema`
/// (`src/store/types.ts`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShipPreflight {
    /// The worker.
    pub worker_id: Uuid,
    /// The branch checked out now (the recorded isolation branch when
    /// `HEAD` is detached).
    pub branch: String,
    /// The branch a compare page targets — see `resolve_base_branch`.
    pub base_branch: String,
    /// `origin`'s push URL — where `git push origin` sends, which can
    /// differ from the fetch URL — credentials redacted. Every push URL,
    /// comma-separated, when there are several (a blocker then).
    pub remote: Option<String>,
    /// The push URL's host; `None` unless there is exactly one push URL.
    pub host: Option<String>,
    /// `true` when `host` looks like GitHub/GHES, so
    /// [`super::compare_url`] can succeed. The UI disables *only* the
    /// "Open Compare Page" action on `false`, leaving Commit Only and
    /// Commit + Push available (see [`remote::looks_like_github_host`]).
    pub host_supports_compare: bool,
    /// The upstream branch, once the branch has been pushed.
    pub upstream: Option<String>,
    /// Commits not yet on the upstream — or, before the first push,
    /// commits since the worktree's base commit.
    pub ahead: u32,
    /// Upstream commits the branch doesn't have (`0` without one).
    pub behind: u32,
    /// Paths with staged changes.
    pub staged: Vec<String>,
    /// Tracked paths with unstaged changes.
    pub unstaged: Vec<String>,
    /// Untracked files.
    pub untracked: Vec<String>,
    /// Files the deny list will keep out of the commit, for `mode`.
    pub skipped: Vec<SkippedFile>,
    /// What the commit would change, for `mode`.
    pub diff_stat: DiffStat,
    /// `true` only when `blockers` is empty.
    pub can_ship: bool,
    /// Title Case reasons shipping is refused.
    pub blockers: Vec<String>,
    /// The commit checked out; `None` on a branch without one.
    pub head_sha: Option<String>,
    /// The digest of what a commit in `mode` would hold. A caller that shows the
    /// changes *after* it has this gives it back as
    /// [`CommitRequest::expected_seal`](super::CommitRequest::expected_seal).
    pub seal: String,
    /// What the commit takes away beside the files that are not skipped: a
    /// removal that is staged is committed whatever the deny list says of the
    /// name (`git rm --cached .env`, the old name of a file that was renamed into
    /// one that is skipped).
    pub gone: Vec<String>,
    /// The newest commits that a push would send and that no branch of `origin` has,
    /// also those older than the worktree. When `origin` is pushed to another repository than it is fetched
    /// from, they are all that `HEAD` has.
    pub unpushed: Vec<UnpushedCommit>,
    /// Whether more of them wait.
    pub unpushed_more: bool,
    /// The commits that a push would send beside those, because another branch of
    /// `origin` has them and the thread's own does not.
    pub unpushed_elsewhere: Elsewhere,
}

/// Computes the ship preflight for `id`, evaluated for staging `mode`
/// (the deny-list preview and diff stat mirror what [`super::stage_and_commit`]
/// would commit in that mode): branch, remote and tracking state,
/// working-tree status, and nine refusal conditions as Title Case
/// `blockers` — the path is not the worktree's toplevel, the primary
/// checkout, a detached `HEAD`, `branch == baseBranch`, a protected
/// branch, no `origin` remote, an `origin` with more than one push URL,
/// unresolved merge conflicts, and nothing to ship at all. None of them
/// makes this function fail; `canShip` is `true` only when `blockers` is
/// empty.
///
/// # Errors
///
/// * [`super::ShipErrorKind::WorkerNotFound`] /
///   [`super::ShipErrorKind::NoWorktree`] — as
///   [`super::worktree_info_for_worker`].
/// * [`super::ShipErrorKind::Unknown`] / [`super::ShipErrorKind::Timeout`]
///   — `git status` itself failed (e.g. the worktree was deleted).
/// * [`super::ShipErrorKind::Unknown`] — the worktree does not belong to its
///   repository any more ([`crate::git::belongs`]), or a repository inside it
///   leads git to another machine (`status::stays_on_this_machine`).
/// * [`super::ShipErrorKind::Unknown`] / [`super::ShipErrorKind::Timeout`]
///   — the seal could not be taken, or the commits that wait to be pushed
///   could not be listed.
/// * [`super::ShipErrorKind::Unknown`] / [`super::ShipErrorKind::Timeout`]
///   — with no upstream, the commit count since the base commit failed
///   (e.g. that commit no longer exists).
/// * [`super::ShipErrorKind::Unknown`] / [`super::ShipErrorKind::Timeout`]
///   — `git remote get-url --push --all origin` failed other than for a
///   missing remote.
/// * [`super::ShipErrorKind::Unknown`] / [`super::ShipErrorKind::Timeout`]
///   — in [`StagingMode::Staged`] only, measuring the staged files' index
///   blobs for the size rule failed: `git ls-files --stage` or `git
///   cat-file --batch-check` failed, or printed output not in its
///   documented shape (fail closed: an unmeasured blob never passes).
///
/// Each `Unknown` / `Timeout` pair is [`AppError::GitTimeout`] (`Timeout`)
/// or any other [`AppError`] (`Unknown`, `git` failing to spawn among
/// them). [`StagingMode::All`] measures working-tree files, which never
/// fails, and a failed tracked diff stat is logged, never an error.
pub fn preflight(
    registry: &WorkerRegistry,
    id: WorkerId,
    mode: StagingMode,
) -> Result<ShipPreflight, ShipError> {
    let info = worktree_that_belongs(registry, id)?;
    let wt = info.worktree_path.as_path();

    let mut blockers = Vec::new();

    match repo::locate(wt) {
        Ok(location) => {
            if !location.is_toplevel(wt) {
                blockers.push(NOT_A_WORKTREE.to_owned());
            }
            if location.is_primary_checkout() {
                blockers.push(PRIMARY_CHECKOUT.to_owned());
            }
        }
        // Unverifiable counts as both: never assume safe.
        Err(_) => blockers.extend([NOT_A_WORKTREE.to_owned(), PRIMARY_CHECKOUT.to_owned()]),
    }

    status::stays_on_this_machine(wt)?;
    let snapshot = StatusSnapshot::read(wt)?;

    let branch = snapshot.head.clone().unwrap_or_else(|| {
        blockers.push("Worktree Is In A Detached HEAD State — Nothing To Ship From.".to_owned());
        info.branch.clone()
    });
    let base_branch = resolve_base_branch(&info.repo_root);
    if branch == base_branch {
        blockers.push(format!(
            "Branch `{branch}` Is The Same As The Base Branch — Nothing To Compare."
        ));
    }
    if is_protected_branch(&branch) {
        blockers.push(format!(
            "Branch `{branch}` Is Protected — Ship Refuses To Push Directly To It."
        ));
    }

    let push_urls = push_urls(wt, "origin")?;
    let push_url = match push_urls.as_slice() {
        [] => {
            blockers.push("No `origin` Remote Configured — Add One Before Shipping.".to_owned());
            None
        }
        [url] => Some(url.as_str()),
        many => {
            blockers.push(many_push_urls(many.len()));
            None
        }
    };
    let remote = preview_remote(&push_urls);
    let host = push_url.and_then(remote::parse).map(|parsed| parsed.host);
    let host_supports_compare = host.as_deref().is_some_and(remote::looks_like_github_host);

    // `branch.ab` is absent before the first push, and when the
    // upstream branch was deleted: count from the base commit then.
    let upstream = snapshot.upstream.clone();
    let (ahead, behind) = match snapshot.ahead_behind {
        Some(counts) => counts,
        None => (ahead_since_base(wt, &info.base_commit)?, 0),
    };

    let conflicts = snapshot.unmerged().count();
    if conflicts > 0 {
        blockers.push(format!(
            "{conflicts} File(s) Have Unresolved Merge Conflicts — Resolve Them Before Shipping."
        ));
    }

    let classified = snapshot.classify();
    if classified.staged.is_empty()
        && classified.unstaged.is_empty()
        && classified.untracked.is_empty()
        && ahead == 0
    {
        blockers.push(
            "Nothing To Ship — The Working Tree Is Clean And There's Nothing To Push.".to_owned(),
        );
    }

    // Mode-aware through `staging_candidates`, the set `stage_and_commit`
    // acts on: "all" previews the full union it would stage; "staged"
    // previews only the index.
    let untracked: HashSet<&str> = classified.untracked.iter().map(String::as_str).collect();
    let candidates = staging_candidates(&classified, mode);
    let (survivors, skipped) = deny::partition(
        wt,
        candidates,
        &untracked,
        &deletions(&snapshot, mode),
        size_basis(mode),
    )?;
    let diff_stat = preview_diff_stat(wt, mode, &snapshot, &survivors, &skipped, &untracked);
    let sealed = seal::sealed_paths(&snapshot, &survivors);
    let gone = seal::gone(&snapshot)
        .difference(&sealed)
        .map(|&path| path.to_owned())
        .collect();
    let seal = Seal::take(wt, &snapshot, mode, &sealed)?.to_string();
    let waiting = match &snapshot.oid {
        Some(oid) => {
            // The refs of `origin` tell of the place that is fetched from.
            let fetched = git(wt, &["remote", "get-url", "origin"], READ_TIMEOUT)?;
            let is_one_place = push_url
                .zip(single_value(&fetched))
                .is_some_and(|(push, fetch)| remote::same_repository(push, &fetch));
            // Without one address to push to nothing goes anywhere, and a page that
            // says so needs no list of all that the repository has.
            let has = if is_one_place || push_url.is_none() {
                Has::Origin {
                    base_commit: &info.base_commit,
                    branches: [&branch, &base_branch],
                }
            } else {
                Has::Unknown
            };
            seal::unpushed(wt, oid, &has)?
        }
        None => Unpushed {
            commits: Vec::new(),
            more: false,
            elsewhere: Elsewhere::nothing(),
        },
    };

    Ok(ShipPreflight {
        worker_id: id,
        branch,
        base_branch,
        remote,
        host,
        host_supports_compare,
        upstream,
        ahead,
        behind,
        staged: classified.staged,
        unstaged: classified.unstaged,
        untracked: classified.untracked,
        skipped,
        diff_stat,
        can_ship: blockers.is_empty(),
        blockers,
        head_sha: snapshot.oid,
        seal,
        gone,
        unpushed: waiting.commits,
        unpushed_more: waiting.more,
        unpushed_elsewhere: waiting.elsewhere,
    })
}

/// Commits reachable from `HEAD` but not from `base_commit` — the
/// `ahead` count of a branch with no (live) upstream. A failed count is
/// an error, never a `0` that would claim "Nothing To Ship".
fn ahead_since_base(worktree: &Path, base_commit: &str) -> Result<u32, AppError> {
    let range = format!("{base_commit}..HEAD");
    let output = git(worktree, &["rev-list", "--count", &range], SCAN_TIMEOUT)?;
    single_value(&output)
        .and_then(|count| count.parse().ok())
        .ok_or_else(|| {
            AppError::Git(format!(
                "`git rev-list --count {range}` failed: {}",
                output.stderr.trim()
            ))
        })
}

/// The diff stat of what [`super::stage_and_commit`] would commit:
/// tracked survivors from one numstat query — `diff HEAD` (index and
/// working tree) in "all" mode, `diff --cached` (the index alone) in
/// "staged" mode — plus, in "all" mode, each untracked survivor counted
/// from disk (a "staged" commit never reads the copy on disk).
///
/// Two kinds of `skipped` path still change the commit, because skipping
/// a file never undoes a deletion that is in the index. A denied copy on
/// disk of a file whose deletion is staged (`git rm --cached .env`) leaves
/// that deletion to be committed. A denied destination of a staged rename
/// is unstaged, but its source's deletion stays in the index. Both
/// deletions are counted.
///
/// Best effort: a failed query logs a warning and leaves the tracked part at zero.
fn preview_diff_stat(
    worktree: &Path,
    mode: StagingMode,
    snapshot: &StatusSnapshot,
    survivors: &[String],
    skipped: &[SkippedFile],
    untracked: &HashSet<&str>,
) -> DiffStat {
    let (from_disk, tracked): (HashSet<&str>, HashSet<&str>) = survivors
        .iter()
        .map(String::as_str)
        .partition(|path| mode == StagingMode::All && untracked.contains(path));
    let mut counted = tracked;
    let rename_sources: Vec<&str> = snapshot.rename_sources_of(&counted).collect();
    counted.extend(rename_sources);

    let denied: HashSet<&str> = skipped.iter().map(|file| file.path.as_str()).collect();
    if mode == StagingMode::All {
        counted.extend(snapshot.staged_deletions().intersection(&denied));
    }
    counted.extend(
        snapshot
            .entries
            .iter()
            .filter(|entry| entry.index == b'R' && denied.contains(entry.path.as_str()))
            .filter_map(|entry| entry.orig_path.as_deref())
            .filter(|source| !from_disk.contains(source)),
    );

    let mut args = vec![
        "diff",
        match mode {
            StagingMode::All => "HEAD",
            StagingMode::Staged => "--cached",
        },
    ];
    args.extend(NUMSTAT_ARGS);
    // `--` ends the revisions: without it a file named `HEAD` at the
    // worktree root makes `HEAD` ambiguous and git exits 128.
    args.push("--");
    let count = |args: &[&str], counted: &HashSet<&str>| {
        if counted.is_empty() {
            return DiffStat::default();
        }
        status::numstat(worktree, args, |path| counted.contains(path)).unwrap_or_else(|err| {
            tracing::warn!(error = %err, "ship: preflight could not read the tracked diff stat");
            DiffStat::default()
        })
    };
    // `diff HEAD` takes these for deleted.
    let from_index = counted
        .extract_if(|path| snapshot.left_out.contains(*path))
        .collect();
    let mut stat = count(&args, &counted);
    args[1] = "--cached";
    stat += count(&args, &from_index);
    for path in from_disk {
        status::add_untracked(&mut stat, worktree, path);
    }
    stat
}
