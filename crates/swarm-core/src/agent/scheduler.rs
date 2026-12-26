//! Agent turn scheduler: gates how many agent turns run at once and
//! decides which queued turn runs next.
//!
//! Concurrent agent turns are the scarce resource — you do not want 20
//! provider processes running tools against one repo at once — so every
//! `agent_send_turn` goes through one app-wide [`AgentScheduler`]
//! ([`crate::runtime::Runtime::start`] builds it for both shells). The
//! scheduler is provider-agnostic: it is generic over an injected
//! `executor` closure that owns everything provider-specific (looking up
//! the [`crate::agent::adapter::AgentSession`], `send_turn`, awaiting the
//! turn's settlement, emitting the `agent_*` family). The scheduler itself
//! only answers "may this turn start now, and which one goes first?";
//! `execute_turn` is the production executor that runtime hands it.
//!
//! ## Admission rules
//!
//! A queued request is **admissible** when no other turn for the same
//! worker is currently running. Among admissible requests, the highest
//! [`TurnPriority`] wins, then the oldest (FIFO within a priority). A
//! request is dispatched only while fewer turns run than the concurrency
//! cap AND it is admissible, so:
//!
//! - **One turn per worker at a time.** Follow-ups queued for a busy
//!   worker wait in the queue *without* counting against the cap, so they
//!   never starve other workers' turns.
//! - **Priority is decided at dispatch time.** The dispatch loop drains
//!   the intake channel before it starts a turn, so a `Critical` request
//!   that arrives while `Low` requests wait is considered for the very
//!   next free slot.
//! - **No preemption.** A running turn is never cancelled to make room;
//!   a `Critical` request still waits for a running turn to finish, and a
//!   lowered cap takes effect as running turns finish.
//!
//! Backpressure is on the number of requests waiting to be dispatched:
//! [`AgentScheduler::enqueue`] returns [`AppError::QueueFull`] once
//! [`AGENT_TURN_QUEUE_CAPACITY`] requests are queued.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use uuid::Uuid;

use super::AgentTurnStatus;
use super::adapter::TurnInput;
use super::registry::AgentSessionRegistry;
use crate::error::AppError;
use crate::events::{AgentTurnSettledPayload, EventSink, SwarmEvent};

/// Maximum number of turns that may wait for dispatch at once.
pub const AGENT_TURN_QUEUE_CAPACITY: usize = 256;

/// Lowest accepted live agent-turn concurrency limit
/// ([`AgentScheduler::set_concurrency`] / the `set_agent_concurrency`
/// command). Smaller values are clamped up to it.
pub const MIN_AGENT_CONCURRENCY: u32 = 1;
/// Highest accepted live agent-turn concurrency limit — beyond this,
/// running more concurrent provider processes against one repo is almost
/// certainly a misconfiguration (mirrors
/// `worker::registry::MAX_MAX_WORKERS`'s reasoning for a different
/// resource). Larger values are clamped down to it.
pub const MAX_AGENT_CONCURRENCY: u32 = 16;

/// Priority levels for scheduled agent turns, lowest to highest.
///
/// Wire form is camelCase (`"low"`, `"normal"`, `"high"`, `"critical"`).
#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "camelCase")]
pub enum TurnPriority {
    /// Lowest priority, dispatched last.
    Low,
    /// Default priority level.
    #[default]
    Normal,
    /// Elevated priority, dispatched before Normal and Low.
    High,
    /// Highest priority, dispatched before all others.
    Critical,
}

/// One agent turn awaiting dispatch.
#[derive(Debug, Clone)]
pub struct AgentTurnRequest {
    /// UUID of the worker whose session this turn is sent to.
    pub worker_id: Uuid,
    /// The turn's input.
    pub turn: TurnInput,
    /// Queue priority level.
    pub priority: TurnPriority,
}

/// Configuration for the agent-turn scheduler.
///
/// # Defaults
///
/// | Field              | Default |
/// |--------------------|---------|
/// | `concurrent_limit` | 3       |
#[derive(Debug, Clone)]
pub struct AgentSchedulerConfig {
    /// Maximum number of concurrently running agent turns, clamped to
    /// [`MIN_AGENT_CONCURRENCY`]`..=`[`MAX_AGENT_CONCURRENCY`].
    pub concurrent_limit: usize,
}

impl Default for AgentSchedulerConfig {
    fn default() -> Self {
        Self {
            concurrent_limit: 3,
        }
    }
}

/// The turn slots at one moment, for `list_agent_sessions`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnSlots {
    /// The concurrency cap ([`AgentScheduler::set_concurrency`]).
    pub limit: usize,
    /// Turns holding a slot.
    pub running: usize,
    /// Turns waiting for one, or for their worker's running turn.
    pub queued: usize,
}

/// Clamps a requested concurrency limit into the accepted range — a
/// limit of `0` would stall every queued turn forever.
fn clamp_limit(limit: usize) -> usize {
    limit.clamp(
        MIN_AGENT_CONCURRENCY as usize,
        MAX_AGENT_CONCURRENCY as usize,
    )
}

/// Priority queue + concurrency gate for agent turns.
///
/// ```text
/// enqueue() ──intake channel──> dispatch loop ──> JoinSet::spawn(executor(request))
///                                 │  pending queue (priority, FIFO)
///                                 │  busy workers (one turn each)
///                                 └  running turns < cap (watch channel)
/// ```
pub struct AgentScheduler {
    /// Intake for new requests. Unbounded: the bound is `queued`.
    sender: mpsc::UnboundedSender<AgentTurnRequest>,
    /// Requests accepted by [`Self::enqueue`] and not yet dispatched —
    /// the backpressure counter behind [`AppError::QueueFull`].
    queued: Arc<AtomicUsize>,
    /// Turns holding a slot; the dispatch loop writes it.
    running: Arc<AtomicUsize>,
    /// The concurrency cap in force. The dispatch loop holds the
    /// receiver: it starts a turn only while fewer than this many run, and
    /// a new value wakes it.
    limit: watch::Sender<usize>,
    /// Serializes changes to the persisted concurrency setting; see
    /// [`Self::lock_concurrency_setting`].
    concurrency_setting: tokio::sync::Mutex<()>,
}

