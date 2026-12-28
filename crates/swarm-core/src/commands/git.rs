//! Registry handlers for repo-root validation, the ship chain:
//! `git_ship_preflight`, `git_stage_commit`, `git_push`,
//! `ship_compare_url`, and the read-only causal record `ship_context`; and
//! for what a thread changed in its worktree: `worker_changes` and
//! `worker_file_diff`.
//!
//! The git layer blocks, so every git call runs inside
//! `tokio::task::spawn_blocking`; the handlers themselves only do
//! registry reads and event emission on the async thread. Ship errors
//! are [`ShipError`] objects (see its doc), except that a command whose
//! arguments do not deserialize, or whose blocking task panics, rejects
//! with a plain string. The errors of `worker_changes` and
//! `worker_file_diff` are strings.
//!
//! # Receipts
//!
//! The mutating handlers report each step as a `ship_progress` event and
//! end a ship attempt with at most one `ship_settled` receipt per
//! `shipId`: on any failure, or on success of the call the client marked
//! `finalStep` (`ship_compare_url` is always final). A failure settles
//! nothing when the arguments do not deserialize or the `shipId` is not a
//! UUID (both reject before any step is reported), when the blocking task
//! panics, or when `git_stage_commit` fails with `nothingToCommit`, because
//! the client recovers from that by pushing commits that already exist. A
//! malformed `workerId` with a valid `shipId` still settles, under the nil
//! worker id.
//!
//! # The seq range
//!
//! A commit's `Swarm-Seq-Range` trailer and `ship_context` cover
//! `(seqFrom, seqTo]`: from the worker's last shipped seq (or, before its
//! first ship, its `worktree_created` row) to the event log's current
//! maximum. `git_push` records the maximum it read before pushing as the
//! next `seqFrom`.

use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use super::{Ctx, GIT_READS, err_value, ok_value, parse_args, parse_uuid, read_in_place};
use crate::error::AppError;
use crate::events::emitter::ShipStepStatus;
use crate::events::{
    CommitCreatedPayload, EventSink, ShipProgressPayload, ShipSettledPayload, SwarmEvent,
};
use crate::git::cli::READ_TIMEOUT;
use crate::git::{self, CommitRequest, ShipContext, ShipError, ShipErrorKind, StagingMode};
use crate::orchestration::{EventLog, OrchestrationEngine};
use crate::worker::registry::WorkerRegistry;

/// Cap on rows fetched per `ship_context` call — deliberately generous
/// (well above `commands::orchestration::events_since`'s IPC-facing
/// `PAGE_LIMIT` of 5000): each tool use costs three rows (`agent_block` +
/// `agent_tool_call` + `agent_tool_result`) plus the turn's text blocks,
/// and nothing bounds tool uses per turn tightly — the Claude Code
/// adapter's `--max-turns 50` caps round-trips, each of which can issue
/// parallel calls, and the Codex adapter sets no cap — so 200 turns' worth
/// (`git::causal::MAX_TURNS`) can pass tens of thousands of rows. Hitting
/// this cap is reported as `truncated`, and `git::causal::build_ship_context`
/// caps the returned turn count regardless.
const SHIP_CONTEXT_EVENT_LIMIT: u32 = 50_000;

/// The config key holding the `Co-Authored-By` identity for ship
/// commits (see `docs/api.md`).
const CO_AUTHOR_CONFIG_KEY: &str = "shipCoAuthoredBy";

/// What the reads of a thread's changes answer when it works in the
/// repository itself, or in none.
const NO_WORKTREE: &str = "This Thread Has No Worktree Of Its Own, So There Is Nothing To Compare.";

/// The configured `Co-Authored-By` identity (`null` counts as unset). A
/// value `stage_and_commit` drops (not a string, or multi-line) is
/// logged, and a config file that cannot be read is reported as an
/// error-level `system_log` event, so a config mistake does not silently
/// cost the commit its trailer. Blocks on the config file.
fn configured_co_author(paths: &crate::Paths, sink: &EventSink) -> Option<String> {
    let value = crate::config::read_value_checked(paths, CO_AUTHOR_CONFIG_KEY)
        .unwrap_or_else(|e| {
            tracing::warn!(error = %e, "ship: committing without the configured trailer");
            let instead = "The Commit Has No Configured Co-Author";
            sink.emit(SwarmEvent::SystemLog(crate::config::unread_notice(
                &e, instead,
            )));
            None
        })
        .filter(|value| !value.is_null())?;
    let Some(co_author) = value.as_str() else {
        tracing::warn!(
            key = CO_AUTHOR_CONFIG_KEY,
            "ship: config value is not a string; committing without a Co-Authored-By trailer"
        );
        return None;
    };
    if co_author.trim().contains(['\n', '\r']) {
        tracing::warn!(
            key = CO_AUTHOR_CONFIG_KEY,
            "ship: config value spans several lines; committing without a Co-Authored-By trailer"
        );
    }
    Some(co_author.to_owned())
}

fn parse_worker_id(raw: &str) -> Result<Uuid, ShipError> {
    Uuid::parse_str(raw).map_err(|_| ShipError {
        kind: ShipErrorKind::WorkerNotFound,
        message:
            "The Ship Request Named An Invalid Worker ID — Select The Worker Again, Then Ship."
                .to_owned(),
        remedy: None,
        output: None,
    })
}

/// A ship id is the client's correlation key for every event of the
/// attempt, so a malformed one is rejected outright — nothing could
/// ever match its receipts.
fn parse_ship_id(raw: &str) -> Result<Uuid, ShipError> {
    Uuid::parse_str(raw).map_err(|_| ShipError {
        kind: ShipErrorKind::Unknown,
        message: "The Ship Request Carried An Invalid Ship ID, So Nothing Ran — Ship Again."
            .to_owned(),
        remedy: None,
        output: None,
    })
}

/// Emits one ship attempt's `ship_progress` events and `ship_settled`
/// receipt.
struct ShipReporter<'a> {
    sink: &'a EventSink,
    ship_id: Uuid,
    worker_id: Uuid,
}

impl ShipReporter<'_> {
    fn progress(&self, step: &str, status: ShipStepStatus, detail: Option<String>) {
        self.sink
            .emit(SwarmEvent::ShipProgress(ShipProgressPayload {
                ship_id: self.ship_id,
                worker_id: self.worker_id,
                step: step.to_owned(),
                status,
                detail,
            }));
    }

    fn settle_ok(
        &self,
        commit_sha: Option<String>,
        pushed_ref: Option<String>,
        pr_url: Option<String>,
    ) {
        self.settle(commit_sha, pushed_ref, pr_url, None);
    }

    fn settle(
        &self,
        commit_sha: Option<String>,
        pushed_ref: Option<String>,
        pr_url: Option<String>,
        error: Option<ShipError>,
    ) {
        let status = if error.is_some() {
            ShipStepStatus::Error
        } else {
            ShipStepStatus::Ok
        };
        self.sink.emit(SwarmEvent::ShipSettled(ShipSettledPayload {
            ship_id: self.ship_id,
            worker_id: self.worker_id,
            commit_sha,
            pushed_ref,
            pr_url,
            status,
            error,
        }));
    }

    /// Reports `error` as `step`'s failure, settles the attempt with it,
    /// and returns it as the handler's error value.
    fn fail(&self, step: &str, error: ShipError) -> Value {
        self.progress(step, ShipStepStatus::Error, Some(error.message.clone()));
        let value = err_value(&error);
        self.settle(None, None, None, Some(error));
        value
    }
}

/// Parses the ship and worker ids of a mutating call. An invalid ship id
/// rejects with a `ShipError` and settles nothing. An invalid worker id
/// with a valid ship id is still reported and settled (under a nil worker
/// id).
fn parse_ids(
    sink: &EventSink,
    ship_id: &str,
    worker_id: &str,
    step: &str,
) -> Result<(Uuid, Uuid), Value> {
    let ship_id = parse_ship_id(ship_id).map_err(|e| err_value(&e))?;
    let worker_id = parse_worker_id(worker_id).map_err(|error| {
        ShipReporter {
            sink,
            ship_id,
            worker_id: Uuid::nil(),
        }
        .fail(step, error)
    })?;
    Ok((ship_id, worker_id))
}

