//! [`push`] and [`compare_url`]: publishing a worker's branch and the
//! prefilled compare page for it.

use std::path::Path;

use serde::Serialize;

use super::error::output_text;
use super::{
    RepoLocks, ShipError, ShipErrorKind, ShipRemedy, ShipWorktreeInfo, guard_not_primary_checkout,
    is_protected_branch, mutate, preview_remote, push_urls, resolve_base_branch,
    resolve_live_branch, run_mutation, worktree_that_belongs,
};
use crate::error::AppError;
use crate::git::cli::{PUSH_TIMEOUT, READ_TIMEOUT, args_in};
use crate::git::remote;
use crate::git::repo;
use crate::worker::registry::{PushRecord, WorkerId, WorkerRegistry};

/// What the caller showed before the push: comparisons, never a source. A `None`
/// is not compared.
#[derive(Debug, Clone, Copy, Default)]
pub struct Expected<'a> {
    /// The `ShipPreflight.remote`.
    pub remote: Option<&'a str>,
    /// The branch checked out.
    pub branch: Option<&'a str>,
    /// Its tip.
    pub sha: Option<&'a str>,
}

/// A push [`push`] made — `git_push`'s IPC result, which the frontend
/// validates with `PushOutcomeSchema` (`src/store/types.ts`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushOutcome {
    /// The remote-tracking ref pushed to (`origin/<branch>`).
    pub pushed_ref: String,
    /// The remote pushed to (`origin`).
    pub remote: String,
    /// The ref updated on that remote (`refs/heads/<branch>`).
    pub remote_ref: String,
    /// The commit pushed: the tip of the branch checked out when [`push`]
    /// ran, as it resolved it — never a caller-supplied value — and,
    /// because the push carries exactly this sha, the commit the remote
    /// ref now points at.
    pub sha: String,
}

/// Argv for `git push --no-follow-tags --no-recurse-submodules
/// --end-of-options origin <sha>:refs/heads/<branch>` — fixed shape, with no
/// `--force`/`-f`/`--force-with-lease` or `--no-verify` token. The two `--no-`
/// options overrule `push.followTags` and `push.recurseSubmodules` in
/// somebody's configuration, which would send tags and the commits of other
/// repositories that no preview has named. The source
/// is the commit id itself, never a branch name, so what the remote
/// receives is the commit that was read, whatever lands on the branch
/// afterwards. A refspec starting with `+` would force the update; the
/// source is a hex object id (checked by [`is_object_id`] before this
/// runs), so it cannot start with `+`, and the fully qualified
/// destination makes a leading `+` in `branch` part of the literal ref
/// name, so a branch named `+main` cannot force-update `main`.
/// `--end-of-options` keeps an option-shaped branch (`--all`, `--force`)
/// an operand. The fixed shape is pinned by
/// `test_push_args_never_contains_force`, the option-shaped branch by
/// `test_push_args_keep_option_shaped_branch_a_refspec`, the `+` branch by
/// `test_push_args_force_marker_branch_is_a_literal_ref`.
///
/// There is deliberately no `--set-upstream`: git records an upstream only
/// for a refspec whose source is a local branch, so [`set_upstream_args`]
/// does it after the push.
fn push_args(worktree: &Path, sha: &str, branch: &str) -> Vec<String> {
    let refspec = format!("{sha}:refs/heads/{branch}");
    args_in(
        worktree,
        &[
            "push",
            "--no-follow-tags",
            "--no-recurse-submodules",
            "--end-of-options",
            "origin",
            &refspec,
        ],
    )
}

/// Argv for `git branch --set-upstream-to=refs/remotes/origin/<branch>
/// --end-of-options <branch>` — makes `branch` track the remote-tracking
/// ref the push just updated, which preflight's ahead/behind counts read.
/// The full ref name keeps a local branch literally named `origin/<branch>`
/// from making the short name ambiguous.
fn set_upstream_args(worktree: &Path, branch: &str) -> Vec<String> {
    let upstream = format!("--set-upstream-to=refs/remotes/origin/{branch}");
    args_in(worktree, &["branch", &upstream, "--end-of-options", branch])
}