impl AgentScheduler {
    /// Creates a scheduler and starts its dispatch loop, which runs each
    /// admitted [`AgentTurnRequest`] through `executor`.
    ///
    /// # Executor contract
    ///
    /// `executor` owns everything provider-specific: looking up the
    /// target [`crate::agent::adapter::AgentSession`], calling
    /// `send_turn`, and emitting the resulting `agent_*` events
    /// (including a terminal `agent_turn_settled` when dispatch itself
    /// fails). Its future **must not resolve before the turn has
    /// settled** — i.e. it must await
    /// [`crate::agent::adapter::AgentSession::await_turn_completion`].
    /// A turn counts against the concurrency cap (and holds the worker's
    /// one-turn slot) from its spawn until the dispatch loop reaps it
    /// after that future resolves; a future that resolved at
    /// `send_turn`'s return would bound nothing, since `send_turn` only
    /// proves the provider *accepted* the turn.
    ///
    /// The scheduler never runs two executor futures for the same
    /// `worker_id` at once, so an executor needs no locking of its own
    /// to keep one worker's turns from racing into `AgentSessionBusy`.
    ///
    /// Must be called from within a Tokio runtime (it spawns the
    /// dispatch loop).
    pub fn new<F, Fut>(config: AgentSchedulerConfig, executor: F) -> Self
    where
        F: Fn(AgentTurnRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let (sender, receiver) = mpsc::unbounded_channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let running = Arc::new(AtomicUsize::new(0));
        let (limit, limit_receiver) = watch::channel(clamp_limit(config.concurrent_limit));

        tokio::spawn(dispatch_loop(
            receiver,
            queued.clone(),
            running.clone(),
            limit_receiver,
            executor,
        ));

        Self {
            sender,
            queued,
            running,
            limit,
            concurrency_setting: tokio::sync::Mutex::new(()),
        }
    }

    /// Adjusts the live concurrency cap, clamped to
    /// [`MIN_AGENT_CONCURRENCY`]`..=`[`MAX_AGENT_CONCURRENCY`].
    ///
    /// The cap is one value the dispatch loop reads before each round of
    /// dispatching, and it starts a turn only while fewer than that many
    /// run. An increase admits queued turns as soon as the loop wakes; a
    /// decrease starts nothing new until the running count is below the
    /// new cap, and cancels no running turn. A call that leaves the
    /// (clamped) cap unchanged does not wake the loop.
    pub fn set_concurrency(&self, new_limit: usize) {
        let new_limit = clamp_limit(new_limit);
        self.limit.send_if_modified(|limit| {
            let changed = *limit != new_limit;
            *limit = new_limit;
            changed
        });
    }

    /// Locks the concurrency setting for one change: hold the guard
    /// across persisting the new limit and [`Self::set_concurrency`].
    /// Changes made through `set_agent_concurrency` then never leave the
    /// file and the live cap disagreeing (`write_config` can still write
    /// the key without applying it), and they apply in the order they
    /// reach this lock: tokio's `Mutex` hands it out in request order
    /// ("Tokio's Mutex operates on a guaranteed FIFO basis", the
    /// [`tokio::sync::Mutex`] docs).
    pub async fn lock_concurrency_setting(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.concurrency_setting.lock().await
    }

    /// The concurrency cap in force: the last limit
    /// [`Self::set_concurrency`] applied (clamped), or the configured one.
    pub fn concurrency(&self) -> usize {
        *self.limit.borrow()
    }

    /// The turn slots now. A turn on its way from the queue to a slot may be
    /// counted in both for an instant, never in neither: the dispatch loop
    /// adds it to `running` before it takes it out of `queued`, and this
    /// reads the two in the opposite order.
    pub fn slots(&self) -> TurnSlots {
        let queued = self.queued.load(AtomicOrdering::SeqCst);
        let running = self.running.load(AtomicOrdering::SeqCst);
        TurnSlots {
            limit: self.concurrency(),
            running,
            queued,
        }
    }

    /// Queues an agent turn for dispatch. Non-blocking.
    ///
    /// # Errors
    ///
    /// * [`AppError::QueueFull`] — [`AGENT_TURN_QUEUE_CAPACITY`]
    ///   requests are already waiting for dispatch.
    /// * [`AppError::ChannelClosed`] — the dispatch loop is gone (its
    ///   runtime shut down).
    pub fn enqueue(&self, request: AgentTurnRequest) -> Result<(), AppError> {
        self.queued
            .try_update(AtomicOrdering::SeqCst, AtomicOrdering::SeqCst, |n| {
                (n < AGENT_TURN_QUEUE_CAPACITY).then_some(n + 1)
            })
            .map_err(|_| AppError::QueueFull {
                capacity: AGENT_TURN_QUEUE_CAPACITY,
            })?;
        self.sender.send(request).map_err(|_| {
            self.queued.fetch_sub(1, AtomicOrdering::SeqCst);
            AppError::ChannelClosed("agent turn queue channel closed".to_string())
        })
    }
}

/// A queued request plus its arrival order.
#[derive(Debug)]
struct Pending {
    request: AgentTurnRequest,
    sequence: u64,
}

