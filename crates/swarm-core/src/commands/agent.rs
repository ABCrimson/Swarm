//! Provider-agent commands: `agent_turn_started`, `agent_spawn`,
//! `agent_send_turn`, `agent_cancel`, `agent_shutdown`, `agent_probe`,
//! `agent_permission_respond`, `set_agent_concurrency` and
//! `list_agent_sessions`.
//!
//! Only `with_adapter!` knows which Rust adapter serves which
//! [`ProviderId`]; `agent_spawn` and `agent_probe` use it. The commands
//! that act on a live session (`agent_send_turn`, `agent_cancel`,
//! `agent_permission_respond`, `agent_shutdown`) reach it through
//! `ctx.agent_session_registry`, keyed by worker id, never by provider;
//! `agent_send_turn` writes the message down and queues it, and the
//! scheduler looks the session up again when it dispatches it.
//! `list_agent_sessions` asks every session of that registry where it
//! stands and acts on none.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::agent::adapter::TurnOrigin;
use crate::agent::registry::{AttachPermit, SendPermit};
use crate::agent::scheduler::{settle_unsent, unsent_ending};
use crate::agent::{
    AgentAdapter, AgentScheduler, AgentSession, AgentSessionSnapshot, AgentSpawnSpec,
    AgentTurnRequest, MAX_AGENT_CONCURRENCY, MIN_AGENT_CONCURRENCY, PermissionDecision, ProviderId,
    TrustTier, TurnInput, TurnPriority, TurnSlots, WorkFolder,
};
use crate::error::AppError;
use crate::events::{
    AgentTurnRequestedPayload, AgentTurnStartedPayload, EventSink, Provenance, SwarmEvent,
};
use crate::redact::{head, redact};
use crate::worker::handle::WorkerConfig;
use crate::worker::lifecycle;

use super::{Ctx, err_value, ok_value, parse_args, parse_provenance, parse_uuid};

/// How long `agent_turn_started` waits for the writer to assign a seq.
const AGENT_TURN_STARTED_ACK_TIMEOUT: Duration = Duration::from_secs(5);

/// How long `agent_send_turn` waits for its request to be on disk.
const AGENT_TURN_REQUESTED_ACK_TIMEOUT: Duration = Duration::from_secs(5);

/// How much longer it waits once a kill or an app close began: long enough for
/// a healthy log, so that the message gets its receipt and its ending like any
/// other, and little of the time an app close has (2.5 s in both shells).
const AGENT_TURN_REQUESTED_CLOSING_GRACE: Duration = Duration::from_millis(250);

/// The longest `clientRequestId` that `agent_send_turn` takes, in bytes: the
/// log keeps it with the message.
const MAX_CLIENT_REQUEST_ID: usize = 128;

/// The longest note that `agent_permission_respond` takes, in bytes: it goes
/// to the provider and into the log.
const MAX_NOTE_BYTES: usize = 4096;

/// How much of a message the log keeps, in bytes of its redacted text.
const PROMPT_LOG_MAX_BYTES: usize = 256 * 1024;

/// Why a message was not sent when the log acknowledged it too late.
const LOG_TOOK_TOO_LONG: &str = "The Log Took Too Long, So The Message Was Not Sent";
/// Why it was not sent when its worker was closed before the log had it.
const CLOSED_FIRST: &str = "The Worker Was Closed Before This Message Was Sent";
/// Why it was not sent when its session was stopped first.
pub(crate) const SESSION_STOPPED: &str = "The Session Was Stopped Before This Message Was Sent";

/// Evaluates `$body` with `$adapter` bound to the Rust adapter serving
/// `$provider`, as `Some(result)`; `None` for a provider with no Rust
/// adapter (the webview chat path, or one not implemented yet). The
/// single provider-to-adapter mapping, written as a macro so each arm
/// is monomorphic: the adapters need not be object-safe.
macro_rules! with_adapter {
    ($ctx:expr, $provider:expr, |$adapter:ident| $body:expr) => {
        match $provider {
            ProviderId::ClaudeCode => {
                let $adapter = &*$ctx.claude_adapter;
                Some($body)
            }
            ProviderId::Codex => {
                let $adapter = &*$ctx.codex_adapter;
                Some($body)
            }
            ProviderId::OpenCode | ProviderId::Gemini | ProviderId::WebviewAnthropic => None,
        }
    };
}

