//! Per-session state shared by the session's methods and its reader task.

use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::{Arc, OnceLock};

use serde::Serialize;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::process::WriteJob;
use super::protocol::{Notification, Request, RequestId, RpcError, encode_line};
use super::{TURN_REPLACED, Timeouts};

use crate::agent::adapter::{AgentTurnStatus, ExitSummary, PermissionId, TurnId, TurnOrigin};
use crate::agent::child_leases::ChildLease;
use crate::agent::delivery::Delivery;
use crate::agent::drained_stderr_snippet;
use crate::agent::snapshot::{End, OpenAsk, SessionFacts};
use crate::agent::unfinished::{UNFINISHED_MAX_BYTES, Unfinished};
use crate::clock;
use crate::error::AppError;
use crate::events::{
    AgentTurnDispatchedPayload, AgentTurnSettledPayload, EventSink, Provenance, ResolvedBy,
    SwarmEvent,
};
use crate::worker::proc::{StderrTail, TreeChild};

/// Where the session's single turn slot stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum TurnSlot {
    /// No turn.
    Idle,
    /// `turn/start` sent, not yet acknowledged. Its turn may have come and
    /// gone already ([`Inner::begun`]).
    Starting,
    /// The message has begun and its turn runs.
    Running(TurnId),
}

/// The streams a thread item's text can arrive on — each gets its own
/// `block_index`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum BlockStream {
    /// The item's primary text (message text, reasoning summary).
    Main,
    /// A reasoning item's raw content.
    ReasoningContent,
}

/// Per-turn `block_index` bookkeeping: `agent_turn_delta`/`agent_block`
/// need a `u32` index, Codex has item ids. Indexes are assigned in
/// first-streamed order, from zero for every turn.
#[derive(Debug, Default)]
pub(super) struct BlockIndex {
    assigned: HashMap<(String, BlockStream), u32>,
    /// Streams that have emitted at least one delta.
    pub(super) streamed: HashSet<(String, BlockStream)>,
    /// The items Codex completed and has not started again, by id, each with the
    /// [`completion_digest`] of every completion in the log. A block is written
    /// once, so what still streams under such an id is dropped, and so is a
    /// completion that repeats one of them.
    pub(super) completed: HashMap<String, HashSet<u64>>,
    /// Last reasoning part index seen per stream (parts are joined with a
    /// blank line, as the completed item's parts are).
    pub(super) part: HashMap<(String, BlockStream), i64>,
}

impl BlockIndex {
    pub(super) fn index(&mut self, item_id: &str, stream: BlockStream) -> u32 {
        let next = u32::try_from(self.assigned.len()).unwrap_or(u32::MAX);
        *self
            .assigned
            .entry((item_id.to_string(), stream))
            .or_insert(next)
    }

    pub(super) fn was_streamed(&self, item_id: &str, stream: BlockStream) -> bool {
        self.streamed.contains(&(item_id.to_string(), stream))
    }

    /// Codex starts `item_id`. The ids are the model service's, which can give one
    /// to two items of a turn, so this one streams and completes as if nothing had
    /// come before it. Codex can also run two such items at once and start only
    /// one: their completions are told apart by what they say
    /// ([`Self::completed`]).
    fn start(&mut self, item_id: &str) {
        self.completed.remove(item_id);
        self.streamed.retain(|(id, _)| id != item_id);
        self.part.retain(|(id, _), _| id != item_id);
    }
}

/// What tells a completion of `turn_id` that comes again from another one under
/// the same id: a digest, because an item can hold the whole output of a command.
pub(super) fn completion_digest(turn_id: &TurnId, raw: &Value) -> u64 {
    let mut hasher = DefaultHasher::new();
    (turn_id, raw).hash(&mut hasher);
    hasher.finish()
}

/// How many items without a completion a session keeps the words of. Codex
/// streams one or two at a time.
const UNFINISHED_MAX_ITEMS: usize = 64;