impl Pending {
    /// Dispatch rank: higher priority first, then lower sequence (FIFO).
    fn rank(&self) -> (TurnPriority, Reverse<u64>) {
        (self.request.priority, Reverse(self.sequence))
    }
}

/// Index of the best admissible request in `pending` — the highest
/// rank whose worker has no running turn — or `None` if every queued
/// request belongs to a busy worker. A linear scan: the queue is bounded
/// by [`AGENT_TURN_QUEUE_CAPACITY`].
fn next_admissible(pending: &[Pending], busy: &HashSet<Uuid>) -> Option<usize> {
    pending
        .iter()
        .enumerate()
        .filter(|(_, p)| !busy.contains(&p.request.worker_id))
        .max_by_key(|(_, p)| p.rank())
        .map(|(index, _)| index)
}

/// The scheduler's single dispatch task: drains the intake channel into
/// the pending queue, starts admissible requests while fewer turns run
/// than the cap in `limit`, and reaps finished turns (freeing their
/// worker's slot — also when an executor panicked). Exits once the
/// intake channel has closed and every queued and running turn is done.
///
/// This loop is the only place that starts or reaps a turn, so its
/// `running` set is the running count: a turn counts from its spawn
/// until it is reaped. `running_turns` tells [`AgentScheduler::slots`]
/// that count; nothing here reads it. The cap is one value read once per pass, so a
/// change from another thread applies whole on the next pass: there is
/// no half-applied resize for a dispatch to slip through.
#[tracing::instrument(skip_all, fields(initial_limit = *limit.borrow()))]
async fn dispatch_loop<F, Fut>(
    mut receiver: mpsc::UnboundedReceiver<AgentTurnRequest>,
    queued: Arc<AtomicUsize>,
    running_turns: Arc<AtomicUsize>,
    mut limit: watch::Receiver<usize>,
    executor: F,
) where
    F: Fn(AgentTurnRequest) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let mut pending: Vec<Pending> = Vec::new();
    let mut next_sequence: u64 = 0;
    let mut busy: HashSet<Uuid> = HashSet::new();
    let mut running: JoinSet<()> = JoinSet::new();
    let mut running_workers: HashMap<tokio::task::Id, Uuid> = HashMap::new();
    let mut intake_open = true;

    tracing::info!(
        capacity = AGENT_TURN_QUEUE_CAPACITY,
        "agent turn scheduler dispatch loop started"
    );

    loop {
        if !intake_open && pending.is_empty() && running.is_empty() {
            break;
        }

        // Wake on a new request, a finished turn or a new cap. Once the
        // `AgentScheduler` is gone, `changed` returns `Err` and that
        // branch is disabled; the intake closes at the same moment, since
        // the scheduler owns both senders. `biased` only fixes the polling
        // order; dispatch order comes from the queue below.
        tokio::select! {
            biased;
            request = receiver.recv(), if intake_open => match request {
                Some(request) => {
                    pending.push(Pending { request, sequence: next_sequence });
                    next_sequence += 1;
                }
                None => {
                    tracing::info!("agent turn queue channel closed; draining queued and running turns");
                    intake_open = false;
                }
            },
            Some(joined) = running.join_next_with_id(), if !running.is_empty() => {
                running_turns.fetch_sub(1, AtomicOrdering::SeqCst);
                let (id, failure) = match joined {
                    Ok((id, ())) => (id, None),
                    Err(e) => (e.id(), Some(e)),
                };
                let worker_id = running_workers.remove(&id);
                if let Some(e) = failure {
                    tracing::error!(
                        ?worker_id,
                        error = %e,
                        "agent turn executor panicked or was cancelled"
                    );
                }
                if let Some(worker_id) = worker_id {
                    busy.remove(&worker_id);
                }
            },
            Ok(()) = limit.changed() => {},
            // Unreachable: with the intake closed and nothing running,
            // every queued request is admissible and the cap is at least
            // 1, so the previous pass dispatched one (or the loop already
            // exited above) — kept so `select!` can never panic.
            else => break,
        }

        // Every request already in the intake channel joins the queue
        // before anything starts — that is what makes dispatch order
        // follow priority rather than arrival order. The intake cannot
        // starve dispatch: `enqueue` stops accepting at
        // `AGENT_TURN_QUEUE_CAPACITY`.
        while let Ok(request) = receiver.try_recv() {
            pending.push(Pending {
                request,
                sequence: next_sequence,
            });
            next_sequence += 1;
        }

        let cap = *limit.borrow();
        while running.len() < cap
            && let Some(index) = next_admissible(&pending, &busy)
        {
            let Pending { request, .. } = pending.swap_remove(index);
            running_turns.fetch_add(1, AtomicOrdering::SeqCst);
            queued.fetch_sub(1, AtomicOrdering::SeqCst);
            let worker_id = request.worker_id;
            busy.insert(worker_id);
            let handle = running.spawn(executor(request));
            running_workers.insert(handle.id(), worker_id);
        }
    }
    tracing::info!("agent turn scheduler dispatch loop stopped");
}

