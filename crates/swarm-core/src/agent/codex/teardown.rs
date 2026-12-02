//! Session teardown: runs exactly once.

use std::fmt::Display;
use std::mem::DropGuard;
use std::sync::Arc;
use std::time::Duration;

use uuid::Uuid;

use super::process::reap;
use super::state::{Shared, TurnSlot};

use crate::agent::adapter::{AgentTurnStatus, ExitSummary};
use crate::agent::{
    PROCESS_EXITED_WITHOUT_RECEIPT, catch_step_panic, drained_stderr_snippet, signal_name,
};
use crate::events::{AgentSessionExitedPayload, AgentTurnSettledPayload, Provenance, SwarmEvent};
use crate::worker::proc::{ExitSequence, stop_tree};

/// The worker whose teardown stop panics before it stops anything: a
/// test-only seam for a teardown step that fails.
#[cfg(test)]
pub(super) static PANIC_STOP_FOR: parking_lot::Mutex<Option<Uuid>> = parking_lot::Mutex::new(None);

/// Each teardown's worker and whether its reap killed the child's tree
/// (only after a stop that panicked): a test-only record that pins the
/// choice.
#[cfg(test)]
pub(super) static REAPED_WITH_TREE_KILL: parking_lot::Mutex<Vec<(Uuid, bool)>> =
    parking_lot::Mutex::new(Vec::new());