/// The words of one stream of an item that Codex has not completed.
#[derive(Debug)]
struct StreamingItem {
    turn_id: TurnId,
    item_id: String,
    stream: BlockStream,
    words: Unfinished,
    /// Codex started another item under the id since.
    left_open: bool,
}

/// What a pending approval answers, which decides its answer's shape.
#[derive(Debug)]
pub(super) enum ApprovalKind {
    /// `item/commandExecution/requestApproval`.
    Command,
    /// `item/fileChange/requestApproval`. A `grantRoot` in the request is
    /// never granted: Allow answers `accept` (this change only), because
    /// the prompt offers no session-long choice.
    FileChange,
    /// `item/permissions/requestApproval` and the profile it asked for.
    Permissions { requested: Value },
}

/// The place in which Codex keeps the one answer that an approval waits for
/// (measured, 0.181.0-alpha.18, 2026-12-26). The item's id is the model
/// service's, which can give one to two calls of a response: the second question
/// takes the place of the first, so an answer to the first reaches the second.
/// One with an `approvalId` has a place of its own.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct AnswerSlot {
    pub(super) turn_id: TurnId,
    pub(super) item_id: String,
    /// A question for permissions waits in a place of another sort.
    pub(super) permissions: bool,
}

/// A server approval request awaiting `respond_permission` on a
/// [`super::CodexSession`].
#[derive(Debug)]
pub(super) struct PendingApproval {
    pub(super) id: RequestId,
    pub(super) kind: ApprovalKind,
    /// `None` when nothing else can take its place.
    pub(super) slot: Option<AnswerSlot>,
    /// The question, its answer on the way, and how it ends.
    pub(super) open: OpenAsk,
}

/// A tool call in the log that has no result there.
#[derive(Debug)]
pub(super) struct RunningCall {
    pub(super) turn_id: TurnId,
    pub(super) item_id: String,
    pub(super) deed: Deed,
    /// The cause its row names.
    pub(super) from: Provenance,
}

/// What a call does: what tells it from another one under its id.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Deed {
    /// The line of a command.
    Command(String),
    /// The whole changes of a patch, as Codex listed them when it began. `None`
    /// once its turn is over ([`Inner::release_turn`]).
    Patch(Option<Value>),
    /// The call of another tool.
    Other,
}

impl Deed {
    /// Whether a call that did `self` is one that began as `begun`. The changes of
    /// a patch are the same when the path, the kind and the diff of each are.
    fn is(&self, begun: &Self) -> bool {
        match (self, begun) {
            (Self::Patch(_), Self::Patch(None)) => true,
            (Self::Patch(Some(Value::Array(done))), Self::Patch(Some(Value::Array(begun)))) => {
                let same = |(done, begun): (&Value, &Value)| {
                    ["path", "kind", "diff"]
                        .iter()
                        .all(|part| done.get(part) == begun.get(part))
                };
                done.len() == begun.len() && done.iter().zip(begun).all(same)
            }
            _ => self == begun,
        }
    }
}

/// One of this session's requests awaiting its response.
pub(super) struct PendingRequest {
    pub(super) method: &'static str,
    pub(super) reply: oneshot::Sender<Result<Value, Rejection>>,
}

/// The error the server answered a request with.
#[derive(Debug)]
pub(super) struct Rejection {
    pub(super) error: RpcError,
    /// [`Inner::stopped`] when the answer came.
    pub(super) stopped: bool,
}

/// Why a request produced no result.
#[derive(Debug)]
pub(super) enum RequestFailure {
    /// The server answered with an error.
    Rejected(Rejection),
    /// Writing the request failed.
    Write(String),
    /// The session closed before the response arrived.
    Closed,
}