/// The scheduler's executor: runs one queued turn on the worker's live
/// session, holding that worker's turn lock for the whole turn. The
/// scheduler already starts at most one turn per worker, so on that path
/// the lock is never contended; it keeps this function correct on its
/// own, so a caller that runs it outside the scheduler serializes behind
/// a running turn instead of racing into [`AppError::AgentSessionBusy`].
/// A turn that cannot start (no session, or rejected) still gets its
/// terminal `agent_turn_settled` receipt, synthesized here.
pub(crate) async fn execute_turn(
    sessions: AgentSessionRegistry,
    sink: EventSink,
    request: AgentTurnRequest,
) {
    let turn_lock = sessions.turn_lock(&request.worker_id);
    let _guard = turn_lock.lock().await;

    let dispatch_error = match sessions.get(&request.worker_id) {
        Ok(session) => match session.send_turn(request.turn).await {
            Ok(turn_id) => {
                if let Err(e) = session.await_turn_completion(turn_id).await {
                    tracing::warn!(
                        worker_id = %request.worker_id,
                        error = %e,
                        "agent turn dispatch: await_turn_completion failed"
                    );
                }
                None
            }
            Err(e) => Some(format!("Turn Rejected: {e}")),
        },
        Err(e) => Some(format!("No Live Session For This Worker: {e}")),
    };

    if let Some(error) = dispatch_error {
        tracing::warn!(worker_id = %request.worker_id, %error, "agent turn dispatch failed; synthesizing a terminal receipt");
        sink.emit(SwarmEvent::AgentTurnSettled(AgentTurnSettledPayload {
            worker_id: request.worker_id,
            turn_id: Uuid::new_v4().to_string(),
            status: AgentTurnStatus::Error,
            error: Some(error),
            cost_usd: None,
            usage: None,
            duration_ms: 0,
            num_turns: None,
            cancelled: None,
            request_id: None,
        }));
    }
}

#[cfg(test)]
mod tests {
    use std::assert_matches;
    use std::time::Duration;

    use tokio::sync::Notify;

    use super::*;
    use crate::test_support::wait_for;

    fn make_request(worker_id: Uuid, priority: TurnPriority) -> AgentTurnRequest {
        make_labeled(worker_id, priority, "test")
    }

    fn make_labeled(worker_id: Uuid, priority: TurnPriority, label: &str) -> AgentTurnRequest {
        AgentTurnRequest {
            worker_id,
            turn: TurnInput {
                prompt: label.to_string(),
            },
            priority,
        }
    }

    /// An executor whose turns log `"<prompt>:start"`, then block until
    /// the test releases them (`Notify::notify_waiters` wakes every
    /// currently-blocked turn), then log `"<prompt>:end"`.
    struct Gated {
        scheduler: AgentScheduler,
        in_flight: Arc<AtomicUsize>,
        release: Arc<Notify>,
        log: Arc<parking_lot::Mutex<Vec<String>>>,
    }

    fn gated_scheduler(concurrent_limit: usize) -> Gated {
        let in_flight = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(Notify::new());
        let log = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let scheduler = AgentScheduler::new(AgentSchedulerConfig { concurrent_limit }, {
            let in_flight = in_flight.clone();
            let release = release.clone();
            let log = log.clone();
            move |request: AgentTurnRequest| {
                let in_flight = in_flight.clone();
                let release = release.clone();
                let log = log.clone();
                async move {
                    // Register as a waiter BEFORE announcing the start, so
                    // a release fired right after a test observes the start
                    // is never lost.
                    let mut released = std::pin::pin!(release.notified());
                    released.as_mut().enable();
                    log.lock().push(format!("{}:start", request.turn.prompt));
                    in_flight.fetch_add(1, AtomicOrdering::SeqCst);
                    released.await;
                    in_flight.fetch_sub(1, AtomicOrdering::SeqCst);
                    log.lock().push(format!("{}:end", request.turn.prompt));
                }
            }
        });
        Gated {
            scheduler,
            in_flight,
            release,
            log,
        }
    }

    impl Gated {
        fn in_flight(&self) -> usize {
            self.in_flight.load(AtomicOrdering::SeqCst)
        }

        fn started(&self) -> Vec<String> {
            self.log
                .lock()
                .iter()
                .filter_map(|entry| entry.strip_suffix(":start").map(str::to_string))
                .collect()
        }

        /// Releases turns until none is running and the queue is empty.
        async fn drain(&self) {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            while self.in_flight() > 0 || self.scheduler.queued.load(AtomicOrdering::SeqCst) > 0 {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "turns never drained"
                );
                self.release.notify_waiters();
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
    }

    // ── Admission: priority, FIFO, per-worker exclusivity ─────────────

    #[test]
    fn test_next_admissible_prefers_priority_then_fifo_and_skips_busy_workers() {
        let (a, b, c) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let pending = vec![
            Pending {
                request: make_request(a, TurnPriority::Normal),
                sequence: 0,
            },
            Pending {
                request: make_request(b, TurnPriority::High),
                sequence: 1,
            },
            Pending {
                request: make_request(c, TurnPriority::High),
                sequence: 2,
            },
        ];
        let mut busy = HashSet::new();
        assert_eq!(
            next_admissible(&pending, &busy),
            Some(1),
            "highest priority, oldest first"
        );
        busy.insert(b);
        assert_eq!(next_admissible(&pending, &busy), Some(2));
        busy.insert(c);
        assert_eq!(next_admissible(&pending, &busy), Some(0));
        busy.insert(a);
        assert_eq!(next_admissible(&pending, &busy), None);
    }

