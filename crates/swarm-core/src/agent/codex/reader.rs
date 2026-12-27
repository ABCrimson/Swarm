//! The reader task: drains the child's framed stdout and maps every line to
//! events, request answers or approval prompts.

use std::collections::hash_map::Entry;
use std::mem::DropGuard;
use std::sync::Arc;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::value::RawValue;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::protocol::{
    ApprovalDecision, ApprovalRequest, ApprovalResponse, DeltaNotification, ErrorNotification,
    ErrorObject, ErrorResponse, INVALID_PARAMS, Incoming, Item, ItemNotification, METHOD_NOT_FOUND,
    ModelReroutedNotification, PermissionGrantScope, PermissionsResponse, RequestId, Response,
    RpcError, ServerRequestResolved, TokenUsageNotification, Turn, TurnError, TurnNotification,
    TurnStartResponse, TurnStatus, encode_line, method,
};
use super::state::{
    AnswerSlot, ApprovalKind, BlockStream, Deed, Inner, PendingApproval, Rejection, RunningCall,
    Shared, TurnSlot, completion_digest,
};
use super::teardown::{teardown, teardown_on_drop};
use super::{ONE_ID_FOR_TWO, TURN_FAILED, TURN_INTERRUPTED};

use crate::agent::adapter::{
    AgentTurnStatus, OpenPermission, PermissionDecision, PermissionId, TurnId,
};
use crate::agent::snapshot::{End, OpenAsk, bounded_input};
use crate::clock;
use crate::error::AppError;
use crate::events::{
    AgentBlockPayload, AgentModelChangedPayload, AgentPermissionRequestPayload,
    AgentToolCallPayload, AgentToolResultPayload, AgentTurnDeltaPayload, AgentTurnSettledPayload,
    ModelChangeScope, ResolvedBy, SwarmEvent,
};

/// Drains the child's framed stdout for the session's lifetime, then runs
/// [`teardown`]. A framer error (an over-long line) is a session-level
/// failure: lines already framed are still mapped first, so the event
/// log never records the exit before activity that preceded it. The
/// `biased` select keeps a framer error from overtaking queued lines, and
/// an error raised just before stdout ended is still read when `lines`
/// closes: the framer thread sends it before it drops `lines`.
pub(super) async fn run_reader(
    shared: Arc<Shared>,
    mut lines: mpsc::Receiver<String>,
    mut framer_errors: mpsc::UnboundedReceiver<AppError>,
) {
    // A panic while mapping a line must still tear the session down
    // (Condition B, the child's reaping), so teardown is armed as a drop
    // guard and disarmed on the normal path.
    let teardown_on_unwind = teardown_on_drop(&shared);
    // Teardown waits for this, so it is dropped first, on a panic too.
    let output_ended = shared.output_ended.clone().drop_guard();

    let mut framer_open = true;
    loop {
        tokio::select! {
            biased;
            line = lines.recv() => match line {
                Some(line) => handle_line(&shared, &line),
                None => {
                    if let Ok(error) = framer_errors.try_recv() {
                        record_framer_error(&shared, &error);
                    }
                    break;
                }
            },
            error = framer_errors.recv(), if framer_open => match error {
                Some(error) => {
                    record_framer_error(&shared, &error);
                    while let Ok(line) = lines.try_recv() {
                        handle_line(&shared, &line);
                    }
                    break;
                }
                None => framer_open = false,
            },
        }
    }

    drop(output_ended);
    let shared = DropGuard::dismiss(teardown_on_unwind);
    teardown(&shared).await;
}

/// Logs a framer error and keeps it as the session's teardown cause.
fn record_framer_error(shared: &Shared, error: &AppError) {
    tracing::error!(
        worker_id = %shared.worker_id,
        %error,
        "codex adapter: ndjson framer error — tearing the session down"
    );
    shared.teardown_cause.get_or_init(|| error.to_string());
}

/// Classifies one line by the JSON-RPC discriminators and dispatches it.
/// The line is parsed once: `params` stay its own bytes until the
/// method's handler deserializes them into that method's type.
pub(super) fn handle_line(shared: &Shared, line: &str) {
    let message: Incoming<'_> = match serde_json::from_str(line) {
        Ok(message) => message,
        Err(error) => {
            tracing::warn!(worker_id = %shared.worker_id, %error, "codex adapter: unparseable line, skipped");
            return;
        }
    };
    match (message.method, message.id) {
        (Some(method), Some(id)) => handle_server_request(shared, &method, id, message.params),
        (Some(method), None) => handle_notification(shared, &method, message.params),
        (None, Some(RequestId::Integer(id))) => {
            let outcome = match message.error {
                Some(error) => Err(error),
                None => Ok(message.result.unwrap_or(Value::Null)),
            };
            handle_response(shared, id, outcome);
        }
        (None, Some(RequestId::String(id))) => {
            tracing::warn!(
                id,
                "codex adapter: response to a string id this client never sent"
            );
        }
        (None, None) => {
            tracing::warn!(worker_id = %shared.worker_id, "codex adapter: line is neither request, notification nor response");
        }
    }
}

