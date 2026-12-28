//! Session teardown: runs exactly once.

use std::fmt::Display;
use std::mem::{self, DropGuard};
use std::sync::Arc;
use std::time::Duration;

use uuid::Uuid;

use super::process::reap;
use super::state::{Inner, Shared, TurnSlot};

use crate::agent::adapter::{AgentTurnStatus, ExitSummary, TurnId, TurnOrigin};
use crate::agent::snapshot::End;
use crate::agent::{
    APP_CLOSED_BEFORE_THE_TURN_ENDED, PROCESS_EXITED_WITHOUT_RECEIPT, catch_step_panic, signal_name,
};
use crate::events::{AgentSessionExitedPayload, AgentTurnSettledPayload, Provenance, SwarmEvent};
use crate::worker::proc::{ExitSequence, stop_tree, stop_tree_and_leftovers};

/// The workers whose teardown stop panics before it stops anything: a
/// test-only seam for a teardown step that fails. Tests run in parallel, so each
/// adds its own.
#[cfg(test)]
pub(super) static PANIC_STOP_FOR: parking_lot::Mutex<Vec<Uuid>> =
    parking_lot::Mutex::new(Vec::new());

/// Arms teardown for a guard dropped without being dismissed (a
/// panicking reader): spawns a teardown with [`teardown`]'s grace on the
/// current runtime, if any.
pub(super) fn teardown_on_drop(
    shared: &Arc<Shared>,
) -> DropGuard<Arc<Shared>, impl FnOnce(Arc<Shared>) + use<>> {
    teardown_on_drop_within(shared, shared.timeouts.graceful_exit)
}

/// Arms an immediate teardown for a spawn future dropped mid-handshake
/// (a kill abandoned the attach): the child gets no grace to exit, its
/// process tree is killed at once and then reaped, quietly, since the
/// session was never announced.
pub(super) fn abandon_on_drop(
    shared: &Arc<Shared>,
) -> DropGuard<Arc<Shared>, impl FnOnce(Arc<Shared>) + use<>> {
    teardown_on_drop_within(shared, Duration::ZERO)
}