    /// Requests queued behind a running turn dispatch by priority, then
    /// FIFO — decided when the running turn finishes, not when they
    /// arrived. The release below races the requests still sitting in the
    /// intake channel; the dispatch loop must queue them all first.
    #[tokio::test(start_paused = true)]
    async fn test_live_scheduler_dispatches_by_priority_then_fifo() {
        let gated = gated_scheduler(1);
        gated
            .scheduler
            .enqueue(make_labeled(Uuid::new_v4(), TurnPriority::Low, "first"))
            .unwrap();
        wait_for("first turn running", || {
            (gated.in_flight() == 1).then_some(())
        })
        .await;

        for (priority, label) in [
            (TurnPriority::Low, "low"),
            (TurnPriority::Critical, "critical"),
            (TurnPriority::Normal, "normal-1"),
            (TurnPriority::High, "high"),
            (TurnPriority::Normal, "normal-2"),
        ] {
            gated
                .scheduler
                .enqueue(make_labeled(Uuid::new_v4(), priority, label))
                .unwrap();
        }

        gated.drain().await;
        assert_eq!(
            gated.started(),
            ["first", "critical", "high", "normal-1", "normal-2", "low"]
        );
    }

    /// Follow-ups queued for a busy worker must not count against the
    /// cap, so another worker's turn starts while they wait (head-of-line
    /// blocking regression).
    #[tokio::test(start_paused = true)]
    async fn test_queued_follow_ups_for_one_worker_do_not_starve_other_workers() {
        let gated = gated_scheduler(2);
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        for label in ["a1", "a2", "a3"] {
            gated
                .scheduler
                .enqueue(make_labeled(a, TurnPriority::Normal, label))
                .unwrap();
        }
        gated
            .scheduler
            .enqueue(make_labeled(b, TurnPriority::Normal, "b1"))
            .unwrap();

        wait_for("a1 and b1 running together", || {
            (gated.in_flight() == 2).then_some(())
        })
        .await;
        assert_eq!(
            gated.started(),
            ["a1", "b1"],
            "worker A's follow-ups must wait without taking a slot; B runs beside A1"
        );

        gated.drain().await;
        let log = gated.log.lock().clone();
        let position = |entry: &str| log.iter().position(|e| e == entry).unwrap();
        assert!(position("a1:end") < position("a2:start"));
        assert!(position("a2:end") < position("a3:start"));
    }

    // ── Turn slots ────────────────────────────────────────────────

    /// Queued, dispatched, finished and capped, as the list reports it.
    #[tokio::test(start_paused = true)]
    async fn test_slots_counts_running_and_queued_turns() {
        let gated = gated_scheduler(2);
        let slots = |running, queued| TurnSlots {
            limit: 2,
            running,
            queued,
        };
        assert_eq!(gated.scheduler.slots(), slots(0, 0));

        let busy = Uuid::new_v4();
        for worker in [busy, busy, Uuid::new_v4(), Uuid::new_v4()] {
            gated
                .scheduler
                .enqueue(make_request(worker, TurnPriority::Normal))
                .unwrap();
        }
        wait_for("two turns running", || {
            (gated.in_flight() == 2).then_some(())
        })
        .await;
        assert_eq!(gated.scheduler.slots(), slots(2, 2));

        gated.drain().await;
        wait_for("every slot free", || {
            (gated.scheduler.slots() == slots(0, 0)).then_some(())
        })
        .await;
        gated.scheduler.set_concurrency(5);
        assert_eq!(gated.scheduler.slots().limit, 5);
    }

    /// A turn whose executor panics gives its slot back.
    #[tokio::test(start_paused = true)]
    async fn test_slots_forget_a_turn_that_panicked() {
        let config = AgentSchedulerConfig {
            concurrent_limit: 1,
        };
        let scheduler = AgentScheduler::new(config, |request: AgentTurnRequest| async move {
            assert!(request.worker_id.is_nil(), "the executor panics");
        });
        scheduler
            .enqueue(make_request(Uuid::new_v4(), TurnPriority::Normal))
            .unwrap();
        wait_for("the slot is free again", || {
            let TurnSlots {
                running, queued, ..
            } = scheduler.slots();
            (running == 0 && queued == 0).then_some(())
        })
        .await;
    }

    // ── Backpressure ──────────────────────────────────────────────────

    #[tokio::test(start_paused = true)]
    async fn test_enqueue_returns_queue_full_once_capacity_requests_are_waiting() {
        let gated = gated_scheduler(1);
        let worker = Uuid::new_v4();
        gated
            .scheduler
            .enqueue(make_request(worker, TurnPriority::Normal))
            .unwrap();
        wait_for("first turn running", || {
            (gated.in_flight() == 1).then_some(())
        })
        .await;

        for _ in 0..AGENT_TURN_QUEUE_CAPACITY {
            gated
                .scheduler
                .enqueue(make_request(worker, TurnPriority::Normal))
                .expect("capacity not reached yet");
        }
        let overflow = gated
            .scheduler
            .enqueue(make_request(worker, TurnPriority::Normal));
        assert_matches!(
            overflow,
            Err(AppError::QueueFull {
                capacity: AGENT_TURN_QUEUE_CAPACITY
            }),
            "got {overflow:?}"
        );

        gated.drain().await;
        gated
            .scheduler
            .enqueue(make_request(worker, TurnPriority::Normal))
            .expect("capacity is available again once the queue drains");
        gated.drain().await;
    }

    #[test]
    fn test_enqueue_after_the_runtime_is_gone_returns_channel_closed() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let scheduler = runtime.block_on(async {
            AgentScheduler::new(AgentSchedulerConfig::default(), |_req| async {})
        });
        drop(runtime);

        let result = scheduler.enqueue(make_request(Uuid::new_v4(), TurnPriority::Normal));
        assert_matches!(result, Err(AppError::ChannelClosed(_)), "got {result:?}");
        assert_eq!(
            scheduler.queued.load(AtomicOrdering::SeqCst),
            0,
            "a rejected request must not leak queue capacity"
        );
    }

    // ── Executor failure ──────────────────────────────────────────────