/// Resolves one of this session's requests. A `turn/start`
/// acknowledgement starts the message here, in the reader, before the
/// requester is woken — so every line after it already sees the running
/// turn.
fn handle_response(shared: &Shared, id: i64, outcome: Result<Value, RpcError>) {
    let (pending, stopped) = {
        let mut inner = shared.state.lock();
        let Some(pending) = inner.pending.remove(&id) else {
            tracing::debug!(id, "codex adapter: response to a request nobody awaits");
            return;
        };
        if pending.method == method::TURN_START
            && let Ok(result) = &outcome
            && let Ok(response) = TurnStartResponse::deserialize(result)
        {
            promote(shared, &mut inner, &response.turn.id);
        }
        (pending, inner.stopped)
    };
    let outcome = outcome.map_err(|error| Rejection { error, stopped });
    // The requester may have timed out and gone.
    let _ = pending.reply.send(outcome);
}

/// The turn `turn_id` of this thread runs: the message in the slot has
/// started.
fn promote(shared: &Shared, inner: &mut Inner, turn_id: &TurnId) {
    if inner.over || inner.turn != TurnSlot::Starting {
        return;
    }
    if inner.begun.get().is_some() {
        // This message's completion overtook this line.
        inner.turn = TurnSlot::Idle;
        return;
    }
    // A late line of an earlier message's turn says nothing about this one.
    if shared.was_settled(turn_id) {
        return;
    }
    inner.begin(shared, turn_id);
    // Codex ran it by itself until the message joined it.
    if let Some(joined) = inner.unasked.take_if(|own| own.id == *turn_id) {
        inner.cancelling |= joined.cancelling;
    }
    inner.turn = TurnSlot::Running(turn_id.clone());
}

/// The turn `turn_id` of this thread can be the one the message in the slot
/// becomes. After a `thread/resume` no line but the acknowledgement and the
/// message's echo tells its turn from a goal's.
fn may_be_the_messages(shared: &Shared, inner: &Inner, turn_id: &str) -> bool {
    inner.turn == TurnSlot::Starting
        && inner.begun.get().is_none()
        && !inner.is_unasked(turn_id)
        && !shared.is_resumed()
}

/// A line about the turn `turn_id` of this thread came. The first one starts
/// the turn: as the turn of the message in the slot, or as one that Codex runs
/// by itself, when no message waits or the line says so (`another`). Only the
/// acknowledgement or the message's echo can say that the message went into
/// such a turn.
fn heard_of(shared: &Shared, inner: &mut Inner, turn_id: &TurnId, another: bool) {
    let known = inner.begun.get() == Some(turn_id)
        || inner.is_unasked(turn_id)
        || shared.was_settled(turn_id);
    if known {
        return;
    }
    if !another && may_be_the_messages(shared, inner, turn_id) {
        promote(shared, inner, turn_id);
    } else {
        inner.begin_unasked(shared, turn_id);
    }
}

/// [`heard_of`] for a line about `item`. The echo of a message says which
/// message it is.
fn heard_item(shared: &Shared, inner: &mut Inner, turn_id: &TurnId, item: &Item) {
    let echoes = match item {
        Item::UserMessage {
            client_id: Some(id),
        } => Some(
            inner
                .origin
                .request_id
                .is_some_and(|sent| sent.to_string() == *id),
        ),
        _ => None,
    };
    if echoes == Some(true) && inner.begun.get().is_none() {
        promote(shared, inner, turn_id);
    } else {
        heard_of(shared, inner, turn_id, echoes == Some(false));
    }
}

/// Whether nothing more is logged about `turn_id`, but for the result of a call
/// that still runs ([`Inner::running_calls`]): its settle is written, or the
/// session's endings are.
fn is_over(shared: &Shared, inner: &Inner, turn_id: &str) -> bool {
    inner.over || shared.was_settled(turn_id)
}

/// Deserializes notification `params`, logging (not failing) on a shape
/// that does not match the schema.
fn parse<T: DeserializeOwned>(method: &str, params: &RawValue) -> Option<T> {
    T::deserialize(params)
        .inspect_err(|error| {
            tracing::warn!(method, %error, "codex adapter: notification does not match the verified codex schema, skipped");
        })
        .ok()
}

