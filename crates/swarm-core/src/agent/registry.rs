//! Live provider-session registry.
//!
//! The Tauri-free counterpart to [`crate::worker::registry::WorkerRegistry`]
//! for the ephemeral, process-lifetime side of a worker's agent session:
//! a [`crate::agent::adapter::AgentSession`] trait object, keyed by
//! worker id. It holds only what is needed to reach the live child
//! process (send a turn, cancel, answer a permission request, shut
//! down), never a copy of the conversation transcript — that lives in the
//! provider's own session store and, normalized, in the event log.
//! Nothing here is persisted: after a restart the registry is empty. An
//! adapter whose [`crate::agent::adapter::Capabilities::resume`] is `true`
//! can rehydrate a conversation from a recorded session key through
//! [`crate::agent::adapter::AgentSpawnSpec::resume`], but no command
//! passes one today.
//!
//! The registry also owns each worker's lifecycle fence, which keeps a
//! kill from interleaving with a session attach or another session stop:
//! an attach holds an [`AttachPermit`] from before its handshake until it
//! has registered (or abandoned) its session, and runs the handshake
//! through [`AttachPermit::unless_closing`], which abandons it the moment
//! a kill begins; a send holds a [`SendPermit`]
//! ([`AgentSessionRegistry::begin_send`]) from before its message is
//! written down until the scheduler has it, one send of a worker at a
//! time, and soon stops waiting for the log once a kill begins; a stop holds a [`SessionStop`]
//! ([`AgentSessionRegistry::take_session`]) until the session's shutdown
//! has finished; and a kill ([`AgentSessionRegistry::begin_close`]) marks
//! the worker closing, waits for every attach and send permit to drop,
//! stops the session, then waits for every stop to finish
//! ([`AgentSessionRegistry::wait_stopped`]). While a worker is closing, a
//! new attach, a new send, a registration and a session lookup (so turn
//! dispatch, cancel and permission answers) fail with
//! [`AppError::WorkerClosing`].

use std::future::Future;
use std::ops::Deref;
use std::sync::Arc;

use dashmap::DashMap;
use dashmap::mapref::entry::Entry;
use tokio::sync::{OwnedMutexGuard, watch};
use uuid::Uuid;

use super::adapter::{AgentSession, AgentSessionSnapshot, ExitSummary};
use crate::error::AppError;
#[cfg(doc)]
use crate::events::EventSink;

/// One worker's lifecycle fence. Exists only while a kill is closing the
/// worker, an attach or a send is in flight or a session stop is running;
/// idle fences are removed.
#[derive(Default)]
struct Fence {
    /// Kills in progress. A count, so of two overlapping kills of one
    /// worker, the first to finish does not reopen it under the other.
    /// Every [`AttachPermit`] and [`SendPermit`] holds a receiver, and what
    /// it runs under its `unless_closing` is abandoned once the count leaves
    /// zero.
    closing: watch::Sender<usize>,
    /// Live [`AttachPermit`]s. A closer subscribes and waits for zero.
    attaches: watch::Sender<usize>,
    /// Sends that hold a [`SendPermit`] or wait for one. A closer waits for
    /// zero, as for `attaches`.
    sends: watch::Sender<usize>,
    /// Held by the one [`SendPermit`] of the worker. It lives as long as the
    /// fence, which `sends` keeps while anyone holds the lock or waits.
    sending: Arc<tokio::sync::Mutex<()>>,
    /// The sessions that live [`SessionStop`]s hold.
    /// [`AgentSessionRegistry::wait_stopped`] subscribes and waits until there
    /// is none.
    stopping: watch::Sender<Vec<Arc<dyn AgentSession>>>,
}

impl Fence {
    fn is_closing(&self) -> bool {
        *self.closing.borrow() > 0
    }

    fn is_idle(&self) -> bool {
        !self.is_closing()
            && *self.attaches.borrow() == 0
            && *self.sends.borrow() == 0
            && self.stopping.borrow().is_empty()
    }
}

/// Shuts a replaced session down in the background, so replacing a live
/// session never orphans its child process; the stop is released once
/// the shutdown is done. Without a Tokio runtime to run it on, the
/// session is dropped (and the stop released) with an error log.
fn shut_down_replaced(stop: SessionStop) {
    let worker_id = stop.worker_id;
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) => {
            runtime.spawn(async move {
                if let Err(e) = stop.shutdown().await {
                    tracing::warn!(%worker_id, error = %e, "shutting down a replaced agent session failed");
                }
            });
        }
        Err(_) => {
            tracing::error!(%worker_id, "no Tokio runtime to shut down a replaced agent session; dropping it");
        }
    }
}

/// A session taken out of the registry to be shut down, from
/// [`AgentSessionRegistry::take_session`], with [`Self::shutdown`] or
/// [`Self::kill`]. It derefs to the session; until it drops,
/// [`AgentSessionRegistry::wait_stopped`] waits.
#[must_use = "a session stop fences the worker only while it is held"]
pub struct SessionStop {
    session: Arc<dyn AgentSession>,
    registry: AgentSessionRegistry,
    worker_id: Uuid,
}

impl SessionStop {
    /// Shuts the session down ([`AgentSession::shutdown`]), then releases the stop.
    /// In a task of its own: a caller that leaves cannot drop the stop before the
    /// session is down, so whoever closes the log meanwhile still finds the session
    /// (`end_all_in_log`).
    ///
    /// # Errors
    ///
    /// Those of the session's shutdown, or [`AppError::Ipc`] when it panicked.
    pub async fn shutdown(self) -> Result<ExitSummary, AppError> {
        tokio::spawn(async move { self.session.shutdown().await })
            .await
            .map_err(|error| AppError::Ipc(error.to_string()))?
    }

    /// As [`Self::shutdown`], with [`AgentSession::kill`].
    ///
    /// # Errors
    ///
    /// As [`Self::shutdown`].
    pub async fn kill(self) -> Result<ExitSummary, AppError> {
        tokio::spawn(async move { self.session.kill().await })
            .await
            .map_err(|error| AppError::Ipc(error.to_string()))?
    }
}

impl Deref for SessionStop {
    type Target = dyn AgentSession;

    fn deref(&self) -> &Self::Target {
        &*self.session
    }
}

impl Drop for SessionStop {
    fn drop(&mut self) {
        if let Some(fence) = self.registry.fences.get(&self.worker_id) {
            fence.stopping.send_modify(|stopping| {
                // Each session leaves the registry once, so it is here once.
                stopping.retain(|session| !Arc::ptr_eq(session, &self.session));
            });
        }
        self.registry.remove_fence_if_idle(self.worker_id);
    }
}

/// The refusal for an attach, registration or lookup on a closing worker.
fn worker_closing(worker_id: Uuid) -> AppError {
    AppError::WorkerClosing {
        id: worker_id.to_string(),
    }
}

