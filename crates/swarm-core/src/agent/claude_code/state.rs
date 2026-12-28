//! Per-session state shared by the session's methods and its reader task.

use std::collections::{HashMap, HashSet};
use std::mem;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use serde_json::Value;
use tokio::sync::{oneshot, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[cfg(doc)]
use super::reader::advance_cost;
#[cfg(doc)]
use super::{ClaudeCodeSession, SHUTDOWN_GRACE};
#[cfg(doc)]
use crate::agent::adapter::AgentSession;

use super::process::{LeasedChild, StdinWriter};
use super::wire::ControlResponse;
use crate::agent::adapter::{ExitSummary, PermissionId, TurnId, TurnOrigin};
use crate::agent::delivery::Delivery;
use crate::agent::snapshot::{End, OpenAsk, SessionFacts};
use crate::agent::unfinished::Unfinished;
use crate::clock;
use crate::events::{AgentTurnDispatchedPayload, EventSink, SwarmEvent};
use crate::worker::proc::StderrTail;

// ── Session state ────────────────────────────────────────────────────

/// The SWARM turn a session currently owns, with everything scoped to
/// it. Dropped when the turn settles.
pub(super) struct TurnState {
    pub(super) id: TurnId,
    /// The message the turn answers, which each of its events names.
    pub(super) origin: TurnOrigin,
    /// How far that message got on its way to the CLI.
    pub(super) delivery: Arc<Delivery>,
    /// The log holds the turn's start ([`Self::begin`]).
    begun: bool,
    /// When the session accepted the turn, Unix ms.
    pub(super) started_at_ms: i64,
    /// The CLI is executing this turn, as opposed to it still waiting in
    /// the CLI's queue behind work the CLI started itself (module doc,
    /// "Turn ownership"). Only a running turn receives frames.
    pub(super) running: bool,
    /// A person stopped this turn: [`AgentSession::cancel`] interrupted it,
    /// or [`AgentSession::shutdown`] found it in flight.
    pub(super) cancelling: bool,
    /// Index of the content block between its `content_block_start` and
    /// `content_block_stop`; the CLI never interleaves top-level blocks,
    /// so one slot stamps the `block_index` on the complete `assistant`
    /// message that arrives in between.
    pub(super) open_block: Option<u32>,
    /// Block kind (`"text"`/`"thinking"`/`"tool_use"`) by index, for the
    /// `kind` of each `agent_turn_delta`.
    pub(super) block_kinds: HashMap<u32, String>,
    /// What the open block has streamed, until the `assistant` message that
    /// holds it whole.
    pub(super) unfinished: Option<Unfinished>,
    /// Input of every tool call seen this turn (subagents' included), so
    /// a denial report can show what was refused.
    pub(super) tool_inputs: HashMap<String, Value>,
    /// Text of every `is_error` tool result, the message of a denial
    /// known only from `result.permission_denials`.
    pub(super) tool_errors: HashMap<String, String>,
    /// Tool-use ids already surfaced as `agent_permission_request`
    /// (pending asks and reports alike): each call is surfaced once.
    pub(super) surfaced: HashSet<String>,
}

impl TurnState {
    pub(super) fn new(id: TurnId, running: bool, origin: TurnOrigin) -> Self {
        Self {
            id,
            origin,
            delivery: Arc::new(Delivery::default()),
            begun: false,
            started_at_ms: clock::unix_millis(),
            running,
            cancelling: false,
            open_block: None,
            block_kinds: HashMap::new(),
            unfinished: None,
            tool_inputs: HashMap::new(),
            tool_errors: HashMap::new(),
            surfaced: HashSet::new(),
        }
    }

    /// Whether a frame belongs to this turn, which proves that the CLI has
    /// its message. A frame that names the turn (`answers`) starts it, one that
    /// names another message is never its own, and one that names none belongs
    /// to the turn that runs. Without lifecycle frames a turn counts as running
    /// from the moment it is sent, so a frame that comes while the message still
    /// waits for the stdin thread is not its own.
    pub(super) fn takes(&mut self, answers: Option<bool>) -> bool {
        match answers {
            Some(true) => {
                self.running = true;
                true
            }
            Some(false) => false,
            None => self.running && (self.begun || self.delivery.credit()),
        }
    }

    /// Writes the turn's start, once. Whoever first has proof that the CLI has
    /// the message calls it, with the session's state locked, so the start
    /// stands before everything else of the turn.
    pub(super) fn begin(&mut self, shared: &Shared) {
        if mem::replace(&mut self.begun, true) {
            return;
        }
        shared.sink.emit_with(
            SwarmEvent::AgentTurnDispatched(AgentTurnDispatchedPayload {
                worker_id: shared.worker_id,
                turn_id: self.id.clone(),
                request_id: self.origin.request_id,
            }),
            self.origin.provenance(),
        );
    }

    /// Writes the words of a block that streamed and that no `assistant`
    /// message will hold. Whoever ends the turn calls it before the settle.
    pub(super) fn write_unfinished(&mut self, shared: &Shared) {
        let words = self.unfinished.take();
        if let Some(block) =
            words.and_then(|words| words.into_block(shared.worker_id, self.id.clone()))
        {
            shared.sink.emit_with(block, self.origin.provenance());
        }
    }

    /// The log holds the turn's start.
    pub(super) fn has_begun(&self) -> bool {
        self.begun
    }
}

/// A `can_use_tool` ask waiting for [`AgentSession::respond_permission`].
pub(super) struct PendingAsk {
    pub(super) tool_use_id: String,
    /// What an allow hands back unchanged. Shared, so that taking it under
    /// the lock copies nothing.
    pub(super) input: Arc<Value>,
    /// The question, its answer on the way, and how it ends.
    pub(super) open: OpenAsk,
}

/// Mutable state shared by [`ClaudeCodeSession`]'s methods and the reader
/// task, behind one `parking_lot::Mutex` that is never held across an
/// `.await` (the trait's concurrency contract).
pub(super) struct Inner {
    /// Whichever of "the turn's `result` arrives" and "teardown has read the
    /// CLI's last line" takes this first owns emitting the turn's ONE
    /// `agent_turn_settled`.
    pub(super) turn: Option<TurnState>,
    /// Whether the CLI emits `command_lifecycle` frames; `None` until the
    /// first frame that tells.
    pub(super) lifecycle: Option<bool>,
    /// The previous `result`'s running `total_cost_usd` (see
    /// [`advance_cost`]).
    pub(super) cost_baseline: Option<f64>,
    /// The model a session-wide fallback left; `None` while the announced
    /// one answers.
    pub(super) model_now: Option<String>,
    /// Open `can_use_tool` asks by control request id. Each leaves the map
    /// in the critical section that emits its one
    /// `agent_permission_resolved` ([`Self::end_asks`], or the answer that
    /// was written); teardown takes what the CLI left in the map and emits
    /// theirs before the settle. An ask whose answer is on its way stays until
    /// it is written.
    pub(super) asks: HashMap<PermissionId, PendingAsk>,
    /// Host-initiated control requests awaiting their `control_response`.
    pub(super) control_waiters: HashMap<String, oneshot::Sender<ControlResponse>>,
    /// The child and its lease. Taken exactly once, by teardown.
    pub(super) child: Option<LeasedChild>,
    /// Set by whoever ends the session: a person
    /// ([`Shared::close_for_a_person`]), or the teardown when it takes `child`.
    /// `send_turn` checks it under the same lock, so no turn is accepted after
    /// that. The turn in flight stays, since the CLI can still work on it, and
    /// end it, until it is dead.
    pub(super) closing: bool,
    /// It was a person who closed the session, before any teardown that nobody
    /// asked for began.
    pub(super) stopped: bool,
    /// Teardown has ended what the CLI left open: whatever is still read
    /// comes too late for the log.
    pub(super) over: bool,
}

impl Inner {
    /// The in-flight turn if a frame that `answers` it or names no message
    /// belongs to it ([`TurnState::takes`]). Its start is in the log then.
    pub(super) fn turn_of(
        &mut self,
        shared: &Shared,
        answers: impl FnOnce(&str) -> Option<bool>,
    ) -> Option<&mut TurnState> {
        let turn = self.turn.as_mut()?;
        let answers = answers(&turn.id);
        if !turn.takes(answers) {
            return None;
        }
        turn.begin(shared);
        Some(turn)
    }

    /// Ends the asks `which` picks and returns those it ended. One whose
    /// answer is being written or was written can stay open
    /// ([`OpenAsk::end`]): that answer ends it.
    pub(super) fn end_asks(
        &mut self,
        sink: &EventSink,
        end: End,
        which: impl Fn(&str, &PendingAsk) -> bool,
    ) -> Vec<(PermissionId, PendingAsk)> {
        self.asks
            .extract_if(|id, ask| {
                if !which(id, ask) {
                    return false;
                }
                let Some((event, from)) = ask.open.end(end) else {
                    return false;
                };
                sink.emit_with(event, from);
                true
            })
            .collect()
    }
}

/// What waiters watch: the in-flight turn (settled once it changes) and,
/// once teardown has finished, the exit summary.
#[derive(Debug, Clone, Default)]
pub(super) struct Status {
    pub(super) in_flight: Option<TurnId>,
    pub(super) exit: Option<ExitSummary>,
}

/// How teardown stops the child.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Stop {
    /// Close stdin and give an idle CLI [`SHUTDOWN_GRACE`] to exit; kill
    /// a busy one.
    Graceful,
    /// [`Self::Graceful`] for a worker that is killed: what an idle CLI left
    /// running ends too, once the CLI has exited.
    WithLeftovers,
    /// Kill now.
    Kill,
}