fn handle_notification(shared: &Shared, method: &str, params: &RawValue) {
    match method {
        method::ITEM_STARTED => {
            if let Some(notification) = parse(method, params) {
                on_item_started(shared, notification);
            }
        }
        method::ITEM_COMPLETED => {
            if let Some(notification) = parse(method, params) {
                on_item_completed(shared, notification);
            }
        }
        method::AGENT_MESSAGE_DELTA => {
            if let Some(delta) = parse(method, params) {
                on_delta(shared, delta, "text", BlockStream::Main);
            }
        }
        method::REASONING_SUMMARY_TEXT_DELTA => {
            if let Some(delta) = parse(method, params) {
                on_delta(shared, delta, "thinking", BlockStream::Main);
            }
        }
        method::REASONING_TEXT_DELTA => {
            if let Some(delta) = parse(method, params) {
                on_delta(shared, delta, "thinking", BlockStream::ReasoningContent);
            }
        }
        // Deliberately not streamed: a delta stream is closed only by an
        // `agent_block` at the same index, and a command's output already
        // arrives whole in its `agent_tool_result` (`aggregatedOutput`).
        // A streamed copy would be a second, never-closed rendering of it.
        method::COMMAND_EXECUTION_OUTPUT_DELTA => {}
        method::TURN_STARTED => {
            if let Some(TurnNotification { thread_id, turn }) = parse(method, params)
                && shared.is_own_thread(&thread_id)
            {
                let mut inner = shared.state.lock();
                heard_of(shared, &mut inner, &turn.id, turn.continues_another());
            }
        }
        // A completion that cannot be read still settles the turn: skipping it
        // would leave the slot running until the process exits (Condition B).
        method::TURN_COMPLETED => match TurnNotification::deserialize(params) {
            Ok(TurnNotification { thread_id, turn }) => {
                on_turn_completed(shared, shared.is_own_thread(&thread_id), turn);
            }
            Err(error) => {
                tracing::warn!(
                    method,
                    %error,
                    "codex adapter: notification does not match the verified codex schema, settling the turn as an error"
                );
                // Only this path builds a tree, to read the ids loosely.
                let params: Value = serde_json::from_str(params.get()).unwrap_or_default();
                let Some(turn_id) = params.pointer("/turn/id").and_then(Value::as_str) else {
                    return;
                };
                let own_thread = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .is_some_and(|thread_id| shared.is_own_thread(thread_id));
                let turn = Turn {
                    id: turn_id.to_owned(),
                    status: TurnStatus::Unknown,
                    root_turn_id: params
                        .pointer("/turn/rootTurnId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    error: Some(TurnError {
                        message: "Codex Sent A Turn Completion That Could Not Be Read".to_owned(),
                        additional_details: Some(error.to_string()),
                    }),
                    duration_ms: None,
                };
                on_turn_completed(shared, own_thread, turn);
            }
        },
        method::ERROR => {
            if let Some(notification) = parse::<ErrorNotification>(method, params)
                && shared.is_own_thread(&notification.thread_id)
            {
                let message = notification.error.describe();
                if notification.will_retry {
                    tracing::warn!(turn_id = %notification.turn_id, %message, "codex adapter: turn error, codex is retrying");
                } else {
                    shared.state.lock().turn_error = Some((notification.turn_id, message));
                }
            }
        }
        method::THREAD_TOKEN_USAGE_UPDATED => {
            if let Some(notification) = parse::<TokenUsageNotification>(method, params)
                && shared.is_own_thread(&notification.thread_id)
            {
                shared.state.lock().usage = Some((notification.turn_id, notification.token_usage));
            }
        }
        method::MODEL_REROUTED => {
            if let Some(notification) = parse(method, params) {
                on_model_rerouted(shared, notification);
            }
        }
        method::SERVER_REQUEST_RESOLVED => {
            if let Some(ServerRequestResolved { request_id }) = parse(method, params) {
                // Codex says so after an answer too, and then the answer ended it.
                shared.state.lock().end_approvals(
                    &shared.sink,
                    End::Settled(ResolvedBy::Provider),
                    |approval| approval.id == request_id,
                );
            }
        }
        other => tracing::trace!(method = other, "codex adapter: notification not mapped"),
    }
}

/// `model/rerouted`: the server swaps the model of this turn only; the
/// thread's model, and so every later turn, is unchanged.
fn on_model_rerouted(shared: &Shared, notification: ModelReroutedNotification) {
    if !shared.is_own_thread(&notification.thread_id) {
        return;
    }
    let mut inner = shared.state.lock();
    let turn_id = notification.turn_id;
    if is_over(shared, &inner, &turn_id) {
        return;
    }
    heard_of(shared, &mut inner, &turn_id, false);
    let changed = SwarmEvent::AgentModelChanged(AgentModelChangedPayload {
        worker_id: shared.worker_id,
        turn_id: Some(turn_id.clone()),
        from: notification.from_model,
        to: notification.to_model,
        scope: ModelChangeScope::Turn,
        reason: notification.reason,
    });
    shared.emit_of(&inner, &turn_id, changed);
}

/// `item/started`: tool-like items become `agent_tool_call`; text items
/// only stream (their block is emitted on completion). Either starts its turn
/// ([`heard_item`]).
fn on_item_started(shared: &Shared, notification: ItemNotification) {
    if !shared.is_own_thread(&notification.thread_id) {
        return;
    }
    let item = typed_item(&notification.item);
    let call = tool_call(&item);
    let turn_id = notification.turn_id;
    let mut inner = shared.state.lock();
    if is_over(shared, &inner, &turn_id) {
        return;
    }
    heard_item(shared, &mut inner, &turn_id, &item);
    if let Some(id) = notification.item.get("id").and_then(Value::as_str) {
        inner.start_item(&turn_id, id);
    }
    if let Some(call) = call {
        begin_call(shared, &mut inner, turn_id, call, deed_of(&item));
    }
}

/// Writes the row of `call` of `turn_id`, which does `deed`, and keeps it as one
/// that runs.
fn begin_call(
    shared: &Shared,
    inner: &mut Inner,
    turn_id: TurnId,
    call: (String, String, Value),
    deed: Deed,
) {
    let item_id = call.0.clone();
    write_call(shared, inner, &turn_id, call);
    let from = inner.origin_of(&turn_id).provenance();
    inner.running_calls.push(RunningCall {
        turn_id,
        item_id,
        deed,
        from,
    });
}

/// Writes the `agent_tool_call` of a call, which [`tool_call`] made of an item or
/// of a question of `turn_id`.
fn write_call(
    shared: &Shared,
    inner: &Inner,
    turn_id: &TurnId,
    (tool_use_id, name, input): (String, String, Value),
) {
    let event = SwarmEvent::AgentToolCall(AgentToolCallPayload {
        worker_id: shared.worker_id,
        turn_id: turn_id.clone(),
        tool_use_id,
        name,
        input,
    });
    shared.emit_of(inner, turn_id, event);
}