    /// A panicking executor still stops counting as running and frees its
    /// worker's slot — otherwise a limit-1 scheduler would stall forever.
    #[tokio::test(start_paused = true)]
    async fn test_panicking_executor_frees_its_running_slot_and_worker_slot() {
        let completed = Arc::new(AtomicUsize::new(0));
        let scheduler = AgentScheduler::new(
            AgentSchedulerConfig {
                concurrent_limit: 1,
            },
            {
                let completed = completed.clone();
                move |request: AgentTurnRequest| {
                    let completed = completed.clone();
                    async move {
                        assert_ne!(request.turn.prompt, "boom", "deliberate executor panic");
                        completed.fetch_add(1, AtomicOrdering::SeqCst);
                    }
                }
            },
        );
        let worker = Uuid::new_v4();
        scheduler
            .enqueue(make_labeled(worker, TurnPriority::Normal, "boom"))
            .unwrap();
        scheduler
            .enqueue(make_labeled(worker, TurnPriority::Normal, "after"))
            .unwrap();
        wait_for("the turn after the panic ran", || {
            (completed.load(AtomicOrdering::SeqCst) == 1).then_some(())
        })
        .await;
    }

    // ── Concurrency limit ─────────────────────────────────────────────

    /// The scheduler reaches, and never exceeds, the concurrency limit.
    #[tokio::test(start_paused = true)]
    async fn test_scheduler_reaches_but_never_exceeds_the_concurrency_limit() {
        let gated = gated_scheduler(2);
        for _ in 0..5 {
            gated
                .scheduler
                .enqueue(make_request(Uuid::new_v4(), TurnPriority::Normal))
                .unwrap();
        }
        wait_for("two turns running", || {
            (gated.in_flight() == 2).then_some(())
        })
        .await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(gated.in_flight(), 2, "must not exceed the limit");
        gated.drain().await;
        assert_eq!(gated.started().len(), 5);
    }

    #[tokio::test(start_paused = true)]
    async fn test_zero_limits_are_clamped_instead_of_stalling_forever() {
        let gated = gated_scheduler(0);
        assert_eq!(gated.scheduler.concurrency(), 1);
        gated
            .scheduler
            .enqueue(make_request(Uuid::new_v4(), TurnPriority::Normal))
            .unwrap();
        wait_for("a turn runs at a clamped limit", || {
            (gated.in_flight() == 1).then_some(())
        })
        .await;
        gated.drain().await;

        gated.scheduler.set_concurrency(0);
        assert_eq!(gated.scheduler.concurrency(), 1);
        gated.scheduler.set_concurrency(usize::MAX);
        assert_eq!(
            gated.scheduler.concurrency(),
            MAX_AGENT_CONCURRENCY as usize
        );
    }

    /// Raising the live limit wakes the dispatch loop, which admits an
    /// already-queued turn at once.
    #[tokio::test(start_paused = true)]
    async fn test_set_concurrency_increase_admits_a_queued_turn_immediately() {
        let gated = gated_scheduler(1);
        for _ in 0..2 {
            gated
                .scheduler
                .enqueue(make_request(Uuid::new_v4(), TurnPriority::Normal))
                .unwrap();
        }
        wait_for("first turn running", || {
            (gated.in_flight() == 1).then_some(())
        })
        .await;
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(gated.in_flight(), 1, "the second turn must still be queued");

        gated.scheduler.set_concurrency(2);
        assert_eq!(gated.scheduler.concurrency(), 2);
        wait_for("second turn admitted", || {
            (gated.in_flight() == 2).then_some(())
        })
        .await;
        gated.drain().await;
    }

    /// Shrinking the limit while every slot is taken cancels nothing and
    /// starts nothing: the queued turns wait until the running count is
    /// below the new cap, and from then on at most that many run.
    #[tokio::test(start_paused = true)]
    async fn test_set_concurrency_decrease_under_full_load_is_realized_on_release() {
        let gated = gated_scheduler(3);
        for _ in 0..3 {
            gated
                .scheduler
                .enqueue(make_request(Uuid::new_v4(), TurnPriority::Normal))
                .unwrap();
        }
        wait_for("every slot taken", || {
            (gated.in_flight() == 3).then_some(())
        })
        .await;
        for _ in 0..3 {
            gated
                .scheduler
                .enqueue(make_request(Uuid::new_v4(), TurnPriority::Normal))
                .unwrap();
        }

        gated.scheduler.set_concurrency(1);
        assert_eq!(gated.scheduler.concurrency(), 1);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(gated.in_flight(), 3, "a decrease cancels no running turn");
        assert_eq!(gated.started().len(), 3, "and starts nothing new");

        // Release the three running turns at once: of the three queued,
        // only one may start under the new cap.
        gated.release.notify_waiters();
        wait_for("the first queued turn running", || {
            (gated.started().len() == 4).then_some(())
        })
        .await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(gated.in_flight(), 1, "the new cap of 1 is in effect");
        assert_eq!(gated.started().len(), 4);
        gated.drain().await;
        assert_eq!(gated.started().len(), 6);
    }

    /// A decrease applied while nothing runs is in effect for the very
    /// next dispatch.
    #[tokio::test(start_paused = true)]
    async fn test_set_concurrency_decrease_while_idle_applies_synchronously() {
        let gated = gated_scheduler(3);
        gated.scheduler.set_concurrency(1);
        assert_eq!(gated.scheduler.concurrency(), 1);
        for _ in 0..2 {
            gated
                .scheduler
                .enqueue(make_request(Uuid::new_v4(), TurnPriority::Normal))
                .unwrap();
        }
        wait_for("one turn running", || {
            (gated.in_flight() == 1).then_some(())
        })
        .await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(
            gated.in_flight(),
            1,
            "the new limit of 1 is already in effect"
        );
        gated.drain().await;
    }