/// `(seq_from, seq_to)` for `worker_id` read from `log`: `seq_from` is
/// `last_shipped`, or else the worker's `worktree_created` seq (`0` if
/// none is logged); `seq_to` is the log's current maximum.
fn seq_range_from_log(
    log: &EventLog,
    worker_id: Uuid,
    last_shipped: Option<u64>,
) -> Result<(u64, u64), AppError> {
    let seq_to = log.max_seq()?;
    let seq_from = match last_shipped {
        Some(seq) => seq,
        None => log
            .find_first_for_worker("worktree_created", &worker_id.to_string())?
            .unwrap_or(0),
    };
    Ok((seq_from, seq_to))
}

/// Resolves the worker's ship range (see the module doc) on a blocking
/// thread, from `last_shipped` as the caller read it from the registry. An engine without a database (an in-memory test engine) has
/// no range: `(0, 0)`, which the commit trailer treats as unknown.
async fn resolve_seq_range(
    engine: &OrchestrationEngine,
    worker_id: Uuid,
    last_shipped: Option<u64>,
) -> Result<(u64, u64), AppError> {
    let Some(db_path) = engine.db_path().map(Path::to_path_buf) else {
        return Ok((0, 0));
    };
    tokio::task::spawn_blocking(move || {
        seq_range_from_log(&EventLog::open_readonly(&db_path)?, worker_id, last_shipped)
    })
    .await
    .map_err(|e| AppError::EventLog(format!("seq range task failed: {e}")))?
}

/// The event log's current maximum seq, read on a blocking thread.
async fn current_max_seq(engine: &OrchestrationEngine) -> Result<u64, AppError> {
    let Some(db_path) = engine.db_path().map(Path::to_path_buf) else {
        return Ok(0);
    };
    tokio::task::spawn_blocking(move || EventLog::open_readonly(&db_path)?.max_seq())
        .await
        .map_err(|e| AppError::EventLog(format!("max seq task failed: {e}")))?
}

fn task_panicked(command: &str, error: &tokio::task::JoinError) -> Value {
    Value::String(format!("{command} task panicked: {error}"))
}

#[derive(Deserialize)]
struct PathArgs {
    path: String,
}