/// `item/completed`: text items become `agent_block` (closing their delta
/// stream), tool-like items `agent_tool_result`, other kinds a verbatim
/// `agent_block` named after the item type. The user's own message echo
/// is dropped, and so is a completion that comes again without a new start and
/// without a like call that still runs
/// ([`BlockIndex::completed`](super::state::BlockIndex::completed)), which is in
/// the log once, and one of a turn that is over ([`is_over`]): what it had
/// streamed by then is in the log. The end of a call that is in the log is
/// written all the same: a turn can leave a command running, and what became of
/// it is told nowhere else. A call that Codex did not start is written before its
/// end: of two commands that a response gives one id it starts one and completes
/// both. A patch that ends is the one with the same changes, and never another; if
/// the same completion has ended one before, it may run on ([`Inner::lingering`]).
fn on_item_completed(shared: &Shared, notification: ItemNotification) {
    if !shared.is_own_thread(&notification.thread_id) {
        return;
    }
    let ItemNotification {
        item: raw, turn_id, ..
    } = notification;
    let item = typed_item(&raw);
    // Before the lock: the output of a command can be large.
    let digest = completion_digest(&turn_id, &raw);
    let deed = deed_of(&item);
    let mut inner = shared.state.lock();
    let end_call = |inner: &mut Inner, again| {
        tool_id(&item).and_then(|id| inner.end_call(&turn_id, id, &deed, again))
    };
    if is_over(shared, &inner, &turn_id) {
        if !inner.over
            && let Some(from) = end_call(&mut inner, false)
            && let Some(result) = tool_result(shared, &turn_id, &item, raw)
        {
            shared.sink.emit_with(result, from);
        } else {
            tracing::warn!(worker_id = %shared.worker_id, %turn_id, "codex adapter: an item completed after its turn ended, dropped");
        }
        return;
    }
    let id = raw.get("id").and_then(Value::as_str);
    let completed = id.and_then(|id| inner.blocks.completed.get(id));
    let again = completed.is_some_and(|digests| digests.contains(&digest));
    if again && !tool_id(&item).is_some_and(|id| inner.runs_call(&turn_id, id, &deed)) {
        tracing::warn!(worker_id = %shared.worker_id, %turn_id, "codex adapter: an item completed again, dropped");
        return;
    }
    if let Some(id) = id {
        inner.complete_streamed(shared, &turn_id, id, |stream| said(&item, stream));
    }
    heard_item(shared, &mut inner, &turn_id, &item);
    if let Some(id) = id {
        let digests = inner.blocks.completed.entry(id.to_owned()).or_default();
        digests.insert(digest);
    }
    let block = |inner: &mut Inner, item_id: &str, stream, kind: &str, content: Value| {
        SwarmEvent::AgentBlock(AgentBlockPayload {
            worker_id: shared.worker_id,
            turn_id: turn_id.clone(),
            block_index: inner.blocks.index(item_id, stream),
            kind: kind.to_string(),
            content,
            partial: None,
        })
    };
    match &item {
        Item::UserMessage { .. } => {}
        Item::AgentMessage { id, text } => {
            let event = block(
                &mut inner,
                id,
                BlockStream::Main,
                "text",
                json!({ "text": text }),
            );
            shared.emit_of(&inner, &turn_id, event);
        }
        Item::Reasoning {
            id,
            summary,
            content,
        } => {
            for (stream, parts) in [
                (BlockStream::Main, summary),
                (BlockStream::ReasoningContent, content),
            ] {
                if parts.is_empty() && !inner.blocks.was_streamed(id, stream) {
                    continue;
                }
                let thinking = parts.join("\n\n");
                let event = block(
                    &mut inner,
                    id,
                    stream,
                    "thinking",
                    json!({ "thinking": thinking }),
                );
                shared.emit_of(&inner, &turn_id, event);
            }
        }
        Item::CommandExecution { .. }
        | Item::FileChange { .. }
        | Item::McpToolCall { .. }
        | Item::DynamicToolCall { .. } => {
            if end_call(&mut inner, again).is_none()
                && let Some(call) = tool_call(&item)
            {
                write_call(shared, &inner, &turn_id, call);
            }
            if let Some(id) = tool_id(&item) {
                release_slot(&mut inner, &turn_id, id);
            }
            if let Some(result) = tool_result(shared, &turn_id, &item, raw) {
                shared.emit_of(&inner, &turn_id, result);
            }
        }
        Item::Other => {
            let Some(item_id) = raw.get("id").and_then(Value::as_str).map(str::to_owned) else {
                let item_type = raw.get("type").and_then(Value::as_str);
                tracing::warn!(
                    worker_id = %shared.worker_id,
                    item_type = item_type.unwrap_or("unknown"),
                    "codex adapter: completed item without a string id, dropped"
                );
                return;
            };
            let kind = raw
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_owned();
            let event = block(&mut inner, &item_id, BlockStream::Main, &kind, raw);
            shared.emit_of(&inner, &turn_id, event);
        }
    }
}

