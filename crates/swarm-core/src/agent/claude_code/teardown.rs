//! Session teardown: runs exactly once, in its own task.

use std::mem;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use super::SHUTDOWN_GRACE;
use super::process::{kill_tree_and_reap, reap_after_stop};
use super::state::{Inner, Shared, Stop};
use crate::agent::adapter::{AgentTurnStatus, ExitSummary};
use crate::agent::snapshot::End;
use crate::agent::{
    APP_CLOSED_BEFORE_THE_TURN_ENDED, PROCESS_EXITED_WITHOUT_RECEIPT, catch_step_panic,
    drained_stderr_snippet, signal_name,
};
use crate::events::{AgentSessionExitedPayload, AgentTurnSettledPayload, Provenance, SwarmEvent};
use crate::worker::proc::{ExitSequence, stop_tree, stop_tree_and_leftovers};

/// The workers whose teardown stop panics before it stops anything: a
/// test-only seam for a teardown step that fails. Tests run in parallel, so each
/// adds its own.
#[cfg(test)]
pub(super) static PANIC_STOP_FOR: parking_lot::Mutex<Vec<uuid::Uuid>> =
    parking_lot::Mutex::new(Vec::new());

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

/// How long teardown waits for the reader to handle the CLI's last lines once
/// the CLI is dead. They are in the pipe by then, so this is reached only when
/// another process holds the pipe open: a program that an idle CLI, which exited
/// by itself, left running and a shutdown leaves on purpose ([`Stop::Graceful`]),
/// or one that escaped the tree kill.
const OUTPUT_DRAIN_LIMIT: Duration = Duration::from_secs(1);

/// Claims the child, stops it and its process tree and reaps the child in
/// one blocking task ([`stop_tree`]: an idle CLI gets its stdin EOF and a
/// grace to exit, a busy one is killed before its stdin closes; for a kill of
/// the worker [`stop_tree_and_leftovers`]; then
/// [`reap_after_stop`]), and waits until the reader has handled what the CLI
/// wrote up to its death ([`OUTPUT_DRAIN_LIMIT`]). Until then the turn stays
/// in flight: a CLI works on while it is being killed, so a tool call it still
/// made is in the log, and a `result` it still wrote settles the turn as the
/// CLI said. [`end_what_is_left`] then ends the rest, and this emits
/// `agent_session_exited` and publishes the exit summary. A stop that panics
/// is logged and the child's tree is still killed and the child reaped
/// ([`kill_tree_and_reap`]); a reap whose task panics is logged and the
/// teardown goes on with no exit status.
async fn run_teardown(shared: Arc<Shared>, stop: Stop) {
    let (busy, child) = {
        let mut inner = shared.state.lock();
        inner.closing = true;
        inner.control_waiters.clear();
        (inner.turn.is_some(), inner.child.take())
    };
    // An idle CLI ends its session at stdin EOF; a busy one is killed at
    // once (a zero grace kills before stdin closes, so the CLI cannot exit
    // on its EOF first). Either way the tree goes too: a Bash tool call's
    // processes run under the CLI.
    let grace = if stop != Stop::Kill && !busy {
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
                    if PANIC_STOP_FOR.lock().contains(&worker_id) {
                        panic!("test: stop panicked");
                    }
                    let close_stdin = || closing.stdin.close();
                    if stop == Stop::WithLeftovers {
                        stop_tree_and_leftovers(&mut leased.child, close_stdin, grace);
                    } else {
                        let sequence = ExitSequence::CloseStdinThenWait;
                        stop_tree(&mut leased.child, close_stdin, sequence, grace);
                    }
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

    if tokio::time::timeout(OUTPUT_DRAIN_LIMIT, shared.output_ended.cancelled())
        .await
        .is_err()
    {
        // An idle CLI exits 0 at stdin EOF; one that was killed does not.
        if stop == Stop::Graceful && !busy && summary.exit_code == Some(0) {
            tracing::debug!(worker_id = %shared.worker_id, "claude code: a program that the CLI left running holds its stdout open; what it still writes is not read");
        } else {
            tracing::warn!(worker_id = %shared.worker_id, "claude code: something holds the dead CLI's stdout open; what it still writes is not read");
        }
    }
    end_what_is_left(&shared).await;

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

/// [`end_open`] for a CLI that is dead: a turn it left has the cause SWARM
/// knows, or the stderr it left, as its reason.
async fn end_what_is_left(shared: &Shared) {
    // Read before the lock, for the turn that needs it.
    let detail = match shared.teardown_cause.get() {
        Some(cause) => cause.clone(),
        None if shared.state.lock().turn.is_some() => {
            drained_stderr_snippet(&shared.stderr_tail).await
        }
        None => String::new(),
    };
    end_open(
        shared,
        &mut shared.state.lock(),
        format!("{PROCESS_EXITED_WITHOUT_RECEIPT} ({detail})"),
    );
}

/// Ends for the log what is open while the CLI may still run, because the log
/// closes before a teardown is done with it: the turn says that the app closed.
/// The teardown goes on, and finds nothing left to end.
pub(super) fn end_in_log(shared: &Shared) {
    let mut inner = shared.state.lock();
    shared.close_for_a_person(&mut inner);
    end_open(
        shared,
        &mut inner,
        APP_CLOSED_BEFORE_THE_TURN_ENDED.to_owned(),
    );
}

/// Ends what is open, in the critical section that `inner` is: writes the start
/// of a turn whose message was written and that has none yet and the words of a
/// block that never completed, ends the asks ([`End::Closed`]) and synthesizes
/// Condition B's settlement, with `error` as its reason, for a turn that never
/// got its receipt. Nothing the reader still handles is logged after it.
fn end_open(shared: &Shared, inner: &mut Inner, error: String) {
    inner.over = true;
    let in_flight = inner.turn.take();

    // Nothing is written after this: a message or an answer that is not
    // written by now counts as never sent.
    let in_flight = in_flight.map(|mut turn| {
        if !turn.delivery.void_unfinished() {
            // The CLI has the message, though nothing it did said so.
            turn.begin(shared);
        }
        turn.write_unfinished(shared);
        turn
    });

    // The command that gave an answer replies what this row says.
    for ask in mem::take(&mut inner.asks).into_values() {
        if let Some((event, from)) = ask.open.end(End::Closed) {
            shared.sink.emit_with(event, from);
        }
    }

    if let Some(turn) = in_flight {
        let settled = AgentTurnSettledPayload {
            worker_id: shared.worker_id,
            turn_id: turn.id,
            status: AgentTurnStatus::Error,
            error: Some(error),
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
    shared.publish_in_flight(None);
}

/// Logs that teardown `step` failed with `error` (its task's
/// [`tokio::task::JoinError`], or a panic [`catch_step_panic`] caught);
/// the teardown goes on. At runtime shutdown the task awaiting the step
/// is dropped too, so nothing is logged.
fn log_failed_step(shared: &Shared, step: &'static str, error: &dyn std::fmt::Display) {
    tracing::error!(worker_id = %shared.worker_id, step, %error, "claude adapter: a teardown step failed");
}