/// Runs `work` until it finishes or `closing`, a fence's kill count, leaves
/// zero, whichever comes first; on the closing `work` is dropped unfinished.
/// When both happen in one poll, the work wins.
///
/// # Errors
///
/// [`AppError::WorkerClosing`] — a kill is closing the worker, from before
/// this call (`work` is then never polled) or since. Or the count's channel is
/// closed: the permit that holds `closing` keeps the fence, and so the sender,
/// in the map, so that is a broken invariant, and it refuses the same way.
async fn unless_closing<F: Future>(
    closing: &watch::Receiver<usize>,
    worker_id: Uuid,
    work: F,
) -> Result<F::Output, AppError> {
    let mut closing = closing.clone();
    if closing.is_closed() || *closing.borrow_and_update() > 0 {
        return Err(worker_closing(worker_id));
    }
    tokio::select! {
        biased;
        finished = work => Ok(finished),
        _ = closing.wait_for(|kills| *kills > 0) => Err(worker_closing(worker_id)),
    }
}

/// An attach in flight for one worker, from
/// [`AgentSessionRegistry::begin_attach`]. Held across the provider
/// handshake and the registration, it makes
/// [`AgentSessionRegistry::begin_close`] wait; dropping it lets the
/// close proceed.
#[must_use = "an attach permit fences the worker only while it is held"]
pub struct AttachPermit {
    registry: AgentSessionRegistry,
    worker_id: Uuid,
    /// The fence's kill count, subscribed when the permit was taken.
    closing: watch::Receiver<usize>,
}

impl AttachPermit {
    /// Runs `handshake` until it finishes or a kill begins closing the
    /// permit's worker, whichever comes first. On the closing, `handshake`
    /// is dropped unfinished at once, so a kill never waits out a provider
    /// handshake; each adapter's `spawn` future kills the CLI it started
    /// when it is dropped. A handshake that finishes in the same poll in
    /// which the closing is seen wins, so a session it made is handed back
    /// (and [`Self::insert`] then refuses it, leaving its shutdown to the
    /// caller) rather than lost.
    ///
    /// # Errors
    ///
    /// [`AppError::WorkerClosing`] — a kill is closing the worker, from
    /// before this call or since; `handshake` was dropped unfinished (never
    /// polled, when the closing came first). Or the worker's fence is gone
    /// (a broken invariant), which refuses the same way: the closed
    /// channel counts as a closing.
    pub async fn unless_closing<F: Future>(&self, handshake: F) -> Result<F::Output, AppError> {
        unless_closing(&self.closing, self.worker_id, handshake).await
    }

    /// Registers the attached `session` for the permit's worker. A live
    /// session it replaces is shut down in the background under a counted
    /// [`SessionStop`], so [`AgentSessionRegistry::wait_stopped`] waits for it.
    ///
    /// # Errors
    ///
    /// [`AppError::WorkerClosing`] — a kill began as the handshake
    /// finished (one that began earlier abandoned the handshake in
    /// [`Self::unless_closing`]). The session is not registered; the caller
    /// still owns it and must shut it down.
    pub fn insert(&self, session: Arc<dyn AgentSession>) -> Result<(), AppError> {
        // The fence's shard guard is held across the registration, so a
        // concurrent `begin_close` either sees the session registered (and
        // its kill removes it) or this check sees the worker closing. The
        // permit's attach count keeps the fence in the map.
        let fence = self.registry.fences.get(&self.worker_id);
        if fence.as_ref().is_some_and(|fence| fence.is_closing()) {
            return Err(worker_closing(self.worker_id));
        }
        let replaced = self.registry.register(self.worker_id, session);
        // A replaced session leaves the registry like any other: counted
        // as a stop under the fence (`send_modify` needs only `&self`, so
        // the read guard suffices), released once its shutdown is done.
        let stop = replaced.map(|stale| {
            if let Some(fence) = &fence {
                fence
                    .stopping
                    .send_modify(|stopping| stopping.push(Arc::clone(&stale)));
            }
            SessionStop {
                session: stale,
                registry: self.registry.clone(),
                worker_id: self.worker_id,
            }
        });
        // Released before the stop can drop: its `Drop` writes this shard.
        drop(fence);
        if let Some(stop) = stop {
            shut_down_replaced(stop);
        }
        Ok(())
    }
}

impl Drop for AttachPermit {
    fn drop(&mut self) {
        if let Some(fence) = self.registry.fences.get(&self.worker_id) {
            fence.attaches.send_modify(|attaches| *attaches -= 1);
        }
        self.registry.remove_fence_if_idle(self.worker_id);
    }
}

/// One send counted in its worker's fence, from before it waits for the
/// send lock until it ends or gives up.
struct SendCount {
    registry: AgentSessionRegistry,
    worker_id: Uuid,
}

impl Drop for SendCount {
    fn drop(&mut self) {
        if let Some(fence) = self.registry.fences.get(&self.worker_id) {
            fence.sends.send_modify(|sends| *sends -= 1);
        }
        self.registry.remove_fence_if_idle(self.worker_id);
    }
}

/// A send in progress for one worker, from
/// [`AgentSessionRegistry::begin_send`]. Held from before the message is
/// written down until the scheduler has it, it keeps the worker's messages
/// in one order in the log and in the queue, and it makes
/// [`AgentSessionRegistry::begin_close`] wait, so a kill finds every
/// message that was written down.
#[must_use = "a kill waits for the send only while the permit is held"]
pub struct SendPermit {
    /// The worker's send lock. Declared first, so it is free again before
    /// the count below lets the fence go.
    _order: OwnedMutexGuard<()>,
    counted: SendCount,
    /// The fence's kill count, subscribed when the send was counted.
    closing: watch::Receiver<usize>,
}

impl SendPermit {
    /// Runs `wait` until it finishes or a kill begins closing the permit's
    /// worker, whichever comes first, so that a kill or an app close does not
    /// wait out a slow log. When both happen in one poll, the wait wins.
    ///
    /// # Errors
    ///
    /// [`AppError::WorkerClosing`] — a kill is closing the worker, from
    /// before this call or since; `wait` was dropped unfinished.
    pub async fn unless_closing<F: Future>(&self, wait: F) -> Result<F::Output, AppError> {
        unless_closing(&self.closing, self.counted.worker_id, wait).await
    }
}

/// A kill's closing mark on one worker, from
/// [`AgentSessionRegistry::begin_close`]. The worker stays closing until
/// every guard for it drops.
#[must_use = "the worker is closing only while the guard is held"]
pub struct ClosingGuard {
    registry: AgentSessionRegistry,
    worker_id: Uuid,
}

impl Drop for ClosingGuard {
    fn drop(&mut self) {
        if let Some(fence) = self.registry.fences.get(&self.worker_id) {
            fence.closing.send_modify(|kills| *kills -= 1);
        }
        self.registry.remove_fence_if_idle(self.worker_id);
    }
}

/// Per-worker turn lock type — see [`AgentSessionRegistry::turn_lock`].
pub type TurnLock = Arc<tokio::sync::Mutex<()>>;

/// One registered session and the turn lock that lives exactly as long
/// as it does.
struct SessionEntry {
    session: Arc<dyn AgentSession>,
    turn_lock: TurnLock,
}

/// Thread-safe map of worker id -> live agent session handle, plus each
/// worker's attach/close fence (see the module docs).
///
/// One entry per worker that currently has an attached provider session.
/// The value is the trait object, so every adapter (Claude Code, Codex,
/// any future one) shares this one registry.
#[derive(Clone, Default)]
pub struct AgentSessionRegistry {
    entries: Arc<DashMap<Uuid, SessionEntry>>,
    fences: Arc<DashMap<Uuid, Fence>>,
}