/// Streams one text chunk as `agent_turn_delta`. Only text items stream,
/// so every stream is closed by the item's `agent_block` (same
/// `block_index`): on completion, or with the words so far when the turn ends
/// first ([`Inner::write_unfinished`]). Nothing would close one of a turn that
/// is over ([`is_over`]) or of an item that has completed.
fn on_delta(shared: &Shared, delta: DeltaNotification, kind: &str, stream: BlockStream) {
    if !shared.is_own_thread(&delta.thread_id) {
        return;
    }
    let mut inner = shared.state.lock();
    if is_over(shared, &inner, &delta.turn_id)
        || inner.blocks.completed.contains_key(&delta.item_id)
    {
        return;
    }
    heard_of(shared, &mut inner, &delta.turn_id, false);
    let mut text = delta.delta;
    if let Some(part) = delta.part_index {
        let previous = inner
            .blocks
            .part
            .insert((delta.item_id.clone(), stream), part);
        if previous.is_some_and(|previous| previous != part) {
            text.insert_str(0, "\n\n");
        }
    }
    let block_index = inner.blocks.index(&delta.item_id, stream);
    let source = (delta.turn_id.as_str(), delta.item_id.as_str(), stream);
    inner.keep_streamed(source, block_index, kind, &text);
    inner.blocks.streamed.insert((delta.item_id, stream));
    let event = SwarmEvent::AgentTurnDelta(AgentTurnDeltaPayload {
        worker_id: shared.worker_id,
        turn_id: delta.turn_id.clone(),
        block_index,
        kind: kind.to_string(),
        text,
        restart: None,
    });
    shared.emit_of(&inner, &delta.turn_id, event);
}

/// `turn/completed`, on the session's own thread or on a sub-agent's: writes the
/// words of the turn's items that never completed, ends its open questions and
/// settles it, in one critical section, so that a teardown finds all of it or
/// nothing.
///
/// A sub-agent's turn has questions and no settle: its question names the
/// sub-agent's own turn, and Codex sets no deadline that would end it. Neither
/// has a turn that is over, or of which nothing else was heard. A message's
/// completion that overtook the `turn/start` acknowledgement (slot still
/// `Starting`) starts and settles the turn now and leaves the slot for the
/// acknowledgement to clear.
///
/// The settle says `cancelled` when the turn did not end well and a person
/// stopped it or its session, or Codex calls it `interrupted` while the session
/// is open; the questions end as cancelled exactly then. Codex can call a turn
/// interrupted because its stdin closed, and when the session failed that was
/// nobody's stop. Who interrupted a sub-agent's turn is not known.
fn on_turn_completed(shared: &Shared, own_thread: bool, turn: Turn) {
    let mut inner = shared.state.lock();
    if inner.over {
        return;
    }
    let open = own_thread && !shared.was_settled(&turn.id);
    let starting =
        open && !turn.continues_another() && may_be_the_messages(shared, &inner, &turn.id);
    let the_messages =
        starting || open && matches!(&inner.turn, TurnSlot::Running(id) if *id == turn.id);
    let unasked = inner.unasked.take_if(|own| open && own.id == turn.id);
    if starting {
        inner.begin(shared, &turn.id);
    } else if the_messages {
        inner.turn = TurnSlot::Idle;
    }
    inner.write_unfinished(shared, Some(&turn.id));
    inner.release_turn(&turn.id);

    let cancelling = inner.stopped
        || unasked
            .as_ref()
            .map_or(the_messages && inner.cancelling, |own| own.cancelling);
    let settles = the_messages || unasked.is_some();
    let interrupted = turn.status == TurnStatus::Interrupted && !inner.closing;
    let stopped = settles && turn.status != TurnStatus::Completed && (cancelling || interrupted);
    let by = if stopped {
        ResolvedBy::TurnCancelled
    } else {
        ResolvedBy::TurnEnded
    };
    inner.end_approvals(&shared.sink, End::Settled(by), |approval| {
        approval.open.turn_id() == turn.id
    });
    if !settles {
        if open {
            tracing::warn!(turn_id = %turn.id, "codex adapter: completion for a turn this session is not running, ignored");
            // Over all the same: a late line of it starts no later message.
            shared.mark_settled(turn.id);
        }
        return;
    }

    let reported = turn.error.as_ref().map(TurnError::describe);
    let stashed = inner
        .turn_error
        .take_if(|(id, _)| *id == turn.id)
        .map(|(_, message)| message);
    let (status, error) = match turn.status {
        TurnStatus::Completed => (AgentTurnStatus::Ok, None),
        TurnStatus::Interrupted => (
            AgentTurnStatus::Error,
            Some(reported.unwrap_or_else(|| TURN_INTERRUPTED.to_string())),
        ),
        TurnStatus::Failed | TurnStatus::InProgress | TurnStatus::Unknown => (
            AgentTurnStatus::Error,
            Some(
                reported
                    .or(stashed)
                    .unwrap_or_else(|| TURN_FAILED.to_string()),
            ),
        ),
    };
    let usage = inner
        .usage
        .take_if(|(id, _)| *id == turn.id)
        .map(|(_, usage)| usage);
    let settled = SwarmEvent::AgentTurnSettled(AgentTurnSettledPayload {
        worker_id: shared.worker_id,
        turn_id: turn.id.clone(),
        status,
        error,
        cost_usd: None,
        usage,
        duration_ms: turn
            .duration_ms
            .and_then(|ms| u64::try_from(ms).ok())
            .unwrap_or(0),
        num_turns: None,
        cancelled: stopped.then_some(true),
        request_id: inner.origin_of(&turn.id).request_id,
    });
    shared.emit_of(&inner, &turn.id, settled);
    shared.mark_settled(turn.id);
}