impl RequestFailure {
    pub(super) fn into_app_error(self, what: &str) -> AppError {
        match self {
            Self::Rejected(Rejection { error, .. }) => {
                AppError::Ai(format!("codex rejected {what}: {error}"))
            }
            Self::Write(error) => {
                AppError::Ipc(format!("failed to write {what} to codex stdin: {error}"))
            }
            Self::Closed => AppError::Ipc(format!("codex exited before answering {what}")),
        }
    }
}

/// Turn ids that settled, broadcast to [`wait_settled`].
#[derive(Debug, Default)]
pub(super) struct Settled {
    /// The session is torn down: nothing else will settle.
    pub(super) closed: bool,
    /// Every turn that ended. None is forgotten: a command that a turn left
    /// running can end any number of turns later, and must not begin it again.
    pub(super) turns: HashSet<TurnId>,
}

/// A turn Codex runs by itself, as it does for a thread goal.
#[derive(Debug)]
pub(super) struct Unasked {
    pub(super) id: TurnId,
    pub(super) started_at_ms: i64,
    /// A person cancelled it, as [`Inner::cancelling`] says of a message's turn.
    pub(super) cancelling: bool,
}

/// Mutable session state. Guarded by a `parking_lot::Mutex` that is never
/// held across an `.await`; events are emitted while holding it, so an
/// event is either emitted before [`super::teardown::teardown`] marks the session
/// [`Self::over`] or not at all.
pub(super) struct Inner {
    pub(super) turn: TurnSlot,
    /// The message `send_turn` took last.
    pub(super) origin: TurnOrigin,
    /// The turn that message became, once anything proved that Codex works on
    /// it ([`Self::begin`]): that turn is the message's own from then on, also
    /// after it settled. Set at most once, and `send_turn` keeps its own
    /// handle, which no later message changes.
    pub(super) begun: Arc<OnceLock<TurnId>>,
    /// The turn that runs on this thread for no message (a thread runs one at
    /// a time). A message sent meanwhile belongs to it only if the
    /// acknowledgement or the message's echo says so (Codex steers it in
    /// then), and from then on the turn is the message's.
    pub(super) unasked: Option<Unasked>,
    /// When `send_turn` took the slot, Unix ms.
    pub(super) turn_started_at_ms: i64,
    /// A person stopped the turn in the slot, with
    /// [`super::CodexSession::cancel`].
    pub(super) cancelling: bool,
    pub(super) blocks: BlockIndex,
    /// The items that stream, in the order they began. An item leaves when it
    /// completes, or when its turn ends first ([`Self::write_unfinished`]).
    streaming: Vec<StreamingItem>,
    /// The tool calls in the log that have no result there, in its order. Codex
    /// can end one long after its turn.
    pub(super) running_calls: Vec<RunningCall>,
    /// The patches whose result is in the log and that may run all the same: the
    /// completion that ended each had ended an equal one before it. Either both
    /// ended in the same millisecond, or the line came twice.
    pub(super) lingering: Vec<RunningCall>,
    /// The places where an answer could reach the wrong call, each with how many
    /// questions were declined there whose calls have not completed. Until all
    /// have, another question there may still get an answer to one of those.
    pub(super) contested: HashMap<AnswerSlot, usize>,
    /// Latest `thread/tokenUsage/updated` payload and its turn.
    pub(super) usage: Option<(TurnId, Value)>,
    /// A non-retrying `error` notification's message and its turn.
    pub(super) turn_error: Option<(TurnId, String)>,
    /// Open approval requests of the server. Each leaves the map in the
    /// critical section that emits its one `agent_permission_resolved`
    /// ([`Self::end_approvals`], or the answer that was written); teardown
    /// ends those that Codex left open, before the settle. One whose answer
    /// is on its way stays until that is written.
    pub(super) approvals: HashMap<PermissionId, PendingApproval>,
    /// This session's requests awaiting a response. Teardown drops them once
    /// Codex can no longer answer, which its callers read as closed.
    pub(super) pending: HashMap<i64, PendingRequest>,
    pub(super) next_request_id: i64,
    /// The stdin writer thread's queue; `None` once closed.
    pub(super) writer: Option<mpsc::UnboundedSender<WriteJob>>,
    /// The child; taken by [`super::teardown::teardown`].
    pub(super) child: Option<TreeChild>,
    /// The child's claim on its private home; taken with the child and
    /// dropped once teardown has reaped it.
    pub(super) home_lease: Option<ChildLease>,
    /// `agent_session_started` was emitted — only then does teardown emit
    /// the settlement and `agent_session_exited`.
    pub(super) announced: bool,
    /// The worker is being killed (`AgentSession::kill`).
    pub(super) killed: bool,
    /// Teardown has begun: no request goes out any more, no answer counts and
    /// nothing is asked. What Codex still writes is logged until
    /// [`Self::over`].
    pub(super) closing: bool,
    /// It was a person who closed the session, so every turn that ends with it
    /// was stopped by a person, one that Codex starts meanwhile included. Set
    /// only in the critical section that sets [`Self::closing`]: a session that
    /// failed first is nobody's stop.
    pub(super) stopped: bool,
    /// Teardown ended what Codex left open: nothing else is logged but the
    /// session's exit.
    pub(super) over: bool,
}

