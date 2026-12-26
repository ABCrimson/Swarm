//! The attention badge: how many workers wait on a permission question.
//!
//! A provider that needs a human decision emits `agent_permission_request`
//! without a suggested decision (one with a suggested decision reports a
//! denial the provider already made, and asks nothing). The log then says
//! once how that question ended, in its `agent_permission_resolved`: a
//! person answered it, on this desktop or in a browser, it timed out, the
//! provider withdrew it, or its turn or session ended. The shell follows
//! those two events (from the [`crate::startup`] event callback) and no
//! command. A settled turn closes nothing by itself, because a Codex
//! sub-agent can still wait when the main turn is done. An exited session
//! closes every question of its worker, in case the log could not take a
//! question's own ending.
//!
//! The badge is the number of distinct workers with an open question. It
//! is the dock badge on macOS and the launcher badge on Linux; Windows
//! has no badge count (tauri-runtime-wry ignores `set_badge_count` there).
//! When the number rises while the main window is unfocused, the window
//! requests the user's attention on every OS. Everything is driven from
//! Rust: the webview has no permission for any of it.

use std::collections::HashSet;

use parking_lot::Mutex;
use swarm_core::agent::PermissionId;
use swarm_core::events::SwarmEvent;
use swarm_core::worker::registry::WorkerId;
use tauri::{AppHandle, Manager, UserAttentionType};

use crate::MAIN_WINDOW;

/// The open permission questions, keyed by the asking worker and the
/// request id: an id is unique only per worker (each provider session
/// numbers its own requests). A pure type, so the counting is tested
/// without a window.
#[derive(Debug, Default)]
pub(crate) struct OpenQuestions {
    asks: HashSet<(WorkerId, PermissionId)>,
}

impl OpenQuestions {
    /// Opens or closes questions for one event of the ordered stream.
    pub(crate) fn observe(&mut self, event: &SwarmEvent) {
        match event {
            SwarmEvent::AgentPermissionRequest(request) if request.suggested_decision.is_none() => {
                self.asks
                    .insert((request.worker_id, request.request_id.clone()));
            }
            SwarmEvent::AgentPermissionResolved(resolved) => {
                self.asks
                    .remove(&(resolved.worker_id, resolved.request_id.clone()));
            }
            SwarmEvent::AgentSessionExited(exited) => {
                self.asks.retain(|(asker, _)| *asker != exited.worker_id);
            }
            _ => {}
        }
    }

    /// How many distinct workers wait on an answer: the badge.
    pub(crate) fn workers_waiting(&self) -> usize {
        self.asks
            .iter()
            .map(|(worker, _)| worker)
            .collect::<HashSet<_>>()
            .len()
    }
}

/// The open questions behind the badge, owned by the event callback.
#[derive(Default)]
pub(crate) struct Attention {
    questions: Mutex<OpenQuestions>,
}

impl Attention {
    /// Applies one event of the ordered stream and updates the badge.
    /// Every other event (terminal output among them) returns before the
    /// lock.
    pub(crate) fn on_event<R: tauri::Runtime>(&self, app: &AppHandle<R>, event: &SwarmEvent) {
        if !matches!(
            event,
            SwarmEvent::AgentPermissionRequest(_)
                | SwarmEvent::AgentPermissionResolved(_)
                | SwarmEvent::AgentSessionExited(_)
        ) {
            return;
        }
        self.update(
            |questions| questions.observe(event),
            |before, after| {
                show(app, before, after);
            },
        );
    }

    /// Runs `change` and, when the badge number moved, `notify` with the
    /// number before and after. `notify` runs under the lock, so it sees
    /// the changes in the order they were made.
    fn update(&self, change: impl FnOnce(&mut OpenQuestions), notify: impl FnOnce(usize, usize)) {
        let mut questions = self.questions.lock();
        let before = questions.workers_waiting();
        change(&mut questions);
        let after = questions.workers_waiting();
        if before != after {
            notify(before, after);
        }
    }
}

