//! [`ShipError`], the typed error every ship operation returns.

use serde::{Deserialize, Serialize};

use crate::error::AppError;

/// Typed ship error — a **documented divergence** from the rest of the
/// codebase's string errors ([`AppError`]'s `Serialize` impl flattens
/// to a display string). The Ship tab branches on `kind` (it titles the
/// failure notice by it, and `nothingToCommit` lets a ship go on to push
/// commits that already exist) and on `remedy` (a hint and the command to
/// run in the worktree), which a bare string cannot carry, so this
/// serializes as an object: `{ "kind": "pushRejected", "message":
/// "...", "remedy": "fetchAndRebase", "output": "..." }`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShipError {
    /// What failed.
    pub kind: ShipErrorKind,
    /// The Title Case lead: what happened and, when no remedy follows,
    /// what to do, in one sentence (two in the `ship_compare_url` leads
    /// for an unreadable or non-GitHub `origin`, whose second says the
    /// push is unaffected). Never carries git's text.
    pub message: String,
    /// The suggested next action, when there is one.
    pub remedy: Option<ShipRemedy>,
    /// Git's or a hook's own output, or the failed call's own error text,
    /// redacted by [`crate::redact`] (git's stderr is also capped there),
    /// or the paths a refusal names, one per line, capped; `None` when
    /// there is none. Serialized as an explicit `null`, as `remedy` is; a
    /// row persisted without the key reads as `None`.
    pub output: Option<String>,
}

/// The full enumeration of ways a ship operation can fail. `NoUpstream`
/// is deliberately absent — an isolation branch has no upstream until
/// its first push, which is a normal *preflight state* (surfaced as
/// `ShipPreflight.upstream: null`), never an error.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShipErrorKind {
    /// `workerId` is malformed or does not resolve in the registry.
    WorkerNotFound,
    /// The worker resolved, but has no worktree (spawned unisolated) —
    /// ship requires worktree isolation.
    NoWorktree,
    /// The resolved worktree path is the repository's primary checkout,
    /// or can no longer be verified as a distinct worktree at all — see
    /// the defense-in-depth note in [`crate::git::ship`]'s module doc.
    PrimaryCheckout,
    /// Detached `HEAD`, `branch == baseBranch`, or a protected branch
    /// (`main`/`master`/`develop`/`release/*`).
    InvalidBranch,
    /// No `origin` remote configured.
    NoRemote,
    /// Compare time only: the host of `origin`'s push URL isn't one a
    /// GitHub-style compare URL can be built for, the URL cannot be read
    /// as a host and repository, or `origin` has several push URLs and so
    /// no one host.
    NonGitHubHost,
    /// Every candidate file was skipped by the deny list, or there were
    /// no changes at all.
    NothingToCommit,
    /// `git commit` failed because `user.name`/`user.email` aren't set.
    IdentityMissing,
    /// Any failed `git commit` that is neither nothing-to-commit nor a
    /// missing identity: a `pre-commit` or `commit-msg` hook (hooks always
    /// run, since `--no-verify` is never constructible) or a signing
    /// failure. `output` carries git's text.
    HookFailed,
    /// The push was refused: as non-fast-forward (the remote branch has
    /// commits the local branch doesn't), because `origin`'s push URL
    /// changed since the preview, or because `origin` has several push
    /// URLs at push time.
    PushRejected,
    /// The worktree or the branch is no longer what the caller was shown;
    /// nothing was committed or pushed.
    Changed,
    /// `git push` failed on credentials — expired or missing auth.
    AuthExpired,
    /// A git invocation exceeded its time budget and was terminated.
    Timeout,
    /// Any failure not otherwise classified. `output` carries git's own
    /// text, the failed call's error text or the paths a refusal names,
    /// as [`ShipError::output`] says, when there is any.
    Unknown,
}