impl Inner {
    /// An idle session that holds `child` and is not announced yet.
    pub(super) fn new(child: Option<TreeChild>, home_lease: Option<ChildLease>) -> Self {
        Self {
            turn: TurnSlot::Idle,
            origin: TurnOrigin::default(),
            begun: Arc::default(),
            unasked: None,
            turn_started_at_ms: 0,
            cancelling: false,
            blocks: BlockIndex::default(),
            streaming: Vec::new(),
            running_calls: Vec::new(),
            lingering: Vec::new(),
            contested: HashMap::new(),
            usage: None,
            turn_error: None,
            approvals: HashMap::new(),
            pending: HashMap::new(),
            next_request_id: 1,
            writer: None,
            child,
            home_lease,
            announced: false,
            killed: false,
            closing: false,
            stopped: false,
            over: false,
        }
    }

    /// Whether what Codex started ends with it also when it exits by itself. On
    /// Unix always: a program that a command detached has left the group. A job
    /// on Windows holds that one too, so there only when it may not run on
    /// ([`Self::leaves_programs`]).
    pub(super) fn takes_leftovers(&self) -> bool {
        cfg!(unix) || !self.leaves_programs()
    }

    /// Whether a program that a command detached runs on when the session ends:
    /// not when the worker is killed, when a turn or a command still runs, or when
    /// no session was announced, which nobody worked in.
    pub(super) fn leaves_programs(&self) -> bool {
        !self.killed
            && self.announced
            && self.turn == TurnSlot::Idle
            && self.unasked.is_none()
            && self.running_calls.is_empty()
    }

    /// `turn_id` is the turn of the message `send_turn` took last. Writes its
    /// start, once: whoever first has proof that Codex works on the message
    /// calls it, unless the session is [`Self::over`], so the start stands before
    /// everything else of the turn.
    pub(super) fn begin(&self, shared: &Shared, turn_id: &TurnId) {
        if self.begun.set(turn_id.clone()).is_err() {
            return;
        }
        shared.sink.emit_with(
            SwarmEvent::AgentTurnDispatched(AgentTurnDispatchedPayload {
                worker_id: shared.worker_id,
                turn_id: turn_id.clone(),
                request_id: self.origin.request_id,
            }),
            self.origin.provenance(),
        );
    }

    /// Codex runs `turn_id` for no message: writes the start of it that names
    /// none. A turn of that sort that ran is over with it, so its ending comes
    /// first.
    pub(super) fn begin_unasked(&mut self, shared: &Shared, turn_id: &TurnId) {
        if self.over {
            return;
        }
        if let Some(before) = self.unasked.take() {
            self.end_replaced(shared, before);
        }
        if self.turn == TurnSlot::Idle {
            self.blocks = BlockIndex::default();
        }
        shared.sink.emit(SwarmEvent::AgentTurnDispatched(
            AgentTurnDispatchedPayload {
                worker_id: shared.worker_id,
                turn_id: turn_id.clone(),
                request_id: None,
            },
        ));
        self.unasked = Some(Unasked {
            id: turn_id.clone(),
            started_at_ms: clock::unix_millis(),
            cancelling: false,
        });
    }