/// `validate_repo_root { path }` → the canonical toplevel path of the
/// repository containing `path`. Errors are strings (`AppError`
/// display): not inside a repository, in a worker's worktree that does not belong
/// to its repository any more ([`git::belongs`]), `git` unavailable, or a timeout.
pub async fn validate_repo_root(_ctx: Ctx, args: Value) -> Result<Value, Value> {
    let PathArgs { path } = parse_args(args)?;
    let toplevel = tokio::task::spawn_blocking(move || git::belongs::toplevel_of(Path::new(&path)))
        .await
        .map_err(|e| task_panicked("validate_repo_root", &e))?
        .map_err(|e| Value::String(e.to_string()))?;
    ok_value(&toplevel.display().to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreflightArgs {
    worker_id: String,
    #[serde(default)]
    mode: Option<StagingMode>,
}

/// `git_ship_preflight { workerId, mode? }` → `ShipPreflight` for
/// `mode` (default `"all"`). Read-only; emits no events. Errors are
/// `ShipError` objects, or a plain string when the arguments do not
/// deserialize or the task panics.
pub async fn git_ship_preflight(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let PreflightArgs { worker_id, mode } = parse_args(args)?;
    let id = parse_worker_id(&worker_id).map_err(|e| err_value(&e))?;
    let mode = mode.unwrap_or(StagingMode::All);
    let registry = ctx.registry.clone();
    tokio::task::spawn_blocking(move || git::ship::preflight(&registry, id, mode))
        .await
        .map_err(|e| task_panicked("git_ship_preflight", &e))?
        .map_err(|e| err_value(&e))
        .and_then(|preflight| ok_value(&preflight))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StageCommitArgs {
    worker_id: String,
    ship_id: String,
    message: String,
    mode: StagingMode,
    final_step: bool,
    /// The `ShipPreflight.seal` under which the caller showed the changes. A
    /// caller that omits it commits without the comparison.
    #[serde(default)]
    expected_seal: Option<String>,
}

/// `git_stage_commit { workerId, shipId, message, mode, finalStep,
/// expectedSeal? }` → `CommitOutcome`. With `expectedSeal`, a worktree that is
/// no longer the one it was taken of is refused as `changed`, and
/// `CommitOutcome.asShown` says whether the commit is the one that was shown.
/// Stages per `mode` (deny list enforced), commits with
/// the `Swarm-Seq-Range` and configured `Co-Authored-By` trailers, and
/// emits `commit_created` naming the branch the commit landed on. The
/// staging step ends before the commit step starts, and a failure is
/// reported on the step it happened in. Errors
/// are `ShipError` objects, or a plain string when the arguments do not
/// deserialize or the task panics; the module doc says which failures
/// settle.
pub async fn git_stage_commit(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let StageCommitArgs {
        worker_id,
        ship_id,
        message,
        mode,
        final_step,
        expected_seal,
    } = parse_args(args)?;
    let sink = &ctx.sink;
    let (ship_id, id) = parse_ids(sink, &ship_id, &worker_id, "staging")?;
    let reporter = ShipReporter {
        sink,
        ship_id,
        worker_id: id,
    };
    reporter.progress("staging", ShipStepStatus::Running, None);

    let last_shipped = match git::ship::worktree_info_for_worker(&ctx.registry, id) {
        Ok(info) => info.last_shipped_seq,
        Err(error) => return Err(reporter.fail("staging", error)),
    };

    // An unreadable log must not block shipping: the commit goes ahead
    // with the trailer omitted (`0..0` is "unknown").
    let (seq_from, seq_to) = resolve_seq_range(&ctx.engine, id, last_shipped)
        .await
        .unwrap_or_else(|error| {
            tracing::warn!(worker_id = %id, %error, "ship: seq range unavailable; committing without a Swarm-Seq-Range trailer");
            (0, 0)
        });

    let registry = ctx.registry.clone();
    let repo_locks = ctx.repo_locks.clone();
    let paths = ctx.paths.clone();
    let blocking_sink = ctx.sink.clone();
    let (staged, result) = tokio::task::spawn_blocking(move || {
        let request = CommitRequest {
            message,
            mode,
            seq_from,
            seq_to,
            co_authored_by: configured_co_author(&paths, &blocking_sink),
            expected_seal,
        };
        let reporter = ShipReporter {
            sink: &blocking_sink,
            ship_id,
            worker_id: id,
        };
        let mut staged = false;
        let result = git::ship::stage_and_commit(&registry, &repo_locks, id, &request, |skipped| {
            staged = true;
            reporter.progress(
                "staging",
                ShipStepStatus::Ok,
                Some(format!("{skipped} File(s) Skipped")),
            );
            reporter.progress("commit", ShipStepStatus::Running, None);
        });
        (staged, result)
    })
    .await
    .map_err(|e| task_panicked("git_stage_commit", &e))?;

    match result {
        Ok(outcome) => {
            reporter.progress("commit", ShipStepStatus::Ok, Some(outcome.sha.clone()));
            sink.emit(SwarmEvent::CommitCreated(CommitCreatedPayload {
                worker_id: id,
                sha: outcome.sha.clone(),
                branch: outcome.branch.clone(),
                seq_from: outcome.seq_from,
                seq_to: outcome.seq_to,
            }));
            if final_step {
                reporter.settle_ok(Some(outcome.sha.clone()), None, None);
            }
            ok_value(&outcome)
        }
        Err(error) if error.kind == ShipErrorKind::NothingToCommit => {
            reporter.progress("commit", ShipStepStatus::Error, Some(error.message.clone()));
            Err(err_value(&error))
        }
        Err(error) => Err(reporter.fail(if staged { "commit" } else { "staging" }, error)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PushArgs {
    worker_id: String,
    ship_id: String,
    final_step: bool,
    /// The `ShipPreflight.remote` the caller previewed. A caller that omits it,
    /// or one of the two below, pushes without that comparison.
    #[serde(default)]
    expected_remote: Option<String>,
    /// The branch that the caller showed: compared with the one checked out.
    #[serde(default)]
    expected_branch: Option<String>,
    /// The commit that the caller showed: compared with the tip of that branch,
    /// and never what is pushed.
    #[serde(default)]
    expected_sha: Option<String>,
}

/// `git_push { workerId, shipId, finalStep, expectedRemote?, expectedBranch?,
/// expectedSha? }` → `PushOutcome`. Pushes the branch checked out now (never forced) and
/// records the ship range's end as the worker's last shipped seq. With
/// `expectedRemote`, an `origin` whose redacted push URL no longer
/// matches it is refused as `pushRejected` before anything is sent, and a
/// branch that is not `expectedBranch`, or whose tip is not `expectedSha`, as
/// `changed`.
/// Errors are `ShipError` objects, or a plain string when the arguments do
/// not deserialize or the task panics; the module doc says which failures
/// settle.
pub async fn git_push(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let PushArgs {
        worker_id,
        ship_id,
        final_step,
        expected_remote,
        expected_branch,
        expected_sha,
    } = parse_args(args)?;
    let sink = &ctx.sink;
    let (ship_id, id) = parse_ids(sink, &ship_id, &worker_id, "push")?;
    let reporter = ShipReporter {
        sink,
        ship_id,
        worker_id: id,
    };
    reporter.progress("push", ShipStepStatus::Running, None);

    // Read before pushing: everything up to here is what this push ships.
    let seq_to = current_max_seq(&ctx.engine).await;

    let registry = ctx.registry.clone();
    let repo_locks = ctx.repo_locks.clone();
    let result = tokio::task::spawn_blocking(move || {
        let expected = git::ship::Expected {
            remote: expected_remote.as_deref(),
            branch: expected_branch.as_deref(),
            sha: expected_sha.as_deref(),
        };
        git::ship::push(&registry, &repo_locks, id, expected)
    })
    .await
    .map_err(|e| task_panicked("git_push", &e))?;

    match result {
        Ok(outcome) => {
            // Record only a seq that was actually read: a stale `0` would
            // widen the next ship's range to the whole log.
            match seq_to {
                Ok(seq_to) => {
                    if let Err(error) = ctx.registry.set_last_shipped(&id, seq_to, &outcome.sha) {
                        tracing::warn!(worker_id = %id, %error, "ship: failed to record last_shipped after a successful push");
                    }
                }
                Err(error) => {
                    tracing::warn!(worker_id = %id, %error, "ship: event log unreadable; last_shipped left unchanged after a successful push");
                }
            }
            reporter.progress("push", ShipStepStatus::Ok, Some(outcome.pushed_ref.clone()));
            if final_step {
                reporter.settle_ok(
                    Some(outcome.sha.clone()),
                    Some(outcome.pushed_ref.clone()),
                    None,
                );
            }
            ok_value(&outcome)
        }
        Err(error) => Err(reporter.fail("push", error)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompareUrlArgs {
    worker_id: String,
    ship_id: String,
    title: String,
    body: String,
}

/// `ship_compare_url { workerId, shipId, title, body }` → the prefilled
/// GitHub compare URL. Always the ship attempt's final step: it settles
/// with the sha and ref of the worker's latest recorded push (the
/// record `git::ship::compare_url_with_record` built the URL from,
/// written by the push itself) and the URL, never with values the caller
/// supplies. The record is per worker, so interleaved ship attempts on
/// one worker share the latest push. Errors are `ShipError` objects, or a
/// plain string when the arguments do not deserialize or the task panics;
/// the module doc says which failures settle.
pub async fn ship_compare_url(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let CompareUrlArgs {
        worker_id,
        ship_id,
        title,
        body,
    } = parse_args(args)?;
    let sink = &ctx.sink;
    let (ship_id, id) = parse_ids(sink, &ship_id, &worker_id, "compare")?;
    let reporter = ShipReporter {
        sink,
        ship_id,
        worker_id: id,
    };
    reporter.progress("compare", ShipStepStatus::Running, None);

    let registry = ctx.registry.clone();
    let result = tokio::task::spawn_blocking(move || {
        git::ship::compare_url_with_record(&registry, id, &title, &body)
    })
    .await
    .map_err(|e| task_panicked("ship_compare_url", &e))?;

    match result {
        Ok((url, recorded)) => {
            reporter.progress("compare", ShipStepStatus::Ok, Some(url.clone()));
            let (commit_sha, pushed_ref) =
                recorded.map_or((None, None), |push| (Some(push.sha), Some(push.pushed_ref)));
            reporter.settle_ok(commit_sha, pushed_ref, Some(url.clone()));
            ok_value(&url)
        }
        Err(error) => Err(reporter.fail("compare", error)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShipContextArgs {
    worker_id: String,
}

/// The blocking read behind [`ship_context`]: the worker's relevant
/// rows between `seq_from` and `seq_to`, capped at `limit`.
fn ship_context_from_log(
    log: &EventLog,
    id: Uuid,
    seq_from: u64,
    seq_to: u64,
    limit: u32,
) -> Result<ShipContext, AppError> {
    let (events, truncated) = log.events_for_worker_between(
        git::causal::RELEVANT_EVENT_TYPES,
        &id.to_string(),
        seq_from,
        seq_to,
        limit,
    )?;
    Ok(git::build_ship_context(
        events, id, seq_from, seq_to, truncated,
    ))
}

/// `ship_context { workerId }` → the `ShipContext` causal record for the
/// worker's pending ship range. Read-only; emits no events.
///
/// Resolves `(seqFrom, seqTo]` with the same algorithm
/// `git_stage_commit` uses, so a preview taken just before "Commit +
/// Push" describes the range the commit's `Swarm-Seq-Range` trailer
/// will (events landing in between are unavoidable and harmless — the
/// trailer is the source of truth). Fetches with
/// [`EventLog::events_for_worker_between`], which filters to this worker
/// and the relevant types in SQL and keeps the newest rows when capped,
/// and threads its truncation flag into
/// [`ShipContext::events_truncated`]. A malformed id or a worker that
/// cannot ship (unknown, or without a worktree) rejects with a
/// `ShipError` object, as preflight does; other errors are strings, and
/// an unreadable event log is reported, never papered over with an empty
/// record.
pub async fn ship_context(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let ShipContextArgs { worker_id } = parse_args(args)?;
    let id = parse_worker_id(&worker_id).map_err(|e| err_value(&e))?;

    let last_shipped = git::ship::worktree_info_for_worker(&ctx.registry, id)
        .map_err(|e| err_value(&e))?
        .last_shipped_seq;

    let (seq_from, seq_to) = resolve_seq_range(&ctx.engine, id, last_shipped)
        .await
        .map_err(|e| Value::String(e.to_string()))?;
    let Some(db_path) = ctx.engine.db_path().map(PathBuf::from) else {
        return ok_value(&ShipContext::empty(id, seq_from, seq_to));
    };

    let context = tokio::task::spawn_blocking(move || -> Result<ShipContext, AppError> {
        let log = EventLog::open_readonly(&db_path)?;
        ship_context_from_log(&log, id, seq_from, seq_to, SHIP_CONTEXT_EVENT_LIMIT)
    })
    .await
    .map_err(|e| task_panicked("ship_context", &e))?
    .map_err(|e| Value::String(e.to_string()))?;

    ok_value(&context)
}

/// A worker's worktree, as it was made.
struct Made {
    worktree: PathBuf,
    repo_root: PathBuf,
    base: String,
}

/// Where a worker's worktree is, of which repository, and the commit it began at.
///
/// The registry knows it while the worker lives. After that, also after a
/// restart, its `worktree_created` row in the log at `db_path` does.
fn worktree_of(
    registry: &WorkerRegistry,
    db_path: Option<&Path>,
    id: Uuid,
) -> Result<Made, AppError> {
    let none = || AppError::ThreadRead(NO_WORKTREE.to_owned());
    if let Ok(worker) = registry.get_worker(&id) {
        let made = worker.worktree_path.zip(worker.repo_root);
        return made
            .zip(worker.base_commit)
            .map(|((worktree, repo_root), base)| Made {
                worktree: worktree.into(),
                repo_root: repo_root.into(),
                base,
            })
            .ok_or_else(none);
    }
    let unknown = || AppError::WorkerNotFound { id: id.to_string() };
    let log = EventLog::open_readonly(db_path.ok_or_else(unknown)?)?;
    let worker = id.to_string();
    let Some(seq) = log.find_first_for_worker("worktree_created", &worker)? else {
        let has_lived = log.find_first_for_worker("worker_spawned", &worker)?;
        return Err(has_lived.map_or_else(unknown, |_| none()));
    };
    let row = log.events_since(seq.saturating_sub(1), 1)?;
    let text = |key: &str| row.first()?.payload.get(key)?.as_str().map(str::to_owned);
    match (text("worktreePath"), text("repoRoot"), text("baseCommit")) {
        (Some(worktree), Some(repo_root), Some(base)) => Ok(Made {
            worktree: worktree.into(),
            repo_root: repo_root.into(),
            base,
        }),
        _ => Err(AppError::EventLog(format!(
            "the worktree_created row {seq} names no worktree"
        ))),
    }
}

/// Finds the worktree of `worker_id` and gives it to `read`, with the commit it
/// began at, on a blocking thread. One that does not belong to its repository any
/// more ([`git::belongs`]) is not read.
async fn compare<T: serde::Serialize + Send + 'static>(
    ctx: &Ctx,
    worker_id: &str,
    read: impl FnOnce(&Path, &str) -> Result<T, AppError> + Send + 'static,
) -> Result<Value, Value> {
    let id = parse_uuid(worker_id).map_err(Value::String)?;
    let registry = ctx.registry.clone();
    let db_path = ctx.engine.db_path().map(Path::to_path_buf);
    let compare = move || {
        let made = worktree_of(&registry, db_path.as_deref(), id)?;
        if let Some(why) = git::belongs::astray(&made.repo_root, &made.worktree)? {
            return Err(AppError::ThreadRead(why.to_string()));
        }
        read(&made.worktree, &made.base)
    };
    let answer = read_in_place(&GIT_READS, READ_TIMEOUT, compare)
        .await?
        .map_err(|e| task_panicked("compare", &e))?
        .map_err(|e| err_value(&e))?;
    ok_value(&answer)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerChangesArgs {
    worker_id: String,
}

/// `worker_changes { workerId }` → the files that differ between the worker's
/// worktree and the commit it began at ([`git::changes::WorkerChanges`]), also
/// after the worker has ended. Read-only; emits no events. What Ship would
/// refuse to commit is named with its reason and without counts.
pub async fn worker_changes(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let WorkerChangesArgs { worker_id } = parse_args(args)?;
    compare(&ctx, &worker_id, git::changes::changes).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerFileDiffArgs {
    worker_id: String,
    path: String,
}

/// `worker_file_diff { workerId, path }` → the patch of one file that
/// `worker_changes` lists ([`git::changes::FileDiff`]). `path` is the listed
/// one, inside the worktree; any other finds nothing.
pub async fn worker_file_diff(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let WorkerFileDiffArgs { worker_id, path } = parse_args(args)?;
    compare(&ctx, &worker_id, move |worktree, base| {
        git::changes::file_diff(worktree, base, Path::new(&path))
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::Receiver;

    use serde_json::json;

    use super::*;
    use crate::commands::Registry;
    use crate::commands::test_support::{runtime, test_ctx};
    use crate::events::{Provenance, WorkerSpawnedPayload, WorktreeCreatedPayload};
    use crate::git::test_support::{TempRepo, git_in, install_hook, lead_astray, write_file};
    use crate::orchestration::DomainEvent;
    use crate::paths::Paths;
    use crate::runtime::{Runtime, RuntimeConfig};
    use crate::worker::handle::{WorkerHandle, WorkerState};

    fn append(log: &mut EventLog, seq: u64, event_type: &str, payload: &Value) {
        log.append(
            seq,
            seq.cast_signed(),
            event_type,
            &payload.to_string(),
            &Provenance::default(),
        )
        .unwrap();
    }

    fn append_agent_tool_call(log: &mut EventLog, seq: u64, worker_id: Uuid, command: &str) {
        append(
            log,
            seq,
            "agent_tool_call",
            &serde_json::json!({
                "workerId": worker_id, "turnId": format!("t{seq}"), "toolUseId": format!("u{seq}"),
                "name": "Bash", "input": { "command": command }
            }),
        );
    }

    #[test]
    fn test_parse_ship_id_rejects_a_malformed_id() {
        let err = parse_ship_id("not-a-uuid").unwrap_err();
        assert_eq!(err.kind, ShipErrorKind::Unknown);
        assert_eq!(
            err.message,
            "The Ship Request Carried An Invalid Ship ID, So Nothing Ran — Ship Again."
        );
        assert_eq!((err.remedy, err.output), (None, None));
        let id = Uuid::new_v4();
        assert_eq!(parse_ship_id(&id.to_string()).unwrap(), id);
    }

    #[test]
    fn test_parse_worker_id_rejects_a_malformed_id() {
        let err = parse_worker_id("nope").unwrap_err();
        assert_eq!(err.kind, ShipErrorKind::WorkerNotFound);
        assert_eq!(
            err.message,
            "The Ship Request Named An Invalid Worker ID — Select The Worker Again, Then Ship."
        );
        assert_eq!((err.remedy, err.output), (None, None));
    }

    /// Before the first ship the range starts at `worktree_created`;
    /// after it, at the recorded last shipped seq.
    #[test]
    fn test_seq_range_from_log() {
        let mut log = EventLog::open_in_memory().unwrap();
        let me = Uuid::new_v4();
        append(
            &mut log,
            1,
            "worker_spawned",
            &serde_json::json!({ "workerId": me }),
        );
        append(
            &mut log,
            2,
            "worktree_created",
            &serde_json::json!({ "workerId": me }),
        );
        append_agent_tool_call(&mut log, 3, me, "pnpm build");

        assert_eq!(seq_range_from_log(&log, me, None).unwrap(), (2, 3));
        assert_eq!(seq_range_from_log(&log, me, Some(3)).unwrap(), (3, 3));
        assert_eq!(
            seq_range_from_log(&log, Uuid::new_v4(), None).unwrap(),
            (0, 3),
            "no worktree_created row: the range starts at the log's beginning"
        );
    }

    /// DIRECTIVE: runs `ship_context_from_log`, the composition the
    /// `ship_context` handler runs (`EventLog::events_for_worker_between`
    /// then `git::build_ship_context`), against a real (in-memory) `EventLog`,
    /// proving the seam between the data layer and the pure builder works
    /// end to end, not just each half in isolation (the data-layer half is
    /// covered in `orchestration::log`'s own tests, the builder half in
    /// `git::causal`'s).
    #[test]
    fn test_ship_context_composition_seeded_log_excludes_other_worker() {
        let mut log = EventLog::open_in_memory().unwrap();
        let me = Uuid::new_v4();
        let other = Uuid::new_v4();

        append(
            &mut log,
            1,
            "worktree_created",
            &serde_json::json!({ "workerId": me }),
        );
        append_agent_tool_call(&mut log, 2, other, "npm test");
        append_agent_tool_call(&mut log, 3, me, "pnpm build");

        let context = ship_context_from_log(&log, me, 0, 3, SHIP_CONTEXT_EVENT_LIMIT).unwrap();

        assert!(!context.events_truncated);
        assert_eq!(context.turns.len(), 1);
        assert_eq!(context.turns[0].turn_id, "t3");
        assert_eq!(context.turns[0].tool_calls[0].name, "Bash");
        assert_eq!(
            context.turns[0].tool_calls[0].target.as_deref(),
            Some("pnpm build")
        );
    }

    #[test]
    fn test_ship_context_empty_range_has_no_turns() {
        let mut log = EventLog::open_in_memory().unwrap();
        let me = Uuid::new_v4();
        // Rows on both edges of the empty `(5, 5]` range: an inclusive
        // lower bound would pull seq 5 in, a dropped upper bound seq 6.
        append_agent_tool_call(&mut log, 5, me, "pnpm build");
        append_agent_tool_call(&mut log, 6, me, "pnpm test");
        let (events, truncated) = log
            .events_for_worker_between(
                git::causal::RELEVANT_EVENT_TYPES,
                &me.to_string(),
                5,
                5,
                SHIP_CONTEXT_EVENT_LIMIT,
            )
            .unwrap();
        assert!(events.is_empty(), "(5, 5] holds no seq: {events:?}");
        let context = git::build_ship_context(events, me, 5, 5, truncated);
        assert_eq!(context.turns, []);
        assert_eq!(context.commits, []);
        assert!(!context.events_truncated);
    }

    /// DIRECTIVE (review FIX-1): a range where OTHER workers' rows vastly
    /// outnumber the shipping worker's own — enough that a range-wide cap
    /// would fill on cross-worker rows before reaching this worker's
    /// newest turn. `events_for_worker_between` filters to the worker in
    /// SQL before capping, so its one turn survives, untruncated.
    #[test]
    fn test_ship_context_worker_scoping_survives_heavy_cross_worker_noise() {
        let mut log = EventLog::open_in_memory().unwrap();
        let me = Uuid::new_v4();
        let other = Uuid::new_v4();

        for seq in 1..=20 {
            append_agent_tool_call(&mut log, seq, other, "noise");
        }
        append_agent_tool_call(&mut log, 21, me, "pnpm build");

        let context = ship_context_from_log(&log, me, 0, 21, 3).unwrap();

        assert!(
            !context.events_truncated,
            "only one matching row for `me` — never truncated"
        );
        assert_eq!(context.turns.len(), 1);
        assert_eq!(
            context.turns[0].tool_calls[0].target.as_deref(),
            Some("pnpm build")
        );
    }

    // ── Ship handlers: receipts and last_shipped ─────────────────────────

    /// A running worker; `isolated` is its worktree, the repository of that, and
    /// the commit it began at.
    fn handle(id: Uuid, isolated: Option<(&Path, &TempRepo, &str)>) -> WorkerHandle {
        WorkerHandle {
            id,
            state: WorkerState::Running,
            name: "ship".to_owned(),
            pid: None,
            started_at: 0,
            pty_writer: None,
            child: None,
            worktree_path: isolated.map(|(worktree, ..)| worktree.display().to_string()),
            repo_root: isolated.map(|(_, repo, _)| repo.root().display().to_string()),
            branch: None,
            base_commit: isolated.map(|(.., base)| base.to_owned()),
            last_shipped_seq: None,
            last_shipped_commit: None,
        }
    }

    /// Registers a worker on `worktree` (a linked worktree of `repo` on
    /// `branch`), forked from `repo`'s current `HEAD`.
    fn register_worker(ctx: &Ctx, repo: &TempRepo, worktree: &Path, branch: &str) -> Uuid {
        let id = Uuid::new_v4();
        let base = git::repo::head_sha(repo.root()).unwrap();
        ctx.registry
            .register(WorkerHandle {
                branch: Some(branch.to_owned()),
                ..handle(id, Some((worktree, repo, &base)))
            })
            .unwrap();
        id
    }

    /// Every `ship_progress` / `ship_settled` event emitted since the
    /// last call.
    async fn ship_events(ctx: &Ctx, events: &Receiver<DomainEvent>) -> Vec<SwarmEvent> {
        ctx.engine.flush().await.unwrap();
        events
            .try_iter()
            .map(|envelope| envelope.event)
            .filter(|event| {
                matches!(
                    event,
                    SwarmEvent::ShipProgress(_) | SwarmEvent::ShipSettled(_)
                )
            })
            .collect()
    }

    fn receipts(events: &[SwarmEvent]) -> Vec<&ShipSettledPayload> {
        events
            .iter()
            .filter_map(|event| match event {
                SwarmEvent::ShipSettled(payload) => Some(payload),
                _ => None,
            })
            .collect()
    }

    fn has_progress(events: &[SwarmEvent], step: &str, status: ShipStepStatus) -> bool {
        events.iter().any(|event| {
            matches!(event, SwarmEvent::ShipProgress(p) if p.step == step && p.status == status)
        })
    }

    /// A successful push settles exactly once when it is the final step
    /// and not at all otherwise, and records the pushed sha as the
    /// worker's last shipped commit.
    #[tokio::test]
    async fn test_git_push_settles_once_only_on_the_final_step_and_records_last_shipped() {
        let (ctx, _dir, events) = test_ctx();
        let repo = TempRepo::new("cmd-push");
        repo.add_bare_origin();
        let branch = "swarm/cmd-push-abcd1234";
        let worktree = repo.add_worktree("wt", branch);
        let id = register_worker(&ctx, &repo, &worktree, branch);
        write_file(&worktree, "a.txt", "a");
        git_in(&worktree, &["add", "a.txt"]);
        git_in(&worktree, &["commit", "-m", "a"]);
        let sha = git::repo::head_sha(&worktree).unwrap();

        for final_step in [false, true] {
            let ship_id = Uuid::new_v4();
            git_push(
                ctx.clone(),
                serde_json::json!({
                    "workerId": id.to_string(), "shipId": ship_id.to_string(), "finalStep": final_step
                }),
            )
            .await
            .unwrap();

            let emitted = ship_events(&ctx, &events).await;
            assert!(
                has_progress(&emitted, "push", ShipStepStatus::Ok),
                "{final_step}"
            );
            let settled = receipts(&emitted);
            if final_step {
                assert_eq!(settled.len(), 1, "exactly one receipt per attempt");
                assert_eq!(settled[0].ship_id, ship_id);
                assert_eq!(settled[0].status, ShipStepStatus::Ok);
                assert_eq!(settled[0].commit_sha.as_deref(), Some(sha.as_str()));
                assert_eq!(
                    settled[0].pushed_ref.as_deref(),
                    Some("origin/swarm/cmd-push-abcd1234")
                );
            } else {
                assert!(settled.is_empty(), "a non-final push must not settle");
            }
        }

        let info = ctx.registry.get_worker(&id).unwrap();
        assert_eq!(info.last_shipped_commit.as_deref(), Some(sha.as_str()));
        // The in-memory engine has no database, so the max seq read is 0.
        assert_eq!(info.last_shipped_seq, Some(0));
    }

    /// The compare receipt carries the sha and ref of the push the server
    /// recorded, whatever `commitSha`/`pushedRef` the caller sends, and
    /// carries neither when no push is on record.
    #[tokio::test]
    async fn test_ship_compare_url_receipt_comes_from_the_recorded_push() {
        const GITHUB: &str = "git@github.com:example/repo.git";
        let (ctx, _dir, events) = test_ctx();
        let repo = TempRepo::new("cmd-compare");
        let bare = repo.add_bare_origin().display().to_string();
        let branch = "swarm/cmd-compare-abcd1234";
        let worktree = repo.add_worktree("wt", branch);
        let id = register_worker(&ctx, &repo, &worktree, branch);
        write_file(&worktree, "a.txt", "a");
        git_in(&worktree, &["add", "a.txt"]);
        git_in(&worktree, &["commit", "-m", "a"]);
        let sha = git::repo::head_sha(&worktree).unwrap();
        git_in(repo.root(), &["remote", "set-url", "origin", GITHUB]);

        let compare_args = |ship_id: Uuid| {
            serde_json::json!({
                "workerId": id.to_string(), "shipId": ship_id.to_string(),
                "commitSha": "ffffffffffffffffffffffffffffffffffffffff",
                "pushedRef": "origin/not-what-was-pushed",
                "title": "t", "body": "b"
            })
        };

        // No push on record: the receipt names no commit or ref, even
        // though the caller sent both.
        ship_compare_url(ctx.clone(), compare_args(Uuid::new_v4()))
            .await
            .unwrap();
        let emitted = ship_events(&ctx, &events).await;
        let settled = receipts(&emitted);
        assert_eq!(settled.len(), 1);
        assert_eq!(settled[0].commit_sha, None);
        assert_eq!(settled[0].pushed_ref, None);

        git_in(repo.root(), &["remote", "set-url", "origin", &bare]);
        git_push(
            ctx.clone(),
            serde_json::json!({
                "workerId": id.to_string(), "shipId": Uuid::new_v4().to_string(), "finalStep": false
            }),
        )
        .await
        .unwrap();
        ship_events(&ctx, &events).await;
        git_in(repo.root(), &["remote", "set-url", "origin", GITHUB]);

        let ship_id = Uuid::new_v4();
        let url = ship_compare_url(ctx.clone(), compare_args(ship_id))
            .await
            .unwrap();
        let emitted = ship_events(&ctx, &events).await;
        let settled = receipts(&emitted);
        assert_eq!(settled.len(), 1, "exactly one receipt per attempt");
        assert_eq!(settled[0].ship_id, ship_id);
        assert_eq!(settled[0].commit_sha.as_deref(), Some(sha.as_str()));
        assert_eq!(
            settled[0].pushed_ref.as_deref(),
            Some("origin/swarm/cmd-compare-abcd1234")
        );
        assert_eq!(settled[0].pr_url.as_deref(), url.as_str());
    }

    /// A failed step settles the attempt with its error even when the
    /// client did not mark it final.
    #[tokio::test]
    async fn test_git_push_failure_settles_once_with_the_error() {
        let (ctx, _dir, events) = test_ctx();
        let ship_id = Uuid::new_v4();
        let err = git_push(
            ctx.clone(),
            serde_json::json!({
                "workerId": Uuid::new_v4().to_string(), "shipId": ship_id.to_string(), "finalStep": false
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err["kind"], "workerNotFound");

        let emitted = ship_events(&ctx, &events).await;
        assert!(has_progress(&emitted, "push", ShipStepStatus::Error));
        let settled = receipts(&emitted);
        assert_eq!(settled.len(), 1, "exactly one receipt per attempt");
        assert_eq!(settled[0].ship_id, ship_id);
        assert_eq!(settled[0].status, ShipStepStatus::Error);
        assert_eq!(
            settled[0].error.as_ref().map(|error| error.kind),
            Some(ShipErrorKind::WorkerNotFound)
        );
    }

    /// Over the wire, an `expectedRemote` that no longer matches `origin`
    /// refuses the push as `pushRejected`, settles the attempt once with
    /// that error, and records nothing as shipped.
    #[tokio::test]
    async fn test_git_push_with_a_stale_expected_remote_is_rejected_and_settles_once() {
        let (ctx, _dir, events) = test_ctx();
        let repo = TempRepo::new("cmd-push-stale-remote");
        let bare = repo.add_bare_origin();
        let branch = "swarm/cmd-stale-abcd1234";
        let worktree = repo.add_worktree("wt", branch);
        let id = register_worker(&ctx, &repo, &worktree, branch);
        git_in(&worktree, &["commit", "--allow-empty", "-m", "work"]);
        let previewed = bare.display().to_string();
        repo.git(&[
            "remote",
            "set-url",
            "origin",
            "https://example.invalid/moved.git",
        ]);

        let ship_id = Uuid::new_v4();
        let err = git_push(
            ctx.clone(),
            serde_json::json!({
                "workerId": id.to_string(), "shipId": ship_id.to_string(),
                "finalStep": true, "expectedRemote": previewed
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err["kind"], "pushRejected");
        assert_eq!(
            err["message"],
            "The `origin` Push URL Changed After The Preview, So Nothing Was Pushed — Refresh Preflight To Review The New Destination."
        );
        assert_eq!(
            err.get("output"),
            Some(&Value::Null),
            "an explicit null: {err}"
        );

        let emitted = ship_events(&ctx, &events).await;
        assert!(has_progress(&emitted, "push", ShipStepStatus::Error));
        let settled = receipts(&emitted);
        assert_eq!(settled.len(), 1, "exactly one receipt per attempt");
        assert_eq!(settled[0].ship_id, ship_id);
        assert_eq!(
            settled[0].error.as_ref().map(|error| error.kind),
            Some(ShipErrorKind::PushRejected)
        );
        let info = ctx.registry.get_worker(&id).unwrap();
        assert_eq!(
            info.last_shipped_commit, None,
            "a refused push records nothing as shipped"
        );
        assert_eq!(ctx.registry.push_record(&id), None);
    }

    /// A push of another commit than the one that was shown is refused, and the
    /// attempt ends once with it.
    #[tokio::test]
    async fn test_git_push_with_a_stale_sha_is_rejected_and_settles_once() {
        let (ctx, _dir, events) = test_ctx();
        let repo = TempRepo::new("cmd-push-stale-sha");
        let bare = repo.add_bare_origin();
        let branch = "swarm/cmd-stale-sha-abcd1234";
        let worktree = repo.add_worktree("wt", branch);
        let id = register_worker(&ctx, &repo, &worktree, branch);
        let shown = git::repo::head_sha(&worktree).unwrap();
        git_in(&worktree, &["commit", "--allow-empty", "-m", "later"]);

        let ship_id = Uuid::new_v4();
        let err = git_push(
            ctx.clone(),
            serde_json::json!({
                "workerId": id.to_string(), "shipId": ship_id.to_string(), "finalStep": true,
                "expectedRemote": bare.display().to_string(),
                "expectedBranch": branch, "expectedSha": shown
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err["kind"], "changed");
        assert_eq!(
            err["message"],
            "The Branch Moved After You Read It, So Nothing Was Pushed — Read The Changes Again, Then Ship."
        );

        let emitted = ship_events(&ctx, &events).await;
        assert_eq!(
            progress_rows(&emitted),
            [
                ("push", ShipStepStatus::Running),
                ("push", ShipStepStatus::Error)
            ]
        );
        let settled = receipts(&emitted);
        assert_eq!(settled.len(), 1, "exactly one receipt per attempt");
        assert_eq!(settled[0].ship_id, ship_id);
        assert_eq!(
            settled[0].error.as_ref().map(|error| error.kind),
            Some(ShipErrorKind::Changed)
        );
        assert_eq!(ctx.registry.push_record(&id), None);
        assert!(
            git::repo::rev_parse(&bare, branch).is_err(),
            "nothing was sent"
        );
    }

    /// A seal that no longer holds ends the attempt in its first step. The seal
    /// of now makes the commit, and `null` is no seal, as in an older client.
    #[tokio::test]
    async fn test_git_stage_commit_with_a_stale_seal_settles_once_on_the_staging_step() {
        let (ctx, _dir, events) = test_ctx();
        let repo = TempRepo::new("cmd-stale-seal");
        let branch = "swarm/cmd-stale-seal-abcd1234";
        let worktree = repo.add_worktree("wt", branch);
        let id = register_worker(&ctx, &repo, &worktree, branch);
        let seal = async || {
            let shown = serde_json::json!({ "workerId": id.to_string() });
            git_ship_preflight(ctx.clone(), shown).await.unwrap()["seal"].clone()
        };
        let stage = async |ship_id: Uuid, seal: Value| {
            let asked = serde_json::json!({
                "workerId": id.to_string(), "shipId": ship_id.to_string(),
                "message": "feat: a", "mode": "all", "finalStep": true, "expectedSeal": seal
            });
            git_stage_commit(ctx.clone(), asked).await
        };
        write_file(&worktree, "a.txt", "shown");
        let shown = seal().await;
        write_file(&worktree, "a.txt", "written since");

        let ship_id = Uuid::new_v4();
        let err = stage(ship_id, shown).await.unwrap_err();
        assert_eq!(err["kind"], "changed");
        assert_eq!(
            err["message"],
            "The Files Changed While You Read Them, So Nothing Was Committed — Read The Changes Again, Then Ship."
        );
        ctx.engine.flush().await.unwrap();
        let emitted: Vec<SwarmEvent> = events.try_iter().map(|envelope| envelope.event).collect();
        assert_eq!(
            progress_rows(&emitted),
            [
                ("staging", ShipStepStatus::Running),
                ("staging", ShipStepStatus::Error)
            ]
        );
        let settled = receipts(&emitted);
        assert_eq!(settled.len(), 1, "exactly one receipt per attempt");
        assert_eq!(settled[0].ship_id, ship_id);
        assert_eq!(settled[0].status, ShipStepStatus::Error);
        assert_eq!(
            settled[0].error.as_ref().map(|error| error.kind),
            Some(ShipErrorKind::Changed)
        );
        assert!(
            !emitted
                .iter()
                .any(|event| matches!(event, SwarmEvent::CommitCreated(_)))
        );

        let made = stage(Uuid::new_v4(), seal().await).await.unwrap();
        assert_eq!(made["asShown"], true);
        assert_eq!(made["message"], "feat: a");
        write_file(&worktree, "a.txt", "by an older client");
        let made = stage(Uuid::new_v4(), Value::Null).await.unwrap();
        assert_eq!(
            (&made["asShown"], &made["message"]),
            (&Value::Null, &Value::Null)
        );
    }

    /// The `ship_progress` rows in `events`, in order.
    fn progress_rows(events: &[SwarmEvent]) -> Vec<(&str, ShipStepStatus)> {
        events
            .iter()
            .filter_map(|event| match event {
                SwarmEvent::ShipProgress(p) => Some((p.step.as_str(), p.status)),
                _ => None,
            })
            .collect()
    }

    /// `nothingToCommit` is the one failure that settles nothing: the
    /// client recovers by pushing commits that already exist. The staging
    /// row is closed first, so it does not spin through that push.
    #[tokio::test]
    async fn test_git_stage_commit_nothing_to_commit_settles_nothing() {
        let (ctx, _dir, events) = test_ctx();
        let repo = TempRepo::new("cmd-nothing");
        let branch = "swarm/cmd-nothing-abcd1234";
        let worktree = repo.add_worktree("wt", branch);
        let id = register_worker(&ctx, &repo, &worktree, branch);

        let err = git_stage_commit(
            ctx.clone(),
            serde_json::json!({
                "workerId": id.to_string(), "shipId": Uuid::new_v4().to_string(),
                "message": "feat: nothing", "mode": "all", "finalStep": true
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err["kind"], "nothingToCommit");

        let emitted = ship_events(&ctx, &events).await;
        assert_eq!(
            progress_rows(&emitted),
            [
                ("staging", ShipStepStatus::Running),
                ("staging", ShipStepStatus::Ok),
                ("commit", ShipStepStatus::Running),
                ("commit", ShipStepStatus::Error),
            ]
        );
        assert!(receipts(&emitted).is_empty(), "{emitted:?}");
    }

    /// A commit hook runs under the commit step, and its failure is that
    /// step's: staging has ended by then.
    #[tokio::test]
    async fn test_git_stage_commit_reports_a_failed_hook_on_the_commit_step() {
        let (ctx, _dir, events) = test_ctx();
        let repo = TempRepo::new("cmd-hook");
        let branch = "swarm/cmd-hook-abcd1234";
        let worktree = repo.add_worktree("wt", branch);
        let id = register_worker(&ctx, &repo, &worktree, branch);
        install_hook(&repo, "pre-commit", "#!/bin/sh\nexit 1\n");
        write_file(&worktree, "a.txt", "a");

        let err = git_stage_commit(
            ctx.clone(),
            serde_json::json!({
                "workerId": id.to_string(), "shipId": Uuid::new_v4().to_string(),
                "message": "feat: a", "mode": "all", "finalStep": true
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err["kind"], "hookFailed");

        let emitted = ship_events(&ctx, &events).await;
        assert_eq!(
            progress_rows(&emitted),
            [
                ("staging", ShipStepStatus::Running),
                ("staging", ShipStepStatus::Ok),
                ("commit", ShipStepStatus::Running),
                ("commit", ShipStepStatus::Error),
            ]
        );
        assert_eq!(receipts(&emitted).len(), 1, "{emitted:?}");
    }

    /// A refusal before anything is staged is the staging step's failure,
    /// and the commit step never starts.
    #[tokio::test]
    async fn test_git_stage_commit_reports_a_detached_head_on_the_staging_step() {
        let (ctx, _dir, events) = test_ctx();
        let repo = TempRepo::new("cmd-detached");
        let branch = "swarm/cmd-detached-abcd1234";
        let worktree = repo.add_worktree("wt", branch);
        let id = register_worker(&ctx, &repo, &worktree, branch);
        git_in(&worktree, &["checkout", "--detach"]);
        write_file(&worktree, "a.txt", "a");

        let err = git_stage_commit(
            ctx.clone(),
            serde_json::json!({
                "workerId": id.to_string(), "shipId": Uuid::new_v4().to_string(),
                "message": "feat: a", "mode": "all", "finalStep": true
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err["kind"], "invalidBranch");

        let emitted = ship_events(&ctx, &events).await;
        assert_eq!(
            progress_rows(&emitted),
            [
                ("staging", ShipStepStatus::Running),
                ("staging", ShipStepStatus::Error),
            ]
        );
        assert_eq!(receipts(&emitted).len(), 1, "{emitted:?}");
    }

    /// `commit_created` names the branch the commit landed on: an agent
    /// that switched its worktree to another branch moves the commit
    /// there, and the event (with the PR body's causal record built from
    /// it) follows, never the branch recorded at spawn. The IPC result
    /// keeps its shape.
    #[tokio::test]
    async fn test_git_stage_commit_reports_the_live_branch_in_commit_created() {
        let (ctx, _dir, events) = test_ctx();
        let repo = TempRepo::new("cmd-live-branch");
        let recorded = "swarm/cmd-live-abcd1234";
        let worktree = repo.add_worktree("wt", recorded);
        let id = register_worker(&ctx, &repo, &worktree, recorded);
        git_in(&worktree, &["switch", "-c", "feature/foo"]);
        write_file(&worktree, "a.txt", "a");

        let outcome = git_stage_commit(
            ctx.clone(),
            serde_json::json!({
                "workerId": id.to_string(), "shipId": Uuid::new_v4().to_string(),
                "message": "feat: a", "mode": "all", "finalStep": false
            }),
        )
        .await
        .unwrap();
        assert_eq!(outcome.get("branch"), None, "{outcome}");

        ctx.engine.flush().await.unwrap();
        let created: Vec<CommitCreatedPayload> = events
            .try_iter()
            .filter_map(|envelope| match envelope.event {
                SwarmEvent::CommitCreated(payload) => Some(payload),
                _ => None,
            })
            .collect();
        assert_eq!(created.len(), 1, "{created:?}");
        assert_eq!(created[0].branch, "feature/foo");
        assert_eq!(Some(created[0].sha.as_str()), outcome["sha"].as_str());
        assert_eq!(
            git::repo::rev_parse(repo.root(), "refs/heads/feature/foo").unwrap(),
            created[0].sha
        );
    }

    /// A config file that cannot be parsed costs the commit its
    /// `Co-Authored-By` trailer, and says so as an error.
    #[tokio::test]
    async fn test_git_stage_commit_tells_a_damaged_config_file() {
        let (ctx, _dir, events) = test_ctx();
        let repo = TempRepo::new("cmd-damaged-config");
        let branch = "swarm/cmd-damaged-abcd1234";
        let worktree = repo.add_worktree("wt", branch);
        let id = register_worker(&ctx, &repo, &worktree, branch);
        write_file(&worktree, "a.txt", "a");
        let config = ctx.paths.data_dir.join(crate::config::CONFIG_FILE);
        std::fs::write(&config, r#"{"shipCoAuthoredBy": "A <a@example.com>",}"#).unwrap();

        git_stage_commit(
            ctx.clone(),
            serde_json::json!({
                "workerId": id.to_string(), "shipId": Uuid::new_v4().to_string(),
                "message": "feat: a", "mode": "all", "finalStep": false
            }),
        )
        .await
        .unwrap();

        ctx.engine.flush().await.unwrap();
        let told: Vec<_> = events
            .try_iter()
            .filter_map(|envelope| match envelope.event {
                SwarmEvent::SystemLog(log) => Some((log.level, log.message)),
                _ => None,
            })
            .collect();
        assert_eq!(
            told,
            [(
                "error".to_owned(),
                format!(
                    "Saved Settings Could Not Be Read, So The Commit Has No Configured Co-Author: \
                     Config Error: Failed To Read {}: It Is Not A JSON Object",
                    config.display()
                )
            )]
        );
    }

    /// A worker that cannot ship is a `ShipError`, never a guessed range.
    #[tokio::test]
    async fn test_ship_context_rejects_an_unknown_worker_with_a_ship_error() {
        let (ctx, _dir, _events) = test_ctx();
        let err = ship_context(
            ctx,
            serde_json::json!({ "workerId": Uuid::new_v4().to_string() }),
        )
        .await
        .unwrap_err();
        assert_eq!(err["kind"], "workerNotFound");
    }

    // ── What a thread changed ────────────────────────────────────────────

    /// The registry's worker first; after it is gone, the log's `worktree_created`.
    #[tokio::test]
    async fn test_a_thread_is_compared_while_its_worker_lives_and_after() {
        let repo = TempRepo::new("cmd-changes");
        let wt = repo.add_worktree("wt", "swarm/a");
        let base = git_in(&wt, &["rev-parse", "HEAD"]).stdout_trimmed();
        write_file(&wt, "a.txt", "new\n");
        let (rt, _cleanup) = runtime("cmd-changes");
        let id = Uuid::new_v4();
        let registry = Registry::new();
        let ask = |cmd: &'static str, args: Value| {
            registry.dispatch_remote(cmd, Ctx::from_runtime(&rt), args)
        };
        assert_eq!(
            ask("worker_changes", json!({ "workerId": id })).await,
            Err(json!(format!("Worker `{id}` Not Found")))
        );

        rt.sink
            .emit_awaiting_seq(
                SwarmEvent::WorktreeCreated(WorktreeCreatedPayload {
                    worker_id: id,
                    session_id: None,
                    repo_root: repo.root().display().to_string(),
                    worktree_path: wt.display().to_string(),
                    branch: "swarm/a".to_owned(),
                    base_commit: base.clone(),
                }),
                Provenance::default(),
            )
            .await
            .unwrap();
        rt.engine.flush().await.unwrap();
        let after = ask("worker_changes", json!({ "workerId": id }))
            .await
            .unwrap();
        assert_eq!(after["baseCommit"], base);
        assert_eq!(
            after["files"],
            json!([{
                "path": "a.txt", "previousPath": null, "status": "added", "insertions": 1, "deletions": 0,
                "binary": false, "untracked": true, "withheld": null,
            }])
        );
        assert_eq!(after["truncated"], false);

        rt.registry
            .register(handle(id, Some((wt.as_path(), &repo, base.as_str()))))
            .unwrap();
        assert_eq!(
            ask("worker_changes", json!({ "workerId": id }))
                .await
                .unwrap(),
            after
        );
        let patch = ask(
            "worker_file_diff",
            json!({ "workerId": id, "path": "a.txt" }),
        )
        .await
        .unwrap();
        assert!(patch["patch"].as_str().unwrap().ends_with("+new\n"));
        assert_eq!(patch["truncated"], false);

        let plain = Uuid::new_v4();
        rt.registry.register(handle(plain, None)).unwrap();
        assert_eq!(
            ask("worker_changes", json!({ "workerId": plain })).await,
            Err(json!(NO_WORKTREE))
        );
    }

    /// Neither while its worker lives nor after it does a read run git there.
    #[tokio::test]
    async fn test_a_thread_whose_worktree_leads_to_another_repository_is_not_read() {
        let repo = TempRepo::new("cmd-astray");
        let wt = repo.add_worktree("wt", "swarm/a");
        let base = git_in(&wt, &["rev-parse", "HEAD"]).stdout_trimmed();
        let (rt, _cleanup) = runtime("cmd-astray");
        let (alive, ended) = (Uuid::new_v4(), Uuid::new_v4());
        rt.registry
            .register(handle(alive, Some((wt.as_path(), &repo, base.as_str()))))
            .unwrap();
        rt.sink
            .emit_awaiting_seq(
                SwarmEvent::WorktreeCreated(WorktreeCreatedPayload {
                    worker_id: ended,
                    session_id: None,
                    repo_root: repo.root().display().to_string(),
                    worktree_path: wt.display().to_string(),
                    branch: "swarm/a".to_owned(),
                    base_commit: base.clone(),
                }),
                Provenance::default(),
            )
            .await
            .unwrap();
        rt.engine.flush().await.unwrap();
        let (_other, marker) = lead_astray(&wt);
        let registry = Registry::new();
        for id in [alive, ended] {
            for (cmd, args) in [
                ("worker_changes", json!({ "workerId": id })),
                (
                    "worker_file_diff",
                    json!({ "workerId": id, "path": "README.md" }),
                ),
            ] {
                let answer = registry.dispatch_remote(cmd, Ctx::from_runtime(&rt), args);
                let astray = git::belongs::Astray::GitFile.to_string();
                assert_eq!(answer.await, Err(json!(astray)), "{cmd}");
            }
        }
        assert!(!marker.exists(), "a program of the other repository ran");

        let away = repo.base().join("renamed");
        std::fs::rename(repo.root(), &away).unwrap();
        let args = json!({ "workerId": ended });
        let answer = registry.dispatch_remote("worker_changes", Ctx::from_runtime(&rt), args);
        let gone = git::belongs::Astray::RepositoryGone.to_string();
        assert_eq!(answer.await, Err(json!(gone)));
    }

    /// After a restart only the log knows the worktree of a worker that has ended.
    #[tokio::test]
    async fn test_a_folder_in_a_worktree_of_the_log_is_no_root_once_it_is_changed() {
        let repo = TempRepo::new("cmd-root");
        let wt = repo.add_worktree("w-7c6d5e4f", "swarm/a");
        let dir = repo.base().join("data");
        std::fs::create_dir(&dir).unwrap();
        let payload = json!({
            "workerId": Uuid::new_v4(),
            "sessionId": null,
            "repoRoot": repo.root(),
            "worktreePath": wt,
            "branch": "swarm/a",
            "baseCommit": "0",
        });
        let mut log = EventLog::open(&dir.join(crate::runtime::EVENT_LOG_FILE)).unwrap();
        append(&mut log, 1, "worktree_created", &payload);
        drop(log);
        let config = RuntimeConfig {
            paths: Paths { data_dir: dir },
            shell_name: "swarmd",
            bind: None,
        };
        let rt = Runtime::start(config, |_| {}).unwrap();
        let registry = Registry::new();
        let validate = || {
            let args = json!({ "path": wt });
            registry.dispatch_remote("validate_repo_root", Ctx::from_runtime(&rt), args)
        };
        assert!(validate().await.is_ok());
        lead_astray(&wt);
        let astray = git::belongs::Astray::GitFile.to_string();
        assert_eq!(validate().await, Err(json!(astray)));
        rt.shutdown(std::time::Duration::from_secs(10))
            .await
            .unwrap();
    }

    /// The log knows it, and that is all there is: it never had a worktree.
    #[tokio::test]
    async fn test_a_thread_that_ended_without_a_worktree_says_so() {
        let (rt, _cleanup) = runtime("cmd-changes-none");
        let id = Uuid::new_v4();
        let spawned = SwarmEvent::WorkerSpawned(WorkerSpawnedPayload {
            worker_id: id,
            name: "plain".to_owned(),
            pid: None,
            isolation: Some("none".to_owned()),
            windows_build: None,
        });
        rt.sink
            .emit_awaiting_seq(spawned, Provenance::default())
            .await
            .unwrap();
        rt.engine.flush().await.unwrap();
        for (cmd, args) in [
            ("worker_changes", json!({ "workerId": id })),
            (
                "worker_file_diff",
                json!({ "workerId": id, "path": "a.txt" }),
            ),
        ] {
            let answer = Registry::new()
                .dispatch_remote(cmd, Ctx::from_runtime(&rt), args)
                .await;
            assert_eq!(answer, Err(json!(NO_WORKTREE)), "{cmd}");
        }
    }
}