    /// Three down/up cycles while the original turns never finish — peak
    /// concurrency must never exceed the configured limit at any point in
    /// the transition, and a turn queued meanwhile waits for a free slot.
    #[tokio::test(start_paused = true)]
    async fn test_set_concurrency_down_up_cycles_under_full_load_never_exceed_the_configured_peak()
    {
        let limit = 4;
        let gated = gated_scheduler(limit);
        let peak = AtomicUsize::new(0);
        let sample = |peak: &AtomicUsize| {
            peak.fetch_max(gated.in_flight(), AtomicOrdering::SeqCst);
        };

        for _ in 0..limit {
            gated
                .scheduler
                .enqueue(make_request(Uuid::new_v4(), TurnPriority::Normal))
                .unwrap();
        }
        wait_for("every slot taken", || {
            (gated.in_flight() == limit).then_some(())
        })
        .await;
        sample(&peak);

        for _ in 0..3 {
            gated.scheduler.set_concurrency(1);
            sample(&peak);
            gated.scheduler.set_concurrency(limit);
            sample(&peak);
            gated
                .scheduler
                .enqueue(make_request(Uuid::new_v4(), TurnPriority::Normal))
                .unwrap();
            tokio::time::sleep(Duration::from_millis(30)).await;
            sample(&peak);
        }

        assert!(
            peak.load(AtomicOrdering::SeqCst) <= limit,
            "peak concurrency {} exceeded the configured limit {limit}",
            peak.load(AtomicOrdering::SeqCst)
        );
        assert_eq!(gated.started().len(), limit, "the queued turns still wait");
        gated.drain().await;
        assert_eq!(gated.scheduler.concurrency(), limit);
        assert_eq!(gated.started().len(), limit + 3);
    }

    /// Setting the cap in force leaves it unchanged and does not wake the
    /// dispatch loop.
    #[tokio::test(start_paused = true)]
    async fn test_set_concurrency_same_limit_is_a_no_op() {
        let scheduler = AgentScheduler::new(
            AgentSchedulerConfig {
                concurrent_limit: 4,
            },
            |_req: AgentTurnRequest| async {},
        );
        let observer = scheduler.limit.subscribe();
        scheduler.set_concurrency(4);
        assert_eq!(scheduler.concurrency(), 4);
        assert!(!observer.has_changed().unwrap());
    }

    /// Decreases racing increases on other threads never let more turns
    /// run than the highest cap ever set, however the two calls
    /// interleave with each other and with finishing turns.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_resizes_racing_on_other_threads_never_exceed_the_highest_cap() {
        const CAP: usize = 4;
        const TURNS: usize = 20_000;
        let in_flight = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let done = Arc::new(AtomicUsize::new(0));
        let scheduler = Arc::new(AgentScheduler::new(
            AgentSchedulerConfig {
                concurrent_limit: CAP,
            },
            {
                let (in_flight, peak, done) = (in_flight.clone(), peak.clone(), done.clone());
                move |_request: AgentTurnRequest| {
                    let (in_flight, peak, done) = (in_flight.clone(), peak.clone(), done.clone());
                    async move {
                        let now = in_flight.fetch_add(1, AtomicOrdering::SeqCst) + 1;
                        peak.fetch_max(now, AtomicOrdering::SeqCst);
                        for _ in 0..8 {
                            tokio::task::yield_now().await;
                        }
                        in_flight.fetch_sub(1, AtomicOrdering::SeqCst);
                        done.fetch_add(1, AtomicOrdering::SeqCst);
                    }
                }
            },
        ));
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let setters: Vec<_> = [1, CAP]
            .into_iter()
            .map(|cap| {
                let (scheduler, stop) = (scheduler.clone(), stop.clone());
                std::thread::spawn(move || {
                    while !stop.load(AtomicOrdering::SeqCst) {
                        scheduler.set_concurrency(cap);
                    }
                })
            })
            .collect();

        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        let mut enqueued = 0;
        while enqueued < TURNS
            && peak.load(AtomicOrdering::SeqCst) <= CAP
            && std::time::Instant::now() < deadline
        {
            match scheduler.enqueue(make_request(Uuid::new_v4(), TurnPriority::Normal)) {
                Ok(()) => enqueued += 1,
                Err(_) => tokio::task::yield_now().await,
            }
        }
        while done.load(AtomicOrdering::SeqCst) < enqueued
            && peak.load(AtomicOrdering::SeqCst) <= CAP
            && std::time::Instant::now() < deadline
        {
            tokio::task::yield_now().await;
        }
        stop.store(true, AtomicOrdering::SeqCst);
        for setter in setters {
            setter.join().unwrap();
        }
        assert!(
            peak.load(AtomicOrdering::SeqCst) <= CAP,
            "{} turns ran at once under a cap that never exceeded {CAP}",
            peak.load(AtomicOrdering::SeqCst)
        );
        assert_eq!(
            done.load(AtomicOrdering::SeqCst),
            enqueued,
            "the scheduler stalled before every turn finished"
        );
        assert_eq!(enqueued, TURNS);
    }

    // ── Wire shape ────────────────────────────────────────────────────

    #[test]
    fn test_turn_priority_orders_low_to_critical_defaults_to_normal_and_is_camel_case() {
        assert!(TurnPriority::Low < TurnPriority::Normal);
        assert!(TurnPriority::Normal < TurnPriority::High);
        assert!(TurnPriority::High < TurnPriority::Critical);
        assert_eq!(TurnPriority::default(), TurnPriority::Normal);
        assert_eq!(
            serde_json::to_string(&TurnPriority::Critical).unwrap(),
            "\"critical\""
        );
    }
}