    /// Ends `before`, a turn of Codex's own that never completed, because Codex
    /// began another: writes its words, ends its questions and settles it.
    fn end_replaced(&mut self, shared: &Shared, before: Unasked) {
        self.write_unfinished(shared, Some(&before.id));
        self.release_turn(&before.id);
        let cancelled = before.cancelling || self.stopped;
        let by = if cancelled {
            ResolvedBy::TurnCancelled
        } else {
            ResolvedBy::TurnEnded
        };
        self.end_approvals(&shared.sink, End::Settled(by), |approval| {
            approval.open.turn_id() == before.id
        });
        let usage = self.usage.take_if(|(id, _)| *id == before.id);
        shared
            .sink
            .emit(SwarmEvent::AgentTurnSettled(AgentTurnSettledPayload {
                worker_id: shared.worker_id,
                turn_id: before.id.clone(),
                status: AgentTurnStatus::Error,
                error: Some(TURN_REPLACED.to_owned()),
                cost_usd: None,
                usage: usage.map(|(_, usage)| usage),
                duration_ms: 0,
                num_turns: None,
                cancelled: cancelled.then_some(true),
                request_id: None,
            }));
        shared.mark_settled(before.id);
    }

    /// Where the newest call of `turn_id` that the log holds without a result and
    /// that did `deed` stands in [`Self::running_calls`]: one that is the same to
    /// the letter, if there is one.
    fn running(&self, turn_id: &str, item_id: &str, deed: &Deed) -> Option<usize> {
        let newest = |is: &dyn Fn(&Deed) -> bool| {
            self.running_calls.iter().rposition(|call| {
                call.turn_id == turn_id && call.item_id == item_id && is(&call.deed)
            })
        };
        newest(&|begun| begun == deed).or_else(|| newest(&|begun| deed.is(begun)))
    }

    /// Whether the log holds this call of `turn_id` without a result.
    pub(super) fn runs_call(&self, turn_id: &str, item_id: &str, deed: &Deed) -> bool {
        self.running(turn_id, item_id, deed).is_some()
    }

    /// Takes the newest such call out, because its result is here, and returns
    /// the cause its row names. A result that is of none of them ends none. One that
    /// comes `again` leaves a patch among those that may run ([`Self::lingering`]).
    pub(super) fn end_call(
        &mut self,
        turn_id: &str,
        item_id: &str,
        deed: &Deed,
        again: bool,
    ) -> Option<Provenance> {
        let at = self.running(turn_id, item_id, deed)?;
        let call = self.running_calls.remove(at);
        let from = call.from.clone();
        if again && matches!(call.deed, Deed::Patch(_)) {
            self.lingering.push(call);
        }
        Some(from)
    }

    /// The changes of each patch that runs, or may run, under `item_id` in `turn_id`.
    pub(super) fn running_patches(
        &self,
        turn_id: &str,
        item_id: &str,
    ) -> impl Iterator<Item = &Value> {
        self.running_calls
            .iter()
            .chain(&self.lingering)
            .filter(move |call| call.turn_id == turn_id && call.item_id == item_id)
            .filter_map(|call| match &call.deed {
                Deed::Patch(changes) => changes.as_ref(),
                Deed::Command(_) | Deed::Other => None,
            })
    }