/// A suggested next action for a [`ShipError`], which the UI shows as a
/// hint and a command to run. `None` means there is no specific remedy:
/// just report the message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShipRemedy {
    /// `git pull --rebase`, then ship again. **Never** an automatic
    /// `--force`/`--force-with-lease` push: a worker's branch can be a
    /// human's branch.
    FetchAndRebase,
    /// Re-authenticate with the configured git credential helper.
    ReAuthenticate,
    /// Set `user.name`/`user.email` (locally or globally) before
    /// shipping.
    ConfigureIdentity,
}

impl ShipError {
    /// A `kind` error with no remedy and no output.
    pub(super) fn new(kind: ShipErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            remedy: None,
            output: None,
        }
    }

    /// `self` with `remedy` attached.
    pub(super) fn with_remedy(self, remedy: ShipRemedy) -> Self {
        Self {
            remedy: Some(remedy),
            ..self
        }
    }

    /// `self` with `output` attached (see [`output_text`]).
    pub(super) fn with_output(self, output: Option<String>) -> Self {
        Self { output, ..self }
    }

    pub(super) fn worker_not_found() -> Self {
        Self::new(
            ShipErrorKind::WorkerNotFound,
            "This Worker No Longer Exists — Select Another Worker To Ship.",
        )
    }

    pub(super) fn no_worktree() -> Self {
        Self::new(
            ShipErrorKind::NoWorktree,
            "This Worker Runs Without Worktree Isolation, So There Is Nothing Ship Can Commit From — Spawn A New Worker With Worktree Isolation To Ship.",
        )
    }
}

