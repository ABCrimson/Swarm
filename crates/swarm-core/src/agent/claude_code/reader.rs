//! The reader task: maps the child's NDJSON lines onto session state and
//! `SwarmEvent`s until stdout closes, then tears the session down.

use std::sync::Arc;

use serde_json::Value;
use tokio::sync::{Notify, mpsc};
use uuid::Uuid;

#[cfg(doc)]
use crate::agent::adapter::AgentSession;

use super::state::{PendingAsk, Shared, Stop, TurnState};
use super::teardown::teardown;
use super::wire::{
    self, Block, CanUseTool, CommandLifecycleLine, ControlRequest, ControlRequestLine, Inbound,
    InitLine, MessageLine, ModelRefusalFallbackLine, PermissionDeniedLine, ResultLine, StreamEvent,
    StreamEventLine, System,
};
use super::{
    NO_SWARM_TURN, PERMISSION_DECISION_TIMEOUT, PERMISSION_TIMED_OUT, SESSION_CLOSED,
    TURN_CANCELLED, TURN_ENDED_WITHOUT_RESULT, UNSUPPORTED_REQUEST,
};
use crate::agent::adapter::{
    AgentTurnStatus, OpenPermission, PermissionDecision, PermissionId, TurnOrigin,
};
use crate::agent::snapshot::{End, OpenAsk, bounded_input, bounded_message};
use crate::agent::unfinished::{UNFINISHED_MAX_BYTES, Unfinished};
use crate::clock;
use crate::error::AppError;
use crate::events::{
    AgentBlockPayload, AgentModelChangedPayload, AgentPermissionRequestPayload,
    AgentToolCallPayload, AgentToolResultPayload, AgentTurnDeltaPayload, AgentTurnSettledPayload,
    ModelChangeScope, ResolvedBy, SwarmEvent,
};

/// Best-effort classification of a CLI-decided denial into the three
/// shapes captured from `claude` 2.1.232 (the permission fixtures):
///
/// - `"mode"` — `decision_reason_type == "mode"` (the active permission
///   mode blocks it, e.g. `plan`/`dontAsk`).
/// - `"ungranted_write"` — the default mode's refusal of an unapproved
///   write ("but you haven't granted it yet").
/// - `"redirection_guard"` — the static Bash output-redirection guard.
///
/// `None` when the shape matches none of them (a newer CLI's new denial
/// class), reported as unclassified rather than forced into one.
pub(super) fn classify_denial(decision_reason_type: Option<&str>, message: &str) -> Option<String> {
    if decision_reason_type == Some("mode") {
        return Some("mode".to_owned());
    }
    if message.contains("haven't granted it yet") {
        return Some("ungranted_write".to_owned());
    }
    if message.contains("Output redirection") {
        return Some("redirection_guard".to_owned());
    }
    None
}