    /// `turn_id` is over, so nothing asks about its calls any more: lets go of what
    /// only a question needs. The calls themselves can still end.
    pub(super) fn release_turn(&mut self, turn_id: &str) {
        self.contested.retain(|slot, _| slot.turn_id != turn_id);
        self.lingering.retain(|call| call.turn_id != turn_id);
        for call in &mut self.running_calls {
            if let Deed::Patch(changes) = &mut call.deed
                && call.turn_id == turn_id
            {
                *changes = None;
            }
        }
    }

    /// Marks the session closing because a person said so, unless it closes
    /// already.
    pub(super) fn close_for_a_person(&mut self) {
        self.stopped |= !self.closing;
        self.closing = true;
    }

    /// Whether Codex runs `turn_id` by itself.
    pub(super) fn is_unasked(&self, turn_id: &str) -> bool {
        self.unasked.as_ref().is_some_and(|own| own.id == turn_id)
    }

    /// The message `turn_id` answers. A turn that is not the message's own (a
    /// sub-agent's, one Codex runs by itself, an earlier message's) answers
    /// none that is known here.
    pub(super) fn origin_of(&self, turn_id: &str) -> TurnOrigin {
        if self.begun.get().is_some_and(|begun| begun == turn_id) {
            self.origin
        } else {
            TurnOrigin::default()
        }
    }

    /// Keeps `text`, which `stream` of an item of `turn_id` streamed as the
    /// block `block_index`, until the item completes. The caller marks the
    /// stream as [`BlockIndex::streamed`] after this.
    pub(super) fn keep_streamed(
        &mut self,
        (turn_id, item_id, stream): (&str, &str, BlockStream),
        block_index: u32,
        kind: &str,
        text: &str,
    ) {
        let held: usize = self
            .streaming
            .iter()
            .map(|item| item.words.text().len())
            .sum();
        let room = UNFINISHED_MAX_BYTES.saturating_sub(held);
        let open = self.streaming.iter_mut().find(|item| {
            !item.left_open
                && item.turn_id == turn_id
                && item.item_id == item_id
                && item.stream == stream
        });
        if let Some(item) = open {
            item.words.push(text, room);
        } else if self.streaming.len() < UNFINISHED_MAX_ITEMS
            // One whose first words did not fit would begin in the middle.
            && !self.blocks.was_streamed(item_id, stream)
            && let Some(mut words) = Unfinished::new(block_index, kind)
        {
            words.push(text, room);
            self.streaming.push(StreamingItem {
                turn_id: turn_id.to_owned(),
                item_id: item_id.to_owned(),
                stream,
                words,
                left_open: false,
            });
        }
    }

    /// Codex starts an item of `turn_id` under `item_id`. The words of one that is
    /// open under that id stay apart from the new one's.
    pub(super) fn start_item(&mut self, turn_id: &str, item_id: &str) {
        self.blocks.start(item_id);
        for item in &mut self.streaming {
            item.left_open |= item.turn_id == turn_id && item.item_id == item_id;
        }
    }

    /// Codex completed an item of `turn_id` under `item_id`, which says `said` on
    /// each stream: its words are in the completion. That is the item started last
    /// under the id, unless the completion says word for word what one left open
    /// before it had streamed. With the last one done, nothing completes those any
    /// more, so their words are written, before the completion.
    pub(super) fn complete_streamed(
        &mut self,
        shared: &Shared,
        turn_id: &str,
        item_id: &str,
        said: impl Fn(BlockStream) -> String,
    ) {
        let of_id = |item: &StreamingItem| item.turn_id == turn_id && item.item_id == item_id;
        let an_earlier_one = self
            .streaming
            .extract_if(.., |item| {
                of_id(item) && said(item.stream) == item.words.text()
            })
            .fold(false, |earlier, item| earlier | item.left_open);
        if an_earlier_one {
            return;
        }
        let rest: Vec<_> = self
            .streaming
            .extract_if(.., |item| of_id(item))
            .filter(|item| item.left_open)
            .collect();
        self.write_cut(shared, rest);
    }