/// Queues the badge update on the main thread, which applies queued tasks
/// in order. There `is_focused` is answered directly; from another
/// thread it would block on the event loop.
fn show<R: tauri::Runtime>(app: &AppHandle<R>, before: usize, after: usize) {
    let handle = app.clone();
    let queued = app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window(MAIN_WINDOW) else {
            return;
        };
        let count = (after > 0).then(|| i64::try_from(after).unwrap_or(i64::MAX));
        if let Err(error) = window.set_badge_count(count) {
            tracing::warn!(%error, "failed to set the attention badge");
        }
        if after > before
            && !window.is_focused().unwrap_or(false)
            && let Err(error) =
                window.request_user_attention(Some(UserAttentionType::Informational))
        {
            tracing::warn!(%error, "failed to request the user's attention");
        }
    });
    if let Err(error) = queued {
        tracing::warn!(%error, "failed to queue the attention badge update");
    }
}

#[cfg(test)]
mod tests {
    use swarm_core::agent::{AgentTurnStatus, PermissionDecision};
    use swarm_core::events::{
        AgentPermissionRequestPayload, AgentPermissionResolvedPayload, AgentSessionExitedPayload,
        AgentTurnSettledPayload, ResolvedBy,
    };
    use tauri::test::{mock_builder, mock_context, noop_assets};

    use super::*;

    const WORKER: WorkerId = WorkerId::from_u128(1);

    fn ask(worker: WorkerId, request: &str) -> SwarmEvent {
        SwarmEvent::AgentPermissionRequest(AgentPermissionRequestPayload {
            worker_id: worker,
            turn_id: "turn".into(),
            request_id: request.into(),
            tool_use_id: None,
            tool: "Bash".into(),
            input: serde_json::Value::Null,
            suggested_decision: None,
            denial_subclass: None,
            message: None,
            expires_at_ms: None,
        })
    }

    fn resolved(worker: WorkerId, request: &str, by: ResolvedBy) -> SwarmEvent {
        SwarmEvent::AgentPermissionResolved(AgentPermissionResolvedPayload {
            worker_id: worker,
            turn_id: "turn".into(),
            request_id: request.into(),
            by,
            decision: None,
            note: None,
        })
    }

    fn settle(worker: WorkerId) -> SwarmEvent {
        SwarmEvent::AgentTurnSettled(AgentTurnSettledPayload {
            worker_id: worker,
            turn_id: "turn".into(),
            status: AgentTurnStatus::Ok,
            error: None,
            cost_usd: None,
            usage: None,
            duration_ms: 1,
            num_turns: None,
            cancelled: None,
            request_id: None,
        })
    }

    fn exit(worker: WorkerId) -> SwarmEvent {
        SwarmEvent::AgentSessionExited(AgentSessionExitedPayload {
            worker_id: worker,
            exit_code: Some(0),
            signal: None,
        })
    }

    #[test]
    fn a_question_waits() {
        let mut questions = OpenQuestions::default();
        questions.observe(&ask(WORKER, "r1"));
        assert_eq!(questions.workers_waiting(), 1);
    }

    #[test]
    fn an_answer_closes_the_question() {
        let mut questions = OpenQuestions::default();
        questions.observe(&ask(WORKER, "r1"));
        questions.observe(&resolved(WORKER, "r1", ResolvedBy::User));
        assert_eq!(questions.workers_waiting(), 0);
    }

    #[test]
    fn a_question_leaves_the_badge_by_whatever_ended_it() {
        for by in [
            ResolvedBy::User,
            ResolvedBy::Timeout,
            ResolvedBy::TurnCancelled,
            ResolvedBy::Provider,
            ResolvedBy::TurnEnded,
            ResolvedBy::SessionClosed,
        ] {
            let mut open = OpenQuestions::default();
            open.observe(&ask(WORKER, "1"));
            assert_eq!(open.workers_waiting(), 1);
            open.observe(&resolved(WORKER, "1", by));
            assert_eq!(open.workers_waiting(), 0, "{by:?}");
        }
    }

