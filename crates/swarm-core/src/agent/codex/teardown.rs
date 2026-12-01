//! Session teardown: runs exactly once.

use std::mem::DropGuard;
use std::sync::Arc;
use std::time::Duration;

use super::process::reap;
use super::state::{Shared, TurnSlot};

use crate::agent::adapter::{AgentTurnStatus, ExitSummary};
use crate::agent::{PROCESS_EXITED_WITHOUT_RECEIPT, drained_stderr_snippet, signal_name};
use crate::events::{AgentSessionExitedPayload, AgentTurnSettledPayload, Provenance, SwarmEvent};
use crate::worker::proc::{ExitSequence, stop_tree};

/// Arms teardown for a guard dropped without being dismissed (a
/// panicking reader): spawns [`teardown`] on the current runtime, if any.
pub(super) fn teardown_on_drop(
    shared: &Arc<Shared>,
) -> DropGuard<Arc<Shared>, impl FnOnce(Arc<Shared>)> {
    teardown_on_drop_within(shared, shared.timeouts.graceful_exit)
}

/// Arms an immediate teardown for a spawn future dropped mid-handshake
/// (a kill abandoned the attach): the child gets no grace to exit, its
/// process tree is killed at once and then reaped, quietly, since the
/// session was never announced.
pub(super) fn abandon_on_drop(
    shared: &Arc<Shared>,
) -> DropGuard<Arc<Shared>, impl FnOnce(Arc<Shared>)> {
    teardown_on_drop_within(shared, Duration::ZERO)
}

/// The guard behind [`teardown_on_drop`] and [`abandon_on_drop`]: on drop
/// it spawns a teardown that gives the child `grace` to exit, on the
/// current runtime, if any.
fn teardown_on_drop_within(
    shared: &Arc<Shared>,
    grace: Duration,
) -> DropGuard<Arc<Shared>, impl FnOnce(Arc<Shared>)> {
    DropGuard::new(Arc::clone(shared), move |shared| {
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                teardown_within(&shared, grace).await;
            });
        }
    })
}

/// Tears the session down exactly once; every later call returns the
/// first call's [`ExitSummary`]. The child gets
/// [`super::Timeouts::graceful_exit`] to exit after its stdin closes. The
/// work runs in its own task, so a caller that stops waiting (a dropped
/// `shutdown` future) cannot leave it half done.
pub(super) async fn teardown(shared: &Arc<Shared>) -> ExitSummary {
    teardown_within(shared, shared.timeouts.graceful_exit).await
}

/// [`teardown`] with `grace` for the child to exit; only the first
/// teardown's grace applies.
async fn teardown_within(shared: &Arc<Shared>, grace: Duration) -> ExitSummary {
    match tokio::spawn(run_teardown(Arc::clone(shared), grace)).await {
        Ok(exit) => exit,
        Err(error) => {
            tracing::error!(
                worker_id = %shared.worker_id,
                %error,
                "codex adapter: the teardown task failed"
            );
            ExitSummary {
                exit_code: None,
                signal: None,
            }
        }
    }
}

/// The body of [`teardown`].
///
/// Under the state lock it marks the session closing (from then on no
/// event, request or answer is produced), claims a running turn, drops
/// every pending request's reply channel (their callers resolve as
/// closed) and forgets pending approvals. It then closes stdin, gives the
/// child `grace` to exit, kills its process tree if it still runs, and
/// reaps it, all on the blocking pool ([`stop_tree`]), releases the
/// child's [`crate::agent::child_leases::ChildLease`], and — only for a session whose start
/// was announced — synthesizes the running turn's settlement (Condition
/// B) and emits `agent_session_exited`.
async fn run_teardown(shared: Arc<Shared>, grace: Duration) -> ExitSummary {
    let _gate = shared.teardown_gate.lock().await;

    let (running, child, home_lease, writer, announced) = {
        let mut inner = shared.state.lock();
        if let Some(exit) = &inner.exit {
            return exit.clone();
        }
        inner.closing = true;
        let running = match std::mem::replace(&mut inner.turn, TurnSlot::Idle) {
            TurnSlot::Running(turn_id) => Some(turn_id),
            TurnSlot::Idle | TurnSlot::Starting => None,
        };
        inner.pending.clear();
        inner.approvals.clear();
        (
            running,
            inner.child.take(),
            inner.home_lease.take(),
            inner.writer.take(),
            inner.announced,
        )
    };

    let status = match child {
        Some(mut child) => {
            tokio::task::spawn_blocking(move || {
                // The app-server ends its session at stdin EOF. Through
                // npm's `codex.cmd` the child is `cmd.exe`, so only the tree
                // kill reaches the `node` and `codex` beneath it. Closing the
                // writer's queue ends its thread, which drops stdin; `reap`
                // then only collects the status (or kills the child itself
                // if the tree kill could not run).
                stop_tree(
                    &mut child,
                    || drop(writer),
                    ExitSequence::CloseStdinThenWait,
                    grace,
                );
                let status = reap(child);
                // Reaped: the child holds nothing in its home any more.
                drop(home_lease);
                status
            })
            .await
            .ok()
            .flatten()
        }
        None => {
            drop(writer);
            drop(home_lease);
            None
        }
    };
    let exit = ExitSummary {
        exit_code: status.and_then(|status| status.code()),
        signal: status.as_ref().and_then(signal_name),
    };

    if announced {
        if let Some(turn_id) = &running {
            // Take the cause in its own statement: matching on the lock
            // expression would keep its !Send guard alive across the await.
            let cause = shared.teardown_cause.lock().take();
            let detail = match cause {
                Some(cause) => cause,
                None => drained_stderr_snippet(&shared.stderr_tail).await,
            };
            shared.emit(SwarmEvent::AgentTurnSettled(AgentTurnSettledPayload {
                worker_id: shared.worker_id,
                turn_id: turn_id.clone(),
                status: AgentTurnStatus::Error,
                error: Some(format!("{PROCESS_EXITED_WITHOUT_RECEIPT} ({detail})")),
                cost_usd: None,
                usage: None,
                duration_ms: 0,
                num_turns: None,
            }));
        }
        let persisted = shared.sink.emit_awaiting_seq(
            SwarmEvent::AgentSessionExited(AgentSessionExitedPayload {
                worker_id: shared.worker_id,
                exit_code: exit.exit_code,
                signal: exit.signal.clone(),
            }),
            Provenance::default(),
        );
        // A dropped acknowledgement means the event writer is gone or the event
        // could not be saved (it fails closed); either way there is nothing to
        // wait for.
        let _ = persisted.await;
    }

    shared.state.lock().exit = Some(exit.clone());
    shared.settled.send_modify(|settled| {
        settled.recent.extend(running);
        settled.closed = true;
    });
    exit
}