    /// Writes a block for each item of `ended`, or of every turn, that streamed
    /// and never completed. Whoever ends a turn calls it before the settle.
    pub(super) fn write_unfinished(&mut self, shared: &Shared, ended: Option<&str>) {
        let left: Vec<_> = self
            .streaming
            .extract_if(.., |item| ended.is_none_or(|turn| item.turn_id == turn))
            .collect();
        self.write_cut(shared, left);
    }

    /// Writes a partial block for each of `items`, which nothing will complete.
    fn write_cut(&self, shared: &Shared, items: Vec<StreamingItem>) {
        for item in items {
            let Some(block) = item
                .words
                .into_block(shared.worker_id, item.turn_id.clone())
            else {
                continue;
            };
            shared.emit_of(self, &item.turn_id, block);
        }
    }

    /// Ends the questions `which` picks, each with the row that says so.
    pub(super) fn end_approvals(
        &mut self,
        sink: &EventSink,
        end: End,
        which: impl Fn(&PendingApproval) -> bool,
    ) {
        self.approvals.retain(|_, approval| {
            if !which(approval) {
                return true;
            }
            let Some((event, from)) = approval.open.end(end) else {
                return true;
            };
            sink.emit_with(event, from);
            false
        });
    }

    /// Queues `line` for stdin; `false` once the writer is gone.
    pub(super) fn enqueue(
        &self,
        line: String,
        done: Option<oneshot::Sender<Result<(), String>>>,
    ) -> bool {
        self.queue(WriteJob {
            line,
            delivery: None,
            done,
        })
    }

    /// Queues the answer to an approval request, which `delivery` can void
    /// until its write begins; `false` once the writer is gone.
    pub(super) fn enqueue_answer(
        &self,
        line: String,
        done: oneshot::Sender<Result<(), String>>,
        delivery: &Arc<Delivery>,
    ) -> bool {
        self.queue(WriteJob {
            line,
            delivery: Some(Arc::clone(delivery)),
            done: Some(done),
        })
    }

    fn queue(&self, job: WriteJob) -> bool {
        self.writer
            .as_ref()
            .is_some_and(|writer| writer.send(job).is_ok())
    }
}

/// Everything a [`super::CodexSession`] and its reader task share.
pub(super) struct Shared {
    pub(super) worker_id: Uuid,
    pub(super) sink: EventSink,
    pub(super) timeouts: Timeouts,
    /// The thread id, set once the handshake has opened the thread.
    pub(super) thread_id: OnceLock<String>,
    /// What the session announced; set with `announced`.
    pub(super) facts: OnceLock<SessionFacts>,
    pub(super) state: parking_lot::Mutex<Inner>,
    pub(super) settled: watch::Sender<Settled>,
    /// [`super::teardown::teardown`]'s result: the first caller runs the
    /// teardown to fill it, a concurrent caller waits for that run, and
    /// every later caller returns it.
    pub(super) exit: tokio::sync::OnceCell<ExitSummary>,
    pub(super) stderr_tail: Arc<StderrTail>,
    /// Why the session is torn down, when SWARM knows it (a framer error).
    /// Written once, by the reader, and never consumed.
    pub(super) teardown_cause: OnceLock<String>,
    /// The reader has handled the last line it will: nothing Codex wrote is
    /// left to log. Teardown waits for it before it ends what is open.
    pub(super) output_ended: CancellationToken,
    /// The app closes the log before the teardown is done, so whoever still
    /// owes it a row stops waiting for a dead Codex.
    pub(super) log_closes: CancellationToken,
}

impl Shared {
    pub(super) fn thread_id(&self) -> &str {
        self.thread_id.get().map_or("", String::as_str)
    }

    /// Whether a notification about `thread_id` belongs to this session
    /// (sub-agent threads on the same connection do not).
    pub(super) fn is_own_thread(&self, thread_id: &str) -> bool {
        self.thread_id.get().is_some_and(|own| own == thread_id)
    }