#[cfg(test)]
mod execute_turn_tests {
    use super::*;
    use crate::agent::{
        AgentSession, AgentSessionSnapshot, BoxFuture, ExitSummary, PermissionDecision,
        PermissionId, SessionKey, TurnId,
    };

    /// An `AgentSession` whose `send_turn` accepts or rejects on demand
    /// and which records that its turn was awaited.
    struct StubSession {
        key: SessionKey,
        reject: bool,
        completed: Arc<std::sync::atomic::AtomicBool>,
    }

    impl StubSession {
        fn new(reject: bool) -> (Arc<Self>, Arc<std::sync::atomic::AtomicBool>) {
            let completed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let session = Arc::new(Self {
                key: "stub".to_owned(),
                reject,
                completed: Arc::clone(&completed),
            });
            (session, completed)
        }
    }

    impl AgentSession for StubSession {
        fn session_key(&self) -> &SessionKey {
            &self.key
        }

        fn snapshot(&self) -> Option<AgentSessionSnapshot> {
            None
        }

        fn send_turn(&self, _turn: TurnInput) -> BoxFuture<'_, Result<TurnId, AppError>> {
            let reject = self.reject;
            Box::pin(async move {
                if reject {
                    Err(AppError::AgentSessionBusy)
                } else {
                    Ok("t".to_owned())
                }
            })
        }
        fn await_turn_completion(&self, _turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
            self.completed.store(true, AtomicOrdering::SeqCst);
            Box::pin(async { Ok(()) })
        }
        fn cancel(&self, _turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
            Box::pin(async { Ok(()) })
        }
        fn respond_permission(
            &self,
            _req: PermissionId,
            _decision: PermissionDecision,
        ) -> BoxFuture<'_, Result<(), AppError>> {
            Box::pin(async { Ok(()) })
        }
        fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
            Box::pin(async {
                Ok(ExitSummary {
                    exit_code: Some(0),
                    signal: None,
                })
            })
        }
    }

    fn request(worker_id: Uuid) -> AgentTurnRequest {
        AgentTurnRequest {
            worker_id,
            turn: TurnInput {
                prompt: "p".to_owned(),
            },
            priority: TurnPriority::Normal,
        }
    }

    /// The terminal receipt `execute_turn` synthesized, if any.
    fn synthesized_receipt(
        rx: &std::sync::mpsc::Receiver<crate::events::WriterMsg>,
    ) -> AgentTurnSettledPayload {
        let SwarmEvent::AgentTurnSettled(payload) = rx.try_recv().unwrap().event else {
            panic!("expected an agent_turn_settled receipt");
        };
        payload
    }

    #[tokio::test]
    async fn test_execute_turn_without_a_live_session_synthesizes_an_error_receipt() {
        let (tx, rx) = std::sync::mpsc::channel();
        execute_turn(
            AgentSessionRegistry::new(),
            EventSink::new(tx),
            request(Uuid::new_v4()),
        )
        .await;
        let receipt = synthesized_receipt(&rx);
        assert_eq!(receipt.status, AgentTurnStatus::Error);
        assert!(
            receipt
                .error
                .unwrap()
                .starts_with("No Live Session For This Worker")
        );
    }

    #[tokio::test]
    async fn test_execute_turn_rejected_by_the_session_synthesizes_an_error_receipt() {
        let worker_id = Uuid::new_v4();
        let sessions = AgentSessionRegistry::new();
        let (session, completed) = StubSession::new(true);
        sessions
            .begin_attach(worker_id)
            .unwrap()
            .insert(session)
            .unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        execute_turn(sessions, EventSink::new(tx), request(worker_id)).await;
        let receipt = synthesized_receipt(&rx);
        assert_eq!(receipt.status, AgentTurnStatus::Error);
        assert!(receipt.error.unwrap().starts_with("Turn Rejected"));
        assert!(!completed.load(AtomicOrdering::SeqCst));
    }

    #[tokio::test]
    async fn test_execute_turn_accepted_by_the_session_awaits_it_and_emits_no_receipt() {
        let worker_id = Uuid::new_v4();
        let sessions = AgentSessionRegistry::new();
        let (session, completed) = StubSession::new(false);
        sessions
            .begin_attach(worker_id)
            .unwrap()
            .insert(session)
            .unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        execute_turn(sessions, EventSink::new(tx), request(worker_id)).await;
        assert!(completed.load(AtomicOrdering::SeqCst));
        assert!(rx.try_recv().is_err());
    }

    /// A turn dispatched while a kill holds its worker closing never
    /// reaches the session about to be shut down: it settles as an
    /// error receipt instead.
    #[tokio::test]
    async fn test_execute_turn_for_a_closing_worker_synthesizes_an_error_receipt() {
        let worker_id = Uuid::new_v4();
        let sessions = AgentSessionRegistry::new();
        let (session, completed) = StubSession::new(false);
        sessions
            .begin_attach(worker_id)
            .unwrap()
            .insert(session)
            .unwrap();
        let _closing = sessions.begin_close(worker_id).await;
        let (tx, rx) = std::sync::mpsc::channel();
        execute_turn(sessions, EventSink::new(tx), request(worker_id)).await;
        let receipt = synthesized_receipt(&rx);
        assert_eq!(receipt.status, AgentTurnStatus::Error);
        assert_eq!(
            receipt.error.unwrap(),
            format!(
                "No Live Session For This Worker: {}",
                AppError::WorkerClosing {
                    id: worker_id.to_string()
                }
            )
        );
        assert!(!completed.load(AtomicOrdering::SeqCst));
    }
}