/// Everything a [`ClaudeCodeSession`] and its reader task share.
pub(super) struct Shared {
    pub(super) worker_id: Uuid,
    pub(super) sink: EventSink,
    /// What the session announced; fixed for its lifetime. Its
    /// `session_key` is the worker id passed as `--session-id`, or the key
    /// passed to `--resume`.
    pub(super) facts: SessionFacts,
    pub(super) state: parking_lot::Mutex<Inner>,
    pub(super) stdin: StdinWriter,
    pub(super) status: watch::Sender<Status>,
    pub(super) teardown_started: AtomicBool,
    /// Cancelled by the reader once it has handled the CLI's last line.
    pub(super) output_ended: CancellationToken,
    /// The child's stderr tail, appended to a synthesized settlement error
    /// when no better cause is known.
    pub(super) stderr_tail: Arc<StderrTail>,
    /// Why the session is torn down, when SWARM knows it (a framer error).
    /// Written once, by [`super::reader::watch_framer_errors`].
    pub(super) teardown_cause: OnceLock<String>,
}

impl Shared {
    /// A person ends the session: it takes no other turn, and the one in flight
    /// settles as cancelled, unless a teardown that nobody asked for began first
    /// (the CLI crashed).
    pub(super) fn close_for_a_person(&self, inner: &mut Inner) {
        inner.closing = true;
        if self.teardown_started.load(Ordering::Acquire) {
            return;
        }
        inner.stopped = true;
        if let Some(turn) = &mut inner.turn {
            turn.cancelling = true;
        }
    }

    /// Publishes the in-flight turn. Called with `state` locked, so the
    /// watched value never disagrees with `Inner::turn`.
    pub(super) fn publish_in_flight(&self, turn: Option<&TurnState>) {
        let in_flight = turn.map(|turn| turn.id.clone());
        self.status
            .send_modify(|status| status.in_flight = in_flight);
    }

    /// Resolves once `turn` is no longer in flight (settled, rolled back,
    /// or torn down) or the session has exited.
    pub(super) async fn settled(&self, turn: &str) {
        let mut status = self.status.subscribe();
        // Err only if the sender is gone, and `self` owns it.
        status
            .wait_for(|status| status.exit.is_some() || status.in_flight.as_deref() != Some(turn))
            .await
            .ok();
    }
}
