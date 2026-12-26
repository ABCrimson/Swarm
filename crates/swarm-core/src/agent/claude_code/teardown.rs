//! Session teardown: runs exactly once, in its own task.

use std::mem;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use super::SHUTDOWN_GRACE;
use super::process::{kill_tree_and_reap, reap_after_stop};
use super::state::{Shared, Stop};
use crate::agent::adapter::{AgentTurnStatus, ExitSummary};
use crate::agent::snapshot::End;
use crate::agent::{
    PROCESS_EXITED_WITHOUT_RECEIPT, catch_step_panic, drained_stderr_snippet, signal_name,
};
use crate::events::{AgentSessionExitedPayload, AgentTurnSettledPayload, Provenance, SwarmEvent};
use crate::worker::proc::{ExitSequence, stop_tree};

/// The worker whose teardown stop panics before it stops anything: a
/// test-only seam for a teardown step that fails.
#[cfg(test)]
pub(super) static PANIC_STOP_FOR: parking_lot::Mutex<Option<uuid::Uuid>> =
    parking_lot::Mutex::new(None);

// ── Teardown ─────────────────────────────────────────────────────────

/// Starts teardown once; later calls are no-ops. It runs in its own task
/// so a caller that stops waiting (a dropped `shutdown` future) cannot
/// leave it half done.
pub(super) fn begin_teardown(shared: &Arc<Shared>, stop: Stop) {
    if shared.teardown_started.swap(true, Ordering::AcqRel) {
        return;
    }
    tokio::spawn(run_teardown(shared.clone(), stop));
}

/// Tears the session down (once, whoever asks first) and returns the
/// exit summary every caller shares.
pub(super) async fn teardown(shared: &Arc<Shared>, stop: Stop) -> ExitSummary {
    begin_teardown(shared, stop);
    let mut status = shared.status.subscribe();
    status
        .wait_for(|status| status.exit.is_some())
        .await
        .ok()
        .and_then(|status| status.exit.clone())
        .unwrap_or(ExitSummary {
            exit_code: None,
            signal: None,
        })
}

/// Claims the in-flight turn, the open asks and the child in one critical
/// section, stops the child and its process tree and reaps the child in
/// one blocking task ([`stop_tree`]: an idle CLI gets its stdin EOF and a
/// grace to exit, a busy one is killed before its stdin closes; then
/// [`reap_after_stop`]), writes the start of a turn whose message was written
/// and that has none yet, ends the asks ([`End::Closed`]), synthesizes
/// Condition B's settlement for a turn that never got its receipt, emits
/// `agent_session_exited`, and publishes the exit summary. A stop that panics
/// is logged and the child's tree is still killed and the child reaped
/// ([`kill_tree_and_reap`]); a reap whose task panics is logged and the
/// teardown goes on with no exit status.
async fn run_teardown(shared: Arc<Shared>, stop: Stop) {
    let (mut in_flight, asks, child) = {
        let mut inner = shared.state.lock();
        inner.closing = true;
        let asks = mem::take(&mut inner.asks);
        inner.control_waiters.clear();
        let turn = inner.turn.take();
        shared.publish_in_flight(None);
        (turn, asks, inner.child.take())
    };
    // An idle CLI ends its session at stdin EOF; a busy one is killed at
    // once (a zero grace kills before stdin closes, so the CLI cannot exit
    // on its EOF first). Either way the tree goes too: a Bash tool call's
    // processes run under the CLI.
    let grace = if stop == Stop::Graceful && in_flight.is_none() {
        SHUTDOWN_GRACE
    } else {
        Duration::ZERO
    };
    let status = match child {
        Some(mut leased) => {
            // Stop and reap share one blocking task, which the blocking
            // pool's shutdown waits for once it runs, and the lease goes
            // last. A stop that panics is caught, and the reap then kills
            // the process tree itself; otherwise the stop already killed
            // what still ran and the reap only collects the status.
            let closing = Arc::clone(&shared);
            #[cfg(test)]
            let worker_id = shared.worker_id;
            let joined = tokio::task::spawn_blocking(move || {
                let stopped = catch_step_panic(|| {
                    #[cfg(test)]
                    if *PANIC_STOP_FOR.lock() == Some(worker_id) {
                        panic!("test: stop panicked");
                    }
                    stop_tree(
                        &mut leased.child,
                        || closing.stdin.close(),
                        ExitSequence::CloseStdinThenWait,
                        grace,
                    );
                });
                // A stop that panicked may not have closed stdin yet.
                // Closing again is a no-op.
                closing.stdin.close();
                let status = if stopped.is_err() {
                    kill_tree_and_reap(leased)
                } else {
                    reap_after_stop(leased)
                };
                (stopped, status)
            })
            .await;
            match joined {
                Ok((stopped, status)) => {
                    if let Err(error) = stopped {
                        log_failed_step(&shared, "stop the process tree", &error);
                    }
                    status
                }
                Err(error) => {
                    log_failed_step(&shared, "reap the child", &error);
                    None
                }
            }
        }
        None => {
            shared.stdin.close();
            None
        }
    };
    let summary = ExitSummary {
        exit_code: status.and_then(|status| status.code()),
        signal: status.as_ref().and_then(signal_name),
    };

    // The child is gone, so no write can still succeed: a message or an
    // answer that is not written by now counts as never sent.
    if let Some(turn) = &mut in_flight
        && !turn.delivery.void_unfinished()
    {
        // The CLI has the message, though nothing it did said so.
        turn.begin(&shared);
    }

    // The command that gave an answer replies what this row says.
    for ask in asks.into_values() {
        if let Some((event, from)) = ask.open.end(End::Closed) {
            shared.sink.emit_with(event, from);
        }
    }

    if let Some(turn) = in_flight {
        let detail = match shared.teardown_cause.get() {
            Some(cause) => cause.clone(),
            None => drained_stderr_snippet(&shared.stderr_tail).await,
        };
        let settled = AgentTurnSettledPayload {
            worker_id: shared.worker_id,
            turn_id: turn.id,
            status: AgentTurnStatus::Error,
            error: Some(format!("{PROCESS_EXITED_WITHOUT_RECEIPT} ({detail})")),
            cost_usd: None,
            usage: None,
            duration_ms: 0,
            num_turns: None,
            cancelled: turn.cancelling.then_some(true),
            request_id: turn.origin.request_id,
        };
        shared.sink.emit_with(
            SwarmEvent::AgentTurnSettled(settled),
            turn.origin.provenance(),
        );
    }

    // Awaiting the ack orders the settlement above (if any) and this row
    // on disk before any caller learns the session is gone.
    shared
        .sink
        .emit_awaiting_seq(
            SwarmEvent::AgentSessionExited(AgentSessionExitedPayload {
                worker_id: shared.worker_id,
                exit_code: summary.exit_code,
                signal: summary.signal.clone(),
            }),
            Provenance::default(),
        )
        .await
        .ok();

    shared
        .status
        .send_modify(|status| status.exit = Some(summary));
}

/// Logs that teardown `step` failed with `error` (its task's
/// [`tokio::task::JoinError`], or a panic [`catch_step_panic`] caught);
/// the teardown goes on. At runtime shutdown the task awaiting the step
/// is dropped too, so nothing is logged.
fn log_failed_step(shared: &Shared, step: &'static str, error: &dyn std::fmt::Display) {
    tracing::error!(worker_id = %shared.worker_id, step, %error, "claude adapter: a teardown step failed");
}