/// `true` for a full SHA-1 or SHA-256 object id in lowercase hex — the
/// only shape [`push_args`] accepts as a refspec source.
pub(super) fn is_object_id(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// stderr phrases of a credential failure, lowercase. Specific phrases
/// only: a bare "403" or "permission denied" also appears in unrelated
/// rejections (a branch name, a hook's own message).
const AUTH_FAILURE_PHRASES: &[&str] = &[
    "authentication failed",
    "could not read username",
    "could not read password",
    "terminal prompts disabled",
    "the requested url returned error: 401",
    "the requested url returned error: 403",
    "permission denied (publickey",
    "invalid username or password",
    "invalid username or token",
    "http basic: access denied",
    "password authentication is not supported",
    "support for password authentication was removed",
];

/// Maps a failed `git push` to a [`ShipError`]: `raw_stderr` is matched
/// against, `surfaced_stderr` (redacted) becomes the error's `output`.
/// The lead never quotes git.
fn classify_push_error(raw_stderr: &str, surfaced_stderr: &str) -> ShipError {
    let output = output_text(surfaced_stderr);
    let lower = raw_stderr.to_lowercase();
    let non_fast_forward = lower.lines().any(|line| {
        line.contains("[rejected]")
            && ["(non-fast-forward)", "(fetch first)", "(stale info)"]
                .iter()
                .any(|reason| line.contains(reason))
    });
    if non_fast_forward {
        return ShipError::new(
            ShipErrorKind::PushRejected,
            "`origin` Has Commits This Branch Doesn't.",
        )
        .with_remedy(ShipRemedy::FetchAndRebase)
        .with_output(output);
    }
    // GitHub: "remote: Permission to <owner>/<repo>.git denied to <user>."
    let permission_denied_to_user = lower
        .lines()
        .any(|line| line.contains("permission to ") && line.contains(" denied to "));
    if permission_denied_to_user
        || AUTH_FAILURE_PHRASES
            .iter()
            .any(|phrase| lower.contains(phrase))
    {
        return ShipError::new(
            ShipErrorKind::AuthExpired,
            "Git Could Not Authenticate With `origin`.",
        )
        .with_remedy(ShipRemedy::ReAuthenticate)
        .with_output(output);
    }
    let lead = if output.is_some() {
        "Git Refused The Push — Fix What It Reports Below, Then Ship Again."
    } else {
        "Git Refused The Push Without Saying Why — Refresh Preflight, Then Ship Again."
    };
    ShipError::new(ShipErrorKind::Unknown, lead).with_output(output)
}

/// Pushes the tip of the worker's current branch to `origin`'s branch of
/// the same name — fixed argv (see `push_args`), never force, hooks always
/// run — and records the upstream. Runs the primary-checkout guard
/// first; `branch` is the one checked out **now** (never the stored
/// `WorkerHandle.branch`, which a rename makes stale). Each git call runs
/// under `repo_locks`, like [`super::stage_and_commit`]'s mutations.
///
/// Resolves the sha of `refs/heads/<branch>` itself and pushes that exact
/// commit, so a commit
/// that lands on the branch afterwards is not pushed and
/// [`PushOutcome::sha`] is what the remote received. This also makes
/// `push` safe to call with **no** fresh commit: a worker with unpushed
/// commits (`ShipPreflight.ahead > 0`, e.g. from an earlier "Commit
/// Only") goes straight here.
///
/// `expected` is what the caller showed. It is only compared, and never what
/// is pushed. A `branch` that is not the one checked out now, or a `sha` that
/// is not its tip, is [`ShipErrorKind::Changed`] before anything is sent.
/// `remote` is the `ShipPreflight.remote` (redacted push URL). When it is given, `origin`'s push URLs are
/// re-read in the same lock hold, immediately before the push, and must
/// still redact to it, so an `origin` re-pointed after the preview is
/// refused ([`RepoLocks`] does not serialize a re-point by another
/// process in the moment between that read and git's own lookup).
/// Each comparison is skipped for a `None` (a caller that predates it).
///
/// # Errors
///
/// * [`ShipErrorKind::WorkerNotFound`] / [`ShipErrorKind::NoWorktree`] —
///   as [`super::worktree_info_for_worker`].
/// * [`ShipErrorKind::PrimaryCheckout`] — the guard fired.
/// * [`ShipErrorKind::InvalidBranch`] — detached `HEAD`, a protected
///   branch, or the base branch.
/// * [`ShipErrorKind::Changed`] — the branch is no longer the expected one.
/// * [`ShipErrorKind::NoRemote`] — no `origin` remote configured.
/// * [`ShipErrorKind::PushRejected`] — `origin` has more than one push
///   URL, so `git push origin` would send the branch to every one of them;
///   `origin`'s push URL no longer matches `expected.remote`
///   (`ORIGIN_CHANGED`); or the remote refused a non-fast-forward (the
///   one with a remedy).
/// * [`ShipErrorKind::AuthExpired`] / [`ShipErrorKind::Timeout`] /
///   [`ShipErrorKind::Unknown`] — the push itself failed, or reading the
///   live branch or the `origin` remote did.
/// * [`ShipErrorKind::Unknown`] — the worktree does not belong to its
///   repository any more ([`crate::git::belongs`]).
pub fn push(
    registry: &WorkerRegistry,
    repo_locks: &RepoLocks,
    id: WorkerId,
    expected: Expected<'_>,
) -> Result<PushOutcome, ShipError> {
    let info = worktree_that_belongs(registry, id)?;
    let wt = info.worktree_path.as_path();

    guard_not_primary_checkout(wt)?;
    let branch = resolve_live_branch(wt)?;
    if is_protected_branch(&branch) {
        return Err(ShipError::new(
            ShipErrorKind::InvalidBranch,
            format!(
                "Branch `{branch}` Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight."
            ),
        ));
    }
    if branch == resolve_base_branch(&info.repo_root) {
        return Err(ShipError::new(
            ShipErrorKind::InvalidBranch,
            format!(
                "Branch `{branch}` Is The Base Branch, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight."
            ),
        ));
    }
    let sha = resolve_push_sha(wt, &branch)?;
    if expected.branch.is_some_and(|shown| shown != branch)
        || expected.sha.is_some_and(|shown| shown != sha)
    {
        return Err(ShipError::new(
            ShipErrorKind::Changed,
            "The Branch Moved After You Read It, So Nothing Was Pushed — Read The Changes Again, Then Ship.",
        ));
    }
    push_commit(registry, id, repo_locks, &info, &branch, &sha, expected)
}

/// The [`ShipErrorKind::PushRejected`] lead for an `origin` whose push
/// URL changed between the preview and the push.
const ORIGIN_CHANGED: &str = "The `origin` Push URL Changed After The Preview, So Nothing Was Pushed — Refresh Preflight To Review The New Destination.";

/// The lead for a repository with no `origin` remote, at push and compare
/// time.
const NO_ORIGIN: &str =
    "The Repository Has No `origin` Remote To Push To — Add One, Then Refresh Preflight.";

/// The lead for an `origin` with `count` push URLs, at push time
/// ([`ShipErrorKind::PushRejected`]) and compare time
/// ([`ShipErrorKind::NonGitHubHost`]).
fn several_push_urls(count: usize) -> String {
    format!(
        "Remote `origin` Has {count} Push URLs, So One Push Would Go To All Of Them — Keep One Push URL, Then Refresh Preflight."
    )
}

/// Where `git push origin` would send, checked before it runs: exactly
/// one push URL in `urls` ([`super::push_urls`] of `origin`) and, with
/// `expected_remote`, the one the preview showed ([`preview_remote`]).
fn check_destination(urls: &[String], expected_remote: Option<&str>) -> Result<(), ShipError> {
    match urls {
        [] => Err(ShipError::new(ShipErrorKind::NoRemote, NO_ORIGIN)),
        [_] => match expected_remote {
            Some(expected) if preview_remote(urls).as_deref() != Some(expected) => {
                Err(ShipError::new(ShipErrorKind::PushRejected, ORIGIN_CHANGED))
            }
            _ => Ok(()),
        },
        many => Err(ShipError::new(
            ShipErrorKind::PushRejected,
            several_push_urls(many.len()),
        )),
    }
}

/// The tip of `refs/heads/<branch>` — the commit [`push`] sends. Resolved
/// from the branch it already read, never from `HEAD`: an agent that
/// switches branches between the two reads would otherwise get another
/// branch's tip pushed to `branch`.
pub(super) fn resolve_push_sha(wt: &Path, branch: &str) -> Result<String, AppError> {
    repo::rev_parse(wt, &format!("refs/heads/{branch}"))
}

/// Pushes commit `sha` to `origin`'s `branch` (non-force: a
/// non-fast-forward is [`ShipErrorKind::PushRejected`]) from `info`'s
/// worktree, then points `branch`'s upstream at `origin/<branch>`. Each
/// git call runs under `repo_locks`; `origin`'s push URLs are read in the
/// same lock hold as the push and checked by [`check_destination`]
/// immediately before git runs.
/// The push carries `sha` itself, so the receipt names exactly the commit
/// that was pushed even when `branch` has moved since `sha` was read.
///
/// The upstream is bookkeeping after the push has already succeeded, so a
/// failure to record it is logged, not returned — reporting the push as
/// failed would hide a commit that is on the remote.
pub(super) fn push_commit(
    registry: &WorkerRegistry,
    id: WorkerId,
    repo_locks: &RepoLocks,
    info: &ShipWorktreeInfo,
    branch: &str,
    sha: &str,
    expected: Expected<'_>,
) -> Result<PushOutcome, ShipError> {
    if !is_object_id(sha) {
        return Err(ShipError::new(
            ShipErrorKind::Unknown,
            format!(
                "The Branch Resolved To `{sha}`, Which Is Not A Commit ID, So Nothing Was Pushed — Refresh Preflight."
            ),
        ));
    }
    let (repo_root, wt) = (info.repo_root.as_path(), info.worktree_path.as_path());
    let output = repo_locks.run_serialized(repo_root, || {
        if let Err(refusal) = check_destination(&push_urls(wt, "origin")?, expected.remote) {
            return Ok(Err(refusal));
        }
        run_mutation(&push_args(wt, sha, branch), None, PUSH_TIMEOUT).map(Ok)
    })??;
    if !output.success() {
        return Err(classify_push_error(output.raw_stderr(), &output.stderr));
    }

    match mutate(
        repo_locks,
        repo_root,
        &set_upstream_args(wt, branch),
        None,
        READ_TIMEOUT,
    ) {
        Ok(output) if output.success() => {}
        Ok(output) => {
            tracing::warn!(%branch, stderr = %output.stderr.trim(), "ship: pushed, but could not record the upstream");
        }
        Err(error) => {
            tracing::warn!(%branch, %error, "ship: pushed, but could not record the upstream");
        }
    }

    let outcome = PushOutcome {
        pushed_ref: format!("origin/{branch}"),
        remote: "origin".to_owned(),
        remote_ref: format!("refs/heads/{branch}"),
        sha: sha.to_owned(),
    };
    // Recorded here, where the push happened, so the receipt exists
    // whether or not the caller can also record `last_shipped` (that needs
    // an event-log read that can fail).
    if let Err(error) = registry.record_push(
        &id,
        PushRecord {
            sha: outcome.sha.clone(),
            remote: outcome.remote.clone(),
            remote_ref: outcome.remote_ref.clone(),
            pushed_ref: outcome.pushed_ref.clone(),
        },
    ) {
        tracing::warn!(worker_id = %id, %error, "ship: pushed, but the worker is gone; no push record");
    }
    Ok(outcome)
}

/// The latest push recorded for `id` (see
/// [`WorkerRegistry::record_push`]), or `None` when this worker has not
/// pushed since it was spawned. A pure registry read: it runs no git, so
/// a branch rename after the push cannot change what it reports.
///
/// The record is per worker, not per ship attempt: interleaved attempts
/// on one worker share the latest push.
pub fn recorded_push(registry: &WorkerRegistry, id: WorkerId) -> Option<PushRecord> {
    registry.push_record(&id)
}

/// Builds the GitHub-style compare URL for `id`'s worktree, prefilled
/// with `title`/`body` (capped per [`remote::MAX_COMPARE_URL_LEN`]).
/// The branch is the one the worker's latest push recorded
/// ([`recorded_push`]), else the one checked out **now**, as in [`push`].
///
/// The UI checks `ShipPreflight.hostSupportsCompare` and disables "Open
/// Compare Page" before ever calling this (leaving Commit Only and
/// Commit + Push available); [`ShipErrorKind::NonGitHubHost`] here is
/// the fallback for a stale preflight.
///
/// # Errors
///
/// * [`ShipErrorKind::WorkerNotFound`] / [`ShipErrorKind::NoWorktree`] —
///   as [`super::worktree_info_for_worker`].
/// * [`ShipErrorKind::InvalidBranch`] — detached `HEAD`.
/// * [`ShipErrorKind::NoRemote`] — no `origin` remote configured.
/// * [`ShipErrorKind::NonGitHubHost`] — the push URL's host isn't one a
///   GitHub-style compare URL applies to, or `origin` has more than one
///   push URL.
/// * [`ShipErrorKind::Timeout`] / [`ShipErrorKind::Unknown`] — reading the
///   live branch or the `origin` remote failed.
/// * [`ShipErrorKind::Unknown`] — the worktree does not belong to its
///   repository any more ([`crate::git::belongs`]).
pub fn compare_url(
    registry: &WorkerRegistry,
    id: WorkerId,
    title: &str,
    body: &str,
) -> Result<String, ShipError> {
    compare_url_with_record(registry, id, title, body).map(|(url, _)| url)
}

/// [`compare_url`] plus the [`PushRecord`] its branch came from, read
/// once: the returned record is exactly the one that built the URL, so a
/// receipt made from it cannot disagree with the page (a push landing
/// between two separate reads could). `None` means no push is on record
/// and the URL used the live branch. Errors are [`compare_url`]'s.
pub fn compare_url_with_record(
    registry: &WorkerRegistry,
    id: WorkerId,
    title: &str,
    body: &str,
) -> Result<(String, Option<PushRecord>), ShipError> {
    let info = worktree_that_belongs(registry, id)?;
    let wt = info.worktree_path.as_path();
    // The branch that was pushed, when a push is on record (a rename
    // since then must not retarget the page); else the one checked out now.
    let record = registry.push_record(&id);
    let recorded_branch = record.as_ref().and_then(|record| {
        record
            .remote_ref
            .strip_prefix("refs/heads/")
            .map(str::to_owned)
    });
    let branch = match recorded_branch {
        Some(pushed) => pushed,
        None => resolve_live_branch(wt)?,
    };

    // The push URL, not the fetch URL: the branch is on the remote the
    // push reached, so that is where its compare page is.
    let raw_remote = match push_urls(wt, "origin")?.as_slice() {
        [] => {
            return Err(ShipError::new(ShipErrorKind::NoRemote, NO_ORIGIN));
        }
        [url] => url.clone(),
        many => {
            return Err(ShipError::new(
                ShipErrorKind::NonGitHubHost,
                several_push_urls(many.len()),
            ));
        }
    };
    let parsed = remote::parse(&raw_remote).ok_or_else(|| {
        ShipError::new(
            ShipErrorKind::NonGitHubHost,
            "The `origin` URL Could Not Be Read As A Host And Repository, So No Compare Link Was Built. The Push Is Unaffected — Open The Compare Page On Your Git Host.",
        )
    })?;
    if !remote::looks_like_github_host(&parsed.host) {
        return Err(ShipError::new(
            ShipErrorKind::NonGitHubHost,
            format!(
                "`{host}` Is Not A GitHub Host, So No Compare Link Was Built. The Push Is Unaffected — Open The Compare Page On `{host}`.",
                host = parsed.host
            ),
        ));
    }

    let base_branch = resolve_base_branch(&info.repo_root);
    let url = remote::compare_url(&parsed, &base_branch, &branch, title, body);
    Ok((url, record))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    #[test]
    fn test_push_args_never_contains_force() {
        let args = push_args(Path::new("/tmp/wt"), SHA, "swarm/agent-abcd1234");
        assert!(
            !args.iter().any(|a| {
                a == "--force"
                    || a == "-f"
                    || a == "--force-with-lease"
                    || a == "--no-verify"
                    || a.starts_with('+')
            }),
            "push_args must never construct a force or no-verify token: {args:?}"
        );
        assert_eq!(
            args[4..],
            [
                "push",
                "--no-follow-tags",
                "--no-recurse-submodules",
                "--end-of-options",
                "origin",
                "0123456789abcdef0123456789abcdef01234567:refs/heads/swarm/agent-abcd1234"
            ]
        );
    }

    #[test]
    fn test_push_args_keep_option_shaped_branch_a_refspec() {
        let args = push_args(Path::new("/tmp/wt"), SHA, "--force");
        assert_eq!(
            args[4..],
            [
                "push",
                "--no-follow-tags",
                "--no-recurse-submodules",
                "--end-of-options",
                "origin",
                "0123456789abcdef0123456789abcdef01234567:refs/heads/--force"
            ]
        );
    }

    #[test]
    fn test_push_args_force_marker_branch_is_a_literal_ref() {
        let args = push_args(Path::new("/tmp/wt"), SHA, "+main");
        assert_eq!(
            args.last().map(String::as_str),
            Some("0123456789abcdef0123456789abcdef01234567:refs/heads/+main")
        );
    }

    #[test]
    fn test_is_object_id_accepts_only_full_lowercase_hex_ids() {
        assert!(is_object_id(SHA));
        assert!(is_object_id(&"a".repeat(64)));
        for bad in [
            "",
            "+main",
            "HEAD",
            "--force",
            "abc123",
            &SHA.to_uppercase(),
            &format!("+{SHA}"),
        ] {
            assert!(!is_object_id(bad), "{bad:?}");
        }
    }

    #[test]
    fn test_set_upstream_args_keep_option_shaped_branch_an_operand() {
        let args = set_upstream_args(Path::new("/tmp/wt"), "--force");
        assert_eq!(
            args[4..],
            [
                "branch",
                "--set-upstream-to=refs/remotes/origin/--force",
                "--end-of-options",
                "--force"
            ]
        );
    }

    #[test]
    fn test_classify_push_error_kinds() {
        let cases = [
            (
                " ! [rejected]        swarm/x -> swarm/x (non-fast-forward)",
                ShipErrorKind::PushRejected,
            ),
            (
                " ! [rejected]        swarm/x -> swarm/x (fetch first)",
                ShipErrorKind::PushRejected,
            ),
            (
                "fatal: Authentication failed for 'https://github.com/o/r.git/'",
                ShipErrorKind::AuthExpired,
            ),
            (
                "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
                ShipErrorKind::AuthExpired,
            ),
            (
                "remote: Permission to o/r.git denied to someone.",
                ShipErrorKind::AuthExpired,
            ),
            (
                "fatal: unable to access 'https://h/o/r.git/': The requested URL returned error: 403",
                ShipErrorKind::AuthExpired,
            ),
            (
                "git@github.com: Permission denied (publickey).",
                ShipErrorKind::AuthExpired,
            ),
            ("some entirely unrecognized failure", ShipErrorKind::Unknown),
        ];
        for (stderr, kind) in cases {
            assert_eq!(classify_push_error(stderr, stderr).kind, kind, "{stderr}");
        }
    }

    /// A server-side hook rejection is not an auth problem, even when
    /// "403" appears in the branch name it echoes.
    #[test]
    fn test_classify_push_error_hook_declined_with_403_in_the_branch_is_unknown() {
        let stderr = " ! [remote rejected] swarm/fix-403-ab403cd1 -> swarm/fix-403-ab403cd1 (pre-receive hook declined)";
        let err = classify_push_error(stderr, stderr);
        assert_eq!(err.kind, ShipErrorKind::Unknown);
        assert_eq!(err.output.as_deref(), Some(stderr.trim()));
        assert!(!err.message.contains("hook declined"), "{}", err.message);
    }

    /// A non-fast-forward leads with what happened (the remedy
    /// says what to do) and carries git's stderr as `output`.
    #[test]
    fn test_classify_push_error_non_fast_forward_lead_and_output() {
        let stderr = "To /tmp/origin.git\n ! [rejected]        swarm/x -> swarm/x (non-fast-forward)\nerror: failed to push some refs\n";
        let err = classify_push_error(stderr, stderr);
        assert_eq!(err.kind, ShipErrorKind::PushRejected);
        assert_eq!(err.message, "`origin` Has Commits This Branch Doesn't.");
        assert_eq!(err.remedy, Some(ShipRemedy::FetchAndRebase));
        assert_eq!(err.output.as_deref(), Some(stderr.trim()));
    }

    /// A credential failure, with git's stderr as `output`.
    #[test]
    fn test_classify_push_error_auth_lead_and_output() {
        let stderr = "fatal: Authentication failed for 'https://github.com/o/r.git/'\n";
        let err = classify_push_error(stderr, stderr);
        assert_eq!(err.kind, ShipErrorKind::AuthExpired);
        assert_eq!(err.message, "Git Could Not Authenticate With `origin`.");
        assert_eq!(err.remedy, Some(ShipRemedy::ReAuthenticate));
        assert_eq!(err.output.as_deref(), Some(stderr.trim()));
    }

    /// Any other refusal says "Below" only when there is output.
    #[test]
    fn test_classify_push_error_unknown_leads_with_and_without_output() {
        let stderr = "error: src refspec does not match any\n";
        let err = classify_push_error(stderr, stderr);
        assert_eq!(err.kind, ShipErrorKind::Unknown);
        assert_eq!(
            err.message,
            "Git Refused The Push — Fix What It Reports Below, Then Ship Again."
        );
        assert_eq!(err.remedy, None);
        assert_eq!(
            err.output.as_deref(),
            Some("error: src refspec does not match any")
        );

        let err = classify_push_error("", " \n");
        assert_eq!(err.kind, ShipErrorKind::Unknown);
        assert_eq!(
            err.message,
            "Git Refused The Push Without Saying Why — Refresh Preflight, Then Ship Again."
        );
        assert_eq!(err.output, None);
    }

    /// The surfaced (redacted) stderr is the output, never the raw one.
    #[test]
    fn test_classify_push_error_outputs_the_surfaced_stderr() {
        let raw = "fatal: unable to access 'https://alice:hunter2@example.com/o/r.git/'";
        let err = classify_push_error(raw, &crate::redact::sanitize(raw));
        let output = err.output.unwrap();
        assert!(!output.contains("hunter2"), "{output}");
        assert!(
            output.contains("https://[REDACTED]@example.com"),
            "{output}"
        );
        assert!(!err.message.contains("example.com"), "{}", err.message);
    }
}