/// Typed view of a raw item; an item whose known kind does not match the
/// schema is treated as [`Item::Other`] and forwarded verbatim.
fn typed_item(raw: &Value) -> Item {
    Item::deserialize(raw).unwrap_or_else(|error| {
        tracing::warn!(%error, "codex adapter: item does not match the verified codex schema, forwarded verbatim");
        Item::Other
    })
}

/// The words of a completed `item` that it streams on `stream`, none for an item
/// that is no text.
fn said(item: &Item, stream: BlockStream) -> String {
    match (item, stream) {
        (Item::AgentMessage { text, .. }, BlockStream::Main) => text.clone(),
        (Item::Reasoning { summary, .. }, BlockStream::Main) => summary.join("\n\n"),
        (Item::Reasoning { content, .. }, BlockStream::ReasoningContent) => content.join("\n\n"),
        _ => String::new(),
    }
}

/// `(tool_use_id, name, input)` for a tool-like item.
fn tool_call(item: &Item) -> Option<(String, String, Value)> {
    match item {
        Item::CommandExecution {
            id, command, cwd, ..
        } => Some((
            id.clone(),
            "commandExecution".to_string(),
            json!({ "command": command, "cwd": cwd }),
        )),
        Item::FileChange { id, changes, .. } => Some((
            id.clone(),
            "fileChange".to_string(),
            json!({ "changes": changes }),
        )),
        Item::McpToolCall {
            id,
            server,
            tool,
            arguments,
            ..
        } => Some((id.clone(), format!("{server}.{tool}"), arguments.clone())),
        Item::DynamicToolCall {
            id,
            tool,
            arguments,
            ..
        } => Some((id.clone(), tool.clone(), arguments.clone())),
        Item::UserMessage { .. }
        | Item::AgentMessage { .. }
        | Item::Reasoning { .. }
        | Item::Other => None,
    }
}

/// The id of a tool-like item.
fn tool_id(item: &Item) -> Option<&str> {
    match item {
        Item::CommandExecution { id, .. }
        | Item::FileChange { id, .. }
        | Item::McpToolCall { id, .. }
        | Item::DynamicToolCall { id, .. } => Some(id),
        Item::UserMessage { .. }
        | Item::AgentMessage { .. }
        | Item::Reasoning { .. }
        | Item::Other => None,
    }
}

/// What tells a tool-like item from another one under its id.
fn deed_of(item: &Item) -> Deed {
    match item {
        Item::CommandExecution { command, .. } => Deed::Command(command.clone()),
        Item::FileChange { changes, .. } => Deed::Patch(Some(changes.clone())),
        _ => Deed::Other,
    }
}

/// The result of a tool-like `item`, which arrived as `raw`.
fn tool_result(shared: &Shared, turn_id: &TurnId, item: &Item, raw: Value) -> Option<SwarmEvent> {
    Some(SwarmEvent::AgentToolResult(AgentToolResultPayload {
        worker_id: shared.worker_id,
        turn_id: turn_id.clone(),
        tool_use_id: tool_id(item)?.to_owned(),
        is_error: tool_failed(item),
        content: raw,
    }))
}

/// Whether a completed tool-like item failed: a `failed`/`declined`
/// status, a non-zero exit code, an MCP error, or a dynamic tool's
/// `success: false`.
fn tool_failed(item: &Item) -> bool {
    match item {
        Item::CommandExecution {
            status, exit_code, ..
        } => status.is_error() || exit_code.is_some_and(|code| code != 0),
        Item::FileChange { status, .. } => status.is_error(),
        Item::McpToolCall { status, error, .. } => status.is_error() || error.is_some(),
        Item::DynamicToolCall {
            status, success, ..
        } => status.is_error() || *success == Some(false),
        Item::UserMessage { .. }
        | Item::AgentMessage { .. }
        | Item::Reasoning { .. }
        | Item::Other => false,
    }
}

/// The [`PermissionId`] for a server request id: its JSON encoding, so
/// `5` and `"5"` stay distinct.
pub(super) fn permission_id(id: &RequestId) -> PermissionId {
    match id {
        RequestId::Integer(n) => n.to_string(),
        RequestId::String(s) => Value::String(s.clone()).to_string(),
    }
}

/// The place Codex keeps the answer to `request` in; `None` for one that has a
/// place of its own.
fn slot_of(request: &ApprovalRequest, kind: &ApprovalKind) -> Option<AnswerSlot> {
    if request.approval_id.is_some() {
        return None;
    }
    Some(AnswerSlot {
        turn_id: request.turn_id.clone(),
        item_id: request.item_id.clone()?,
        permissions: matches!(kind, ApprovalKind::Permissions { .. }),
    })
}

/// Writes the call that `request`, a question of this thread about a command,
/// names and that no `item/started` told of: of two commands that a response
/// gives one id Codex starts one and asks about both.
fn write_asked_call(
    shared: &Shared,
    inner: &mut Inner,
    request: &ApprovalRequest,
    slot: &AnswerSlot,
) {
    let Some(command) = request.command.as_deref() else {
        return;
    };
    let deed = Deed::Command(command.to_owned());
    if request.network_approval_context.is_some()
        || inner.runs_call(&slot.turn_id, &slot.item_id, &deed)
    {
        return;
    }
    let call = (
        slot.item_id.clone(),
        "commandExecution".to_string(),
        json!({ "command": command, "cwd": request.cwd }),
    );
    begin_call(shared, inner, slot.turn_id.clone(), call, deed);
}