/// The error text of a settled turn, `None` for a success. A failed turn
/// reads as the provider's own explanation followed by the terminal
/// reason, HTTP status and stop reason it reported, e.g. "There's an
/// issue with the selected model ... (Terminal Reason: api_error, API
/// Status: 404, Stop Reason: stop_sequence)".
pub(super) fn settlement_error(result: &ResultLine, cancelled: bool) -> Option<String> {
    if !result.failed() {
        return None;
    }
    if cancelled || result.aborted() {
        return Some(TURN_CANCELLED.to_owned());
    }
    let headline = result
        .failure_text()
        .unwrap_or_else(|| match result.subtype.as_str() {
            "success" => "Claude Code Reported An Error".to_owned(),
            "error_max_turns" => "Max Turns Reached".to_owned(),
            "error_max_budget_usd" => "Budget Exhausted".to_owned(),
            "error_during_execution" => "Error During Execution".to_owned(),
            "error_max_structured_output_retries" => {
                "Structured Output Retries Exhausted".to_owned()
            }
            other => format!("Claude Code Turn Failed ({other})"),
        });
    let details = [
        result
            .terminal_reason
            .as_deref()
            .map(|reason| format!("Terminal Reason: {reason}")),
        result
            .api_error_status
            .map(|status| format!("API Status: {status}")),
        result
            .stop_reason
            .as_deref()
            .map(|reason| format!("Stop Reason: {reason}")),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>();
    Some(if details.is_empty() {
        headline
    } else {
        format!("{headline} ({})", details.join(", "))
    })
}

/// Turns the CLI's running `total_cost_usd` into one turn's own cost.
///
/// Every `result` carries the session's cumulative total; `baseline` is
/// the total the previous result reported (`Some(0.0)` for a fresh
/// session, `None` when unknown: a resumed session's first total already
/// includes the earlier process's turns). A zeroed total (the CLI writes
/// one for an aborted or crashed turn) says nothing about this turn's
/// cost and leaves the baseline alone; any other drop means the total
/// was reset (`/clear`), so the new total is this turn's cost.
pub(super) fn advance_cost(baseline: &mut Option<f64>, total: Option<f64>) -> Option<f64> {
    let total = total.filter(|total| *total != 0.0)?;
    match *baseline {
        Some(previous) if total >= previous => {
            *baseline = Some(total);
            Some(total - previous)
        }
        Some(_) => {
            *baseline = Some(total);
            Some(total)
        }
        None => {
            *baseline = Some(total);
            None
        }
    }
}

// ── Frame handling (reader task) ─────────────────────────────────────

pub(super) fn handle_line(shared: &Arc<Shared>, line: &str) {
    match serde_json::from_str::<Inbound>(line) {
        Ok(frame) => dispatch(shared, frame),
        Err(error) => recover_unreadable(shared, line, &error),
    }
}

fn dispatch(shared: &Arc<Shared>, frame: Inbound) {
    match frame {
        Inbound::System(System::Init(init)) => handle_init(shared, &init),
        Inbound::System(System::PermissionDenied(denied)) => {
            handle_permission_denied(shared, denied);
        }
        Inbound::System(System::ModelRefusalFallback(fallback)) => {
            handle_model_fallback(shared, fallback);
        }
        Inbound::StreamEvent(event) => handle_stream_event(shared, event),
        Inbound::Assistant(message) => handle_assistant(shared, &message),
        Inbound::User(message) => handle_user(shared, &message),
        Inbound::Result(result) => handle_result(shared, result),
        Inbound::ControlRequest(request) => handle_control_request(shared, request),
        Inbound::ControlResponse(response) => {
            let waiter = shared
                .state
                .lock()
                .control_waiters
                .remove(response.response.request_id());
            if let Some(waiter) = waiter {
                waiter.send(response.response).ok();
            }
        }
        Inbound::ControlCancelRequest(cancel) => {
            shared
                .state
                .lock()
                .end_asks(&shared.sink, End::Withdrawn, |id, _| {
                    id == cancel.request_id
                });
        }
        Inbound::CommandLifecycle(lifecycle) => handle_lifecycle(shared, &lifecycle),
        Inbound::System(System::Other) | Inbound::Other => {}
    }
}

/// A line that is JSON but not a frame this module can read. Two kinds
/// still get an answer, because something waits on them: a `result`
/// settles its turn as an error, and a `control_request` is refused so
/// the CLI stops waiting.
fn recover_unreadable(shared: &Arc<Shared>, line: &str, error: &serde_json::Error) {
    let value = serde_json::from_str::<Value>(line).unwrap_or_default();
    match value.get("type").and_then(Value::as_str) {
        Some("result") => {
            tracing::warn!(worker_id = %shared.worker_id, %error, "claude code: unreadable result frame; settling as an error");
            let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
            handle_result(
                shared,
                ResultLine {
                    subtype: text("subtype").unwrap_or_default(),
                    is_error: true,
                    errors: vec![format!("Unreadable Result Frame: {error}")],
                    user_message_uuid: text("user_message_uuid"),
                    ..ResultLine::default()
                },
            );
        }
        Some("control_request") => match value.get("request_id").and_then(Value::as_str) {
            Some(request_id) => {
                tracing::warn!(worker_id = %shared.worker_id, %error, request_id, "claude code: unreadable control_request; refusing it");
                shared
                    .stdin
                    .send(wire::control_error(request_id, UNSUPPORTED_REQUEST));
            }
            None => {
                tracing::warn!(worker_id = %shared.worker_id, %error, "claude code: unreadable control_request without a request_id; it cannot be answered");
            }
        },
        _ => {
            tracing::warn!(worker_id = %shared.worker_id, %error, "claude code: unreadable ndjson line, skipping");
        }
    }
}

fn handle_init(shared: &Arc<Shared>, init: &InitLine) {
    if let Some(session_id) = &init.session_id
        && *session_id != shared.facts.session_key
    {
        tracing::warn!(
            worker_id = %shared.worker_id,
            %session_id,
            session_key = %shared.facts.session_key,
            "claude code: the CLI reports a different session id than the one it was started with"
        );
    }
    let mut inner = shared.state.lock();
    if init.has_message_lifecycle() || inner.lifecycle == Some(true) {
        inner.lifecycle = Some(true);
    } else {
        // No lifecycle frames will come: this init opens the turn Swarm
        // queued, unless its message has not left yet. It names no message,
        // so it does not write the turn's start.
        inner.lifecycle = Some(false);
        if let Some(turn) = &mut inner.turn
            && turn.delivery.credit()
        {
            turn.running = true;
        }
    }
}

fn handle_lifecycle(shared: &Arc<Shared>, lifecycle: &CommandLifecycleLine) {
    let ended = {
        let mut inner = shared.state.lock();
        inner.lifecycle = Some(true);
        let Some(turn) = inner
            .turn
            .as_mut()
            .filter(|turn| turn.id == lifecycle.command_uuid)
        else {
            return;
        };
        // Even `queued` names the message: the CLI has it.
        turn.begin(shared);
        match lifecycle.state.as_str() {
            "started" => {
                turn.running = true;
                return;
            }
            // The CLI closed the turn without a `result` for it (a
            // `cancel_queued` interrupt of a turn that never started, for
            // one); after a result, `turn` is already gone.
            "cancelled" => TURN_CANCELLED,
            "completed" => TURN_ENDED_WITHOUT_RESULT,
            _ => return,
        }
    };
    tracing::debug!(worker_id = %shared.worker_id, state = %lifecycle.state, "claude code: turn closed without a result");
    handle_result(
        shared,
        ResultLine {
            subtype: "error_during_execution".to_owned(),
            is_error: true,
            errors: vec![ended.to_owned()],
            user_message_uuid: Some(lifecycle.command_uuid.clone()),
            ..ResultLine::default()
        },
    );
}

fn handle_stream_event(shared: &Arc<Shared>, line: StreamEventLine) {
    // A subagent's stream never touches the top-level block state.
    if line.parent_tool_use_id.is_some() {
        return;
    }
    let mut inner = shared.state.lock();
    let Some(turn) = inner.turn_of(shared, |id| line.answers(id)) else {
        return;
    };
    match line.event {
        StreamEvent::ContentBlockStart {
            index,
            content_block,
        } => {
            // Words that are left are of a request the CLI makes again: they
            // are no part of the answer, and whoever shows them must know.
            if turn.unfinished.take().is_some() {
                let restart = AgentTurnDeltaPayload {
                    worker_id: shared.worker_id,
                    turn_id: turn.id.clone(),
                    block_index: index,
                    kind: content_block.kind.clone(),
                    text: String::new(),
                    restart: Some(true),
                };
                shared.sink.emit_with(
                    SwarmEvent::AgentTurnDelta(restart),
                    turn.origin.provenance(),
                );
            }
            turn.block_kinds.insert(index, content_block.kind);
            turn.open_block = Some(index);
        }
        StreamEvent::ContentBlockStop { index } => {
            if turn.open_block == Some(index) {
                turn.open_block = None;
            }
        }
        StreamEvent::ContentBlockDelta { index, delta } => {
            let Some(text) = delta.into_text() else {
                return;
            };
            let kind = turn
                .block_kinds
                .get(&index)
                .cloned()
                .unwrap_or_else(|| "text".to_owned());
            // The start of every block takes the words of the one before.
            if turn.unfinished.is_none() {
                turn.unfinished = Unfinished::new(index, &kind);
            }
            if let Some(open) = &mut turn.unfinished {
                open.push(
                    &text,
                    UNFINISHED_MAX_BYTES.saturating_sub(open.text().len()),
                );
            }
            let delta = AgentTurnDeltaPayload {
                worker_id: shared.worker_id,
                turn_id: turn.id.clone(),
                block_index: index,
                kind,
                text,
                restart: None,
            };
            shared
                .sink
                .emit_with(SwarmEvent::AgentTurnDelta(delta), turn.origin.provenance());
        }
        StreamEvent::Other => {}
    }
}

/// Whether `message` holds the block that `open` streamed. The model's next
/// message of that kind does. One the CLI wrote itself does only if it repeats
/// the words: it can also tell of the error that cut them off.
fn completes(message: &MessageLine, open: &Unfinished) -> bool {
    message.blocks().iter().any(|block| {
        let text = |key: &str| block.get(key).and_then(Value::as_str);
        text("type") == Some(open.kind())
            && (!message.is_synthetic()
                || text(open.kind()).is_some_and(|whole| whole.starts_with(open.text())))
    })
}

fn handle_assistant(shared: &Arc<Shared>, message: &MessageLine) {
    let mut inner = shared.state.lock();
    let Some(turn) = inner.turn.as_mut() else {
        return;
    };
    for block in message.blocks() {
        if let Block::ToolUse { id, input, .. } = Block::of(block) {
            turn.tool_inputs.insert(id, input);
        }
    }
    if message.parent_tool_use_id.is_some() {
        return;
    }
    let Some(turn) = inner.turn_of(shared, |id| message.answers(id)) else {
        return;
    };
    if turn
        .unfinished
        .take_if(|open| completes(message, open))
        .is_none()
        && message.is_synthetic()
    {
        turn.write_unfinished(shared);
    }
    let block_index = turn.open_block.unwrap_or(0);
    for item in message.blocks() {
        let kind = item
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_owned();
        let block = AgentBlockPayload {
            worker_id: shared.worker_id,
            turn_id: turn.id.clone(),
            block_index,
            kind,
            content: item.clone(),
            partial: None,
        };
        shared
            .sink
            .emit_with(SwarmEvent::AgentBlock(block), turn.origin.provenance());
        if let Block::ToolUse { id, name, input } = Block::of(item) {
            let call = AgentToolCallPayload {
                worker_id: shared.worker_id,
                turn_id: turn.id.clone(),
                tool_use_id: id,
                name,
                input,
            };
            shared
                .sink
                .emit_with(SwarmEvent::AgentToolCall(call), turn.origin.provenance());
        }
    }
}

fn handle_user(shared: &Arc<Shared>, message: &MessageLine) {
    if message.parent_tool_use_id.is_some() {
        return;
    }
    let mut inner = shared.state.lock();
    let Some(turn) = inner.turn_of(shared, |_| None) else {
        return;
    };
    for block in message.blocks() {
        let Block::ToolResult {
            tool_use_id,
            is_error,
            content,
        } = Block::of(block)
        else {
            continue;
        };
        let is_error = is_error.unwrap_or(false);
        if is_error && let Some(text) = wire::tool_result_text(&content) {
            turn.tool_errors.insert(tool_use_id.clone(), text);
        }
        let result = AgentToolResultPayload {
            worker_id: shared.worker_id,
            turn_id: turn.id.clone(),
            tool_use_id,
            is_error,
            content,
        };
        shared.sink.emit_with(
            SwarmEvent::AgentToolResult(result),
            turn.origin.provenance(),
        );
    }
}

/// Reports a denial the CLI decided on its own in `turn`.
fn report_denial(
    shared: &Shared,
    turn: &TurnState,
    tool_use_id: String,
    tool: String,
    input: Value,
    message: Option<String>,
    decision_reason_type: Option<&str>,
) {
    let report = AgentPermissionRequestPayload {
        worker_id: shared.worker_id,
        turn_id: turn.id.clone(),
        request_id: tool_use_id.clone(),
        tool_use_id: Some(tool_use_id),
        tool,
        input,
        suggested_decision: Some(PermissionDecision::Deny),
        denial_subclass: message
            .as_deref()
            .and_then(|message| classify_denial(decision_reason_type, message)),
        message,
        expires_at_ms: None,
    };
    shared.sink.emit_with(
        SwarmEvent::AgentPermissionRequest(report),
        turn.origin.provenance(),
    );
}

fn handle_permission_denied(shared: &Arc<Shared>, denied: PermissionDeniedLine) {
    let mut inner = shared.state.lock();
    let Some(turn) = inner.turn_of(shared, |_| None) else {
        tracing::debug!(worker_id = %shared.worker_id, tool = %denied.tool_name, "claude code: permission_denied outside a Swarm turn");
        return;
    };
    if denied.tool_use_id.is_empty() || !turn.surfaced.insert(denied.tool_use_id.clone()) {
        return;
    }
    let input = turn
        .tool_inputs
        .get(&denied.tool_use_id)
        .cloned()
        .unwrap_or(Value::Null);
    report_denial(
        shared,
        turn,
        denied.tool_use_id,
        denied.tool_name,
        input,
        denied.message,
        denied.decision_reason_type.as_deref(),
    );
}

/// A `"local"` fallback answered one subagent or side question and leaves
/// the session's model alone, so only the other scope is reported.
fn handle_model_fallback(shared: &Arc<Shared>, fallback: ModelRefusalFallbackLine) {
    if fallback.scope.as_deref() == Some("local") {
        return;
    }
    let mut inner = shared.state.lock();
    if inner.over {
        return;
    }
    inner.model_now = Some(fallback.fallback_model.clone());
    let (turn_id, origin) = inner
        .turn_of(shared, |_| None)
        .map(|turn| (turn.id.clone(), turn.origin))
        .unzip();
    shared.sink.emit_with(
        SwarmEvent::AgentModelChanged(AgentModelChangedPayload {
            worker_id: shared.worker_id,
            turn_id,
            from: fallback.original_model,
            to: fallback.fallback_model,
            scope: ModelChangeScope::Session,
            reason: fallback
                .api_refusal_category
                .unwrap_or_else(|| "refusal".to_owned()),
        }),
        origin.map(TurnOrigin::provenance).unwrap_or_default(),
    );
}

fn handle_control_request(shared: &Arc<Shared>, request: ControlRequestLine) {
    match request.request {
        ControlRequest::CanUseTool(ask) => handle_can_use_tool(shared, request.request_id, ask),
        ControlRequest::Other => {
            shared.stdin.send(wire::control_error(
                &request.request_id,
                UNSUPPORTED_REQUEST,
            ));
        }
    }
}

/// Surfaces a `can_use_tool` ask as a pending `agent_permission_request`
/// for [`AgentSession::respond_permission`] to answer. Three kinds are
/// denied at once instead: an ask raised outside a running Swarm turn, one
/// that comes while the session closes, which nobody can answer any more,
/// and a `requires_user_interaction` ask (the tool's approval card is
/// where the user answers it, so a one-tap Allow would pass its input
/// through unanswered); the last is still reported, as a denial.
fn handle_can_use_tool(shared: &Arc<Shared>, request_id: PermissionId, ask: CanUseTool) {
    let asked_at_ms = clock::unix_millis();
    let expires_at_ms = i64::try_from(PERMISSION_DECISION_TIMEOUT.as_millis())
        .ok()
        .map(|allowed| asked_at_ms.saturating_add(allowed));
    // Before the lock: a large input takes a while to serialize and copy.
    let (listed_input, input_cut) = bounded_input(&ask.input);
    let message = ask.message();
    let (listed_message, message_cut) = bounded_message(message.as_deref());
    let input = Arc::new(ask.input.clone());

    let mut guard = shared.state.lock();
    let inner = &mut *guard;
    let refusal = if inner.closing {
        SESSION_CLOSED
    } else {
        NO_SWARM_TURN
    };
    let open = !inner.closing;
    let Some(turn) = inner.turn_of(shared, |_| None).filter(|_| open) else {
        drop(guard);
        tracing::info!(worker_id = %shared.worker_id, tool = %ask.tool_name, refusal, "claude code: denying a permission ask nobody can answer");
        shared.stdin.send(wire::permission_deny(
            &request_id,
            &ask.tool_use_id,
            refusal,
            false,
        ));
        return;
    };
    turn.surfaced.insert(ask.tool_use_id.clone());
    let (turn_id, origin) = (turn.id.clone(), turn.origin);
    // The CLI uses the id for this ask now, so it waits on no older one.
    inner.end_asks(&shared.sink, End::Withdrawn, |id, _| id == request_id);
    if let Some(agent_id) = &ask.agent_id {
        tracing::debug!(worker_id = %shared.worker_id, %agent_id, tool = %ask.tool_name, "claude code: subagent permission ask");
    }
    if ask.requires_user_interaction {
        tracing::info!(worker_id = %shared.worker_id, tool = %ask.tool_name, "claude code: denying an ask that needs the CLI's own dialog");
        shared.stdin.send(wire::permission_deny(
            &request_id,
            &ask.tool_use_id,
            UNSUPPORTED_REQUEST,
            false,
        ));
        // A report, keyed like every report by its tool-use id: nothing
        // is left for `respond_permission` to answer.
        let report = AgentPermissionRequestPayload {
            worker_id: shared.worker_id,
            turn_id,
            request_id: ask.tool_use_id.clone(),
            tool_use_id: Some(ask.tool_use_id),
            tool: ask.tool_name,
            input: ask.input,
            suggested_decision: Some(PermissionDecision::Deny),
            denial_subclass: None,
            message: Some(UNSUPPORTED_REQUEST.to_owned()),
            expires_at_ms: None,
        };
        shared.sink.emit_with(
            SwarmEvent::AgentPermissionRequest(report),
            origin.provenance(),
        );
        return;
    }
    let listed = OpenPermission {
        request_id: request_id.clone(),
        seq: None,
        turn_id: turn_id.clone(),
        tool_use_id: Some(ask.tool_use_id.clone()),
        tool: ask.tool_name.clone(),
        input: listed_input,
        input_truncated: input_cut || message_cut,
        message: listed_message,
        asked_at_ms,
        expires_at_ms,
    };
    let mut open = OpenAsk::new(shared.worker_id, origin, listed);
    // Still under the lock: nothing can end the question before its event,
    // and no list is read between the two.
    let written = shared.sink.emit_awaiting_seq(
        SwarmEvent::AgentPermissionRequest(AgentPermissionRequestPayload {
            worker_id: shared.worker_id,
            turn_id,
            request_id: request_id.clone(),
            tool_use_id: Some(ask.tool_use_id.clone()),
            message,
            tool: ask.tool_name,
            input: ask.input,
            // Pending: the human decides.
            suggested_decision: None,
            denial_subclass: None,
            expires_at_ms,
        }),
        origin.provenance(),
    );
    open.written_as(written);
    let id = open.id();
    let pending = PendingAsk {
        tool_use_id: ask.tool_use_id,
        input,
        open,
    };
    inner.asks.insert(request_id.clone(), pending);
    drop(guard);
    expire_ask(shared, request_id, id);
}

/// Denies the ask `request_id` if it is still open and unanswered after
/// [`PERMISSION_DECISION_TIMEOUT`]. `id` is its [`OpenAsk::id`]: a later ask
/// under the same request id has a deadline of its own.
fn expire_ask(shared: &Arc<Shared>, request_id: PermissionId, id: Uuid) {
    let session = Arc::downgrade(shared);
    tokio::spawn(async move {
        tokio::time::sleep(PERMISSION_DECISION_TIMEOUT).await;
        let Some(shared) = session.upgrade() else {
            return;
        };
        let expired = {
            let mut inner = shared.state.lock();
            if inner.closing {
                // The teardown ends it: the CLI gets no denial any more.
                return;
            }
            inner.end_asks(&shared.sink, End::Timeout, |_, ask| ask.open.id() == id)
        };
        for (_, ask) in expired {
            tracing::info!(worker_id = %shared.worker_id, %request_id, "claude code: permission ask timed out; denying");
            shared.stdin.send(wire::permission_deny(
                &request_id,
                &ask.tool_use_id,
                PERMISSION_TIMED_OUT,
                false,
            ));
        }
    });
}

/// Ends the turn a `result` belongs to: the words of a block that never
/// completed, its open asks, the denials nobody has reported yet, and its
/// settle, all with the state locked. The slot is free only after the settle,
/// so the next turn's start stands behind it.
fn handle_result(shared: &Arc<Shared>, result: ResultLine) {
    let mut guard = shared.state.lock();
    let inner = &mut *guard;
    // Every result moves the running total, including results of
    // turns Swarm did not start: the next turn's cost must not
    // include theirs.
    let cost_usd = advance_cost(&mut inner.cost_baseline, result.total_cost_usd);
    let owned = inner
        .turn
        .as_mut()
        .is_some_and(|turn| turn.takes(result.answers(&turn.id)));
    let Some(mut turn) = inner.turn.take_if(|_| owned) else {
        tracing::debug!(worker_id = %shared.worker_id, subtype = %result.subtype, "claude code: result of a turn Swarm did not start");
        return;
    };
    turn.begin(shared);
    turn.write_unfinished(shared);
    // Told once, so the question's row and the settle cannot disagree: a turn
    // that ended well was not stopped, though somebody was about to.
    let error = settlement_error(&result, turn.cancelling);
    let stopped = error.is_some() && (turn.cancelling || result.aborted());
    let ended = if stopped {
        ResolvedBy::TurnCancelled
    } else {
        ResolvedBy::TurnEnded
    };
    inner.end_asks(&shared.sink, End::Settled(ended), |_, ask| {
        ask.open.turn_id() == turn.id
    });

    // Denials the CLI decided without a `permission_denied` frame (a
    // path-scoped deny rule, for one) are only in the authoritative list.
    for denial in &result.permission_denials {
        if turn.surfaced.contains(&denial.tool_use_id) {
            continue;
        }
        let message = turn.tool_errors.get(&denial.tool_use_id).cloned();
        report_denial(
            shared,
            &turn,
            denial.tool_use_id.clone(),
            denial.tool_name.clone(),
            denial.tool_input.clone(),
            message,
            None,
        );
    }

    let settled = AgentTurnSettledPayload {
        worker_id: shared.worker_id,
        turn_id: turn.id,
        status: if error.is_some() {
            AgentTurnStatus::Error
        } else {
            AgentTurnStatus::Ok
        },
        error,
        cost_usd,
        usage: result.usage,
        // Saturating float-to-int cast: an absent or odd duration
        // reads as 0 rather than failing the receipt.
        duration_ms: result.duration_ms as u64,
        num_turns: result.num_turns.and_then(|n| u32::try_from(n).ok()),
        cancelled: stopped.then_some(true),
        request_id: turn.origin.request_id,
    };
    shared.sink.emit_with(
        SwarmEvent::AgentTurnSettled(settled),
        turn.origin.provenance(),
    );
    shared.publish_in_flight(None);
}

/// Maps framed NDJSON lines through [`handle_line`] until stdout reaches
/// end of stream (the child and every process that inherited it have
/// exited or closed it) or [`watch_framer_errors`] raises `drain_signal`,
/// then runs [`teardown`].
///
/// On a framer error the loop first drains every line already buffered
/// in `lines` (non-blocking `try_recv`): valid lines can sit unconsumed
/// behind the failure, and `agent_session_exited` must not persist
/// before the activity that happened while the session was alive. The
/// error channel is watched by its own task rather than raced in this
/// `select!`: the framer keeps framing after an error and drops `lines`
/// only when stdout ends (EOF or a read error), so a `select!` that
/// polls `lines` first could leave the error unread while lines are
/// ready or after `lines` has closed, whereas [`watch_framer_errors`]
/// records `teardown_cause` as soon as the error arrives. The signal is
/// a `Notify`, whose `notify_one` stores a permit, so an early failure
/// is never lost.
pub(super) async fn run_reader(
    shared: Arc<Shared>,
    mut lines: mpsc::Receiver<String>,
    drain_signal: Arc<Notify>,
) {
    let mut draining = false;
    loop {
        if draining {
            match lines.try_recv() {
                Ok(line) => {
                    handle_line(&shared, &line);
                    continue;
                }
                // Drained, or the forwarder is gone.
                Err(_) => break,
            }
        }
        tokio::select! {
            line = lines.recv() => match line {
                Some(line) => handle_line(&shared, &line),
                None => break,
            },
            () = drain_signal.notified() => draining = true,
        }
    }
    shared.output_ended.cancel();
    teardown(&shared, if draining { Stop::Kill } else { Stop::Graceful }).await;
}

/// Watches for an NDJSON framer error ([`AppError::LineTooLong`]) and
/// signals [`run_reader`] to drain and tear down — a line the framer had
/// to discard is a session-level failure (`PipedHandle::framer_errors`'s
/// contract). Never calls [`teardown`] itself; see [`run_reader`].
pub(super) async fn watch_framer_errors(
    shared: Arc<Shared>,
    mut framer_errors: mpsc::UnboundedReceiver<AppError>,
    drain_signal: Arc<Notify>,
) {
    if let Some(error) = framer_errors.recv().await {
        tracing::error!(worker_id = %shared.worker_id, %error, "claude code: ndjson framer error; draining and tearing the session down");
        shared.teardown_cause.get_or_init(|| error.to_string());
        drain_signal.notify_one();
    }
}