impl AgentSessionRegistry {
    /// Creates an empty registry.
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts an attach for `worker_id`: the returned permit is held
    /// across the provider handshake and [`AttachPermit::insert`], and
    /// [`Self::begin_close`] waits for it to drop.
    ///
    /// # Errors
    ///
    /// [`AppError::WorkerClosing`] — a kill is closing the worker.
    pub fn begin_attach(&self, worker_id: Uuid) -> Result<AttachPermit, AppError> {
        let fence = self.fences.entry(worker_id).or_default();
        if fence.is_closing() {
            return Err(worker_closing(worker_id));
        }
        fence.attaches.send_modify(|attaches| *attaches += 1);
        let closing = fence.closing.subscribe();
        drop(fence);
        Ok(AttachPermit {
            registry: self.clone(),
            worker_id,
            closing,
        })
    }

    /// Starts a send to `worker_id`'s session, after every send to it that
    /// began earlier: the returned permit is held while the message is
    /// written down and queued, and [`Self::begin_close`] waits for it to
    /// drop. A send that a kill overtakes while it waits here is refused.
    ///
    /// # Errors
    ///
    /// * [`AppError::WorkerClosing`] — a kill is closing the worker.
    /// * [`AppError::WorkerNotFound`] — no session is registered for this
    ///   worker, so nothing could take the message.
    pub async fn begin_send(&self, worker_id: Uuid) -> Result<SendPermit, AppError> {
        let (counted, closing, sending) = {
            let fence = self.fences.entry(worker_id).or_default();
            // Under the fence's shard guard, as in `begin_attach`: once a
            // closer has raised its mark, no send joins the count it waits on.
            if fence.is_closing() {
                return Err(worker_closing(worker_id));
            }
            fence.sends.send_modify(|sends| *sends += 1);
            let counted = SendCount {
                registry: self.clone(),
                worker_id,
            };
            (
                counted,
                fence.closing.subscribe(),
                Arc::clone(&fence.sending),
            )
        };
        self.get(&worker_id)?;
        let order = sending.lock_owned().await;
        // The wait may have been long: a kill or a stop can have come since.
        self.get(&worker_id)?;
        Ok(SendPermit {
            _order: order,
            counted,
            closing,
        })
    }

    /// Marks `worker_id` closing ([`Self::mark_closing`]), then waits until
    /// every in-flight [`AttachPermit`] and [`SendPermit`] for it has dropped
    /// ([`Self::wait_in_flight`]). From the mark
    /// on, [`Self::begin_attach`], [`Self::begin_send`],
    /// [`AttachPermit::insert`] and [`Self::get`] refuse the worker with
    /// [`AppError::WorkerClosing`], and every handshake running under
    /// [`AttachPermit::unless_closing`] is abandoned at once; the mark lasts
    /// until the returned guard drops (also when this future is dropped
    /// mid-wait).
    ///
    /// The wait for an attach is therefore bounded by what it does once its
    /// handshake is abandoned or done, never by the handshake itself: drop
    /// its unfinished `spawn` future, or register its session, or shut down
    /// a session that finished its handshake as the closing began and can
    /// no longer register (that shutdown is bounded by the adapter). The
    /// wait for a send does not hang on the log either: `agent_send_turn` gives
    /// a message up whose row is not on disk 250 ms later, and one still waiting
    /// for its turn to send is refused.
    ///
    /// Once this returns, every session attached to the worker is either in
    /// the registry, where [`Self::take_session`] finds it, or already held
    /// by a [`SessionStop`], which [`Self::wait_stopped`] waits for. Every
    /// message that was written down for the worker has reached the
    /// scheduler, or was given up, is not sent and gets its ending with its row
    /// (`EventSink::emit_awaiting_seq_or`).
    pub async fn begin_close(&self, worker_id: Uuid) -> ClosingGuard {
        let guard = self.mark_closing(worker_id);
        self.wait_in_flight(worker_id).await;
        guard
    }

    /// The first half of [`Self::begin_close`]: the mark alone, without the
    /// wait, for a closer that has several workers to mark before it waits for
    /// any.
    pub fn mark_closing(&self, worker_id: Uuid) -> ClosingGuard {
        let fence = self.fences.entry(worker_id).or_default();
        fence.closing.send_modify(|kills| *kills += 1);
        drop(fence);
        ClosingGuard {
            registry: self.clone(),
            worker_id,
        }
    }

    /// The second half of [`Self::begin_close`]: waits for the attaches and
    /// sends that were under way when `worker_id` was marked. Call it while a
    /// [`ClosingGuard`] for the worker is held.
    pub async fn wait_in_flight(&self, worker_id: Uuid) {
        let Some((mut attaches, mut sends)) = self
            .fences
            .get(&worker_id)
            .map(|fence| (fence.attaches.subscribe(), fence.sends.subscribe()))
        else {
            return;
        };
        // The senders live in the fence, which the closing count keeps in the
        // map, so no channel closes under these waits. The mark lets neither
        // count rise again, so one after the other will do.
        let drained = attaches.wait_for(|in_flight| *in_flight == 0).await.is_ok()
            && sends.wait_for(|in_flight| *in_flight == 0).await.is_ok();
        debug_assert!(drained, "a closing worker's fence outlives its closers");
    }

    /// Whether a kill is closing `worker_id`.
    pub fn is_closing(&self, worker_id: &Uuid) -> bool {
        self.fences
            .get(worker_id)
            .is_some_and(|fence| fence.is_closing())
    }

    /// Whether `worker_id` has a lifecycle fence: a kill, attach, send or
    /// stop still holds it (idle fences are removed).
    #[cfg(test)]
    pub(crate) fn is_fenced(&self, worker_id: &Uuid) -> bool {
        self.fences.contains_key(worker_id)
    }

    /// Refuses work for a worker a kill is closing.
    ///
    /// # Errors
    ///
    /// [`AppError::WorkerClosing`] — see [`Self::begin_close`].
    pub fn ensure_open(&self, worker_id: &Uuid) -> Result<(), AppError> {
        if self.is_closing(worker_id) {
            return Err(worker_closing(*worker_id));
        }
        Ok(())
    }

    /// Returns `worker_id`'s turn lock, which a turn executor holds
    /// across `send_turn` + `await_turn_completion` so two turns for the
    /// same session can never race into
    /// [`AppError::AgentSessionBusy`].
    ///
    /// [`crate::agent::scheduler::AgentScheduler`] already runs at most
    /// one turn per worker, so for scheduler traffic this lock is
    /// uncontended; it keeps `execute_turn` correct on its own, so a
    /// caller outside the scheduler would serialize behind a running turn
    /// instead of racing into `AgentSessionBusy` (no such production
    /// caller exists today). It is NOT the lock behind
    /// [`AgentSession::send_turn`]'s own busy check — that contract (a
    /// session never queues internally) is unchanged.
    ///
    /// The lock lives and dies with the session entry, so the registry
    /// never accumulates locks for workers that are long gone. For a
    /// worker with no registered session this returns a fresh, unshared
    /// lock — the caller's subsequent [`Self::get`] fails anyway, with
    /// [`AppError::WorkerNotFound`] (or [`AppError::WorkerClosing`] while
    /// a kill is closing the worker).
    pub fn turn_lock(&self, worker_id: &Uuid) -> TurnLock {
        self.entries
            .get(worker_id)
            .map(|entry| entry.turn_lock.clone())
            .unwrap_or_default()
    }