/// The patch that `request`, a question of this thread about one, means: the
/// changes of the patch that runs under its item id, or `None` when none does.
/// Several that would all do the same are as one, and one that only may run counts.
/// An error when they would not: nothing in the question tells which of them it is
/// about.
fn asked_patch<'a>(
    inner: &'a Inner,
    request: &ApprovalRequest,
) -> Result<Option<&'a Value>, SeveralPatches> {
    let Some(item_id) = &request.item_id else {
        return Ok(None);
    };
    let mut running = inner.running_patches(&request.turn_id, item_id);
    let one = running.next();
    if running.all(|other| Some(other) == one) {
        Ok(one)
    } else {
        Err(SeveralPatches)
    }
}

/// Patches that differ run under one item id.
struct SeveralPatches;

/// Whether the question that now takes `slot` has to be declined: it is
/// `in_doubt`, or another one is open there, or was a moment ago, and an answer to
/// either could count for the other. Declines that other one. An answer that is
/// being written to it stands: Codex may ask again because of that answer, and
/// nothing takes it back.
fn is_contested(shared: &Shared, inner: &mut Inner, slot: &AnswerSlot, in_doubt: bool) -> bool {
    let mut declined = Vec::new();
    inner.approvals.retain(|_, approval| {
        if approval.slot.as_ref() != Some(slot) {
            return true;
        }
        let Some((event, from)) = approval.open.end(End::Refused(ONE_ID_FOR_TWO)) else {
            return true;
        };
        shared.sink.emit_with(event, from);
        declined.push(decline(&approval.id, &approval.kind));
        false
    });
    if !in_doubt && declined.is_empty() && !inner.contested.contains_key(slot) {
        return false;
    }
    *inner.contested.entry(slot.clone()).or_default() += declined.len() + 1;
    for line in declined.into_iter().flatten() {
        inner.enqueue(line, None);
    }
    true
}

/// An item of `turn_id` completed under `item_id`: one call less can take an
/// answer that was meant for another.
fn release_slot(inner: &mut Inner, turn_id: &TurnId, item_id: &str) {
    let slot = AnswerSlot {
        turn_id: turn_id.clone(),
        item_id: item_id.to_owned(),
        permissions: false,
    };
    if let Entry::Occupied(mut calls) = inner.contested.entry(slot) {
        *calls.get_mut() -= 1;
        if *calls.get() == 0 {
            calls.remove();
        }
    }
}

/// The line that declines an approval, unless it cannot be encoded.
fn decline(id: &RequestId, kind: &ApprovalKind) -> Option<String> {
    approval_answer(id.clone(), kind, PermissionDecision::Deny)
        .inspect_err(|error| tracing::error!(%error, "codex adapter: encoding a denial failed"))
        .ok()
}