    /// A Codex sub-agent still waits when the main turn is done.
    #[test]
    fn a_settled_turn_does_not_close_a_question_that_is_still_open() {
        let mut open = OpenQuestions::default();
        open.observe(&ask(WORKER, "sub"));
        open.observe(&settle(WORKER));
        assert_eq!(open.workers_waiting(), 1);
        open.observe(&exit(WORKER));
        assert_eq!(open.workers_waiting(), 0);
    }

    #[test]
    fn an_exited_session_closes_its_workers_questions() {
        let mut questions = OpenQuestions::default();
        questions.observe(&ask(WORKER, "r1"));
        questions.observe(&exit(WORKER));
        assert_eq!(questions.workers_waiting(), 0);
    }

    /// A request with a suggested decision reports a denial the provider
    /// already made: nothing is left to answer.
    #[test]
    fn a_denial_report_asks_nothing() {
        let mut questions = OpenQuestions::default();
        let SwarmEvent::AgentPermissionRequest(mut payload) = ask(WORKER, "r1") else {
            unreachable!()
        };
        payload.suggested_decision = Some(PermissionDecision::Deny);
        questions.observe(&SwarmEvent::AgentPermissionRequest(payload));
        assert_eq!(questions.workers_waiting(), 0);
    }

    /// The badge counts workers, not questions.
    #[test]
    fn two_questions_from_one_worker_count_once() {
        let mut questions = OpenQuestions::default();
        questions.observe(&ask(WORKER, "r1"));
        questions.observe(&ask(WORKER, "r2"));
        assert_eq!(questions.workers_waiting(), 1);
        questions.observe(&resolved(WORKER, "r1", ResolvedBy::User));
        assert_eq!(questions.workers_waiting(), 1);
    }

    /// Request ids are unique only per worker: the same id from two
    /// workers is two questions, and answering one leaves the other.
    #[test]
    fn the_same_request_id_from_two_workers_is_two_questions() {
        let other = WorkerId::from_u128(2);
        let mut questions = OpenQuestions::default();
        questions.observe(&ask(WORKER, "7"));
        questions.observe(&ask(other, "7"));
        assert_eq!(questions.workers_waiting(), 2);
        questions.observe(&resolved(WORKER, "7", ResolvedBy::User));
        assert_eq!(questions.workers_waiting(), 1);
    }

    /// The ending of another worker's question leaves this worker's open.
    #[test]
    fn an_ending_leaves_other_workers_questions() {
        let other = WorkerId::from_u128(2);
        let mut questions = OpenQuestions::default();
        questions.observe(&ask(WORKER, "r1"));
        questions.observe(&ask(other, "r2"));
        questions.observe(&resolved(other, "r2", ResolvedBy::User));
        assert_eq!(questions.workers_waiting(), 1);
    }

    /// The callback hands on both events of a question, not only the first.
    #[test]
    fn the_event_callback_follows_a_question_to_its_ending() {
        let app = mock_builder().build(mock_context(noop_assets())).unwrap();
        let attention = Attention::default();
        for (event, waiting) in [
            (ask(WORKER, "r1"), 1),
            (settle(WORKER), 1),
            (resolved(WORKER, "r1", ResolvedBy::Timeout), 0),
            (ask(WORKER, "r2"), 1),
            (exit(WORKER), 0),
        ] {
            attention.on_event(app.handle(), &event);
            assert_eq!(attention.questions.lock().workers_waiting(), waiting);
        }
    }

    /// The badge is shown only when the count moves, and attention is
    /// requested only when it rises.
    #[test]
    fn changes_are_reported_only_when_the_count_moves() {
        let attention = Attention::default();
        let moved = |change: &dyn Fn(&mut OpenQuestions)| {
            let mut moved = None;
            attention.update(change, |before, after| moved = Some((before, after)));
            moved
        };
        assert_eq!(moved(&|q| q.observe(&ask(WORKER, "r1"))), Some((0, 1)));
        assert_eq!(moved(&|q| q.observe(&ask(WORKER, "r2"))), None);
        assert_eq!(
            moved(&|q| q.observe(&resolved(WORKER, "r1", ResolvedBy::User))),
            None
        );
        assert_eq!(moved(&|q| q.observe(&exit(WORKER))), Some((1, 0)));
    }
}