    /// Registers a newly spawned session for `worker_id` and returns the
    /// live session it replaced, if any; only [`AttachPermit::insert`]
    /// calls it, after the closing check, and shuts the replaced one down
    /// (its turn lock is kept for the new session, so a turn still running
    /// against the old one serializes with the next).
    fn register(
        &self,
        worker_id: Uuid,
        session: Arc<dyn AgentSession>,
    ) -> Option<Arc<dyn AgentSession>> {
        let replaced = match self.entries.entry(worker_id) {
            Entry::Occupied(mut occupied) => {
                Some(std::mem::replace(&mut occupied.get_mut().session, session))
            }
            Entry::Vacant(vacant) => {
                vacant.insert(SessionEntry {
                    session,
                    turn_lock: TurnLock::default(),
                });
                None
            }
        };
        if replaced.is_some() {
            tracing::warn!(%worker_id, "agent session replaced while still registered — shutting the old one down");
        }
        replaced
    }

    /// Looks up the live session for `worker_id`.
    ///
    /// # Errors
    ///
    /// * [`AppError::WorkerClosing`] — a kill is closing the worker; its
    ///   session is about to be shut down, so nothing new may reach it.
    /// * [`AppError::WorkerNotFound`] — no session is registered for this
    ///   worker (never spawned, or already removed after shutdown).
    pub fn get(&self, worker_id: &Uuid) -> Result<Arc<dyn AgentSession>, AppError> {
        self.ensure_open(worker_id)?;
        self.entries
            .get(worker_id)
            .map(|entry| entry.session.clone())
            .ok_or_else(|| AppError::WorkerNotFound {
                id: worker_id.to_string(),
            })
    }

    /// Every live session as it stands now, oldest first. A session that has
    /// ended, or whose worker is being killed, is left out: nothing can be
    /// asked of either. The map is released before the first session is
    /// asked, because an answer waits for that session's own lock.
    pub fn snapshot_all(&self) -> Vec<AgentSessionSnapshot> {
        let sessions: Vec<(Uuid, Arc<dyn AgentSession>)> = self
            .entries
            .iter()
            .map(|entry| (*entry.key(), entry.session.clone()))
            .collect();
        let mut snapshots: Vec<AgentSessionSnapshot> = sessions
            .iter()
            .filter(|(worker_id, _)| !self.is_closing(worker_id))
            .filter_map(|(_, session)| session.snapshot())
            .collect();
        snapshots.sort_by_key(|session| (session.started_at_ms, session.worker_id));
        snapshots
    }

    /// Removes `worker_id`'s session, if any, closing or not, and returns
    /// it as a [`SessionStop`]. The caller is responsible for calling
    /// [`SessionStop::shutdown`] on it (this registry never
    /// tears a removed session down on its own, matching
    /// [`crate::worker::registry::WorkerRegistry::remove_worker`]'s
    /// "caller cleans up" contract). The worker's turn lock goes with it.
    ///
    /// The removal and the stop's count happen under the worker's fence,
    /// so a [`Self::wait_stopped`] that starts after the session is gone
    /// from the registry always sees this stop.
    pub fn take_session(&self, worker_id: &Uuid) -> Option<SessionStop> {
        let fence = self.fences.entry(*worker_id).or_default();
        let Some((_, entry)) = self.entries.remove(worker_id) else {
            drop(fence);
            self.remove_fence_if_idle(*worker_id);
            return None;
        };
        fence
            .stopping
            .send_modify(|stopping| stopping.push(Arc::clone(&entry.session)));
        drop(fence);
        Some(SessionStop {
            session: entry.session,
            registry: self.clone(),
            worker_id: *worker_id,
        })
    }

    /// Waits until every [`SessionStop`] for `worker_id` has dropped, so
    /// a kill never touches a worker whose session another caller (a
    /// second kill, `agent_shutdown`) is still shutting down. Bounded by
    /// those shutdowns, which each adapter bounds itself.
    pub async fn wait_stopped(&self, worker_id: Uuid) {
        let Some(mut stops) = self
            .fences
            .get(&worker_id)
            .map(|fence| fence.stopping.subscribe())
        else {
            return;
        };
        // A closed channel means the fence went idle: no stop remains.
        let _stopped = stops.wait_for(Vec::is_empty).await.is_ok();
    }

    /// Ends in the log what every session leaves open whose shutdown is not
    /// done, or has not begun ([`AgentSession::end_in_log`]): for an app that
    /// closes its log now, whoever is stopping them.
    pub(crate) fn end_all_in_log(&self) {
        let registered = self.entries.iter().map(|entry| entry.session.clone());
        let stopping = self
            .fences
            .iter()
            .flat_map(|fence| fence.stopping.borrow().clone());
        // Collected first: no map is locked while a session's own lock is taken.
        for session in registered.chain(stopping).collect::<Vec<_>>() {
            session.end_in_log();
        }
    }

    /// Drops `worker_id`'s fence once no kill, attach, send or stop holds it.
    fn remove_fence_if_idle(&self, worker_id: Uuid) {
        self.fences
            .remove_if(&worker_id, |_, fence| fence.is_idle());
    }
}

#[cfg(test)]
mod tests {
    use std::assert_matches;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use super::*;
    use crate::agent::adapter::{
        BoxFuture, PermissionDecision, PermissionId, SessionKey, TurnId, TurnInput,
    };
    use crate::agent::scheduler::{
        AgentScheduler, AgentSchedulerConfig, AgentTurnRequest, TurnPriority,
    };
    use crate::agent::snapshot::listed_session;

    /// A session that does nothing except record its `shutdown` calls:
    /// each one counts in `shutdowns` and signals `shut_down`, then, given
    /// a `release`, resolves only once that fires.
    struct StubSession {
        key: SessionKey,
        shutdowns: Arc<AtomicUsize>,
        shut_down: Arc<tokio::sync::Notify>,
        release: Option<Arc<tokio::sync::Notify>>,
        /// What `snapshot` answers.
        listed: Option<AgentSessionSnapshot>,
        /// Runs inside `snapshot`, as a session's own lock would hold it up.
        while_asked: Option<Box<dyn Fn() + Send + Sync>>,
    }

    impl StubSession {
        fn new(key: &str) -> Self {
            Self {
                key: key.to_string(),
                shutdowns: Arc::default(),
                shut_down: Arc::default(),
                release: None,
                listed: None,
                while_asked: None,
            }
        }

        /// A session whose `shutdown` resolves only once `release` fires.
        fn held_until(key: &str, release: &Arc<tokio::sync::Notify>) -> Self {
            Self {
                release: Some(Arc::clone(release)),
                ..Self::new(key)
            }
        }
    }

    impl AgentSession for StubSession {
        fn session_key(&self) -> &SessionKey {
            &self.key
        }

        fn snapshot(&self) -> Option<AgentSessionSnapshot> {
            if let Some(hold) = &self.while_asked {
                hold();
            }
            self.listed.clone()
        }