/// `text` trimmed, as a [`ShipError::output`], or `None` when nothing but
/// whitespace is left. Each site computes its output with this first and
/// picks its lead by whether there is one. `text` must already be
/// redacted (git's [`crate::git::cli::GitOutput::stderr`] is).
pub(super) fn output_text(text: &str) -> Option<String> {
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// The [`ShipError::output`] of a failed git call that reached ship as an
/// [`AppError`]: an [`AppError::Git`]'s own text (built from git's
/// redacted stderr), else the error's display; redacted again here
/// whatever built it, since an `AppError` can come from anywhere.
pub(super) fn app_error_output(err: &AppError) -> Option<String> {
    let text = match err {
        AppError::Git(text) => text.clone(),
        other => other.to_string(),
    };
    output_text(&crate::redact::redact(&text))
}

/// Classifies by variant, never by message text: only a typed
/// [`AppError::GitTimeout`] is a [`ShipErrorKind::Timeout`], whose lead
/// names the command and its budget and which has no output. Any other
/// variant is [`ShipErrorKind::Unknown`], with the failed call's own
/// text, redacted, as its output.
impl From<AppError> for ShipError {
    fn from(err: AppError) -> Self {
        if let AppError::GitTimeout { command, timeout } = &err {
            return Self::new(
                ShipErrorKind::Timeout,
                format!(
                    "`git {command}` Ran Longer Than {} Seconds And Was Stopped — Refresh Preflight To See What Landed, Then Ship Again.",
                    timeout.as_secs()
                ),
            );
        }
        Self::new(
            ShipErrorKind::Unknown,
            "A Git Command Failed Before Ship Finished — Refresh Preflight To See What Landed, Then Ship Again.",
        )
        .with_output(app_error_output(&err))
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn test_ship_error_from_git_timeout_is_timeout() {
        let err: ShipError = AppError::GitTimeout {
            command: "push".to_owned(),
            timeout: Duration::from_mins(10),
        }
        .into();
        assert_eq!(err.kind, ShipErrorKind::Timeout);
        assert_eq!(
            err.message,
            "`git push` Ran Longer Than 600 Seconds And Was Stopped — Refresh Preflight To See What Landed, Then Ship Again."
        );
        assert_eq!(err.output, None);
    }

    /// An echoed network error that merely *contains* "timed out" is not
    /// a SWARM-side timeout. Git's text is the output, without
    /// `AppError`'s "Git Error:" prefix, and never the lead.
    #[test]
    fn test_ship_error_from_a_message_mentioning_timed_out_is_unknown() {
        let err: ShipError =
            AppError::Git("fatal: unable to access: Connection timed out\n".to_owned()).into();
        assert_eq!(err.kind, ShipErrorKind::Unknown);
        assert_eq!(
            err.message,
            "A Git Command Failed Before Ship Finished — Refresh Preflight To See What Landed, Then Ship Again."
        );
        assert_eq!(
            err.output.as_deref(),
            Some("fatal: unable to access: Connection timed out")
        );
    }

    /// A variant that is not git's own text outputs its display.
    #[test]
    fn test_ship_error_from_another_app_error_outputs_its_display() {
        let err: ShipError = AppError::Io(std::io::Error::other("disk gone")).into();
        assert_eq!(err.kind, ShipErrorKind::Unknown);
        assert_eq!(
            err.message,
            "A Git Command Failed Before Ship Finished — Refresh Preflight To See What Landed, Then Ship Again."
        );
        assert_eq!(err.output.as_deref(), Some("IO Error: disk gone"));
    }

    /// The output of an `AppError` is redacted, whatever built its text.
    #[test]
    fn test_ship_error_from_app_error_redacts_a_credentialed_url_in_the_output() {
        let err: ShipError = AppError::Git(
            "fatal: unable to access 'https://alice:hunter2@example.com/o/r.git/'".to_owned(),
        )
        .into();
        let output = err.output.unwrap();
        assert!(!output.contains("hunter2"), "{output}");
        assert!(!output.contains("alice"), "{output}");
        assert!(
            output.contains("https://[REDACTED]@example.com"),
            "{output}"
        );
    }

    #[test]
    fn test_ship_error_serializes_as_structured_object_not_a_bare_string() {
        let err = ShipError::new(ShipErrorKind::PushRejected, "Push Rejected")
            .with_remedy(ShipRemedy::FetchAndRebase);
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(json["kind"], "pushRejected");
        assert_eq!(json["message"], "Push Rejected");
        assert_eq!(json["remedy"], "fetchAndRebase");

        let json = serde_json::to_value(ShipError::new(ShipErrorKind::Timeout, "t")).unwrap();
        assert!(
            json["remedy"].is_null(),
            "a missing remedy is an explicit null"
        );
    }

    #[test]
    fn test_ship_error_output_is_an_explicit_null_when_none() {
        let json = serde_json::to_value(ShipError::new(ShipErrorKind::Timeout, "t")).unwrap();
        let object = json.as_object().unwrap();
        assert_eq!(
            object.get("output"),
            Some(&serde_json::Value::Null),
            "a missing output is an explicit null, never an absent key: {json}"
        );
    }

    #[test]
    fn test_ship_error_with_output_serializes_the_text() {
        let err = ShipError::new(ShipErrorKind::HookFailed, "Lead.")
            .with_output(Some("pre-commit: lint failed".to_owned()));
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(json["message"], "Lead.");
        assert_eq!(json["output"], "pre-commit: lint failed");
        let back: ShipError = serde_json::from_value(json).unwrap();
        assert_eq!(back.output.as_deref(), Some("pre-commit: lint failed"));
    }

    /// A `ship_settled` row persisted before `output` existed has no such
    /// key; it still reads, as `None`.
    #[test]
    fn test_ship_error_without_an_output_key_deserializes_as_none() {
        let err: ShipError = serde_json::from_value(serde_json::json!({
            "kind": "pushRejected",
            "message": "Push Rejected",
            "remedy": "fetchAndRebase",
        }))
        .unwrap();
        assert_eq!(err.kind, ShipErrorKind::PushRejected);
        assert_eq!(err.output, None);
    }

    #[test]
    fn test_output_text_is_the_trimmed_text_or_none_when_blank() {
        assert_eq!(output_text("\n  fatal: x\n\n").as_deref(), Some("fatal: x"));
        assert_eq!(output_text(" \n\t "), None);
        assert_eq!(output_text(""), None);
    }
}