    /// Whether the session continues a thread of an earlier process.
    pub(super) fn is_resumed(&self) -> bool {
        self.facts.get().is_some_and(|facts| facts.resumed)
    }

    pub(super) fn was_settled(&self, turn_id: &str) -> bool {
        self.settled.borrow().turns.contains(turn_id)
    }

    /// Sends a request and waits for its response.
    pub(super) async fn request<P: Serialize>(
        &self,
        method: &'static str,
        params: P,
    ) -> Result<Value, RequestFailure> {
        let (reply, mut response) = oneshot::channel();
        let (done, written) = oneshot::channel();
        let id = {
            let mut inner = self.state.lock();
            if inner.closing {
                return Err(RequestFailure::Closed);
            }
            let id = inner.next_request_id;
            inner.next_request_id += 1;
            let line =
                encode_line(&Request { id, method, params }).map_err(RequestFailure::Write)?;
            inner.pending.insert(id, PendingRequest { method, reply });
            if !inner.enqueue(line, Some(done)) {
                inner.pending.remove(&id);
                return Err(RequestFailure::Closed);
            }
            id
        };
        let answered = |response| match response {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(rejection)) => Err(RequestFailure::Rejected(rejection)),
            Err(_) => Err(RequestFailure::Closed),
        };
        let write_failure = tokio::select! {
            biased;
            written = written => match written {
                Ok(Ok(())) => None,
                Ok(Err(error)) => Some(RequestFailure::Write(error)),
                Err(_) => Some(RequestFailure::Closed),
            },
            // The write can hang on a Codex that reads nothing, and the session
            // end meanwhile.
            response = &mut response => return answered(response),
        };
        if let Some(failure) = write_failure {
            self.state.lock().pending.remove(&id);
            return Err(failure);
        }
        answered(response.await)
    }

    /// Queues a notification without waiting for the write.
    pub(super) fn notify(&self, method: &'static str) {
        match encode_line(&Notification { method }) {
            Ok(line) => {
                self.state.lock().enqueue(line, None);
            }
            Err(error) => {
                tracing::error!(method, %error, "codex adapter: encoding a notification failed")
            }
        }
    }

    /// Gives back the turn slot after the `turn/start` of the message whose
    /// turn `begun` holds failed: that message begins no turn after this.
    /// Returns the turn it has become already, which this session ends.
    pub(super) fn release_start(&self, begun: &Arc<OnceLock<TurnId>>) -> Option<TurnId> {
        let mut inner = self.state.lock();
        if inner.turn == TurnSlot::Starting && Arc::ptr_eq(&inner.begun, begun) {
            inner.turn = TurnSlot::Idle;
        }
        begun.get().cloned()
    }

    /// Remembers that `turn_id` is over, which wakes whoever waits for it.
    pub(super) fn mark_settled(&self, turn_id: TurnId) {
        self.settled.send_modify(|settled| {
            settled.turns.insert(turn_id);
        });
    }

    /// Why the session closed, for an error message: the cause SWARM knows,
    /// else the child's stderr once it has been drained.
    pub(super) async fn close_detail(&self) -> String {
        match self.teardown_cause.get() {
            Some(cause) => cause.clone(),
            None => drained_stderr_snippet(&self.stderr_tail).await,
        }
    }

    /// Records an event of the turn `turn_id`, which names the row of the
    /// message it answers.
    pub(super) fn emit_of(&self, inner: &Inner, turn_id: &str, event: SwarmEvent) {
        self.sink
            .emit_with(event, inner.origin_of(turn_id).provenance());
    }
}

/// Resolves once `turn_id` has settled or the session has closed.
pub(super) async fn wait_settled(shared: &Shared, turn_id: &str) {
    let mut settled = shared.settled.subscribe();
    // The sender lives in `shared`, so this cannot see a closed channel.
    let _ = settled
        .wait_for(|state| state.closed || state.turns.contains(turn_id))
        .await;
}