/// The guard behind [`teardown_on_drop`] and [`abandon_on_drop`]: on drop
/// it spawns [`run_teardown`], giving the child `grace` to exit, on the
/// current runtime, if any.
fn teardown_on_drop_within(
    shared: &Arc<Shared>,
    grace: Duration,
) -> DropGuard<Arc<Shared>, impl FnOnce(Arc<Shared>) + use<>> {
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
/// the next to call) runs [`teardown_once`] again. The failed run took the
/// child, the writer and the home lease, so the retry stops nothing. It ends
/// the turns and the questions unless the failed run had, and for an
/// announced session it emits `agent_session_exited`, a second time if the
/// failed run had already emitted it.
async fn run_teardown(shared: Arc<Shared>, grace: Duration) -> ExitSummary {
    shared
        .exit
        .get_or_init(|| teardown_once(&shared, grace))
        .await
        .clone()
}

/// How long teardown waits for the reader to handle Codex's last lines once
/// Codex is dead. They are in the pipe by then, so this is reached only when
/// another process holds the pipe open: a program that an idle Codex, which
/// exited by itself, left running and a shutdown leaves on purpose
/// ([`Inner::leaves_programs`]), or one that escaped the tree kill. Short,
/// because an app close waits for it ([`super::Timeouts::graceful_exit`]).
const OUTPUT_DRAIN_LIMIT: Duration = Duration::from_millis(500);

/// The body of [`teardown`].
///
/// Under the state lock it marks the session closing: from then on nothing is
/// sent, asked or answered. It then closes stdin, gives the child `grace` to
/// exit, kills its process tree if it still runs and, where
/// [`Inner::takes_leftovers`] says so, whatever it left running if it does not,
/// reaps it and only then releases the child's
/// [`crate::agent::child_leases::ChildLease`], all in one blocking task
/// ([`stop_tree`] or [`stop_tree_and_leftovers`], then [`reap`]), and waits
/// until the reader has handled what Codex wrote up to its death
/// ([`OUTPUT_DRAIN_LIMIT`]). Until then the turns, the questions and an
/// unacknowledged message stay open: Codex works on while it is being stopped,
/// so a command it still ran is in the log, and a `turn/completed` it still
/// wrote settles its turn as Codex said. [`end_what_is_left`] then ends the
/// rest, and, only for a session whose start was announced, this emits
/// `agent_session_exited`. A stop that panics is logged ([`step_output`]) and
/// the child's tree is still killed and the child reaped; a reap whose task
/// panics is logged and the teardown goes on with no exit status.
async fn teardown_once(shared: &Arc<Shared>, grace: Duration) -> ExitSummary {
    let (child, home_lease, writer, announced, takes_leftovers, leaves_programs) = {
        let mut inner = shared.state.lock();
        inner.closing = true;
        (
            inner.child.take(),
            inner.home_lease.take(),
            inner.writer.take(),
            inner.announced,
            inner.takes_leftovers(),
            inner.leaves_programs(),
        )
    };

    let status = match child {
        Some(mut child) => {
            // The app-server ends its session at stdin EOF, but not the `git`
            // that clones its plugin catalog into the home, which ends by
            // itself where the leftovers are not taken. Through npm's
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
                    if PANIC_STOP_FOR.lock().contains(&worker_id) {
                        panic!("test: stop panicked");
                    }
                    let close_stdin = || drop(writer);
                    if takes_leftovers {
                        stop_tree_and_leftovers(&mut child, close_stdin, grace);
                    } else {
                        let sequence = ExitSequence::CloseStdinThenWait;
                        stop_tree(&mut child, close_stdin, sequence, grace);
                    }
                });
                let status = reap(child, stopped.is_err());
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

    if tokio::time::timeout(OUTPUT_DRAIN_LIMIT, shared.output_ended.cancelled())
        .await
        .is_err()
    {
        // An idle Codex exits 0 at stdin EOF; one that was killed does not.
        if leaves_programs && exit.exit_code == Some(0) {
            tracing::debug!(worker_id = %shared.worker_id, "codex adapter: a program that Codex left running holds its stdout open; what it still writes is not read");
        } else {
            tracing::warn!(worker_id = %shared.worker_id, "codex adapter: something holds the dead Codex's stdout open; what it still writes is not read");
        }
    }
    end_what_is_left(shared, announced).await;

    if announced {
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

    shared.settled.send_modify(|settled| settled.closed = true);
    exit
}

/// [`end_open`] for a Codex that is dead: a turn it left has the stderr it left
/// as its reason.
async fn end_what_is_left(shared: &Shared, announced: bool) {
    let runs = {
        let inner = shared.state.lock();
        matches!(inner.turn, TurnSlot::Running(_)) || inner.unasked.is_some()
    };
    // Read before the lock, for the turn that needs it.
    let detail = if runs && announced {
        shared.close_detail().await
    } else {
        String::new()
    };
    end_open(
        shared,
        &mut shared.state.lock(),
        &format!("{PROCESS_EXITED_WITHOUT_RECEIPT} ({detail})"),
    );
}

/// Ends for the log what is open while Codex may still run, because the log
/// closes before a teardown is done with it: the turns say that the app closed.
/// A message that never became a turn is given back to its caller, who ends it.
/// The teardown goes on, and finds nothing left to end.
pub(super) fn end_in_log(shared: &Shared) {
    let ended = {
        let mut inner = shared.state.lock();
        inner.close_for_a_person();
        end_open(shared, &mut inner, APP_CLOSED_BEFORE_THE_TURN_ENDED)
    };
    for turn_id in ended {
        shared.mark_settled(turn_id);
    }
    shared.log_closes.cancel();
}

/// Ends what is open, in the critical section that `inner` is, and returns the
/// turns it ended: the words of the items that never completed, the questions
/// ([`End::Closed`]; each has a row, so each gets its ending), then, for an announced session, a synthesized settlement of the
/// message's turn and of the one Codex ran by itself (Condition B), with
/// `error` as its reason. Then the requests nobody waits for an answer to any
/// more are dropped, so a message Codex said nothing about fails as closed.
/// Nothing the reader still handles is logged after this.
fn end_open(shared: &Shared, inner: &mut Inner, error: &str) -> Vec<TurnId> {
    inner.write_unfinished(shared, None);
    inner.over = true;

    // Nothing is written after this: an answer that is not written by now
    // counts as never sent. The command that gave it replies what this row says.
    for approval in mem::take(&mut inner.approvals).into_values() {
        if let Some((event, from)) = approval.open.end(End::Closed) {
            shared.sink.emit_with(event, from);
        }
    }

    let stopped = inner.stopped;
    let the_messages = match mem::replace(&mut inner.turn, TurnSlot::Idle) {
        TurnSlot::Running(turn_id) => Some((turn_id, inner.cancelling, inner.origin)),
        TurnSlot::Idle | TurnSlot::Starting => None,
    };
    let its_own = inner
        .unasked
        .take()
        .map(|own| (own.id, own.cancelling, TurnOrigin::default()));
    let ended = the_messages
        .into_iter()
        .chain(its_own)
        .map(|(turn_id, cancelling, origin)| {
            if inner.announced {
                let settled = AgentTurnSettledPayload {
                    worker_id: shared.worker_id,
                    turn_id: turn_id.clone(),
                    status: AgentTurnStatus::Error,
                    error: Some(error.to_owned()),
                    cost_usd: None,
                    usage: None,
                    duration_ms: 0,
                    num_turns: None,
                    cancelled: (cancelling || stopped).then_some(true),
                    request_id: origin.request_id,
                };
                shared
                    .sink
                    .emit_with(SwarmEvent::AgentTurnSettled(settled), origin.provenance());
            }
            turn_id
        })
        .collect();
    // After the settles: whoever waits for an answer finds its turn ended.
    inner.pending.clear();
    ended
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