/// Arms teardown for a guard dropped without being dismissed (a
/// panicking reader): spawns a teardown with [`teardown`]'s grace on the
/// current runtime, if any.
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
/// it spawns [`run_teardown`], giving the child `grace` to exit, on the
/// current runtime, if any.
fn teardown_on_drop_within(
    shared: &Arc<Shared>,
    grace: Duration,
) -> DropGuard<Arc<Shared>, impl FnOnce(Arc<Shared>)> {
    DropGuard::new(Arc::clone(shared), move |shared| {
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(run_teardown(shared, grace));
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

/// [`teardown`] with `grace` for the child to exit, run in its own task.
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

/// Runs [`teardown_once`] through [`Shared::exit`], once: the first
/// caller's run fills the cell, a caller that arrives during that run
/// waits for it, and every later caller returns the stored value, so only
/// the first teardown's `grace` applies.
///
/// Both entry points spawn this in its own task, so a run is cancelled
/// only when the runtime shuts down. A run that panics or is cancelled
/// leaves the cell empty, and the next caller (one already waiting, or
/// the next to call) runs [`teardown_once`] again. The failed run took
/// the child, the running turn, the writer and the home lease in its
/// first critical section, so the retry stops nothing and settles no
/// turn, but for an announced session it emits `agent_session_exited`, a
/// second time if the failed run had already emitted it.
async fn run_teardown(shared: Arc<Shared>, grace: Duration) -> ExitSummary {
    shared
        .exit
        .get_or_init(|| teardown_once(&shared, grace))
        .await
        .clone()
}

/// The body of [`teardown`].
///
/// Under the state lock it marks the session closing (from then on no
/// event, request or answer is produced), claims a running turn, drops
/// every pending request's reply channel (their callers resolve as
/// closed) and forgets pending approvals. It then closes stdin, gives the
/// child `grace` to exit, kills its process tree if it still runs, reaps
/// it and only then releases the child's
/// [`crate::agent::child_leases::ChildLease`], all in one blocking task
/// ([`stop_tree`], then [`reap`]), and — only for a session whose start
/// was announced — synthesizes the running turn's settlement (Condition B)
/// and emits `agent_session_exited`. A stop that panics is logged
/// ([`step_output`]) and the child's tree is still killed and the child
/// reaped; a reap whose task panics is logged and the teardown goes on
/// with no exit status.
async fn teardown_once(shared: &Arc<Shared>, grace: Duration) -> ExitSummary {
    let (running, child, home_lease, writer, announced) = {
        let mut inner = shared.state.lock();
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
            // The app-server ends its session at stdin EOF. Through npm's
            // `codex.cmd` the child is `cmd.exe`, so only the tree kill
            // reaches the `node` and `codex` beneath it. Closing the writer's
            // queue ends its thread, which drops stdin.
            //
            // Stop and reap share one blocking task, which the blocking
            // pool's shutdown waits for once it runs, and the lease goes
            // last. A stop that panics is caught, and `reap` then kills the
            // process tree itself; otherwise the stop already killed what
            // still ran and `reap` only collects the status (killing the
            // child alone if it has not exited yet).
            #[cfg(test)]
            let worker_id = shared.worker_id;
            let joined = tokio::task::spawn_blocking(move || {
                let stopped = catch_step_panic(|| {
                    #[cfg(test)]
                    if *PANIC_STOP_FOR.lock() == Some(worker_id) {
                        panic!("test: stop panicked");
                    }
                    stop_tree(
                        &mut child,
                        || drop(writer),
                        ExitSequence::CloseStdinThenWait,
                        grace,
                    );
                });
                let tree_kill = stopped.is_err();
                #[cfg(test)]
                REAPED_WITH_TREE_KILL.lock().push((worker_id, tree_kill));
                let status = reap(child, tree_kill);
                // Reaped: the child holds nothing in its home any more.
                drop(home_lease);
                (stopped, status)
            })
            .await;
            step_output(shared.worker_id, "reap the child", joined).and_then(|(stopped, status)| {
                step_output(shared.worker_id, "stop the process tree", stopped);
                status
            })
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
            let detail = match shared.teardown_cause.get() {
                Some(cause) => cause.clone(),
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

    shared.settled.send_modify(|settled| {
        settled.recent.extend(running);
        settled.closed = true;
    });
    exit
}

/// The output of teardown `step`, or `None` after logging why it has none
/// (its task's [`tokio::task::JoinError`], or a panic
/// [`catch_step_panic`] caught); the teardown goes on. At runtime shutdown
/// the task awaiting the step is dropped too, so nothing is logged.
fn step_output<T, E: Display>(
    worker_id: Uuid,
    step: &'static str,
    done: Result<T, E>,
) -> Option<T> {
    done.inspect_err(|error| {
        tracing::error!(%worker_id, step, %error, "codex adapter: a teardown step failed");
    })
    .ok()
}

#[cfg(test)]
mod tests {
    use tracing::Level;
    use tracing_subscriber::fmt::format::FmtSpan;
    use uuid::Uuid;

    use super::step_output;
    use crate::test_support::capture_logs;

    #[tokio::test]
    async fn test_a_panicked_teardown_step_is_logged_with_its_name_and_yields_nothing() {
        let capture = capture_logs(Level::ERROR, FmtSpan::NONE);
        let worker_id = Uuid::new_v4();
        let joined = tokio::task::spawn_blocking(|| -> u8 { panic!("the stop blew up") }).await;

        assert_eq!(
            step_output(worker_id, "stop the process tree", joined),
            None
        );

        let text = capture.text();
        assert!(text.contains("ERROR"), "logged below ERROR: {text}");
        assert!(text.contains("a teardown step failed"), "{text}");
        assert!(
            text.contains("stop the process tree"),
            "step not named: {text}"
        );
        assert!(
            text.contains("the stop blew up"),
            "panic message missing: {text}"
        );
        assert!(
            text.contains(&worker_id.to_string()),
            "worker id missing: {text}"
        );
    }

    #[tokio::test]
    async fn test_a_finished_teardown_step_passes_its_output_through_unlogged() {
        let capture = capture_logs(Level::ERROR, FmtSpan::NONE);
        let joined = tokio::task::spawn_blocking(|| 7_u8).await;

        assert_eq!(
            step_output(Uuid::new_v4(), "reap the child", joined),
            Some(7)
        );
        assert_eq!(capture.text(), "");
    }
}