        fn send_turn(&self, _turn: TurnInput) -> BoxFuture<'_, Result<TurnId, AppError>> {
            Box::pin(async { Ok("t".to_string()) })
        }
        fn await_turn_completion(&self, _turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
            // `send_turn` above has nothing further to execute.
            Box::pin(async { Ok(()) })
        }
        fn cancel(&self, _turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
            Box::pin(async { Ok(()) })
        }
        fn respond_permission(
            &self,
            _req: PermissionId,
            _decision: PermissionDecision,
            _note: Option<String>,
        ) -> BoxFuture<'_, Result<bool, AppError>> {
            Box::pin(async { Ok(true) })
        }
        fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
            self.shutdowns.fetch_add(1, Ordering::SeqCst);
            self.shut_down.notify_one();
            Box::pin(async {
                if let Some(release) = &self.release {
                    release.notified().await;
                }
                Ok(ExitSummary {
                    exit_code: Some(0),
                    signal: None,
                })
            })
        }
    }

    /// Registers `session` for `worker_id` through an attach permit, as
    /// `commands::agent::attach_session` does.
    fn attach(registry: &AgentSessionRegistry, worker_id: Uuid, session: Arc<dyn AgentSession>) {
        registry
            .begin_attach(worker_id)
            .unwrap()
            .insert(session)
            .unwrap();
    }

    #[test]
    fn test_insert_get_remove_roundtrip() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        attach(&registry, worker_id, Arc::new(StubSession::new("key-1")));

        let fetched = registry.get(&worker_id).expect("session should exist");
        assert_eq!(fetched.session_key(), "key-1");

        assert!(registry.take_session(&worker_id).is_some());
        assert!(registry.get(&worker_id).is_err());
    }

    #[tokio::test]
    async fn test_snapshot_all_lists_live_sessions_oldest_first() {
        let registry = AgentSessionRegistry::new();
        let (young, old, ended, closing) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let listed = |id, at| StubSession {
            listed: Some(listed_session(id, at)),
            ..StubSession::new("s")
        };
        attach(&registry, young, Arc::new(listed(young, 20)));
        attach(&registry, old, Arc::new(listed(old, 10)));
        attach(&registry, ended, Arc::new(StubSession::new("s")));
        attach(&registry, closing, Arc::new(listed(closing, 5)));
        let _closing = registry.begin_close(closing).await;

        let ids: Vec<Uuid> = registry
            .snapshot_all()
            .into_iter()
            .map(|session| session.worker_id)
            .collect();
        assert_eq!(
            ids,
            [old, young],
            "neither an ended session nor one being killed"
        );
    }

    /// A session that is slow to answer (its own lock is held) must not keep
    /// the map locked: kills, attaches and answers go on meanwhile.
    #[test]
    fn test_snapshot_all_holds_no_map_lock_while_it_asks_a_session() {
        let registry = AgentSessionRegistry::new();
        let id = Uuid::new_v4();
        let (asked_tx, asked) = std::sync::mpsc::channel();
        let (release, held) = std::sync::mpsc::channel::<()>();
        let held = parking_lot::Mutex::new(held);
        let session = StubSession {
            listed: Some(listed_session(id, 1)),
            while_asked: Some(Box::new(move || {
                asked_tx.send(()).expect("the test listens");
                held.lock().recv().expect("the test releases it");
            })),
            ..StubSession::new("slow")
        };
        attach(&registry, id, Arc::new(session));

        std::thread::scope(|scope| {
            let listing = scope.spawn(|| registry.snapshot_all());
            let wait = std::time::Duration::from_secs(10);
            asked.recv_timeout(wait).expect("the session is asked");
            // The same key, so the same shard of the map.
            let (taken_tx, taken) = std::sync::mpsc::channel();
            let registry = &registry;
            scope.spawn(move || taken_tx.send(registry.take_session(&id).is_some()));
            let taken = taken.recv_timeout(wait);
            release.send(()).expect("the session waits");
            assert_eq!(
                taken,
                Ok(true),
                "the map was locked while a session was asked"
            );
            assert_eq!(listing.join().expect("listed").len(), 1);
        });
    }

    /// While a kill holds a worker closing, a new attach and a lookup are
    /// refused as closing, other workers are untouched, and the worker
    /// reopens once the guard drops, its fence gone.
    #[tokio::test(start_paused = true)]
    async fn test_a_closing_worker_refuses_attach_and_lookup_until_the_guard_drops() {
        let registry = AgentSessionRegistry::new();
        let (closing_id, other_id) = (Uuid::new_v4(), Uuid::new_v4());
        attach(&registry, closing_id, Arc::new(StubSession::new("a")));

        let guard = registry.begin_close(closing_id).await;

        assert!(registry.is_closing(&closing_id));
        assert_matches!(
            registry.begin_attach(closing_id).err(),
            Some(AppError::WorkerClosing { id }) if id == closing_id.to_string()
        );
        assert_matches!(
            registry.get(&closing_id).err(),
            Some(AppError::WorkerClosing { .. })
        );
        assert_matches!(
            registry.ensure_open(&closing_id),
            Err(AppError::WorkerClosing { .. })
        );
        assert!(
            registry.take_session(&closing_id).is_some(),
            "the kill still reaches the session it must stop"
        );
        assert!(registry.ensure_open(&other_id).is_ok());

        drop(guard);
        assert!(!registry.is_closing(&closing_id));
        assert!(registry.begin_attach(closing_id).is_ok());
        assert!(registry.fences.is_empty(), "idle fences are removed");
    }

    /// `begin_close` waits for an attach already holding a permit, and
    /// that attach can no longer register its session.
    #[tokio::test(start_paused = true)]
    async fn test_begin_close_waits_for_an_in_flight_attach_that_may_not_register() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        let permit = registry.begin_attach(worker_id).unwrap();

        let close = tokio::spawn({
            let registry = registry.clone();
            async move { registry.begin_close(worker_id).await }
        });
        crate::test_support::wait_for("the close to begin", || {
            registry.is_closing(&worker_id).then_some(())
        })
        .await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!close.is_finished(), "the close must wait for the permit");

        assert_matches!(
            permit.insert(Arc::new(StubSession::new("late"))),
            Err(AppError::WorkerClosing { .. })
        );
        assert!(
            registry.take_session(&worker_id).is_none(),
            "nothing registered"
        );
        drop(permit);

        let guard = tokio::time::timeout(Duration::from_secs(5), close)
            .await
            .expect("the close finishes once the permit drops")
            .unwrap();
        assert!(registry.is_closing(&worker_id));
        drop(guard);
        assert!(registry.fences.is_empty());
    }

    /// A handshake that never finishes, and records being dropped.
    fn endless_handshake(dropped: &Arc<AtomicUsize>) -> impl Future<Output = ()> + use<> {
        let guard = std::mem::DropGuard::new(Arc::clone(dropped), |dropped| {
            dropped.fetch_add(1, Ordering::SeqCst);
        });
        async move {
            let _guard = guard;
            std::future::pending::<()>().await;
        }
    }

    /// A kill that begins while a handshake that never finishes runs under
    /// `unless_closing` abandons it at once: `begin_close` returns (the
    /// bound only keeps a regression from hanging the suite), the
    /// handshake future is dropped unfinished, the attach is refused as
    /// closing, and the fence is gone once the kill ends.
    #[tokio::test(start_paused = true)]
    async fn test_a_closing_abandons_a_handshake_running_under_unless_closing() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        let dropped = Arc::new(AtomicUsize::new(0));
        let permit = registry.begin_attach(worker_id).unwrap();
        let attach = tokio::spawn({
            let handshake = endless_handshake(&dropped);
            async move {
                let outcome = permit.unless_closing(handshake).await;
                drop(permit);
                outcome
            }
        });
        tokio::task::yield_now().await;
        assert_eq!(dropped.load(Ordering::SeqCst), 0, "the handshake runs");

        let closing = tokio::time::timeout(Duration::from_secs(5), registry.begin_close(worker_id))
            .await
            .expect("the close abandons the handshake instead of waiting for it");

        assert_eq!(
            dropped.load(Ordering::SeqCst),
            1,
            "the handshake was dropped"
        );
        assert_matches!(
            attach.await.unwrap(),
            Err(AppError::WorkerClosing { id }) if id == worker_id.to_string()
        );
        drop(closing);
        assert!(registry.fences.is_empty());
    }

    /// A permit whose worker's fence is gone refuses the handshake and
    /// drops it unpolled. The permit's attach count keeps the fence,
    /// so only a broken invariant (forced here) can remove it.
    #[tokio::test(start_paused = true)]
    async fn test_unless_closing_fails_closed_when_the_fence_is_gone() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        let dropped = Arc::new(AtomicUsize::new(0));
        let permit = registry.begin_attach(worker_id).unwrap();
        drop(registry.fences.remove(&worker_id));

        let outcome = tokio::time::timeout(
            Duration::from_secs(5),
            permit.unless_closing(endless_handshake(&dropped)),
        )
        .await
        .expect("a fenceless handshake is refused, never run to completion");

        assert_matches!(outcome, Err(AppError::WorkerClosing { id }) if id == worker_id.to_string());
        assert_eq!(
            dropped.load(Ordering::SeqCst),
            1,
            "the handshake was dropped"
        );
    }

    /// A permit whose worker's fence is gone refuses even a handshake that
    /// would finish on its first poll, and never polls it.
    #[tokio::test(start_paused = true)]
    async fn test_unless_closing_never_polls_a_ready_handshake_when_the_fence_is_gone() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        let ran = Arc::new(AtomicUsize::new(0));
        let permit = registry.begin_attach(worker_id).unwrap();
        drop(registry.fences.remove(&worker_id));

        let handshake = {
            let ran = Arc::clone(&ran);
            async move {
                ran.fetch_add(1, Ordering::SeqCst);
            }
        };
        let outcome = permit.unless_closing(handshake).await;

        assert_matches!(outcome, Err(AppError::WorkerClosing { id }) if id == worker_id.to_string());
        assert_eq!(ran.load(Ordering::SeqCst), 0, "the handshake never ran");
    }

    /// On a worker already closing, `unless_closing` refuses without
    /// polling the handshake at all.
    #[tokio::test(start_paused = true)]
    async fn test_unless_closing_never_polls_a_handshake_on_a_closing_worker() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        let permit = registry.begin_attach(worker_id).unwrap();
        let close = tokio::spawn({
            let registry = registry.clone();
            async move { registry.begin_close(worker_id).await }
        });
        crate::test_support::wait_for("the close to begin", || {
            registry.is_closing(&worker_id).then_some(())
        })
        .await;

        let polled = AtomicUsize::new(0);
        let outcome = permit
            .unless_closing(async {
                polled.fetch_add(1, Ordering::SeqCst);
            })
            .await;

        assert_matches!(outcome, Err(AppError::WorkerClosing { .. }));
        assert_eq!(polled.load(Ordering::SeqCst), 0);
        drop(permit);
        drop(close.await.unwrap());
        assert!(registry.fences.is_empty());
    }

    /// A handshake that finishes in the same poll in which it sees the
    /// closing begin wins the race: its session comes back, the
    /// registration refuses it as closing (its caller shuts it down), and
    /// the kill proceeds once the permit drops. The handshake waits on its
    /// own subscription to the closing mark, so the mark wakes it and
    /// `unless_closing` in one poll; a `begin_close` that never marks the
    /// worker leaves the runtime idle, and the paused clock runs out the
    /// bound.
    #[tokio::test(start_paused = true)]
    async fn test_a_handshake_finishing_as_the_closing_begins_hands_its_session_back() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        let permit = registry.begin_attach(worker_id).unwrap();
        let mut closing = permit.closing.clone();

        let handshake = permit.unless_closing(async {
            let close = tokio::spawn({
                let registry = registry.clone();
                async move { registry.begin_close(worker_id).await }
            });
            closing
                .wait_for(|kills| *kills > 0)
                .await
                .expect("the permit keeps the fence");
            (Arc::new(StubSession::new("late")), close)
        });
        let (session, close) = tokio::time::timeout(Duration::from_secs(5), handshake)
            .await
            .expect("begin_close marks the worker closing")
            .expect("the finished handshake wins over the closing");

        assert_matches!(permit.insert(session), Err(AppError::WorkerClosing { .. }));
        assert!(!close.is_finished(), "the close waits for the permit");
        drop(permit);
        let closing = close.await.unwrap();
        assert!(
            registry.take_session(&worker_id).is_none(),
            "nothing registered"
        );
        drop(closing);
        assert!(registry.fences.is_empty());
    }

    /// Of two overlapping kills, the first to finish leaves the worker
    /// closing for the second.
    #[tokio::test(start_paused = true)]
    async fn test_overlapping_closes_keep_the_worker_closing_until_the_last_ends() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        let first = registry.begin_close(worker_id).await;
        let second = registry.begin_close(worker_id).await;

        drop(first);
        assert!(registry.is_closing(&worker_id));
        drop(second);
        assert!(!registry.is_closing(&worker_id));
        assert!(registry.fences.is_empty());
    }

    /// A session replaced by a later attach is shut down under a counted
    /// stop: a kill's `wait_stopped` waits for that background shutdown
    /// as for any other.
    #[tokio::test(start_paused = true)]
    async fn test_wait_stopped_waits_for_a_replaced_sessions_shutdown() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        let release = Arc::new(tokio::sync::Notify::new());
        attach(
            &registry,
            worker_id,
            Arc::new(StubSession::held_until("stale", &release)),
        );
        attach(&registry, worker_id, Arc::new(StubSession::new("fresh")));

        let closing = registry.begin_close(worker_id).await;
        drop(
            registry
                .take_session(&worker_id)
                .expect("the fresh session"),
        );
        let waiting =
            tokio::time::timeout(Duration::from_millis(100), registry.wait_stopped(worker_id))
                .await;
        assert!(
            waiting.is_err(),
            "the kill must wait for the replaced session's shutdown"
        );

        release.notify_one();
        tokio::time::timeout(Duration::from_secs(5), registry.wait_stopped(worker_id))
            .await
            .expect("the wait ends once the replaced session is shut down");
        drop(closing);
        assert!(registry.fences.is_empty());
    }

    /// `wait_stopped` waits for a taken session's stop to drop, and
    /// returns at once when no stop is running.
    #[tokio::test(start_paused = true)]
    async fn test_wait_stopped_waits_for_a_taken_session_to_be_released() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        registry.wait_stopped(worker_id).await;
        attach(&registry, worker_id, Arc::new(StubSession::new("s")));
        let stop = registry.take_session(&worker_id).unwrap();
        assert_eq!(stop.session_key(), "s", "the stop derefs to the session");

        let waiting =
            tokio::time::timeout(Duration::from_millis(50), registry.wait_stopped(worker_id)).await;
        assert!(waiting.is_err(), "the wait holds while the stop is held");

        drop(stop);
        tokio::time::timeout(Duration::from_secs(5), registry.wait_stopped(worker_id))
            .await
            .expect("the wait ends once the stop drops");
        assert!(registry.fences.is_empty());
    }

    /// A close whose wait is abandoned (its kill future dropped) still
    /// clears its mark.
    #[tokio::test(start_paused = true)]
    async fn test_an_abandoned_close_clears_its_mark() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        let permit = registry.begin_attach(worker_id).unwrap();

        let abandoned =
            tokio::time::timeout(Duration::from_millis(20), registry.begin_close(worker_id)).await;

        assert!(abandoned.is_err(), "the close waits on the permit");
        assert!(!registry.is_closing(&worker_id));
        drop(permit);
        assert!(registry.fences.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn test_a_kill_waits_for_a_send_and_refuses_the_next() {
        let registry = AgentSessionRegistry::new();
        let id = Uuid::new_v4();
        attach(&registry, id, Arc::new(StubSession::new("s")));
        let sending = registry.begin_send(id).await.expect("open");
        // The second sender is counted and waits for its turn.
        let second = tokio::spawn({
            let r = registry.clone();
            async move { r.begin_send(id).await.err() }
        });
        tokio::task::yield_now().await;
        let kill = tokio::spawn({
            let r = registry.clone();
            async move { r.begin_close(id).await }
        });
        while !registry.is_closing(&id) {
            tokio::task::yield_now().await;
        }
        assert!(!kill.is_finished(), "the kill waits for the send");
        drop(sending);
        assert_matches!(second.await.unwrap(), Some(AppError::WorkerClosing { .. }));
        drop(kill.await.unwrap());
        assert!(!registry.is_fenced(&id));
    }

    #[tokio::test]
    async fn test_a_send_to_a_worker_without_a_session_is_refused_and_leaves_no_fence() {
        let registry = AgentSessionRegistry::new();
        let id = Uuid::new_v4();
        assert_matches!(
            registry.begin_send(id).await.err(),
            Some(AppError::WorkerNotFound { .. })
        );
        assert!(!registry.is_fenced(&id));
    }

    #[test]
    fn test_get_missing_worker_returns_worker_not_found() {
        let registry = AgentSessionRegistry::new();
        // `.err()`: `dyn AgentSession` is not `Debug`, which
        // `assert_matches!` needs to print a mismatch.
        assert_matches!(
            registry.get(&Uuid::new_v4()).err(),
            Some(AppError::WorkerNotFound { .. })
        );
    }

    #[test]
    fn test_turn_lock_is_shared_per_session_and_dropped_with_it() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        attach(&registry, worker_id, Arc::new(StubSession::new("k")));

        let a = registry.turn_lock(&worker_id);
        let b = registry.turn_lock(&worker_id);
        assert!(Arc::ptr_eq(&a, &b), "one lock per registered session");

        drop(registry.take_session(&worker_id));
        assert_eq!(
            Arc::strong_count(&a),
            2,
            "removing the session drops the registry's reference to its lock"
        );
        let detached = registry.turn_lock(&worker_id);
        assert!(
            !Arc::ptr_eq(&a, &detached),
            "an unregistered worker gets a fresh, unshared lock"
        );
    }

    /// A replaced live session is shut down, never silently dropped with
    /// its child process still running.
    #[tokio::test(start_paused = true)]
    async fn test_insert_over_a_live_session_shuts_the_replaced_one_down() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        let first = StubSession::new("first");
        let (first_shutdowns, first_shut_down) =
            (Arc::clone(&first.shutdowns), Arc::clone(&first.shut_down));
        attach(&registry, worker_id, Arc::new(first));
        let lock_before = registry.turn_lock(&worker_id);

        attach(&registry, worker_id, Arc::new(StubSession::new("second")));

        tokio::time::timeout(Duration::from_secs(5), first_shut_down.notified())
            .await
            .expect("the replaced session was never shut down");
        assert_eq!(first_shutdowns.load(Ordering::SeqCst), 1);
        assert_eq!(registry.get(&worker_id).unwrap().session_key(), "second");
        assert!(
            Arc::ptr_eq(&lock_before, &registry.turn_lock(&worker_id)),
            "the turn lock carries over to the replacement"
        );
    }

    // ── send_turn -> await_turn_completion -> release, per-session
    // serialization, and the scheduler's concurrency cap ───────────────

    /// Mutable state behind [`GatedSession`], in its own `Arc` so the
    /// detached task in `send_turn` can own a clone.
    #[derive(Default)]
    struct GatedInner {
        in_flight: parking_lot::Mutex<Option<TurnId>>,
        /// The turn that settled last; `await_turn_completion` waits on it.
        settled: watch::Sender<Option<TurnId>>,
    }

    #[derive(Default)]
    struct ConcurrencyTracker {
        in_flight: AtomicUsize,
        max_observed: AtomicUsize,
        /// Turns finished so far; `wait_for_completed` waits on it.
        completed: watch::Sender<usize>,
    }

    /// A session whose `send_turn` returns almost immediately (like a
    /// real adapter's: acceptance, not execution) while the "work" runs
    /// on a detached task for `delay` and only then marks the turn
    /// settled — `await_turn_completion` blocks until that happens. This
    /// is what makes these tests exercise a turn that counts against the
    /// scheduler's cap across its executing time (on the test's paused
    /// clock, which auto-advances through `delay`).
    struct GatedSession {
        key: SessionKey,
        label: &'static str,
        delay: Duration,
        inner: Arc<GatedInner>,
        exec_log: Arc<parking_lot::Mutex<Vec<String>>>,
        tracker: Arc<ConcurrencyTracker>,
    }

    impl GatedSession {
        fn new(
            key: SessionKey,
            label: &'static str,
            delay: Duration,
            exec_log: Arc<parking_lot::Mutex<Vec<String>>>,
            tracker: Arc<ConcurrencyTracker>,
        ) -> Self {
            Self {
                key,
                label,
                delay,
                inner: Arc::default(),
                exec_log,
                tracker,
            }
        }
    }

    impl AgentSession for GatedSession {
        fn session_key(&self) -> &SessionKey {
            &self.key
        }

        fn snapshot(&self) -> Option<AgentSessionSnapshot> {
            None
        }

        fn send_turn(&self, turn: TurnInput) -> BoxFuture<'_, Result<TurnId, AppError>> {
            let inner = self.inner.clone();
            let delay = self.delay;
            let exec_log = self.exec_log.clone();
            let tracker = self.tracker.clone();
            let label = self.label;
            Box::pin(async move {
                let turn_id: TurnId = Uuid::new_v4().to_string();
                {
                    let mut in_flight = inner.in_flight.lock();
                    if in_flight.is_some() {
                        return Err(AppError::AgentSessionBusy);
                    }
                    *in_flight = Some(turn_id.clone());
                }
                exec_log
                    .lock()
                    .push(format!("{label}:{}:start", turn.prompt));
                let now = tracker.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                tracker.max_observed.fetch_max(now, Ordering::SeqCst);

                let turn_id_bg = turn_id.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(delay).await;
                    exec_log.lock().push(format!("{label}:{}:end", turn.prompt));
                    tracker.in_flight.fetch_sub(1, Ordering::SeqCst);
                    tracker.completed.send_modify(|completed| *completed += 1);
                    *inner.in_flight.lock() = None;
                    inner.settled.send_replace(Some(turn_id_bg));
                });
                Ok(turn_id)
            })
        }

        fn await_turn_completion(&self, turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
            // `wait_for` checks the current value first, so a turn that
            // settled before this call resolves at once.
            let mut settled = self.inner.settled.subscribe();
            Box::pin(async move {
                settled
                    .wait_for(|settled| settled.as_deref() == Some(turn.as_str()))
                    .await
                    .map(drop)
                    .map_err(|_| AppError::ChannelClosed("the gated session is gone".to_owned()))
            })
        }

        fn cancel(&self, _turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
            Box::pin(async { Ok(()) })
        }
        fn respond_permission(
            &self,
            _req: PermissionId,
            _decision: PermissionDecision,
            _note: Option<String>,
        ) -> BoxFuture<'_, Result<bool, AppError>> {
            Box::pin(async { Ok(true) })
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

    /// The production executor ([`crate::agent::scheduler::execute_turn`]) over
    /// `registry`, plus the receiver for the events it records: the
    /// scheduler tests below exercise the same turn lock, `send_turn` and
    /// `await_turn_completion` sequence the app runs, so a regression there
    /// fails them.
    fn production_executor(
        registry: AgentSessionRegistry,
    ) -> (
        impl Fn(AgentTurnRequest) -> BoxFuture<'static, ()> + Send + Sync + 'static,
        std::sync::mpsc::Receiver<crate::events::WriterMsg>,
    ) {
        let (tx, events) = std::sync::mpsc::channel();
        let sink = crate::events::EventSink::new(tx);
        let executor = move |request: AgentTurnRequest| -> BoxFuture<'static, ()> {
            Box::pin(crate::agent::scheduler::execute_turn(
                registry.clone(),
                sink.clone(),
                request,
            ))
        };
        (executor, events)
    }

    /// Waits until `total` turns have completed. A turn that never does
    /// fails the test once the 10 s bound elapses, which on the paused
    /// clock is as soon as nothing else can run; a synthesized receipt
    /// (the executor failed a dispatch) is reported as the cause.
    async fn wait_for_completed(
        tracker: &ConcurrencyTracker,
        total: usize,
        exec_log: &parking_lot::Mutex<Vec<String>>,
        events: &std::sync::mpsc::Receiver<crate::events::WriterMsg>,
    ) {
        let mut completed = tracker.completed.subscribe();
        let done = tokio::time::timeout(
            Duration::from_secs(10),
            completed.wait_for(|completed| *completed >= total),
        )
        .await
        .is_ok_and(|waited| waited.is_ok());
        if let Ok(msg) = events.try_recv() {
            panic!("synthesized receipt: {:?}", msg.event);
        }
        assert!(
            done,
            "timed out: {}/{total} completed, log: {:?}",
            *tracker.completed.borrow(),
            exec_log.lock()
        );
    }

    #[tokio::test(start_paused = true)]
    async fn test_two_rapid_turns_to_one_session_complete_in_order_not_dropped() {
        let registry = AgentSessionRegistry::new();
        let worker_id = Uuid::new_v4();
        let exec_log = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let tracker = Arc::new(ConcurrencyTracker::default());
        attach(
            &registry,
            worker_id,
            Arc::new(GatedSession::new(
                worker_id.to_string(),
                "w",
                Duration::from_millis(30),
                exec_log.clone(),
                tracker.clone(),
            )),
        );

        let (executor, events) = production_executor(registry.clone());
        let scheduler = AgentScheduler::new(
            AgentSchedulerConfig {
                concurrent_limit: 4,
            },
            executor,
        );

        // Two turns for the SAME worker, back-to-back: the second must
        // wait for the first to settle rather than hit AgentSessionBusy.
        for prompt in ["A", "B"] {
            scheduler
                .enqueue(AgentTurnRequest {
                    worker_id,
                    turn: TurnInput::from(prompt),
                    priority: TurnPriority::Normal,
                })
                .unwrap();
        }

        wait_for_completed(&tracker, 2, &exec_log, &events).await;
        assert!(
            events.try_recv().is_err(),
            "accepted turns settle through their session, never a synthesized receipt"
        );
        assert_eq!(
            *exec_log.lock(),
            ["w:A:start", "w:A:end", "w:B:start", "w:B:end"],
            "turn B must never start before turn A ends — both must complete, in order"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn test_the_cap_bounds_concurrent_executions_across_three_sessions_two_turns_each() {
        const CONCURRENT_LIMIT: usize = 2;
        const TURNS_PER_SESSION: usize = 2;
        let labels = ["s0", "s1", "s2"];

        let registry = AgentSessionRegistry::new();
        let exec_log = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let tracker = Arc::new(ConcurrencyTracker::default());
        let worker_ids: Vec<Uuid> = labels
            .iter()
            .map(|&label| {
                let worker_id = Uuid::new_v4();
                attach(
                    &registry,
                    worker_id,
                    Arc::new(GatedSession::new(
                        worker_id.to_string(),
                        label,
                        Duration::from_millis(40),
                        exec_log.clone(),
                        tracker.clone(),
                    )),
                );
                worker_id
            })
            .collect();

        let (executor, events) = production_executor(registry.clone());
        let scheduler = AgentScheduler::new(
            AgentSchedulerConfig {
                concurrent_limit: CONCURRENT_LIMIT,
            },
            executor,
        );
        for &worker_id in &worker_ids {
            for t in 0..TURNS_PER_SESSION {
                scheduler
                    .enqueue(AgentTurnRequest {
                        worker_id,
                        turn: TurnInput::from(format!("t{t}").as_str()),
                        priority: TurnPriority::Normal,
                    })
                    .unwrap();
            }
        }

        wait_for_completed(
            &tracker,
            labels.len() * TURNS_PER_SESSION,
            &exec_log,
            &events,
        )
        .await;
        assert!(
            events.try_recv().is_err(),
            "accepted turns settle through their session, never a synthesized receipt"
        );
        assert_eq!(
            tracker.max_observed.load(Ordering::SeqCst),
            CONCURRENT_LIMIT,
            "expected the running turns to both REACH and never EXCEED the concurrency limit"
        );

        // Each session's own two turns ran in order, never interleaved
        // with itself, while different sessions ran concurrently.
        let log = exec_log.lock().clone();
        for label in labels {
            let own: Vec<&str> = log
                .iter()
                .filter(|entry| entry.starts_with(&format!("{label}:")))
                .map(String::as_str)
                .collect();
            assert_eq!(
                own,
                [
                    format!("{label}:t0:start"),
                    format!("{label}:t0:end"),
                    format!("{label}:t1:start"),
                    format!("{label}:t1:end"),
                ],
                "session {label} must run t0 to completion before t1 starts"
            );
        }
    }
}