/// Server requests: the three approval kinds are registered and surfaced
/// as `agent_permission_request` (their `params` forwarded whole as its
/// `input`), but for one that names a turn of this thread that has ended,
/// which is answered `-32602` and leaves no row, and for one whose answer Codex
/// could mix up with another's ([`is_contested`]) or that could be about either of
/// two patches ([`asked_patch`]), which is declined, with a row that says why;
/// every other method is answered with JSON-RPC `-32601` so the server never
/// blocks on it. A question about a patch names only an item id, so the `input`
/// gets the changes of that patch, unless the `params` hold `changes` already.
fn handle_server_request(shared: &Shared, method: &str, id: RequestId, params: &RawValue) {
    let asked_at_ms = clock::unix_millis();
    let tool = match method {
        method::COMMAND_EXECUTION_REQUEST_APPROVAL => Some("commandExecution"),
        method::FILE_CHANGE_REQUEST_APPROVAL => Some("fileChange"),
        method::PERMISSIONS_REQUEST_APPROVAL => Some("permissions"),
        _ => None,
    };
    // Before the lock: a large input takes a while to parse and serialize.
    let parsed = tool.map(|tool| {
        let params = serde_json::from_str::<Value>(params.get())?;
        let request = ApprovalRequest::deserialize(&params)?;
        let listed = bounded_input(&params);
        Ok::<_, serde_json::Error>((tool, params, listed, request))
    });

    let mut inner = shared.state.lock();
    if inner.closing {
        // Stdin is closed: nothing can be answered, so nothing is asked.
        tracing::info!(worker_id = %shared.worker_id, method, "codex adapter: a request of a session that closes, dropped");
        return;
    }
    let (tool, mut params, mut listed_input, request) = match parsed {
        Some(Ok(parsed)) => parsed,
        None => {
            tracing::warn!(
                method,
                "codex adapter: unsupported server request, answering method-not-found"
            );
            let message = format!("swarm does not implement {method}");
            answer_error(&inner, id, METHOD_NOT_FOUND, &message);
            return;
        }
        Some(Err(error)) => {
            tracing::warn!(method, %error, "codex adapter: approval request does not match the verified codex schema");
            let message = format!("invalid {method} params: {error}");
            answer_error(&inner, id, INVALID_PARAMS, &message);
            return;
        }
    };
    let kind = match method {
        method::FILE_CHANGE_REQUEST_APPROVAL => ApprovalKind::FileChange,
        method::PERMISSIONS_REQUEST_APPROVAL => ApprovalKind::Permissions {
            requested: request.permissions.clone().unwrap_or(Value::Null),
        },
        _ => ApprovalKind::Command,
    };
    // A sub-agent of the turn before may ask while a message waits.
    let on_own_thread = request
        .thread_id
        .as_deref()
        .is_some_and(|thread| shared.is_own_thread(thread));
    // An id in use again: Codex takes no answer to the question before.
    inner.end_approvals(&shared.sink, End::Withdrawn, |approval| approval.id == id);
    if on_own_thread && shared.was_settled(&request.turn_id) {
        // Its turn's end has ended that turn's questions already, so nothing
        // would end this one before the session does.
        tracing::warn!(method, turn_id = %request.turn_id, "codex adapter: an approval request of a turn that has ended, refused");
        let message = format!("turn {} has ended", request.turn_id);
        answer_error(&inner, id, INVALID_PARAMS, &message);
        return;
    }
    if on_own_thread {
        heard_of(shared, &mut inner, &request.turn_id, false);
    }
    let slot = slot_of(&request, &kind);
    if on_own_thread
        && let Some(slot) = &slot
        && matches!(kind, ApprovalKind::Command)
    {
        write_asked_call(shared, &mut inner, &request, slot);
    }
    let mut in_doubt = false;
    if on_own_thread
        && matches!(kind, ApprovalKind::FileChange)
        && let Value::Object(input) = &mut params
        && input.get("changes").is_none_or(Value::is_null)
    {
        match asked_patch(&inner, &request) {
            Ok(Some(changes)) => {
                input.insert("changes".to_owned(), changes.clone());
                listed_input = bounded_input(&params);
            }
            Ok(None) => {}
            Err(SeveralPatches) => in_doubt = true,
        }
    }
    let (listed_input, input_truncated) = listed_input;
    let contested = match &slot {
        Some(slot) => is_contested(shared, &mut inner, slot, in_doubt),
        None => in_doubt,
    };
    let origin = inner.origin_of(&request.turn_id);
    let request_id = permission_id(&id);
    let listed = OpenPermission {
        request_id: request_id.clone(),
        seq: None,
        turn_id: request.turn_id.clone(),
        // The input names it, as `itemId`.
        tool_use_id: None,
        tool: tool.to_string(),
        input: listed_input,
        input_truncated,
        message: None,
        asked_at_ms,
        // Codex sets no deadline for an answer.
        expires_at_ms: None,
    };
    let mut open = OpenAsk::new(shared.worker_id, origin, listed);
    // Still under the lock: no list is read between the event and its
    // question.
    let written = shared.sink.emit_awaiting_seq(
        SwarmEvent::AgentPermissionRequest(AgentPermissionRequestPayload {
            worker_id: shared.worker_id,
            turn_id: request.turn_id,
            request_id: request_id.clone(),
            tool_use_id: None,
            tool: tool.to_string(),
            input: params,
            suggested_decision: None,
            denial_subclass: None,
            message: None,
            expires_at_ms: None,
        }),
        origin.provenance(),
    );
    if contested {
        tracing::warn!(method, %request_id, "codex adapter: an answer could reach the wrong one of two calls under one item id, declined");
        if let Some((event, from)) = open.end(End::Refused(ONE_ID_FOR_TWO)) {
            shared.sink.emit_with(event, from);
        }
        if let Some(line) = decline(&id, &kind) {
            inner.enqueue(line, None);
        }
        return;
    }
    open.written_as(written);
    let approval = PendingApproval {
        id,
        kind,
        slot,
        open,
    };
    inner.approvals.insert(request_id, approval);
}

/// Answers a server request with a JSON-RPC error (fire-and-forget: the
/// reader never waits on a write).
fn answer_error(inner: &Inner, id: RequestId, code: i64, message: &str) {
    let answer = ErrorResponse {
        id,
        error: ErrorObject { code, message },
    };
    match encode_line(&answer) {
        Ok(line) => {
            inner.enqueue(line, None);
        }
        Err(error) => tracing::error!(%error, "codex adapter: encoding an error answer failed"),
    }
}

/// The answer line for an approval.
pub(super) fn approval_answer(
    id: RequestId,
    kind: &ApprovalKind,
    decision: PermissionDecision,
) -> Result<String, String> {
    let allow = decision == PermissionDecision::Allow;
    match kind {
        // One Allow approves this one request — never a session-long grant
        // (`acceptForSession`), which the prompt does not offer.
        ApprovalKind::Command | ApprovalKind::FileChange => encode_line(&Response {
            id,
            result: ApprovalResponse {
                decision: if allow {
                    ApprovalDecision::Accept
                } else {
                    ApprovalDecision::Decline
                },
            },
        }),
        ApprovalKind::Permissions { requested } => {
            // Allow grants exactly what was asked for; deny grants nothing.
            let granted: serde_json::Map<String, Value> = match (allow, requested) {
                (true, Value::Object(profile)) => profile
                    .clone()
                    .into_iter()
                    .filter(|(_, value)| !value.is_null())
                    .collect(),
                _ => serde_json::Map::new(),
            };
            encode_line(&Response {
                id,
                result: PermissionsResponse {
                    permissions: Value::Object(granted),
                    scope: PermissionGrantScope::Turn,
                },
            })
        }
    }
}