/// The Title Case refusal for a provider `with_adapter!` has no
/// adapter for, naming it by its wire name.
fn no_adapter(provider: ProviderId) -> String {
    format!(
        "Provider Not Supported By The Backend: {}.",
        provider.as_str()
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentTurnStartedArgs {
    worker_id: String,
    model: String,
    request_id: String,
}

/// Records `agent_turn_started` for a turn the webview chat path runs
/// itself, and resolves to its seq (the `causeSeq` the turn's later
/// events cite).
pub async fn agent_turn_started(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentTurnStartedArgs {
        worker_id,
        model,
        request_id,
    } = parse_args(args)?;
    let uuid = parse_uuid(&worker_id)?;

    let ack = ctx.sink.emit_awaiting_seq(
        SwarmEvent::AgentTurnStarted(AgentTurnStartedPayload {
            worker_id: uuid,
            model,
            request_id,
        }),
        Provenance::default(),
    );

    match tokio::time::timeout(AGENT_TURN_STARTED_ACK_TIMEOUT, ack).await {
        Ok(Ok(seq)) => ok_value(&seq),
        Ok(Err(_)) => Err(Value::String("Event Writer Unavailable.".to_owned())),
        Err(_elapsed) => Err(Value::String("Agent Turn Started Timed Out.".to_owned())),
    }
}

/// `agent_spawn`'s error: `{ workerId, message }`, where `workerId` is
/// set when the PTY worker was created but the agent session failed to
/// attach (the worker stays usable as a plain terminal), and `null` when
/// no worker remains (none was created, or it was killed, or was being
/// killed, before or during its session's attach).
fn agent_spawn_error(worker_id: Option<String>, message: String) -> Value {
    serde_json::json!({ "workerId": worker_id, "message": message })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentSpawnArgs {
    config: WorkerConfig,
    provider: ProviderId,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    trust_tier: Option<String>,
    #[serde(default)]
    origin_worker: Option<String>,
    #[serde(default)]
    cause_seq: Option<u64>,
}

/// Spawns a PTY worker, then attaches a `provider` agent session to it.
/// Resolves to the worker id.
pub async fn agent_spawn(ctx: Ctx, args: Value) -> Result<Value, Value> {
    agent_spawn_with(ctx, args, crate::paths::home_dir).await
}

/// [`agent_spawn`] with the lookup of the home folder injected, so that a
/// test needs neither the user's own nor a changed environment.
async fn agent_spawn_with(
    ctx: Ctx,
    args: Value,
    home: impl FnOnce() -> Result<PathBuf, AppError> + Send,
) -> Result<Value, Value> {
    let AgentSpawnArgs {
        config,
        provider,
        model,
        trust_tier,
        origin_worker,
        cause_seq,
    } = parse_args(args)?;

    // Refuse before any side effect.
    if with_adapter!(ctx, provider, |_adapter| ()).is_none() {
        return Err(agent_spawn_error(None, no_adapter(provider)));
    }
    let provenance = parse_provenance(origin_worker, cause_seq)
        .map_err(|message| agent_spawn_error(None, message))?;
    let (config, folder) = in_a_folder(config, home)
        .await
        .map_err(|message| agent_spawn_error(None, message))?;
    // The adapter asks the same again; here nothing has begun yet. A token that
    // names no tier is the adapter's to refuse.
    if let (Some(folder), Some(tier)) = (&folder, TrustTier::from_token(trust_tier.as_deref())) {
        folder
            .admits(tier)
            .map_err(|refusal| agent_spawn_error(None, refusal.to_string()))?;
    }

    let registry = ctx.registry.clone();
    let sink = ctx.sink.clone();
    let repo_locks = ctx.repo_locks.clone();
    let worker_id = tokio::task::spawn_blocking(move || {
        lifecycle::do_spawn_worker(&sink, &registry, &repo_locks, config, provenance)
    })
    .await
    .map_err(|e| agent_spawn_error(None, e.to_string()))?
    .map_err(|e| agent_spawn_error(None, e.to_string()))?;

    attach_session(&ctx, worker_id, folder, provider, model, trust_tier).await
}

/// `config` with a folder for its shell, and that folder for its session,
/// compared with the home folder. A folder that nobody named is the home
/// folder: an agent never works in whatever folder the server was started in.
/// A worker that gets a worktree has its folder from there, so it has none here.
///
/// # Errors
///
/// No folder was named, and there is no home folder that an agent can stand
/// in: the message says why.
async fn in_a_folder(
    mut config: WorkerConfig,
    home: impl FnOnce() -> Result<PathBuf, AppError> + Send,
) -> Result<(WorkerConfig, Option<WorkFolder>), String> {
    if config.isolated_repo().is_some() {
        return Ok((config, None));
    }
    let home = home();
    if !config.cwd.trim().is_empty() {
        let folder = WorkFolder::compared(config.cwd.clone(), home).await;
        return Ok((config, Some(folder)));
    }
    let home = home.map_err(|e| {
        format!("No Folder Was Named, And The Home Folder Could Not Be Resolved: {e}")
    })?;
    let stands = home.is_absolute()
        && tokio::fs::metadata(&home)
            .await
            .is_ok_and(|entry| entry.is_dir());
    match home.clone().into_os_string().into_string() {
        Ok(cwd) if stands => {
            config.cwd.clone_from(&cwd);
            Ok((config, Some(WorkFolder::compared(cwd, Ok(home)).await)))
        }
        // The names as they are: whoever draws the message escapes it, and a path that was
        // escaped here as well could be neither read nor copied.
        Ok(cwd) => Err(format!(
            "No Folder Was Named, And The Home Folder Is Not An Absolute, Existing One: \"{cwd}\""
        )),
        Err(name) => Err(format!(
            "No Folder Was Named, And The Name Of The Home Folder Is Not Text: \"{}\"",
            name.display()
        )),
    }
}

/// Attaches a `provider` agent session to the PTY worker `worker_id`
/// and resolves to the worker id. The session runs in the worker's
/// worktree when it has one, else in `folder`, which is `None` only for a
/// worker that was to get a worktree.
///
/// The whole attach holds an [`AttachPermit`], so a `kill_worker` racing
/// it waits until this attach has ended, and the handshake runs under
/// [`AttachPermit::unless_closing`], so that kill does not wait it out:
/// the moment the kill marks the worker closing, the adapter's `spawn`
/// future is dropped, which kills the CLI it started, and the attach
/// fails as closing. A handshake that finished first leaves a session
/// that this attach either registers (the kill then stops it) or, when
/// the kill already began, stops itself before the permit lets the kill
/// go on. A kill never returns with this attach's provider still running.
async fn attach_session(
    ctx: &Ctx,
    worker_id: Uuid,
    folder: Option<WorkFolder>,
    provider: ProviderId,
    model: Option<String>,
    trust_tier: Option<String>,
) -> Result<Value, Value> {
    // A worker being killed gets no session.
    let permit = ctx
        .agent_session_registry
        .begin_attach(worker_id)
        .map_err(|e| agent_spawn_error(None, e.to_string()))?;
    // Nor does one already killed since its spawn returned.
    let info = ctx
        .registry
        .get_worker(&worker_id)
        .map_err(|e| agent_spawn_error(None, e.to_string()))?;
    let Some(folder) = info.worktree_path.map(WorkFolder::worktree).or(folder) else {
        return Err(agent_spawn_error(
            Some(worker_id.to_string()),
            "The Worker Has No Worktree For Its Session".to_owned(),
        ));
    };
    let spec = AgentSpawnSpec {
        worker_id,
        folder,
        model,
        resume: None,
        permission_mode: trust_tier,
    };

    let Some(spawned) = with_adapter!(ctx, provider, |adapter| {
        permit.unless_closing(adapter.spawn(spec)).await
    }) else {
        return Err(agent_spawn_error(
            Some(worker_id.to_string()),
            no_adapter(provider),
        ));
    };
    register_attached(ctx, &permit, worker_id, spawned).await
}

/// The rest of [`attach_session`] once its handshake has ended:
/// `spawned` is the adapter's result, or [`AppError::WorkerClosing`] when
/// a kill abandoned the handshake. Registers the session, or stops one
/// that a kill no longer lets register, while `permit` still holds that
/// kill back.
async fn register_attached(
    ctx: &Ctx,
    permit: &AttachPermit,
    worker_id: Uuid,
    spawned: Result<Result<Box<dyn AgentSession>, AppError>, AppError>,
) -> Result<Value, Value> {
    let spawned = match spawned {
        Ok(spawned) => spawned,
        Err(closing) => {
            tracing::info!(%worker_id, "agent_spawn: a kill abandoned the session's handshake");
            return Err(agent_spawn_error(None, closing.to_string()));
        }
    };
    match spawned {
        Ok(session) => {
            let session: std::sync::Arc<dyn AgentSession> = std::sync::Arc::from(session);
            // A kill that began during the handshake refuses the
            // registration; the session is stopped here, while the permit
            // still holds that kill back.
            if let Err(e) = permit.insert(session.clone()) {
                if let Err(err) = session.kill().await {
                    tracing::warn!(%worker_id, error = %err, "agent_spawn: session shutdown after a kill during attach failed");
                }
                return Err(agent_spawn_error(None, e.to_string()));
            }
            // Every removal runs through `kill_worker`, which the permit
            // holds back, so the worker is still here; the lookup keeps a
            // worker removed any other way from keeping a live session.
            if let Err(e) = ctx.registry.get_worker(&worker_id) {
                if let Some(session) = ctx.agent_session_registry.take_session(&worker_id)
                    && let Err(err) = session.kill().await
                {
                    tracing::warn!(%worker_id, error = %err, "agent_spawn: session shutdown after the worker vanished during attach failed");
                }
                return Err(agent_spawn_error(None, e.to_string()));
            }
            ok_value(&worker_id.to_string())
        }
        Err(e) => {
            // A kill waiting on this attach removes the worker next, so
            // it is reported gone, never usable as a plain terminal.
            let gone = ctx
                .agent_session_registry
                .ensure_open(&worker_id)
                .and_then(|()| ctx.registry.get_worker(&worker_id).map(drop));
            if let Err(gone) = gone {
                tracing::error!(%worker_id, error = %e, "agent_spawn: session attach failed while the worker was killed");
                return Err(agent_spawn_error(None, gone.to_string()));
            }
            tracing::error!(%worker_id, error = %e, "agent_spawn: session attach failed; the worker remains usable as a plain terminal");
            Err(agent_spawn_error(
                Some(worker_id.to_string()),
                e.to_string(),
            ))
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentSendTurnArgs {
    worker_id: String,
    prompt: String,
    #[serde(default)]
    client_request_id: Option<String>,
}

/// What [`agent_send_turn`] answers.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QueuedTurn {
    /// The message's id, which its start and its ending carry.
    request_id: Uuid,
    /// The seq of its `agent_turn_requested`.
    seq: u64,
}

/// Sends a message to the worker's agent session: writes it down as
/// `agent_turn_requested`, queues it on the scheduler once that row is on
/// disk, and resolves to its `{ requestId, seq }`. Messages to one worker are
/// written down and queued in the same order. The provider gets the message as
/// it was typed; the row holds it redacted and cut (`request_payload`).
///
/// A message is refused, with nothing written down, while a kill is closing
/// the worker ([`AppError::WorkerClosing`]), when the worker has no agent
/// session ([`AppError::WorkerNotFound`]) and when the queue is full
/// ([`AppError::QueueFull`]). A message the log cannot take, or does not
/// acknowledge in time, is never sent, though its row and its ending may still
/// come (see `record`). Every message that was written down gets one
/// `agent_turn_settled` with its `requestId`: from its session once it became a
/// turn, and otherwise from the scheduler, or from the kill, stop or close that
/// took it out of the queue (see `end_waiting`).
pub async fn agent_send_turn(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentSendTurnArgs {
        worker_id,
        prompt,
        client_request_id,
    } = parse_args(args)?;
    let uuid = parse_uuid(&worker_id)?;
    if client_request_id
        .as_ref()
        .is_some_and(|id| id.len() > MAX_CLIENT_REQUEST_ID)
    {
        return Err(Value::String(
            "The Client Request Id Is Too Long.".to_owned(),
        ));
    }
    // A task of its own: a caller that leaves cannot stop it between the
    // record and the queue.
    let queued = tokio::spawn(record_then_queue(ctx, uuid, prompt, client_request_id))
        .await
        .map_err(|e| Value::String(e.to_string()))?
        .map_err(|e| err_value(&e))?;
    ok_value(&queued)
}

/// The body of [`agent_send_turn`]. The permit is held to the end, so the
/// worker's next message is written down only once this one is queued, and a
/// kill that begins meanwhile finds it in the queue.
async fn record_then_queue(
    ctx: Ctx,
    worker_id: Uuid,
    prompt: String,
    client_request_id: Option<String>,
) -> Result<QueuedTurn, AppError> {
    let request_id = Uuid::new_v4();
    // Redacting a long message is work, so it is off the async threads, and
    // done before the permit is taken: neither the worker's other messages nor
    // a kill wait for it.
    let (prompt, payload) = tokio::task::spawn_blocking(move || {
        let payload = request_payload(worker_id, request_id, client_request_id, &prompt);
        (prompt, payload)
    })
    .await
    .map_err(|e| AppError::EventLog(format!("The Message Could Not Be Prepared: {e}")))?;

    let sending = ctx.agent_session_registry.begin_send(worker_id).await?;
    // Before anything is written down: a full queue has no request to end.
    let place = ctx.scheduler.try_reserve()?;
    let seq = record(&ctx.sink, &sending, payload).await?;

    let turn = TurnInput {
        prompt,
        request_id: Some(request_id),
        cause_seq: Some(seq),
    };
    let origin = turn.origin();
    let request = AgentTurnRequest {
        worker_id,
        turn,
        priority: TurnPriority::Normal,
    };
    if let Err(e) = ctx.scheduler.enqueue_reserved(place, request) {
        settle_unsent(&ctx.sink, worker_id, origin, e.to_string(), false);
        return Err(e);
    }
    // A stop takes the session out before it empties the queue. If the session
    // is gone here, that may have been before this message was in the queue, so
    // this end of the race ends it; it would wait for a free slot otherwise. A
    // kill needs no such look: it waits for `sending` first.
    if let Err(AppError::WorkerNotFound { .. }) = ctx.agent_session_registry.get(&worker_id) {
        end_waiting(&ctx.scheduler, &ctx.sink, worker_id, SESSION_STOPPED).await;
    }
    Ok(QueuedTurn { request_id, seq })
}

/// What the log keeps of a message: that it was sent, to whom and under which
/// ids, and its text, with known secrets removed and then cut to
/// [`PROMPT_LOG_MAX_BYTES`]. In that order: a cut through a secret would leave
/// a part that no pattern knows.
fn request_payload(
    worker_id: Uuid,
    request_id: Uuid,
    client_request_id: Option<String>,
    prompt: &str,
) -> AgentTurnRequestedPayload {
    let redacted = redact(prompt);
    let (kept, cut) = head(&redacted, PROMPT_LOG_MAX_BYTES);
    AgentTurnRequestedPayload {
        worker_id,
        request_id,
        client_request_id,
        prompt: Some(kept.to_owned()),
        prompt_bytes: Some(redacted.len() as u64),
        truncated: cut.then_some(true),
    }
}

/// Writes `request` down and resolves to its seq once it is on disk.
///
/// It gives up after `AGENT_TURN_REQUESTED_ACK_TIMEOUT`, or
/// `AGENT_TURN_REQUESTED_CLOSING_GRACE` after a kill or an app close began, so
/// that neither waits out a slow log. The row may still land then. The message
/// is not sent, so the writer itself ends the request right behind its row
/// ([`EventSink::emit_awaiting_seq_or`]), also in the last drain of an app
/// close, when the sinks are shut.
///
/// # Errors
///
/// [`AppError::EventLog`] — the log dropped the row, or took too long.
/// [`AppError::WorkerClosing`] — the worker was closed first. Either way the
/// message must not be sent, and its ending is taken care of.
async fn record(
    sink: &EventSink,
    sending: &SendPermit,
    request: AgentTurnRequestedPayload,
) -> Result<u64, AppError> {
    let (worker_id, request_id) = (request.worker_id, request.request_id);
    // Why nobody took the seq, and whether a person stopped the message. Unset,
    // this task itself was dropped, which only the end of the app does.
    let gave_up = Arc::new(OnceLock::<(&str, bool)>::new());
    let mut written = sink.emit_awaiting_seq_or(
        SwarmEvent::AgentTurnRequested(request),
        Provenance::default(),
        {
            let gave_up = Arc::clone(&gave_up);
            move || {
                let (why, cancelled) = *gave_up.get().unwrap_or(&(CLOSED_FIRST, true));
                unsent_ending(worker_id, Some(request_id), why.to_owned(), cancelled)
            }
        },
    );
    let acknowledged = tokio::time::timeout(AGENT_TURN_REQUESTED_ACK_TIMEOUT, &mut written);
    let waited = match sending.unless_closing(acknowledged).await {
        Ok(waited) => waited.map_err(|_elapsed| {
            let error = AppError::EventLog(LOG_TOOK_TOO_LONG.to_owned());
            ((LOG_TOOK_TOO_LONG, false), error)
        }),
        Err(closing) => tokio::time::timeout(AGENT_TURN_REQUESTED_CLOSING_GRACE, &mut written)
            .await
            .map_err(|_elapsed| ((CLOSED_FIRST, true), closing)),
    };
    let (reason, error) = match waited {
        Ok(Ok(seq)) => return Ok(seq),
        Ok(Err(_)) => {
            return Err(AppError::EventLog(
                "The Message Could Not Be Recorded, So It Was Not Sent".to_owned(),
            ));
        }
        Err(gave_up) => gave_up,
    };
    // Set before the receiver closes: the writer reads it only after that.
    let _ = gave_up.set(reason);
    written.close();
    // The seq came between the last look and the closing, so the row counts as
    // claimed and its ending is due here.
    if let Ok(seq) = written.try_recv() {
        let origin = TurnOrigin {
            request_id: Some(request_id),
            cause_seq: Some(seq),
        };
        let (why, cancelled) = reason;
        settle_unsent(sink, worker_id, origin, why.to_owned(), cancelled);
    }
    Err(error)
}

/// Takes the messages that wait for `worker_id` out of the queue and ends
/// each as one that a person stopped, with `why` as its error. The running
/// turn is its session's to end. The dispatch loop does it from this future's
/// first poll on, so a caller that is dropped after that stops nothing.
pub(crate) async fn end_waiting(
    scheduler: &AgentScheduler,
    sink: &EventSink,
    worker_id: Uuid,
    why: &'static str,
) {
    let sink = sink.clone();
    let ended = scheduler
        .withdraw(worker_id, move |request| {
            settle_unsent(
                &sink,
                worker_id,
                request.turn.origin(),
                why.to_owned(),
                true,
            );
        })
        .await;
    if ended > 0 {
        tracing::info!(%worker_id, ended, why, "ended the messages that waited for a stopped agent session");
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentCancelArgs {
    worker_id: String,
    turn_id: String,
}

/// Cancels an in-flight turn on the worker's agent session.
pub async fn agent_cancel(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentCancelArgs { worker_id, turn_id } = parse_args(args)?;
    let uuid = parse_uuid(&worker_id)?;
    let session = ctx
        .agent_session_registry
        .get(&uuid)
        .map_err(|e| err_value(&e))?;
    session.cancel(turn_id).await.map_err(|e| err_value(&e))?;
    ok_value(&())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentShutdownArgs {
    worker_id: String,
}

/// Shuts down the worker's agent session, if it has one, and ends the
/// messages that wait for it. The PTY worker itself is untouched. A
/// `kill_worker` racing this waits for the shutdown to finish before it
/// touches the worker. A message that is queued after the withdrawal, because
/// its send began before the session was gone, is ended by that send.
pub async fn agent_shutdown(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentShutdownArgs { worker_id } = parse_args(args)?;
    let uuid = parse_uuid(&worker_id)?;
    if let Some(session) = ctx.agent_session_registry.take_session(&uuid) {
        // Both begin in one poll, so a caller that leaves cannot stop the
        // session and leave its messages waiting, or the other way round. The
        // withdrawal goes first: it is in the queue before the running turn
        // can end and let the next one start.
        let ((), stopped) = tokio::join!(
            biased;
            end_waiting(&ctx.scheduler, &ctx.sink, uuid, SESSION_STOPPED),
            session.shutdown(),
        );
        stopped.map_err(|e| err_value(&e))?;
    }
    ok_value(&())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentProbeArgs {
    /// Which provider to probe; omitted or `null` means `claude_code`, so
    /// an argument-less `{}` call probes Claude Code.
    #[serde(default)]
    provider: Option<ProviderId>,
}

/// Probes whether `provider`'s CLI is installed and usable.
pub async fn agent_probe(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentProbeArgs { provider } = parse_args(args)?;
    let provider = provider.unwrap_or(ProviderId::ClaudeCode);
    match with_adapter!(ctx, provider, |adapter| adapter.probe().await) {
        Some(Ok(report)) => ok_value(&report),
        Some(Err(e)) => Err(err_value(&e)),
        None => Err(Value::String(no_adapter(provider))),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentPermissionRespondArgs {
    worker_id: String,
    request_id: String,
    decision: PermissionDecision,
    #[serde(default)]
    note: Option<String>,
}

/// What [`agent_permission_respond`] answers.
#[derive(Serialize)]
struct PermissionAnswer {
    /// This answer is the one the log records.
    applied: bool,
}

/// The note that goes with an answer: trimmed, and `None` when nothing is
/// left of it.
///
/// # Errors
///
/// The Title Case refusal of a note that comes with an Allow, or that is
/// longer than [`MAX_NOTE_BYTES`].
fn note_for(decision: PermissionDecision, note: Option<String>) -> Result<Option<String>, String> {
    let Some(note) = note
        .as_deref()
        .map(str::trim)
        .filter(|note| !note.is_empty())
    else {
        return Ok(None);
    };
    if decision != PermissionDecision::Deny {
        return Err("A Note Goes With A Denial Only.".to_owned());
    }
    if note.len() > MAX_NOTE_BYTES {
        return Err("The Note Is Longer Than 4,096 Bytes.".to_owned());
    }
    Ok(Some(note.to_owned()))
}

/// Answers a pending `agent_permission_request` on the worker's agent
/// session, and resolves to `{ applied }`: whether the log records this
/// answer as the one that ended the question. It is `false`, and no error,
/// when the question was no longer open. A denial can say why in a `note`
/// (see [`crate::agent::adapter::AgentSession::respond_permission`]).
pub async fn agent_permission_respond(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let AgentPermissionRespondArgs {
        worker_id,
        request_id,
        decision,
        note,
    } = parse_args(args)?;
    let uuid = parse_uuid(&worker_id)?;
    let note = note_for(decision, note).map_err(Value::String)?;
    let session = ctx
        .agent_session_registry
        .get(&uuid)
        .map_err(|e| err_value(&e))?;
    let applied = session
        .respond_permission(request_id, decision, note)
        .await
        .map_err(|e| err_value(&e))?;
    ok_value(&PermissionAnswer { applied })
}

#[derive(Deserialize)]
struct SetAgentConcurrencyArgs {
    limit: u32,
}

/// Sets how many agent turns run at once: persisted to
/// `swarm-config.json` (`agent_concurrency`, re-applied by
/// [`crate::runtime::Runtime::start`]) and applied live. Resolves to the
/// cap in force once this call has applied.
///
/// Validate, persist, then apply: a failed write must not leave the
/// scheduler enforcing a cap neither the UI nor the file agrees with.
/// Overlapping calls are serialized (see
/// [`crate::agent::AgentScheduler::lock_concurrency_setting`]): calls
/// apply in the order they reach the setting's lock, and the file and the
/// scheduler always end on the same value. Each request runs as its own
/// task, so two requests sent without waiting for the first reply can
/// reach the lock in either order.
pub async fn set_agent_concurrency(ctx: Ctx, args: Value) -> Result<Value, Value> {
    let SetAgentConcurrencyArgs { limit } = parse_args(args)?;

    if !(MIN_AGENT_CONCURRENCY..=MAX_AGENT_CONCURRENCY).contains(&limit) {
        return Err(Value::String(format!(
            "Agent Concurrency Must Be Between {MIN_AGENT_CONCURRENCY} And {MAX_AGENT_CONCURRENCY}, Got {limit}."
        )));
    }

    apply_agent_concurrency(&ctx, limit, move |paths| {
        crate::config::write_value(paths, "agent_concurrency", serde_json::json!(limit))
    })
    .await
}

/// Under the setting's lock, persists `limit` with `write` (on the
/// blocking pool), applies it to the scheduler and resolves to the cap
/// then in force. `write` is the config write, a parameter so tests can
/// hold it open while a second call queues on the lock.
async fn apply_agent_concurrency(
    ctx: &Ctx,
    limit: u32,
    write: impl FnOnce(&crate::Paths) -> Result<(), crate::error::AppError> + Send + 'static,
) -> Result<Value, Value> {
    let _setting = ctx.scheduler.lock_concurrency_setting().await;
    let paths = ctx.paths.clone();
    tokio::task::spawn_blocking(move || write(&paths))
        .await
        .map_err(|e| Value::String(e.to_string()))?
        .map_err(|e| err_value(&e))?;

    ctx.scheduler.set_concurrency(limit as usize);
    ok_value(&ctx.scheduler.concurrency())
}

/// Result of [`list_agent_sessions`].
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionList {
    /// The log head read before any session was asked: every session here is
    /// at least as new as the event with this seq.
    pub as_of_seq: u64,
    /// The scheduler's turn slots.
    pub turns: TurnSlots,
    /// Every live session, oldest first.
    pub sessions: Vec<AgentSessionSnapshot>,
}

/// Every live agent session with its running turn and open questions, and the
/// turn slots, from memory: nothing is read from the log and no provider is
/// asked. For a client that attaches after the events it would need.
pub async fn list_agent_sessions(ctx: Ctx, _args: Value) -> Result<Value, Value> {
    // First, and on its own line: a head read after the sessions could be
    // newer than they are, and a client would skip events they do not hold.
    let as_of_seq = ctx.engine.head_seq();
    let turns = ctx.scheduler.slots();
    ok_value(&AgentSessionList {
        as_of_seq,
        turns,
        sessions: ctx.agent_session_registry.snapshot_all(),
    })
}

#[cfg(test)]
mod tests {
    use std::assert_matches;
    use std::collections::HashSet;
    use std::mem::DropGuard;
    use std::path::Path;

    use serde_json::json;
    use tokio::sync::oneshot::error::TryRecvError;
    use tokio::task::JoinHandle;

    use super::*;
    use crate::agent::ClaudeCodeAdapter;
    use crate::agent::adapter::{BoxFuture, ExitSummary};
    use crate::agent::child_leases::ChildLeases;
    use crate::agent::scheduler::AGENT_TURN_QUEUE_CAPACITY;
    use crate::agent::{AgentSessionRegistry, listed_session};
    use crate::commands::test_support::{
        GatedAgent, HANDSHAKE, attach_gated, test_ctx, test_ctx_with_claude, test_ctx_with_codex,
        test_ctx_with_fakes,
    };
    use crate::commands::worker::{kill_worker, spawn_worker};
    use crate::events::AgentSessionExitedPayload;
    use crate::git::test_support::link_dir;
    use crate::orchestration::{DomainEvent, EventLog, OrchestrationEngine};
    use crate::test_support::{Met, wait_for};

    /// Written by the fake CLI's `"held"` `initialize` once it is waiting
    /// (`tests/fixtures/claude_code/fake_claude_cli.mjs`).
    const HELD_MARKER: &str = "swarm-fake-claude.held";
    /// Releases the fake CLI's `"held"` `initialize` reply.
    const RELEASE_MARKER: &str = "swarm-fake-claude.release";

    /// A Claude Code adapter that runs the fake CLI with `scenario`.
    fn fake_claude(sink: EventSink, scenario: &str) -> ClaudeCodeAdapter {
        let fixture = |name: &str| {
            format!(
                "{}/tests/fixtures/claude_code/{name}",
                env!("CARGO_MANIFEST_DIR")
            )
        };
        ClaudeCodeAdapter::with_test_binary(
            sink,
            "node",
            vec![fixture("fake_claude_cli.mjs"), fixture(scenario)],
        )
        .with_handshake_timeout(HANDSHAKE)
    }

    /// Starts `agent_spawn` in `cwd` and waits until the fake CLI holds
    /// its `initialize` reply. Resolves to the new worker's id and the
    /// running `agent_spawn`.
    async fn attach_held(ctx: &Ctx, cwd: &Path) -> (Uuid, JoinHandle<Result<Value, Value>>) {
        let spawn = tokio::spawn(agent_spawn(
            ctx.clone(),
            json!({"config": {"name": "w", "cwd": cwd}, "provider": "claude_code"}),
        ));
        let id = wait_for("the PTY worker", || {
            ctx.registry.list_workers().first().map(|worker| worker.id)
        })
        .await;
        wait_for("the held initialize", || {
            cwd.join(HELD_MARKER).exists().then_some(())
        })
        .await;
        (id, spawn)
    }

    /// When a kill counts as hung: far beyond what a busy machine takes for
    /// one, and far below [`HANDSHAKE`], which a kill must not wait out.
    const KILL_HANGS: Duration = Duration::from_mins(2);

    /// The pid file `handshake_silent.mjs` writes at start; the adapter
    /// passes the worker id as `--session-id`, which names it.
    fn claude_pid_file(worker_id: Uuid) -> PathBuf {
        std::env::temp_dir().join(format!("swarm-fake-claude-{worker_id}.pid"))
    }

    /// The Claude Code fake's pid for `worker_id`, once its pid file is
    /// written.
    fn claude_pid(worker_id: Uuid) -> Option<u32> {
        std::fs::read_to_string(claude_pid_file(worker_id))
            .ok()?
            .trim()
            .parse()
            .ok()
    }

    /// The `node <fake app-server> --script <script> --record <record>`
    /// arguments for [`test_ctx_with_codex`].
    fn fake_codex_args(record: &Path, script: &str) -> Vec<String> {
        let fixture =
            |name: &str| format!("{}/tests/fixtures/codex/{name}", env!("CARGO_MANIFEST_DIR"));
        vec![
            fixture("fake_codex_app_server.mjs"),
            "--script".to_owned(),
            fixture(script),
            "--record".to_owned(),
            record.display().to_string(),
        ]
    }

    /// The Codex fake's pid, from the `{"fake":"started"}` entry it
    /// records at start.
    fn codex_pid(record: &Path) -> Option<u32> {
        std::fs::read_to_string(record)
            .ok()?
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find(|entry| entry["fake"] == "started")
            .and_then(|entry| entry["pid"].as_u64())
            .and_then(|pid| u32::try_from(pid).ok())
    }

    /// Starts `agent_spawn` for `provider` in `cwd` and waits until
    /// `pid_of` reads the pid of the CLI it started for the new worker.
    /// Resolves to the worker id, that CLI and the running `agent_spawn`.
    async fn attach_until_cli_runs(
        ctx: &Ctx,
        cwd: &Path,
        provider: &str,
        pid_of: impl Fn(Uuid) -> Option<u32>,
    ) -> (Uuid, Met, JoinHandle<Result<Value, Value>>) {
        attach_config_until_cli_runs(ctx, json!({"name": "w", "cwd": cwd}), provider, pid_of).await
    }

    /// [`attach_until_cli_runs`] for a worker spawned from `config`.
    async fn attach_config_until_cli_runs(
        ctx: &Ctx,
        config: Value,
        provider: &str,
        pid_of: impl Fn(Uuid) -> Option<u32>,
    ) -> (Uuid, Met, JoinHandle<Result<Value, Value>>) {
        let spawn = tokio::spawn(agent_spawn(
            ctx.clone(),
            json!({"config": config, "provider": provider}),
        ));
        let id = wait_for("the PTY worker", || {
            ctx.registry.list_workers().first().map(|worker| worker.id)
        })
        .await;
        let pid = wait_for("the CLI's pid", || pid_of(id)).await;
        (id, Met::at(pid), spawn)
    }

    /// Kills `id` and resolves to what the kill answers.
    async fn kill(ctx: &Ctx, id: Uuid) -> Result<Value, Value> {
        let kill = kill_worker(ctx.clone(), json!({"id": id.to_string()}));
        tokio::time::timeout(KILL_HANGS, kill)
            .await
            .expect("the kill waits the handshake out")
    }

    /// Asserts that `agent_spawn` reports the cancelled attach in its
    /// existing shape (no surviving worker, the closing refusal) and that
    /// nothing of `id` stays registered: no worker, no session, no
    /// closing mark, no attach permit.
    fn assert_cancelled(ctx: &Ctx, id: Uuid, spawned: Result<Value, Value>) {
        let err = spawned.unwrap_err();
        assert_eq!(err["workerId"], Value::Null, "{err}");
        assert_eq!(
            err["message"],
            AppError::WorkerClosing { id: id.to_string() }.to_string()
        );
        assert_registry_clean(ctx, id);
    }

    /// Nothing of `id` stays registered: no worker, no session, no
    /// closing mark, no attach permit or session stop (no fence at all).
    fn assert_registry_clean(ctx: &Ctx, id: Uuid) {
        assert!(ctx.registry.get_worker(&id).is_err(), "the worker is gone");
        assert!(!ctx.agent_session_registry.is_closing(&id));
        assert!(
            !ctx.agent_session_registry.is_fenced(&id),
            "no closing mark, attach permit or session stop is left"
        );
        assert_matches!(
            ctx.agent_session_registry.get(&id).err(),
            Some(AppError::WorkerNotFound { .. }),
            "no session is registered"
        );
    }

    /// How many `agent_session_started` events `log` holds for `worker_id`.
    fn started_for(log: &[SwarmEvent], worker_id: Uuid) -> usize {
        log.iter()
            .filter(|event| {
                matches!(event, SwarmEvent::AgentSessionStarted(started) if started.worker_id == worker_id)
            })
            .count()
    }

    /// Every envelope the engine has emitted so far.
    async fn emitted(
        ctx: &Ctx,
        events: &std::sync::mpsc::Receiver<DomainEvent>,
    ) -> Vec<SwarmEvent> {
        ctx.engine.flush().await.unwrap();
        events.try_iter().map(|envelope| envelope.event).collect()
    }

    /// Two overlapping calls: the first holds its config write open until
    /// the second has queued on the setting's lock. The later call is the
    /// one in force, in the file and in the scheduler, and each reply names
    /// the cap in force when it was applied.
    #[tokio::test]
    async fn test_set_agent_concurrency_applies_the_last_call_to_start() {
        let (ctx, _dir, _events) = test_ctx();
        let (entered_tx, entered) = tokio::sync::oneshot::channel();
        let (release_tx, release) = std::sync::mpsc::channel::<()>();
        let first = tokio::spawn({
            let ctx = ctx.clone();
            async move {
                apply_agent_concurrency(&ctx, 2, move |paths| {
                    entered_tx.send(()).unwrap();
                    // A panicking test drops `release_tx`, which ends this wait.
                    release.recv().unwrap();
                    crate::config::write_value(paths, "agent_concurrency", json!(2))
                })
                .await
            }
        });
        entered.await.unwrap();

        let mut second = std::pin::pin!(apply_agent_concurrency(&ctx, 5, |paths| {
            assert_eq!(
                crate::config::read_value(paths, "agent_concurrency"),
                Some(json!(2)),
                "the second write starts only once the first has written"
            );
            crate::config::write_value(paths, "agent_concurrency", json!(5))
        }));
        // One poll queues the second call on the lock the first holds.
        tokio::select! {
            biased;
            _ = &mut second => unreachable!("the setting lock is held"),
            () = std::future::ready(()) => {}
        }
        release_tx.send(()).unwrap();
        let second = second.await.unwrap();
        let first = first.await.unwrap().unwrap();

        assert_eq!(
            crate::config::read_value(&ctx.paths, "agent_concurrency"),
            Some(json!(5)),
            "the file holds the later call's value"
        );
        assert_eq!(
            ctx.scheduler.concurrency(),
            5,
            "the scheduler holds the later call's value"
        );
        assert_eq!(second, json!(5));
        assert_eq!(first, json!(2), "the first reply names its own cap");
    }

    /// Through the dispatcher a remote client uses: nothing runs, a question
    /// is open, it is answered, the worker is killed.
    #[tokio::test]
    async fn test_list_agent_sessions_follows_a_session_from_question_to_kill() {
        let (ctx, dir, _events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "interactive_permission.mjs"));
        let registry = crate::commands::Registry::new();
        let list = async || {
            registry
                .dispatch_remote("list_agent_sessions", ctx.clone(), Value::Null)
                .await
                .expect("the list")
        };
        let empty = list().await;
        assert_eq!(empty["sessions"], json!([]));
        assert_eq!(
            (&empty["turns"]["running"], &empty["turns"]["queued"]),
            (&json!(0), &json!(0))
        );

        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let worker = agent_spawn(
            ctx.clone(),
            json!({ "config": { "name": "Asker", "cwd": cwd }, "provider": "claude_code" }),
        )
        .await
        .expect("spawned");
        agent_send_turn(
            ctx.clone(),
            json!({ "workerId": worker, "prompt": "Write probe1.txt" }),
        )
        .await
        .expect("queued");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        let asking = loop {
            let now = list().await;
            if now["sessions"][0]["openPermissions"][0]["seq"].is_u64() {
                break now;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "no question was listed: {now}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        let session = &asking["sessions"][0];
        let question = &session["openPermissions"][0];
        assert_eq!(session["workerId"], worker);
        assert_eq!(asking["turns"]["running"], 1);
        assert_eq!(question["turnId"], session["turn"]["turnId"]);
        assert!(question["seq"].as_u64() <= Some(ctx.engine.head_seq()));

        let mut answer = json!({
            "workerId": worker,
            "requestId": question["requestId"],
            "decision": "allow",
            "note": "Go",
        });
        assert_eq!(
            agent_permission_respond(ctx.clone(), answer.clone()).await,
            Err(json!("A Note Goes With A Denial Only."))
        );
        assert_eq!(
            list().await["sessions"][0]["openPermissions"],
            session["openPermissions"],
            "a refused answer leaves the question open"
        );

        answer["decision"] = json!("deny");
        answer["note"] = json!(" Not Now ");
        let mut events = ctx.engine.subscribe();
        for applied in [true, false] {
            assert_eq!(
                agent_permission_respond(ctx.clone(), answer.clone()).await,
                Ok(json!({ "applied": applied }))
            );
        }
        let logged = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                if let SwarmEvent::AgentPermissionResolved(row) =
                    &events.recv().await.expect("an event").event
                {
                    break row.note.clone();
                }
            }
        });
        assert_eq!(logged.await.expect("a row").as_deref(), Some("Not Now"));
        assert_eq!(list().await["sessions"][0]["openPermissions"], json!([]));

        kill_worker(ctx.clone(), json!({ "id": worker }))
            .await
            .expect("killed");
        assert_eq!(list().await["sessions"], json!([]));
    }

    #[test]
    fn test_a_note_is_trimmed_bounded_and_goes_with_a_denial_only() {
        use PermissionDecision::{Allow, Deny};
        let of = |decision, note: &str| note_for(decision, Some(note.to_owned()));
        assert_eq!(note_for(Deny, None), Ok(None));
        assert_eq!(of(Deny, "  \n"), Ok(None));
        assert_eq!(of(Allow, " "), Ok(None));
        assert_eq!(of(Deny, " Not Now "), Ok(Some("Not Now".to_owned())));
        assert_eq!(
            of(Allow, "Go"),
            Err("A Note Goes With A Denial Only.".to_owned())
        );
        assert_eq!(
            of(Deny, &"é".repeat(2048)).unwrap().unwrap().len(),
            MAX_NOTE_BYTES
        );
        assert_eq!(
            of(Deny, &"a".repeat(MAX_NOTE_BYTES + 1)),
            Err("The Note Is Longer Than 4,096 Bytes.".to_owned())
        );
    }

    /// A session that emits an event while it is asked where it stands, and
    /// answers once the log head has passed that event.
    struct TalkingSession {
        key: String,
        listed: AgentSessionSnapshot,
        sink: EventSink,
        /// The seq of the event it emitted.
        said_at: OnceLock<u64>,
    }

    impl AgentSession for TalkingSession {
        fn session_key(&self) -> &String {
            &self.key
        }
        fn snapshot(&self) -> Option<AgentSessionSnapshot> {
            let mut written = self.sink.emit_awaiting_seq(
                SwarmEvent::AgentSessionExited(AgentSessionExitedPayload {
                    worker_id: Uuid::nil(),
                    exit_code: None,
                    signal: None,
                }),
                Provenance::default(),
            );
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            // The writer is its own thread, so waiting here cannot stop it.
            let seq = loop {
                match written.try_recv() {
                    Ok(seq) => break seq,
                    Err(error) => assert_eq!(error, TryRecvError::Empty),
                }
                assert!(std::time::Instant::now() < deadline, "never written");
                std::thread::sleep(Duration::from_millis(1));
            };
            self.said_at.set(seq).expect("asked once");
            Some(self.listed.clone())
        }
        fn send_turn(&self, _: TurnInput) -> BoxFuture<'_, Result<String, AppError>> {
            unreachable!("only listed")
        }
        fn await_turn_completion(&self, _: String) -> BoxFuture<'_, Result<(), AppError>> {
            unreachable!("only listed")
        }
        fn cancel(&self, _: String) -> BoxFuture<'_, Result<(), AppError>> {
            unreachable!("only listed")
        }
        fn respond_permission(
            &self,
            _: String,
            _: PermissionDecision,
            _: Option<String>,
        ) -> BoxFuture<'_, Result<bool, AppError>> {
            unreachable!("only listed")
        }
        fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
            unreachable!("only listed")
        }
    }

    /// A client applies only the events past `asOfSeq`, so it must not cover
    /// one that came while the sessions were being asked.
    #[tokio::test]
    async fn test_list_agent_sessions_reads_the_head_before_it_asks_a_session() {
        let (ctx, _dir, _events) = test_ctx();
        let id = Uuid::new_v4();
        let session = Arc::new(TalkingSession {
            key: id.to_string(),
            listed: listed_session(id, 1),
            sink: ctx.engine.sink(),
            said_at: OnceLock::new(),
        });
        ctx.agent_session_registry
            .begin_attach(id)
            .unwrap()
            .insert(Arc::clone(&session) as Arc<dyn AgentSession>)
            .unwrap();

        let list = list_agent_sessions(ctx.clone(), Value::Null).await.unwrap();

        assert_eq!(list["sessions"][0]["workerId"], id.to_string());
        let said_at = *session.said_at.get().expect("it was asked");
        let as_of_seq = list["asOfSeq"].as_u64().expect("a seq");
        assert!(as_of_seq < said_at, "{as_of_seq} covers event {said_at}");
    }

    #[test]
    fn test_no_adapter_names_the_provider_by_its_wire_name() {
        assert_eq!(
            no_adapter(ProviderId::WebviewAnthropic),
            "Provider Not Supported By The Backend: webview_anthropic."
        );
    }

    /// A provider without a Rust adapter is refused before a PTY worker
    /// is spawned for it.
    #[tokio::test]
    async fn test_agent_spawn_refuses_an_adapterless_provider_without_spawning() {
        let (ctx, _dir, _events) = test_ctx();
        let err = agent_spawn(
            ctx.clone(),
            json!({"config": {"name": "w"}, "provider": "gemini"}),
        )
        .await
        .unwrap_err();
        assert_eq!(err["workerId"], Value::Null);
        assert_eq!(
            err["message"],
            "Provider Not Supported By The Backend: gemini."
        );
        assert!(ctx.registry.list_workers().is_empty());
    }

    /// A config that names no folder, for either provider: the shell and the
    /// session stand in the home folder, and the log and the list name it.
    #[tokio::test]
    async fn test_agent_spawn_without_a_folder_works_in_the_home_folder() {
        let (scratch, _scratch_cleanup) = crate::test_support::temp_dir("codex-record");
        let codex = fake_codex_args(&scratch.join("wire.jsonl"), "handshake.script");
        for provider in ["claude_code", "codex"] {
            for named in [json!({"name": "w"}), json!({"name": "w", "cwd": " "})] {
                let (ctx, dir, events) =
                    test_ctx_with_fakes(|sink| fake_claude(sink, "happy_turn.mjs"), codex.clone());
                let home = dir.join("home");
                std::fs::create_dir_all(&home).unwrap();

                let args = json!({"config": named, "provider": provider});
                let id = agent_spawn_with(ctx.clone(), args, || Ok(home.clone()))
                    .await
                    .unwrap_or_else(|err| panic!("{provider}: {err}"));
                let id: Uuid = id.as_str().unwrap().parse().unwrap();

                let listed = list_agent_sessions(ctx.clone(), Value::Null).await.unwrap();
                assert_eq!(listed["sessions"][0]["cwd"], json!(home), "{provider}");
                assert_eq!(listed["sessions"][0]["inHome"], true, "{provider}");
                let worker = ctx.registry.get_worker(&id).unwrap();
                assert_eq!(worker.worktree_path, None, "no worktree is made for it");

                kill_worker(ctx.clone(), json!({"id": id.to_string()}))
                    .await
                    .unwrap();
                let started = emitted(&ctx, &events).await.into_iter().find_map(|event| {
                    let SwarmEvent::AgentSessionStarted(started) = event else {
                        return None;
                    };
                    Some((started.cwd, started.in_home))
                });
                assert_eq!(started, Some((home.display().to_string(), Some(true))));
            }
        }
    }

    /// The shell stands in the folder that its session has.
    #[tokio::test]
    async fn test_a_folder_that_is_not_named_is_resolved_once_for_shell_and_session() {
        let (home, _cleanup) = crate::test_support::temp_dir("home");
        let named = |config: Value| {
            let home = home.clone();
            async move {
                let config = serde_json::from_value(config).unwrap();
                let (config, folder) = in_a_folder(config, || Ok(home)).await.unwrap();
                let in_home = folder.is_some_and(|folder| {
                    assert_eq!(folder.path(), config.cwd);
                    folder.is_home()
                });
                (config.cwd, in_home)
            }
        };
        let at_home = (home.display().to_string(), true);
        assert_eq!(named(json!({"name": "w"})).await, at_home);
        assert_eq!(named(json!({"name": "w", "cwd": home})).await, at_home);
        // The worktree is the folder of the first, and nobody named one for the second.
        let repo = json!({"name": "w", "repoRoot": "/src/tides"});
        assert_eq!(named(repo).await, (String::new(), false));
        let shared = json!({"name": "w", "repoRoot": "/src/tides", "isolation": "none"});
        assert_eq!(named(shared).await, at_home);
        let other = json!({"name": "w", "cwd": "/src/tides"});
        assert_eq!(named(other).await, ("/src/tides".to_owned(), false));
    }

    /// Folders in which an agent would have the home folder under it, each with the
    /// words that name it. `dir` is a scratch directory; the home is `dir/home/ada`.
    fn around_home(dir: &Path) -> (PathBuf, Vec<Value>) {
        let home = dir.join("home").join("ada");
        std::fs::create_dir_all(&home).unwrap();
        let link = dir.join("link");
        link_dir(&home, &link);
        let above = dir.join("above");
        link_dir(&dir.join("home"), &above);
        let slashed = format!("{}{}", home.display(), std::path::MAIN_SEPARATOR);
        let mut folders = vec![
            json!({"name": "w"}),
            json!({"name": "w", "cwd": home}),
            json!({"name": "w", "cwd": slashed}),
            json!({"name": "w", "cwd": home.join("..").join("ada")}),
            json!({"name": "w", "cwd": link}),
            json!({"name": "w", "cwd": above}),
            json!({"name": "w", "cwd": dir.join("home")}),
            json!({"name": "w", "cwd": home.ancestors().last()}),
            // A repository whose root is the home folder, without a worktree.
            json!({"name": "w", "cwd": home, "repoRoot": home, "isolation": "none"}),
            // One that nobody can compare.
            json!({"name": "w", "cwd": dir.join("gone")}),
        ];
        if cfg!(windows) {
            let home = home.display().to_string();
            folders.extend([
                json!({"name": "w", "cwd": home.to_uppercase()}),
                json!({"name": "w", "cwd": home.replace('\\', "/")}),
                json!({"name": "w", "cwd": format!(r"\\?\{home}")}),
            ]);
        }
        (home, folders)
    }

    /// In the home folder, or around it, a tier that writes without asking is
    /// refused for either provider before there is a terminal.
    #[tokio::test]
    async fn test_agent_spawn_refuses_write_enabled_around_home_before_anything_starts() {
        let (ctx, dir, _events) = test_ctx();
        let (home, folders) = around_home(&dir);
        for provider in ["claude_code", "codex"] {
            for config in &folders {
                let args =
                    json!({"config": config, "provider": provider, "trustTier": "write_enabled"});
                let err = agent_spawn_with(ctx.clone(), args, || Ok(home.clone()))
                    .await
                    .expect_err(&format!("{provider}: {config}"));
                assert_eq!(err["workerId"], Value::Null, "{err}");
                let message = err["message"].as_str().unwrap();
                assert!(message.contains("Write-Enabled"), "{message}");
                assert!(message.contains("Home Folder"), "{message}");
                assert!(
                    message.ends_with("Choose Another Folder, Or The Standard Or Restricted Tier."),
                    "{message}"
                );
                assert!(ctx.registry.list_workers().is_empty(), "{config}");
            }
        }
    }

    /// The last `thread/start` that the Codex fake recorded.
    fn thread_start(record: &Path) -> Value {
        std::fs::read_to_string(record)
            .unwrap()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .rfind(|entry| entry["method"] == "thread/start")
            .map(|mut entry| entry["params"].take())
            .unwrap()
    }

    /// Codex has no writable folder where that would be the home folder. A folder
    /// below it, and one whose name only begins like it, keep both tiers. In every
    /// folder a command has a terminal, into which the model can type without a
    /// question, only under the policy that does not ask about each command.
    #[tokio::test]
    async fn test_a_codex_session_writes_and_has_terminals_only_where_its_tier_says_so() {
        let (scratch, _scratch_cleanup) = crate::test_support::temp_dir("codex-record");
        let record = scratch.join("wire.jsonl");
        let (ctx, dir, _events) = test_ctx_with_codex(fake_codex_args(&record, "handshake.script"));
        let (home, folders) = around_home(&dir);
        let policy = async |config: &Value, tier: &str| {
            let args = json!({"config": config, "provider": "codex", "trustTier": tier});
            let id = agent_spawn_with(ctx.clone(), args, || Ok(home.clone()))
                .await
                .unwrap_or_else(|err| panic!("{config}: {err}"));
            let listed = list_agent_sessions(ctx.clone(), Value::Null).await.unwrap();
            assert_eq!(
                listed["sessions"][0]["trustTier"], tier,
                "the tier is not renamed"
            );
            let codex_home = ctx
                .paths
                .data_dir
                .join("codex-home")
                .join(id.as_str().unwrap());
            let written = std::fs::read_to_string(codex_home.join("config.toml")).unwrap();
            let no_terminal = written
                .lines()
                .any(|line| line == "unified_exec_tty = false");
            kill_worker(ctx.clone(), json!({"id": id})).await.unwrap();
            let params = thread_start(&record);
            let [approval, sandbox] =
                ["approvalPolicy", "sandbox"].map(|key| params[key].as_str().unwrap().to_owned());
            (approval, sandbox, !no_terminal)
        };
        let is = |approval: &str, sandbox: &str, has_terminals| {
            (approval.to_owned(), sandbox.to_owned(), has_terminals)
        };
        for config in folders
            .iter()
            .filter(|config| !config.to_string().contains("gone"))
        {
            for tier in ["standard", "restricted"] {
                assert_eq!(
                    policy(config, tier).await,
                    is("untrusted", "read-only", false),
                    "{tier}: {config}"
                );
            }
        }

        let below = home.join("dev");
        let beside = dir.join("home").join("ada2");
        for folder in [below, beside] {
            std::fs::create_dir_all(&folder).unwrap();
            let config = json!({"name": "w", "cwd": folder});
            assert_eq!(
                policy(&config, "standard").await,
                is("untrusted", "workspace-write", false),
                "{config}"
            );
            assert_eq!(
                policy(&config, "write_enabled").await,
                is("on-request", "workspace-write", true),
                "{config}"
            );
        }
    }

    /// Without a home that an agent can stand in nothing is spawned; a folder
    /// that is named does not need one.
    #[tokio::test]
    async fn test_agent_spawn_refuses_a_home_that_cannot_be_resolved_without_spawning() {
        let (ctx, dir, _events) = test_ctx();
        let homeless = || {
            Err(AppError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "no home",
            )))
        };
        // The path as it is, on Windows and where a backslash is a letter of a name.
        let gone = dir.join(r"far\gone");
        let quoted = format!("\"{}\"", gone.display());
        let homes: [(&str, Result<PathBuf, AppError>); 3] = [
            ("no home", homeless()),
            (&quoted, Ok(gone)),
            ("relative", Ok(PathBuf::from("relative"))),
        ];
        for (words, home) in homes {
            let err = agent_spawn_with(
                ctx.clone(),
                json!({"config": {"name": "w"}, "provider": "codex"}),
                || home,
            )
            .await
            .unwrap_err();
            assert_eq!(err["workerId"], Value::Null, "{err}");
            let message = err["message"].as_str().unwrap();
            assert!(message.starts_with("No Folder Was Named, And "), "{err}");
            assert!(message.contains(words), "{err}");
        }
        assert!(ctx.registry.list_workers().is_empty());
        // What a named folder holds is not known then, so it counts as around home.
        let named = serde_json::from_value(json!({"name": "w", "cwd": *dir})).unwrap();
        let folder = in_a_folder(named, homeless).await.unwrap().1.unwrap();
        assert!(!folder.is_home());
        assert!(folder.asks_first());
    }

    /// A malformed `originWorker` is refused in `agent_spawn`'s own shape,
    /// carrying the UUID parser's message, before a PTY worker is spawned.
    #[tokio::test]
    async fn test_agent_spawn_refuses_a_malformed_origin_worker_without_spawning() {
        let (ctx, _dir, _events) = test_ctx();
        let err = agent_spawn(
            ctx.clone(),
            json!({"config": {"name": "w"}, "provider": "claude_code", "originWorker": "nope"}),
        )
        .await
        .unwrap_err();
        assert_eq!(err["workerId"], Value::Null, "{err}");
        assert!(
            err["message"]
                .as_str()
                .is_some_and(|message| message.starts_with("Invalid UUID \"nope\"")),
            "{err}"
        );
        assert!(ctx.registry.list_workers().is_empty());
    }

    #[tokio::test]
    async fn test_agent_spawn_rejects_an_unknown_provider_name() {
        let (ctx, _dir, _events) = test_ctx();
        let err = agent_spawn(ctx, json!({"config": {"name": "w"}, "provider": "nope"}))
            .await
            .unwrap_err();
        assert!(
            err.as_str().unwrap().starts_with("Invalid Arguments: "),
            "{err}"
        );
    }

    #[tokio::test]
    async fn test_agent_probe_refuses_an_adapterless_provider() {
        let (ctx, _dir, _events) = test_ctx();
        let err = agent_probe(ctx, json!({"provider": "webview_anthropic"}))
            .await
            .unwrap_err();
        assert_eq!(
            err,
            "Provider Not Supported By The Backend: webview_anthropic."
        );
    }

    /// Index of `worker_id`'s first `agent_session_exited` in `log`.
    fn exited_at(log: &[SwarmEvent], worker_id: Uuid) -> Option<usize> {
        log.iter().position(|event| {
            matches!(event, SwarmEvent::AgentSessionExited(exited) if exited.worker_id == worker_id)
        })
    }

    /// Index of `worker_id`'s `worker_killed` in `log`.
    fn killed_at(log: &[SwarmEvent], worker_id: Uuid) -> Option<usize> {
        log.iter().position(
            |event| matches!(event, SwarmEvent::WorkerKilled(killed) if killed.worker_id == worker_id),
        )
    }

    /// A kill during a Claude Code handshake that never answers cancels
    /// the attach instead of waiting it out: the kill resolves inside the
    /// handshake bound, the CLI is killed, no session ever starts, and
    /// nothing of the worker stays registered.
    #[tokio::test]
    async fn test_a_kill_cancels_a_claude_code_attach_mid_handshake() {
        let (ctx, dir, events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "handshake_silent.mjs"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let (id, cli, spawn) = attach_until_cli_runs(&ctx, &cwd, "claude_code", claude_pid).await;
        let _pid_file = DropGuard::new(claude_pid_file(id), |file| {
            let _ = std::fs::remove_file(file);
        });

        kill(&ctx, id).await.unwrap();

        assert_cancelled(&ctx, id, spawn.await.unwrap());
        assert!(
            !cli.is_running(),
            "the kill reaps the cancelled attach's claude CLI before it returns"
        );
        let log = emitted(&ctx, &events).await;
        assert_eq!(
            started_for(&log, id),
            0,
            "a cancelled attach starts no session"
        );
        assert_eq!(exited_at(&log, id), None, "nor tears one down");
        assert!(killed_at(&log, id).is_some());
    }

    /// The same for Codex, whose fake app-server ignores stdin EOF and
    /// never answers `initialize`: the kill resolves inside the 30 s
    /// handshake bound, the app-server is reaped before the worker's
    /// private home is deleted, and no session ever starts.
    #[tokio::test]
    async fn test_a_kill_cancels_a_codex_attach_mid_handshake() {
        let (scratch, _scratch_cleanup) = crate::test_support::temp_dir("codex-record");
        let record = scratch.join("wire.jsonl");
        let (ctx, dir, events) =
            test_ctx_with_codex(fake_codex_args(&record, "handshake_hang.script"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let (id, cli, spawn) =
            attach_until_cli_runs(&ctx, &cwd, "codex", |_| codex_pid(&record)).await;
        let home = ctx
            .paths
            .data_dir
            .join(crate::agent::codex::home::HOMES_DIR)
            .join(id.to_string());
        assert!(home.exists(), "the attach prepared the worker's home");

        kill(&ctx, id).await.unwrap();

        assert!(
            !cli.is_running(),
            "the app-server is reaped before the kill deletes its home"
        );
        assert!(!home.exists(), "the killed worker's home is deleted");
        assert_cancelled(&ctx, id, spawn.await.unwrap());
        let log = emitted(&ctx, &events).await;
        assert_eq!(
            started_for(&log, id),
            0,
            "a cancelled attach starts no session"
        );
        assert_eq!(exited_at(&log, id), None, "nor tears one down");
        assert!(killed_at(&log, id).is_some());
    }

    /// Kills an isolated worker of `repo` whose `provider` attach is mid-
    /// handshake (its CLI running in the worktree, `pid_of` reading its
    /// pid) while the test holds one more of the worker's child leases,
    /// standing in for a reap still running. The kill must stop at the
    /// lease wait with the worktree and the worker still there; once the
    /// lease drops it finishes, with the CLI reaped and the
    /// worktree removed (disposition `removed`), and no session started.
    /// Resolves to the worker id.
    async fn assert_kill_reaps_abandoned_child_before_worktree_removal(
        ctx: &Ctx,
        events: &std::sync::mpsc::Receiver<DomainEvent>,
        repo: &crate::git::test_support::TempRepo,
        provider: &str,
        leases: &ChildLeases,
        pid_of: impl Fn(Uuid) -> Option<u32>,
    ) -> Uuid {
        ctx.registry.config.write().worktrees_root = Some(repo.base().join("worktrees"));
        let (id, cli, spawn) = attach_config_until_cli_runs(
            ctx,
            json!({"name": "w", "repoRoot": repo.root()}),
            provider,
            pid_of,
        )
        .await;
        let worktree = PathBuf::from(ctx.registry.get_worker(&id).unwrap().worktree_path.unwrap());
        assert_eq!(
            leases.held(id),
            1,
            "the running CLI holds the worker's lease"
        );
        let reaping = leases.lease(id);

        let kill = tokio::spawn(kill_worker(ctx.clone(), json!({"id": id.to_string()})));
        wait_for("the kill to wait on the worker's children", || {
            (leases.waiters(id) > 0 || kill.is_finished()).then_some(())
        })
        .await;
        assert!(
            !kill.is_finished() && worktree.exists() && ctx.registry.get_worker(&id).is_ok(),
            "the kill removed the worktree while a child of the worker was not yet reaped"
        );
        drop(reaping);
        tokio::time::timeout(KILL_HANGS, kill)
            .await
            .expect("the kill finishes once the children are reaped")
            .unwrap()
            .unwrap();

        assert!(
            !cli.is_running(),
            "the abandoned attach's CLI is reaped before the worktree goes"
        );
        assert!(!worktree.exists(), "the worktree is removed");
        assert_cancelled(ctx, id, spawn.await.unwrap());
        let log = emitted(ctx, events).await;
        let removed = log
            .iter()
            .find_map(|event| match event {
                SwarmEvent::WorktreeRemoved(removed) if removed.worker_id == id => Some(removed),
                _ => None,
            })
            .expect("worktree_removed is emitted");
        assert_eq!(removed.disposition, "removed", "{:?}", removed.reason);
        assert_eq!(
            started_for(&log, id),
            0,
            "a cancelled attach starts no session"
        );
        id
    }

    /// A kill of an isolated Claude Code worker mid-handshake reaps the
    /// abandoned CLI before it removes the worktree the CLI runs in.
    #[tokio::test]
    async fn test_a_kill_reaps_an_abandoned_claude_code_cli_before_removing_its_worktree() {
        let repo = crate::git::test_support::TempRepo::new("kill-reap-claude");
        let (ctx, _dir, events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "handshake_silent.mjs"));
        let leases = ctx.claude_adapter.child_leases().clone();
        let id = assert_kill_reaps_abandoned_child_before_worktree_removal(
            &ctx,
            &events,
            &repo,
            "claude_code",
            &leases,
            claude_pid,
        )
        .await;
        let _ = std::fs::remove_file(claude_pid_file(id));
    }

    /// The same for an isolated Codex worker, whose fake app-server
    /// ignores stdin EOF and never answers `initialize`.
    #[tokio::test]
    async fn test_a_kill_reaps_an_abandoned_codex_app_server_before_removing_its_worktree() {
        let repo = crate::git::test_support::TempRepo::new("kill-reap-codex");
        let (scratch, _scratch_cleanup) = crate::test_support::temp_dir("codex-record");
        let record = scratch.join("wire.jsonl");
        let (ctx, _dir, events) =
            test_ctx_with_codex(fake_codex_args(&record, "handshake_hang.script"));
        let leases = ctx
            .codex_adapter
            .child_leases()
            .expect("the test adapter has homes")
            .clone();
        assert_kill_reaps_abandoned_child_before_worktree_removal(
            &ctx,
            &events,
            &repo,
            "codex",
            &leases,
            |_| codex_pid(&record),
        )
        .await;
    }

    /// Two kills during one attach's handshake both resolve without waiting
    /// for it: exactly one removes the worker, the other finds it
    /// gone, the CLI is killed, and nothing of the worker stays registered.
    #[tokio::test]
    async fn test_two_kills_during_an_attach_both_resolve_and_leave_the_registry_clean() {
        let (ctx, dir, _events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "handshake_silent.mjs"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let (id, cli, spawn) = attach_until_cli_runs(&ctx, &cwd, "claude_code", claude_pid).await;
        let _pid_file = DropGuard::new(claude_pid_file(id), |file| {
            let _ = std::fs::remove_file(file);
        });

        let results = tokio::join!(kill(&ctx, id), kill(&ctx, id));

        let results = [results.0, results.1];
        let not_found = Value::String(AppError::WorkerNotFound { id: id.to_string() }.to_string());
        assert_eq!(
            results.iter().filter(|result| result.is_ok()).count(),
            1,
            "exactly one kill removes the worker: {results:?}"
        );
        assert!(
            results
                .iter()
                .any(|result| result.as_ref().err() == Some(&not_found)),
            "the other finds it gone: {results:?}"
        );
        assert_cancelled(&ctx, id, spawn.await.unwrap());
        assert!(
            !cli.is_running(),
            "the kill reaps the cancelled attach's claude CLI before it returns"
        );
    }

    /// While a kill holds a worker closing (its first step), a new attach
    /// is refused before its CLI starts, and a new turn is refused too.
    #[tokio::test]
    async fn test_an_attach_on_a_closing_worker_is_refused_before_its_cli_starts() {
        let (ctx, dir, events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "handshake_silent.mjs"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let id = spawn_worker(ctx.clone(), json!({"config": {"name": "w", "cwd": &cwd}}))
            .await
            .unwrap();
        let id: Uuid = id.as_str().unwrap().parse().unwrap();
        let _pid_file = DropGuard::new(claude_pid_file(id), |file| {
            let _ = std::fs::remove_file(file);
        });

        let closing_guard = ctx.agent_session_registry.begin_close(id).await;
        let closing = AppError::WorkerClosing { id: id.to_string() }.to_string();
        let turn = agent_send_turn(
            ctx.clone(),
            json!({"workerId": id.to_string(), "prompt": "p"}),
        )
        .await
        .unwrap_err();
        assert_eq!(turn, closing);
        let attach = attach_session(
            &ctx,
            id,
            Some(WorkFolder::worktree(cwd.display().to_string())),
            ProviderId::ClaudeCode,
            None,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(attach["workerId"], Value::Null, "{attach}");
        assert_eq!(attach["message"], closing);
        assert!(!claude_pid_file(id).exists(), "the CLI must not start");

        drop(closing_guard);
        kill_worker(ctx.clone(), json!({"id": id.to_string()}))
            .await
            .unwrap();
        assert_registry_clean(&ctx, id);
        assert_eq!(started_for(&emitted(&ctx, &events).await, id), 0);
    }

    /// A worker whose attach a closing cancelled takes a new attach once
    /// the closing ends. No command re-attaches an existing worker
    /// (`agent_spawn` attaches only the worker it just created, and no
    /// command passes `resume`), so this drives `attach_session` directly,
    /// as a kill abandoned after its closing step would leave the worker.
    /// Only the second attach starts a session.
    #[tokio::test]
    async fn test_a_worker_attaches_again_after_a_closing_cancelled_its_attach() {
        let (ctx, dir, events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "handshake_held.mjs"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let (id, spawn) = attach_held(&ctx, &cwd).await;

        let closing = tokio::time::timeout(KILL_HANGS, ctx.agent_session_registry.begin_close(id))
            .await
            .expect("the closing waits the held attach out");
        let err = spawn.await.unwrap().unwrap_err();
        assert_eq!(
            err["message"],
            AppError::WorkerClosing { id: id.to_string() }.to_string()
        );
        drop(closing);
        assert!(!ctx.agent_session_registry.is_closing(&id));

        // The next CLI answers `initialize` at once.
        std::fs::write(cwd.join(RELEASE_MARKER), "").unwrap();
        let attached = attach_session(
            &ctx,
            id,
            Some(WorkFolder::worktree(cwd.display().to_string())),
            ProviderId::ClaudeCode,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(attached, json!(id.to_string()));
        assert!(ctx.agent_session_registry.get(&id).is_ok());

        kill_worker(ctx.clone(), json!({"id": id.to_string()}))
            .await
            .unwrap();
        assert_registry_clean(&ctx, id);
        let log = emitted(&ctx, &events).await;
        assert_eq!(started_for(&log, id), 1, "only the second attach starts");
        let (exited, killed) = (exited_at(&log, id), killed_at(&log, id));
        assert!(
            exited.is_some() && exited < killed,
            "the session exits before the worker is killed: exited at {exited:?}, killed at {killed:?}"
        );
    }

    /// A provider session standing in for an adapter's: its creator emits
    /// `agent_session_started` as an adapter's `spawn` does, and each
    /// `shutdown` or `kill` is recorded, emits `agent_session_exited` and waits
    /// for its seq.
    struct AnnouncedSession {
        key: crate::agent::SessionKey,
        worker_id: Uuid,
        sink: EventSink,
        ended: std::sync::Arc<parking_lot::Mutex<Vec<&'static str>>>,
    }

    impl AnnouncedSession {
        fn end(
            &self,
            how: &'static str,
        ) -> crate::agent::BoxFuture<'_, Result<crate::agent::ExitSummary, AppError>> {
            self.ended.lock().push(how);
            let persisted = self.sink.emit_awaiting_seq(
                SwarmEvent::AgentSessionExited(crate::events::AgentSessionExitedPayload {
                    worker_id: self.worker_id,
                    exit_code: Some(0),
                    signal: None,
                }),
                Provenance::default(),
            );
            Box::pin(async move {
                let _ = persisted.await;
                Ok(crate::agent::ExitSummary {
                    exit_code: Some(0),
                    signal: None,
                })
            })
        }
    }

    impl AgentSession for AnnouncedSession {
        fn session_key(&self) -> &crate::agent::SessionKey {
            &self.key
        }

        fn snapshot(&self) -> Option<crate::agent::AgentSessionSnapshot> {
            None
        }

        fn send_turn(
            &self,
            _turn: TurnInput,
        ) -> crate::agent::BoxFuture<'_, Result<crate::agent::TurnId, AppError>> {
            Box::pin(async { Ok("t".to_owned()) })
        }
        fn await_turn_completion(
            &self,
            _turn: crate::agent::TurnId,
        ) -> crate::agent::BoxFuture<'_, Result<(), AppError>> {
            Box::pin(async { Ok(()) })
        }
        fn cancel(
            &self,
            _turn: crate::agent::TurnId,
        ) -> crate::agent::BoxFuture<'_, Result<(), AppError>> {
            Box::pin(async { Ok(()) })
        }
        fn respond_permission(
            &self,
            _req: crate::agent::PermissionId,
            _decision: PermissionDecision,
            _note: Option<String>,
        ) -> crate::agent::BoxFuture<'_, Result<bool, AppError>> {
            Box::pin(async { Ok(true) })
        }
        fn shutdown(
            &self,
        ) -> crate::agent::BoxFuture<'_, Result<crate::agent::ExitSummary, AppError>> {
            self.end("shutdown")
        }
        fn kill(&self) -> crate::agent::BoxFuture<'_, Result<crate::agent::ExitSummary, AppError>> {
            self.end("kill")
        }
    }

    /// A handshake that finishes in the same poll in which it sees the
    /// kill begin wins the race: the attach gets its session, cannot
    /// register it, and stops it before the kill goes on. The log holds
    /// exactly one `agent_session_started` and one `agent_session_exited`
    /// for the worker, the exit before `worker_killed`, and nothing of the
    /// worker stays registered.
    #[tokio::test]
    async fn test_a_session_whose_handshake_finishes_as_the_kill_begins_is_stopped_once() {
        let (ctx, dir, events) = test_ctx();
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let id = spawn_worker(ctx.clone(), json!({"config": {"name": "w", "cwd": &cwd}}))
            .await
            .unwrap();
        let id: Uuid = id.as_str().unwrap().parse().unwrap();
        let ended = std::sync::Arc::default();
        let permit = ctx.agent_session_registry.begin_attach(id).unwrap();

        let (spawned, kill) = permit
            .unless_closing(async {
                let kill = tokio::spawn(kill_worker(ctx.clone(), json!({"id": id.to_string()})));
                while !ctx.agent_session_registry.is_closing(&id) {
                    tokio::task::yield_now().await;
                }
                ctx.sink.emit(SwarmEvent::AgentSessionStarted(
                    crate::events::AgentSessionStartedPayload {
                        worker_id: id,
                        provider: ProviderId::Codex,
                        session_key: "same-instant".to_owned(),
                        model: "m".to_owned(),
                        cwd: cwd.display().to_string(),
                        in_home: None,
                        capabilities: ctx.codex_adapter.capabilities(),
                        trust_tier: None,
                        resumed: None,
                    },
                ));
                let session: Box<dyn AgentSession> = Box::new(AnnouncedSession {
                    key: "same-instant".to_owned(),
                    worker_id: id,
                    sink: ctx.sink.clone(),
                    ended: std::sync::Arc::clone(&ended),
                });
                (Ok(session), kill)
            })
            .await
            .expect("the finished handshake wins over the closing");
        let attached = register_attached(&ctx, &permit, id, Ok(spawned)).await;
        assert!(!kill.is_finished(), "the permit holds the kill back");
        drop(permit);
        kill.await.unwrap().unwrap();

        assert_cancelled(&ctx, id, attached);
        assert_eq!(
            *ended.lock(),
            ["kill"],
            "with what the session left running"
        );
        let log = emitted(&ctx, &events).await;
        assert_eq!(started_for(&log, id), 1);
        let exits = log
            .iter()
            .filter(|event| {
                matches!(event, SwarmEvent::AgentSessionExited(exited) if exited.worker_id == id)
            })
            .count();
        assert_eq!(exits, 1, "one teardown for the one session");
        let (exited, killed) = (exited_at(&log, id), killed_at(&log, id));
        assert!(
            exited.is_some() && exited < killed,
            "the session exits before the worker is killed: exited at {exited:?}, killed at {killed:?}"
        );
    }

    /// A session whose worker is gone when its handshake ends, by whatever took
    /// it, is ended with what it left running, and stays in no registry.
    #[tokio::test]
    async fn test_a_session_whose_worker_vanished_during_its_handshake_is_killed() {
        let (ctx, _dir, _events) = test_ctx();
        let id = Uuid::new_v4();
        let ended = std::sync::Arc::default();
        let session: Box<dyn AgentSession> = Box::new(AnnouncedSession {
            key: "vanished".to_owned(),
            worker_id: id,
            sink: ctx.sink.clone(),
            ended: std::sync::Arc::clone(&ended),
        });
        let permit = ctx.agent_session_registry.begin_attach(id).unwrap();

        let refused = register_attached(&ctx, &permit, id, Ok(Ok(session))).await;

        let gone = AppError::WorkerNotFound { id: id.to_string() }.to_string();
        assert_eq!(refused.unwrap_err()["message"], gone);
        assert_eq!(*ended.lock(), ["kill"]);
        assert!(ctx.agent_session_registry.get(&id).is_err());
    }

    /// A Codex session that attached before the kill began is stopped by
    /// the kill: one `agent_session_started`, its `agent_session_exited`
    /// before `worker_killed`, the app-server reaped and the home deleted.
    #[tokio::test]
    async fn test_a_kill_stops_a_codex_session_that_attached_before_it() {
        let (scratch, _scratch_cleanup) = crate::test_support::temp_dir("codex-record");
        let record = scratch.join("wire.jsonl");
        let (ctx, dir, events) = test_ctx_with_codex(fake_codex_args(&record, "handshake.script"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let id = agent_spawn(
            ctx.clone(),
            json!({"config": {"name": "w", "cwd": &cwd}, "provider": "codex"}),
        )
        .await
        .unwrap();
        let id: Uuid = id.as_str().unwrap().parse().unwrap();
        let cli = Met::at(codex_pid(&record).expect("the fake records its pid at start"));
        let home = ctx
            .paths
            .data_dir
            .join(crate::agent::codex::home::HOMES_DIR)
            .join(id.to_string());

        kill_worker(ctx.clone(), json!({"id": id.to_string()}))
            .await
            .unwrap();

        assert!(!cli.is_running(), "the app-server is reaped");
        assert!(!home.exists(), "the killed worker's home is deleted");
        assert_registry_clean(&ctx, id);
        let log = emitted(&ctx, &events).await;
        assert_eq!(started_for(&log, id), 1);
        let (exited, killed) = (exited_at(&log, id), killed_at(&log, id));
        assert!(
            exited.is_some() && exited < killed,
            "the session exits before the worker is killed: exited at {exited:?}, killed at {killed:?}"
        );
    }

    /// A worker killed before its session attaches gets none: the lookup
    /// fails before the CLI starts.
    #[tokio::test]
    async fn test_attach_session_refuses_a_worker_killed_before_attach() {
        let (ctx, dir, events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "handshake_held.mjs"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        // Were the CLI started, it would answer at once.
        std::fs::write(cwd.join(RELEASE_MARKER), "").unwrap();
        let id = spawn_worker(ctx.clone(), json!({"config": {"name": "w", "cwd": &cwd}}))
            .await
            .unwrap();
        let id: Uuid = id.as_str().unwrap().parse().unwrap();
        kill_worker(ctx.clone(), json!({"id": id.to_string()}))
            .await
            .unwrap();

        let err = attach_session(
            &ctx,
            id,
            Some(WorkFolder::worktree(cwd.display().to_string())),
            ProviderId::ClaudeCode,
            None,
            None,
        )
        .await
        .unwrap_err();

        assert_eq!(err["workerId"], Value::Null, "{err}");
        assert_eq!(
            err["message"],
            AppError::WorkerNotFound { id: id.to_string() }.to_string()
        );
        assert!(!cwd.join(HELD_MARKER).exists(), "the CLI must not start");
        assert!(ctx.agent_session_registry.get(&id).is_err());
        assert!(
            !emitted(&ctx, &events)
                .await
                .iter()
                .any(|event| matches!(event, SwarmEvent::AgentSessionStarted(_))),
            "no session may start"
        );
    }

    /// Registers a [`GatedAgent`] for a worker id of its own.
    fn gated_agent(ctx: &Ctx) -> (Uuid, Arc<GatedAgent>) {
        let id = Uuid::new_v4();
        (id, attach_gated(ctx, id))
    }

    /// For each `requestId`, in the order the ids first appear: how many
    /// request rows and how many settles name it. A settle that names no
    /// request, or one that nobody recorded, fails.
    fn endings_by_request(log: &[SwarmEvent]) -> Vec<(usize, usize)> {
        let mut requests: Vec<(Uuid, usize, usize)> = Vec::new();
        for event in log {
            match event {
                SwarmEvent::AgentTurnRequested(row) => {
                    match requests.iter_mut().find(|(id, ..)| *id == row.request_id) {
                        Some((_, rows, _)) => *rows += 1,
                        None => requests.push((row.request_id, 1, 0)),
                    }
                }
                SwarmEvent::AgentTurnSettled(settled) => {
                    let (.., endings) = requests
                        .iter_mut()
                        .find(|(id, ..)| Some(*id) == settled.request_id)
                        .unwrap_or_else(|| panic!("a settle of no recorded request: {settled:?}"));
                    *endings += 1;
                }
                _ => {}
            }
        }
        requests
            .into_iter()
            .map(|(_, rows, endings)| (rows, endings))
            .collect()
    }

    /// The places in `log` of the settles that give `why` as their error.
    /// Each must say that a person stopped the message.
    fn unsent(log: &[SwarmEvent], why: &str) -> Vec<usize> {
        log.iter()
            .enumerate()
            .filter_map(|(at, event)| match event {
                SwarmEvent::AgentTurnSettled(settled) if settled.error.as_deref() == Some(why) => {
                    assert_eq!(settled.cancelled, Some(true), "{settled:?}");
                    Some(at)
                }
                _ => None,
            })
            .collect()
    }

    /// The request is in the log when the provider gets the message, and the
    /// message carries its id and its seq.
    #[tokio::test]
    async fn test_a_message_is_on_disk_before_its_session_sees_it() {
        let (ctx, _dir, events) = test_ctx();
        let (id, agent) = gated_agent(&ctx);
        let receipt = agent_send_turn(
            ctx.clone(),
            json!({ "workerId": id, "prompt": "Hello", "clientRequestId": "bubble-1" }),
        )
        .await
        .unwrap();
        let sent = wait_for("the message", || agent.sent().first().cloned()).await;
        assert_eq!(sent.origin.cause_seq, receipt["seq"].as_u64());
        assert_eq!(
            sent.origin.request_id.unwrap().to_string(),
            receipt["requestId"]
        );
        assert_eq!(sent.prompt, "Hello");
        assert!(sent.head >= receipt["seq"].as_u64().unwrap());

        let with_secret = format!("Use ghp_{}", "a".repeat(36));
        agent_send_turn(
            ctx.clone(),
            json!({ "workerId": id, "prompt": with_secret }),
        )
        .await
        .unwrap();
        agent.let_all_finish(&ctx).await;
        assert_eq!(agent.sent()[1].prompt, with_secret, "sent as it was typed");

        let rows = emitted(&ctx, &events).await;
        let asked: Vec<_> = rows
            .iter()
            .filter_map(|event| match event {
                SwarmEvent::AgentTurnRequested(row) => Some(row),
                _ => None,
            })
            .collect();
        let [row, secret] = asked[..] else {
            panic!("{rows:?}")
        };
        assert_eq!(row.client_request_id.as_deref(), Some("bubble-1"));
        assert_eq!(
            (row.prompt.as_deref(), row.prompt_bytes, row.truncated),
            (Some("Hello"), Some(5), None)
        );
        assert_eq!(secret.prompt.as_deref(), Some("Use [REDACTED]"));
        assert_eq!(secret.prompt_bytes, Some(14));
    }

    /// The secret goes before the cut: a cut through it would leave a part
    /// that no pattern knows.
    #[test]
    fn test_a_kept_message_is_redacted_then_cut_and_says_so() {
        let row = |prompt: &str| request_payload(Uuid::nil(), Uuid::nil(), None, prompt);
        let short = row("fix it");
        assert_eq!(
            (short.prompt.as_deref(), short.prompt_bytes, short.truncated),
            (Some("fix it"), Some(6), None)
        );

        let secret = format!("ghp_{}", "a".repeat(36));
        let long = row(&format!(
            "{} {secret} {}",
            "x".repeat(PROMPT_LOG_MAX_BYTES - 20),
            "y".repeat(100)
        ));
        let kept = long.prompt.expect("kept");
        assert!(kept.len() <= PROMPT_LOG_MAX_BYTES && !kept.contains("ghp_"));
        assert_eq!(long.truncated, Some(true));
        assert!(long.prompt_bytes > Some(PROMPT_LOG_MAX_BYTES as u64));
    }

    #[tokio::test]
    async fn test_a_message_the_log_cannot_take_is_not_sent() {
        let (ctx, _dir, _events) = test_ctx();
        let (id, agent) = gated_agent(&ctx);
        let engine = ctx.engine.clone();
        tokio::task::spawn_blocking(move || engine.shutdown())
            .await
            .unwrap()
            .unwrap();
        agent_send_turn(ctx.clone(), json!({ "workerId": id, "prompt": "Hello" }))
            .await
            .unwrap_err();
        ctx.scheduler.wait_idle().await;
        assert!(agent.sent().is_empty());
    }

    #[tokio::test]
    async fn test_a_full_queue_records_nothing() {
        let (ctx, _dir, events) = test_ctx();
        let (id, agent) = gated_agent(&ctx);
        let _places: Vec<_> = std::iter::from_fn(|| ctx.scheduler.try_reserve().ok()).collect();
        let refused =
            agent_send_turn(ctx.clone(), json!({ "workerId": id, "prompt": "Hello" })).await;
        assert_eq!(
            refused.unwrap_err(),
            AppError::QueueFull {
                capacity: AGENT_TURN_QUEUE_CAPACITY
            }
            .to_string()
        );
        assert!(emitted(&ctx, &events).await.is_empty());
        assert!(agent.sent().is_empty());
    }

    /// The log hangs while a request is on its way to it. The send gives up
    /// after its five seconds, or soon after a kill begins, and the row gets
    /// its ending when it lands after all: here in the drain of a shutdown that
    /// had already closed every sink.
    #[tokio::test(start_paused = true)]
    async fn test_a_request_acknowledged_too_late_is_ended() {
        for killed in [false, true] {
            let (release, released) = std::sync::mpsc::channel::<()>();
            let rows = Arc::new(parking_lot::Mutex::new(Vec::new()));
            let engine = OrchestrationEngine::start(EventLog::open_in_memory().unwrap(), None, {
                let rows = Arc::clone(&rows);
                move |row| {
                    if let SwarmEvent::AgentSessionExited(_) = &row.event {
                        let _ = released.recv();
                    }
                    rows.lock().push(row.clone());
                }
            });
            let hang = || {
                SwarmEvent::AgentSessionExited(AgentSessionExitedPayload {
                    worker_id: Uuid::nil(),
                    exit_code: None,
                    signal: None,
                })
            };
            engine.sink().emit(hang());
            let sessions = AgentSessionRegistry::new();
            let id = Uuid::new_v4();
            let permit = sessions.begin_attach(id).unwrap();
            permit.insert(Arc::new(Panics)).unwrap();
            drop(permit);
            let sending = sessions.begin_send(id).await.unwrap();
            let started = tokio::time::Instant::now();
            let request = request_payload(id, id, None, "Hello");
            let sink = engine.sink();
            let mut send = std::pin::pin!(record(&sink, &sending, request));
            tokio::select! {
                biased;
                _ = &mut send => unreachable!("the log hangs"),
                () = std::future::ready(()) => {}
            }
            let _closing = killed.then(|| sessions.mark_closing(id));

            let (why, cancelled, waited) = if killed {
                assert_matches!(send.await, Err(AppError::WorkerClosing { .. }));
                (CLOSED_FIRST, Some(true), AGENT_TURN_REQUESTED_CLOSING_GRACE)
            } else {
                assert_matches!(send.await, Err(AppError::EventLog(e)) if e == LOG_TOOK_TOO_LONG);
                (LOG_TOOK_TOO_LONG, None, AGENT_TURN_REQUESTED_ACK_TIMEOUT)
            };
            assert_eq!(started.elapsed(), waited);

            let drain = std::thread::spawn(move || engine.shutdown());
            // A closed sink drops the acknowledgement at once.
            while sink
                .emit_awaiting_seq(hang(), Provenance::default())
                .try_recv()
                != Err(TryRecvError::Closed)
            {
                std::thread::yield_now();
            }
            drop(release);
            drain.join().unwrap().unwrap();
            let rows = rows.lock();
            let of_id: Vec<_> = rows
                .iter()
                .skip_while(|row| !matches!(row.event, SwarmEvent::AgentTurnRequested(_)))
                .take(2)
                .collect();
            let [request, ending] = of_id[..] else {
                panic!("a row without an ending: {rows:?}")
            };
            assert_eq!(ending.cause_seq, Some(request.seq));
            assert_matches!(&ending.event, SwarmEvent::AgentTurnSettled(settled)
                if settled.request_id == Some(id)
                    && settled.error.as_deref() == Some(why)
                    && settled.cancelled == cancelled);
        }
    }

    /// On threads of their own, so that two sends are truly under way at once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_two_sends_to_one_worker_are_queued_in_log_order() {
        const SENDS: usize = 60;
        let (ctx, _dir, _events) = test_ctx();
        let (id, agent) = gated_agent(&ctx);
        let sends: Vec<_> = (0..SENDS)
            .map(|n| {
                let args = json!({ "workerId": id, "prompt": n.to_string() });
                tokio::spawn(agent_send_turn(ctx.clone(), args))
            })
            .collect();
        for send in sends {
            send.await.unwrap().unwrap();
        }
        agent.let_all_finish(&ctx).await;
        let seqs: Vec<_> = agent
            .sent()
            .iter()
            .map(|sent| sent.origin.cause_seq)
            .collect();
        assert_eq!(seqs.len(), SENDS);
        assert!(seqs.is_sorted(), "{seqs:?}");
    }

    /// Polled once and dropped: the message is still recorded and sent.
    #[tokio::test]
    async fn test_a_dropped_caller_leaves_no_recorded_request_behind() {
        let (ctx, _dir, events) = test_ctx();
        let (id, agent) = gated_agent(&ctx);
        {
            let mut send = std::pin::pin!(agent_send_turn(
                ctx.clone(),
                json!({ "workerId": id, "prompt": "Hello" })
            ));
            tokio::select! { biased; _ = &mut send => {}, () = std::future::ready(()) => {} }
        }
        wait_for("the message", || agent.sent().first().cloned()).await;
        agent.let_all_finish(&ctx).await;
        assert_eq!(endings_by_request(&emitted(&ctx, &events).await), [(1, 1)]);
    }

    /// One runs, two wait, the worker is killed: three requests, three endings,
    /// the two that waited before `worker_killed` and marked cancelled.
    #[tokio::test]
    async fn test_a_kill_ends_each_waiting_request_once_before_the_worker_is_gone() {
        let (ctx, dir, events) = test_ctx();
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        // A kill wants a worker: the session is attached to one with a shell.
        let worker = spawn_worker(
            ctx.clone(),
            json!({ "config": { "name": "Killed", "cwd": cwd } }),
        )
        .await
        .unwrap();
        let id: Uuid = worker.as_str().unwrap().parse().unwrap();
        let agent = attach_gated(&ctx, id);
        for prompt in ["a", "b", "c"] {
            agent_send_turn(ctx.clone(), json!({ "workerId": id, "prompt": prompt }))
                .await
                .unwrap();
        }
        wait_for("the first message", || agent.sent().first().cloned()).await;
        kill_worker(ctx.clone(), json!({ "id": id })).await.unwrap();
        ctx.scheduler.wait_idle().await;
        let rows = emitted(&ctx, &events).await;
        assert_eq!(endings_by_request(&rows), [(1, 1), (1, 1), (1, 1)]);
        let gone = killed_at(&rows, id).expect("killed");
        let waited = unsent(&rows, "The Worker Was Killed Before This Message Was Sent");
        assert_eq!(waited.len(), 2);
        assert!(waited.iter().all(|at| *at < gone), "{waited:?} {gone}");
    }

    /// The adapter names the message in the settle of the turn a kill cuts,
    /// so the command and the CLI together end each message once.
    #[tokio::test]
    async fn test_a_kill_over_the_cli_ends_each_message_once() {
        let (ctx, dir, events) =
            test_ctx_with_claude(|sink| fake_claude(sink, "hang_mid_turn.mjs"));
        let cwd = dir.join("cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let worker = agent_spawn(
            ctx.clone(),
            json!({ "config": { "name": "Killed", "cwd": cwd }, "provider": "claude_code" }),
        )
        .await
        .unwrap();
        for prompt in ["a", "b", "c"] {
            agent_send_turn(ctx.clone(), json!({ "workerId": worker, "prompt": prompt }))
                .await
                .unwrap();
        }
        let mut rows = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        while !rows
            .iter()
            .any(|row| matches!(row, SwarmEvent::AgentTurnDispatched(_)))
        {
            assert!(
                tokio::time::Instant::now() < deadline,
                "no turn began: {rows:?}"
            );
            rows.extend(emitted(&ctx, &events).await);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        kill_worker(ctx.clone(), json!({ "id": worker }))
            .await
            .unwrap();
        ctx.scheduler.wait_idle().await;
        rows.extend(emitted(&ctx, &events).await);
        assert_eq!(endings_by_request(&rows), [(1, 1), (1, 1), (1, 1)]);
        let waited = unsent(&rows, "The Worker Was Killed Before This Message Was Sent");
        assert_eq!(waited.len(), 2);
    }

    /// `agent_shutdown` leaves the worker; its waiting messages end too.
    #[tokio::test]
    async fn test_a_stopped_session_ends_its_waiting_requests() {
        let (ctx, _dir, events) = test_ctx();
        let (id, agent) = gated_agent(&ctx);
        for prompt in ["a", "b"] {
            agent_send_turn(ctx.clone(), json!({ "workerId": id, "prompt": prompt }))
                .await
                .unwrap();
        }
        wait_for("the first message", || agent.sent().first().cloned()).await;
        agent_shutdown(ctx.clone(), json!({ "workerId": id }))
            .await
            .unwrap();
        ctx.scheduler.wait_idle().await;
        let rows = emitted(&ctx, &events).await;
        assert_eq!(endings_by_request(&rows), [(1, 1), (1, 1)]);
        assert_eq!(unsent(&rows, SESSION_STOPPED).len(), 1);
    }

    /// A runtime that is gone takes the dispatch loop with it: the message was
    /// written down first, so its ending is too.
    #[test]
    fn test_a_message_the_scheduler_cannot_take_is_ended() {
        let runtime = || tokio::runtime::Runtime::new().unwrap();
        let gone = runtime();
        let (ctx, _dir, events) = gone.block_on(async { test_ctx() });
        drop(gone);
        runtime().block_on(async {
            let (id, agent) = gated_agent(&ctx);
            let args = json!({ "workerId": id, "prompt": "Hello" });
            agent_send_turn(ctx.clone(), args).await.unwrap_err();
            let rows = emitted(&ctx, &events).await;
            assert_eq!(endings_by_request(&rows), [(1, 1)]);
            assert_eq!(agent.sent().len(), 0);
        });
    }

    #[tokio::test]
    async fn test_a_client_request_id_that_is_too_long_records_nothing() {
        let (ctx, _dir, events) = test_ctx();
        let (id, agent) = gated_agent(&ctx);
        for (len, taken) in [
            (MAX_CLIENT_REQUEST_ID, true),
            (MAX_CLIENT_REQUEST_ID + 1, false),
        ] {
            let args = json!({
                "workerId": id, "prompt": "Hello", "clientRequestId": "x".repeat(len),
            });
            assert_eq!(
                agent_send_turn(ctx.clone(), args).await.is_ok(),
                taken,
                "{len}"
            );
        }
        agent.let_all_finish(&ctx).await;
        assert_eq!(endings_by_request(&emitted(&ctx, &events).await), [(1, 1)]);
    }

    /// Sends from many tasks while a stop, then a kill, comes in between: each
    /// answer is true. Every message in the log has one ending, one with a
    /// receipt is there, a refused one (whose row can still land behind a slow
    /// log) never reached the session, and nothing reaches it unlogged.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_sends_that_race_a_stop_and_a_kill_are_ended_once_and_told_truly() {
        for round in 0..24 {
            let (ctx, _dir, events) = test_ctx();
            let (id, agent) = gated_agent(&ctx);
            let sends: Vec<_> = (0..16)
                .map(|n| {
                    let args = json!({ "workerId": id, "prompt": n.to_string() });
                    tokio::spawn(agent_send_turn(ctx.clone(), args))
                })
                .collect();
            tokio::time::sleep(Duration::from_micros(round * 150)).await;
            if round % 2 == 0 {
                agent_shutdown(ctx.clone(), json!({ "workerId": id }))
                    .await
                    .unwrap();
            }
            // No worker has this id, so the kill ends the session and its
            // messages and then finds nothing to kill.
            kill_worker(ctx.clone(), json!({ "id": id }))
                .await
                .unwrap_err();

            let mut receipts = HashSet::new();
            for send in sends {
                if let Ok(receipt) = send.await.unwrap() {
                    let id = receipt["requestId"].as_str().unwrap();
                    receipts.insert(id.parse::<Uuid>().unwrap());
                }
            }
            tokio::time::timeout(Duration::from_secs(10), ctx.scheduler.wait_idle())
                .await
                .expect("idle");
            let rows = emitted(&ctx, &events).await;
            let ends = endings_by_request(&rows);
            assert_eq!(ends, vec![(1, 1); ends.len()], "{round}");
            // No turn finishes here, so whatever ended was stopped by a person.
            for row in &rows {
                if let SwarmEvent::AgentTurnSettled(settled) = row {
                    assert_eq!(settled.cancelled, Some(true), "{round}: {settled:?}");
                }
            }
            let recorded: HashSet<Uuid> = rows
                .iter()
                .filter_map(|row| match row {
                    SwarmEvent::AgentTurnRequested(row) => Some(row.request_id),
                    _ => None,
                })
                .collect();
            assert!(receipts.is_subset(&recorded), "{round}");
            for sent in agent.sent() {
                assert!(receipts.contains(&sent.origin.request_id.unwrap()));
                assert!(Some(sent.head) >= sent.origin.cause_seq);
            }
            assert!(!ctx.agent_session_registry.is_fenced(&id));
        }
    }

    /// The dispatch of a message can find its session just before a stop takes it
    /// away. The session refuses the message then, and the log says that a person
    /// stopped it.
    #[tokio::test]
    async fn test_a_message_that_its_stopped_session_refuses_was_stopped() {
        let (ctx, _dir, events) = test_ctx();
        let (id, agent) = gated_agent(&ctx);
        agent.shutdown().await.unwrap();
        agent_send_turn(ctx.clone(), json!({ "workerId": id, "prompt": "a" }))
            .await
            .unwrap();
        ctx.scheduler.wait_idle().await;
        let rows = emitted(&ctx, &events).await;
        assert_eq!(endings_by_request(&rows), [(1, 1)]);
        let refused = AppError::ChannelClosed("the session is stopped".to_owned());
        assert_eq!(unsent(&rows, &format!("Turn Rejected: {refused}")).len(), 1);
    }

    /// A session with a bug: it panics on the message it is given.
    struct Panics;

    impl AgentSession for Panics {
        fn session_key(&self) -> &String {
            unreachable!("never listed")
        }
        fn snapshot(&self) -> Option<AgentSessionSnapshot> {
            None
        }
        fn send_turn(&self, _: TurnInput) -> BoxFuture<'_, Result<String, AppError>> {
            Box::pin(async { panic!("a bug in an adapter") })
        }
        fn await_turn_completion(&self, _: String) -> BoxFuture<'_, Result<(), AppError>> {
            unreachable!("no turn starts")
        }
        fn cancel(&self, _: String) -> BoxFuture<'_, Result<(), AppError>> {
            unreachable!("no turn starts")
        }
        fn respond_permission(
            &self,
            _: String,
            _: PermissionDecision,
            _: Option<String>,
        ) -> BoxFuture<'_, Result<bool, AppError>> {
            unreachable!("it asks nothing")
        }
        fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
            Box::pin(async {
                Ok(ExitSummary {
                    exit_code: None,
                    signal: None,
                })
            })
        }
    }

    /// The build unwinds on a panic so that the rest of the app keeps running:
    /// the message whose adapter panicked ends like any other that was refused.
    #[tokio::test]
    async fn test_a_panic_in_an_adapter_ends_its_message() {
        let (ctx, _dir, events) = test_ctx();
        let id = Uuid::new_v4();
        let permit = ctx.agent_session_registry.begin_attach(id).unwrap();
        permit.insert(Arc::new(Panics)).unwrap();
        drop(permit);
        for prompt in ["a", "b"] {
            agent_send_turn(ctx.clone(), json!({ "workerId": id, "prompt": prompt }))
                .await
                .unwrap();
        }
        tokio::time::timeout(Duration::from_secs(5), ctx.scheduler.wait_idle())
            .await
            .expect("idle");
        let rows = emitted(&ctx, &events).await;
        assert_eq!(endings_by_request(&rows), [(1, 1), (1, 1)]);
        let stopped = rows.iter().any(
            |row| matches!(row, SwarmEvent::AgentTurnSettled(settled) if settled.cancelled.is_some()),
        );
        assert!(!stopped, "nobody stopped them: {rows:?}");
    }
}
