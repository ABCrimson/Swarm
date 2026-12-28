//! What a provider session keeps so that it can say where it stands
//! ([`super::adapter::AgentSession::snapshot`]): the facts it announced, and
//! each open question: what a client that attached late may see of it, the
//! answer on its way to the provider, and how it ends. The types a client
//! receives are in [`super::adapter`].

use std::sync::Arc;

use serde::Serialize;
use serde_json::{Map, Value};
use tokio::sync::oneshot;
use tokio::sync::oneshot::error::TryRecvError;
use uuid::Uuid;

use super::adapter::{
    AgentSessionSnapshot, Capabilities, OpenPermission, OpenTurn, PermissionDecision, ProviderId,
    SessionKey, TrustTier, TurnOrigin,
};
use super::delivery::Delivery;
use crate::events::{
    AgentPermissionResolvedPayload, AgentSessionStartedPayload, Provenance, ResolvedBy, SwarmEvent,
};

/// The most a listed input may hold, in bytes of JSON. A `Write` can carry a
/// whole file, and one list names every open question of every session.
const INPUT_LIMIT: usize = 64 * 1024;

/// The most a listed message may hold, in bytes of JSON. The provider's words
/// are prose of any length, and one list names every open question.
const MESSAGE_LIMIT: usize = 4 * 1024;

/// What a session announced when it started; fixed for its lifetime.
#[derive(Debug, Clone)]
pub(super) struct SessionFacts {
    pub(super) worker_id: Uuid,
    pub(super) provider: ProviderId,
    pub(super) session_key: SessionKey,
    pub(super) model: String,
    pub(super) trust_tier: TrustTier,
    pub(super) cwd: String,
    /// `cwd` is the user's home folder.
    pub(super) in_home: bool,
    pub(super) capabilities: Capabilities,
    pub(super) started_at_ms: i64,
    /// The session continues an earlier conversation.
    pub(super) resumed: bool,
}

impl SessionFacts {
    /// The payload of its `agent_session_started`.
    pub(super) fn started(&self) -> AgentSessionStartedPayload {
        AgentSessionStartedPayload {
            worker_id: self.worker_id,
            provider: self.provider,
            session_key: self.session_key.clone(),
            model: self.model.clone(),
            cwd: self.cwd.clone(),
            in_home: self.in_home.then_some(true),
            capabilities: self.capabilities.clone(),
            trust_tier: Some(self.trust_tier),
            resumed: self.resumed.then_some(true),
        }
    }

    /// The session as a list shows it. `model_now` is the model a
    /// session-wide change left, if there was one.
    pub(super) fn snapshot(
        &self,
        model_now: Option<&str>,
        turn: Option<OpenTurn>,
        mut open_permissions: Vec<OpenPermission>,
    ) -> AgentSessionSnapshot {
        // The adapters keep them in a map; ids break a tie within one millisecond.
        open_permissions
            .sort_by(|a, b| (a.asked_at_ms, &a.request_id).cmp(&(b.asked_at_ms, &b.request_id)));
        AgentSessionSnapshot {
            worker_id: self.worker_id,
            provider: self.provider,
            session_key: self.session_key.clone(),
            model: model_now.unwrap_or(&self.model).to_owned(),
            trust_tier: self.trust_tier,
            cwd: self.cwd.clone(),
            in_home: self.in_home.then_some(true),
            capabilities: self.capabilities.clone(),
            started_at_ms: self.started_at_ms,
            turn,
            open_permissions,
        }
    }
}

/// What ends a question other than an answer that was written.
#[derive(Debug, Clone, Copy)]
pub(super) enum End {
    /// Nobody answered in time: SWARM denies it now.
    Timeout,
    /// A person stops the turn.
    Cancelled,
    /// The provider took it back: no answer counts any more.
    Withdrawn,
    /// SWARM declines it, for this reason: its provider could take the answer to
    /// it for the answer to another question.
    Refused(&'static str),
    /// The provider closed it or its turn, perhaps because of the answer.
    Settled(ResolvedBy),
    /// The process is gone, or the app closes its log before that.
    Closed,
}

/// An answer that was given and has not ended its question yet.
#[derive(Debug)]
struct Answer {
    decision: PermissionDecision,
    /// Redacted.
    note: Option<String>,
    delivery: Arc<Delivery>,
}

/// An open question: what a list shows of it, the way its event's seq
/// arrives, and the answer on its way.
///
/// It lives in its adapter's map, behind the session's lock. Whoever takes it
/// out emits the `agent_permission_resolved` that [`Self::answered`] or
/// [`Self::end`] returns: in the same critical section, or, for a teardown
/// that took the whole map, before the settle. An answer on its way leaves
/// the question where it is, and its [`Delivery`] decides whether the answer
/// or something else ended it.
#[derive(Debug)]
pub(super) struct OpenAsk {
    id: Uuid,
    worker_id: Uuid,
    origin: TurnOrigin,
    listed: OpenPermission,
    /// The writer's acknowledgement of the event, until it came or cannot.
    written: Option<oneshot::Receiver<u64>>,
    answer: Option<Answer>,
}

impl OpenAsk {
    /// A question of `worker_id`, asked in a turn that came from `origin`.
    pub(super) fn new(worker_id: Uuid, origin: TurnOrigin, listed: OpenPermission) -> Self {
        Self {
            id: Uuid::new_v4(),
            worker_id,
            origin,
            listed,
            written: None,
            answer: None,
        }
    }

    /// Tells this question from a later one under the same request id.
    pub(super) fn id(&self) -> Uuid {
        self.id
    }

    /// Takes the receiver [`crate::events::EventSink::emit_awaiting_seq`]
    /// returned for this question's event.
    pub(super) fn written_as(&mut self, written: oneshot::Receiver<u64>) {
        self.written = Some(written);
    }

    /// The turn that asked; a sub-agent's question names its own.
    pub(super) fn turn_id(&self) -> &str {
        &self.listed.turn_id
    }

    /// The question now, or `None` while an answer is on its way: nobody can
    /// answer it then. Never waits: a seq that has not come is `None`, and
    /// stays `None` when the writer could not persist the event and dropped
    /// its end.
    pub(super) fn listed(&mut self) -> Option<OpenPermission> {
        match self.written.as_mut().map(oneshot::Receiver::try_recv) {
            Some(Ok(seq)) => {
                self.listed.seq = Some(seq);
                self.written = None;
            }
            Some(Err(TryRecvError::Closed)) => self.written = None,
            Some(Err(TryRecvError::Empty)) | None => {}
        }
        self.answer.is_none().then(|| self.listed.clone())
    }

    /// Takes an answer, whose `note` is redacted already, and returns the
    /// [`Delivery`] to write it under. `None`: an answer is on its way.
    pub(super) fn answer(
        &mut self,
        decision: PermissionDecision,
        note: Option<String>,
    ) -> Option<Arc<Delivery>> {
        if self.answer.is_some() {
            return None;
        }
        let delivery = Arc::new(Delivery::default());
        self.answer = Some(Answer {
            decision,
            note,
            delivery: Arc::clone(&delivery),
        });
        Some(delivery)
    }

    /// The answer could not be written: the question is open again.
    pub(super) fn reopen(&mut self) {
        self.answer = None;
    }

    /// The answer was written: the event that says so.
    pub(super) fn answered(self) -> (SwarmEvent, Provenance) {
        self.resolved(ResolvedBy::User, None)
    }

    /// The event of a question that `end` ends, or `None` when the answer on
    /// its way ends it instead. An answer still queued is never sent after
    /// this, so what the event says stays true.
    pub(super) fn end(&self, end: End) -> Option<(SwarmEvent, Provenance)> {
        let delivery = self.answer.as_ref().map(|answer| &*answer.delivery);
        let unsent = || delivery.is_none_or(Delivery::void_unsent);
        let by = match end {
            End::Timeout if unsent() => ResolvedBy::Timeout,
            End::Cancelled if unsent() => ResolvedBy::TurnCancelled,
            End::Refused(_) if unsent() => ResolvedBy::Provider,
            End::Timeout | End::Cancelled | End::Refused(_) => return None,
            End::Withdrawn => {
                if let Some(delivery) = delivery {
                    delivery.void();
                }
                ResolvedBy::Provider
            }
            // Voided first: an answer still queued must not go out after a
            // row that does not name it. The provider can have acted on one
            // that is being written, so that one counts.
            End::Settled(by) if unsent() || !delivery.is_some_and(Delivery::credit) => by,
            End::Settled(_) => ResolvedBy::User,
            End::Closed if delivery.is_none_or(Delivery::void_unfinished) => {
                ResolvedBy::SessionClosed
            }
            End::Closed => ResolvedBy::User,
        };
        let why = match end {
            End::Refused(why) => Some(why),
            _ => None,
        };
        Some(self.resolved(by, why))
    }

    /// The event that names `by`, with the answer when a person ended it, and
    /// else with `why` SWARM did.
    fn resolved(&self, by: ResolvedBy, why: Option<&str>) -> (SwarmEvent, Provenance) {
        let answer = self.answer.as_ref().filter(|_| by == ResolvedBy::User);
        let event = SwarmEvent::AgentPermissionResolved(AgentPermissionResolvedPayload {
            worker_id: self.worker_id,
            turn_id: self.listed.turn_id.clone(),
            request_id: self.listed.request_id.clone(),
            decision: answer.map(|answer| answer.decision),
            by,
            note: match answer {
                Some(answer) => answer.note.clone(),
                None => why.map(str::to_owned),
            },
        });
        (event, self.origin.provenance())
    }
}

/// The input as a list may carry it, and whether it was cut to
/// [`INPUT_LIMIT`]. A cut object keeps its small fields whole (paths, flags)
/// and as much of the first string that does not fit as there is room for;
/// anything else that does not fit is left out.
pub(super) fn bounded_input(input: &Value) -> (Value, bool) {
    if json_len(input) <= INPUT_LIMIT {
        return (input.clone(), false);
    }
    let cut = match input {
        Value::Object(fields) => {
            let mut by_size: Vec<(usize, &String, &Value)> = fields
                .iter()
                .map(|(key, value)| (json_len(value), key, value))
                .collect();
            by_size.sort_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
            let mut part = Map::new();
            let mut room = INPUT_LIMIT - "{}".len();
            for (size, key, value) in by_size {
                let Some(left) = room.checked_sub(json_len(key) + ":,".len()) else {
                    break;
                };
                if size <= left {
                    part.insert(key.clone(), value.clone());
                    room = left - size;
                } else if let Value::String(text) = value
                    && left >= "\"\"".len()
                {
                    part.insert(key.clone(), cut_text(text, left).into());
                    break;
                }
            }
            Value::Object(part)
        }
        Value::String(text) => cut_text(text, INPUT_LIMIT).into(),
        // An array or a number has no part that would not mislead.
        _ => Value::Null,
    };
    (cut, true)
}

/// The message as a list may carry it, and whether it was cut to
/// [`MESSAGE_LIMIT`].
pub(super) fn bounded_message(message: Option<&str>) -> (Option<String>, bool) {
    let part = message.map(|text| cut_text(text, MESSAGE_LIMIT));
    (part.map(str::to_owned), part != message)
}

/// Bytes of JSON `value` serializes to.
fn json_len<T: Serialize + ?Sized>(value: &T) -> usize {
    serde_json::to_vec(value).map_or(usize::MAX, |json| json.len())
}

/// The longest start of `text` whose JSON string, quotes included, fits in
/// `room` bytes, never ending inside a character.
fn cut_text(text: &str, room: usize) -> &str {
    let mut left = room.saturating_sub("\"\"".len());
    for (at, character) in text.char_indices() {
        let size = match character {
            '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
            // Any other control character is written `\u00xx`.
            '\0'..='\u{1f}' => 6,
            other => other.len_utf8(),
        };
        match left.checked_sub(size) {
            Some(rest) => left = rest,
            None => return text.split_at(at).0,
        }
    }
    text
}

/// A live, idle session for the tests of whoever lists sessions.
#[cfg(test)]
pub(crate) fn listed_session(worker_id: Uuid, started_at_ms: i64) -> AgentSessionSnapshot {
    SessionFacts {
        worker_id,
        provider: ProviderId::ClaudeCode,
        session_key: worker_id.to_string(),
        model: "opus".to_owned(),
        trust_tier: TrustTier::Standard,
        cwd: "/work".to_owned(),
        in_home: false,
        capabilities: Capabilities {
            partial_deltas: true,
            resume: true,
            native_cost: true,
            permission_modes: Vec::new(),
            cancel_granularity: super::adapter::CancelGranularity::Graceful,
            interrupt_midturn: false,
            worktree_aware: true,
            interactive_permissions: true,
        },
        started_at_ms,
        resumed: false,
    }
    .snapshot(None, None, Vec::new())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn question(request_id: &str, asked_at_ms: i64) -> OpenPermission {
        OpenPermission {
            request_id: request_id.to_owned(),
            seq: None,
            turn_id: "t1".to_owned(),
            tool_use_id: None,
            tool: "Bash".to_owned(),
            input: Value::Null,
            input_truncated: false,
            message: None,
            asked_at_ms,
            expires_at_ms: None,
        }
    }

    fn open_ask() -> OpenAsk {
        OpenAsk::new(Uuid::nil(), TurnOrigin::default(), question("r1", 1))
    }

    fn listed_seq(ask: &mut OpenAsk) -> Option<u64> {
        ask.listed().expect("no answer is on its way").seq
    }

    #[test]
    fn a_question_has_its_seq_from_the_moment_the_writer_acknowledged_it() {
        let mut ask = open_ask();
        assert_eq!(listed_seq(&mut ask), None);
        let (ack, written) = oneshot::channel();
        ask.written_as(written);
        assert_eq!(listed_seq(&mut ask), None);
        ack.send(42).expect("the ask still listens");
        assert_eq!(listed_seq(&mut ask), Some(42));
        assert_eq!(
            listed_seq(&mut ask),
            Some(42),
            "the seq outlives its channel"
        );
    }

    /// How far the answer to a question got.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Got {
        None,
        Queued,
        Writing,
        Written,
        Failed,
    }

    /// `end` of an ask whose answer got as far as `got`: the row's `by`, and
    /// the answer's delivery. A row names a decision and a note exactly when
    /// it says `user`.
    fn ended(end: End, got: Got) -> (Option<String>, Option<Arc<Delivery>>) {
        let mut ask = open_ask();
        let delivery = (got != Got::None).then(|| {
            ask.answer(PermissionDecision::Deny, Some("why".to_owned()))
                .expect("the first answer")
        });
        if let Some(delivery) = &delivery {
            assert_eq!(ask.listed(), None, "an answer is on its way");
            if got != Got::Queued {
                assert!(delivery.begin());
            }
            match got {
                Got::Written => delivery.finish(true),
                Got::Failed => delivery.finish(false),
                Got::None | Got::Queued | Got::Writing => {}
            }
        }
        let by = ask.end(end).map(|(event, _)| {
            let row = event.payload_json().expect("a row");
            let row: Value = serde_json::from_str(&row).expect("JSON");
            let by = row["by"].as_str().expect("what ended it").to_owned();
            let said = match end {
                _ if by == "user" => (Some("deny"), Some("why")),
                End::Refused(why) => (None, Some(why)),
                _ => (None, None),
            };
            assert_eq!((row["decision"].as_str(), row["note"].as_str()), said);
            by
        });
        (by, delivery)
    }

    #[test]
    fn test_a_question_ends_as_the_table_says() {
        use Got::{Failed, None as Unanswered, Queued, Writing, Written};
        const STATES: [Got; 5] = [Unanswered, Queued, Writing, Written, Failed];
        for (end, row) in [
            (
                End::Timeout,
                ["timeout", "timeout", "", "", "timeout"].as_slice(),
            ),
            (
                End::Cancelled,
                &["turn_cancelled", "turn_cancelled", "", "", "turn_cancelled"],
            ),
            (End::Withdrawn, &["provider"; 5]),
            (
                End::Refused("two under one id"),
                &["provider", "provider", "", "", "provider"],
            ),
            (
                End::Settled(ResolvedBy::TurnEnded),
                &["turn_ended", "turn_ended", "user", "user", "turn_ended"],
            ),
            (
                End::Closed,
                &[
                    "session_closed",
                    "session_closed",
                    "session_closed",
                    "user",
                    "session_closed",
                ],
            ),
        ] {
            assert_eq!(row.len(), STATES.len());
            for (got, by) in STATES.into_iter().zip(row) {
                let (named, delivery) = ended(end, got);
                assert_eq!(named.as_deref().unwrap_or(""), *by, "{end:?}, {got:?}");
                let Some(delivery) = delivery else { continue };
                if got == Queued {
                    assert!(!delivery.begin(), "{end:?}: the answer is never sent");
                }
                // The writer's word that comes after the row changes nothing.
                if got == Writing && !by.is_empty() {
                    delivery.finish(*by != "user");
                }
                if !by.is_empty() {
                    assert_eq!(delivery.is_written(), *by == "user", "{end:?}, {got:?}");
                }
            }
        }
    }

    #[test]
    fn a_question_takes_one_answer_at_a_time_and_its_row_names_the_cause() {
        let origin = TurnOrigin {
            request_id: None,
            cause_seq: Some(41),
        };
        let mut ask = OpenAsk::new(Uuid::nil(), origin, question("r1", 1));
        assert!(ask.answer(PermissionDecision::Allow, None).is_some());
        assert!(ask.answer(PermissionDecision::Deny, None).is_none());
        ask.reopen();
        assert!(ask.listed().is_some(), "it can be answered again");
        assert!(ask.answer(PermissionDecision::Deny, None).is_some());
        let (event, from) = ask.answered();
        let SwarmEvent::AgentPermissionResolved(row) = event else {
            panic!("not a row: {event:?}");
        };
        assert_eq!(
            (row.by, row.decision),
            (ResolvedBy::User, Some(PermissionDecision::Deny))
        );
        assert_eq!(from.cause_seq, Some(41));
    }

    #[test]
    fn a_question_whose_event_was_never_written_keeps_no_seq() {
        let mut ask = open_ask();
        let (ack, written) = oneshot::channel::<u64>();
        ask.written_as(written);
        drop(ack);
        assert_eq!(listed_seq(&mut ask), None);
        assert_eq!(listed_seq(&mut ask), None);
    }

    #[test]
    fn an_input_within_the_limit_is_listed_whole() {
        // Two quotes and the text: exactly the limit.
        let input = json!("x".repeat(INPUT_LIMIT - 2));
        assert_eq!(bounded_input(&input), (input, false));
    }

    #[test]
    fn a_large_input_keeps_its_small_fields_and_a_start_of_the_large_one() {
        // Each character is three bytes, each line break two of JSON.
        let content = "語\n".repeat(100_000);
        let input = json!({ "content": content, "file_path": "/etc/hosts", "count": 7 });
        let (part, cut) = bounded_input(&input);
        assert!(cut);
        assert_eq!(
            (&part["file_path"], &part["count"]),
            (&input["file_path"], &input["count"])
        );
        let start = part["content"].as_str().expect("a start of the text");
        assert!(content.starts_with(start) && start.len() > INPUT_LIMIT / 2);
        assert!(json_len(&part) <= INPUT_LIMIT, "{} bytes", json_len(&part));

        let (part, cut) = bounded_input(&json!(vec!["x"; INPUT_LIMIT]));
        assert_eq!((part, cut), (Value::Null, true));
    }

    #[test]
    fn a_text_with_no_room_for_its_quotes_is_left_out() {
        // `{"a":"…",` and `"b":` take the limit but for `room` bytes.
        for room in 0..4 {
            let small = "x".repeat(INPUT_LIMIT - "{}".len() - 2 * "\"a\":,".len() - 2 - room);
            let input = json!({ "a": small, "b": "y".repeat(INPUT_LIMIT) });
            let (part, cut) = bounded_input(&input);
            assert!(cut && json_len(&part) <= INPUT_LIMIT, "room {room}");
            assert_eq!(part["a"], input["a"]);
            assert_eq!(part.get("b").is_some(), room >= 2, "room {room}");
        }
    }

    #[test]
    fn a_message_is_cut_only_past_its_limit() {
        assert_eq!(bounded_message(None), (None, false));
        // Two quotes and the text: exactly the limit.
        let fits = "x".repeat(MESSAGE_LIMIT - 2);
        assert_eq!(bounded_message(Some(&fits)), (Some(fits.clone()), false));
        let long = format!("{fits}y");
        assert_eq!(bounded_message(Some(&long)), (Some(fits), true));
    }

    #[test]
    fn a_session_lists_its_questions_oldest_first_and_the_model_that_answers() {
        let id = Uuid::new_v4();
        assert_eq!(listed_session(id, 5).model, "opus");
        let facts = SessionFacts {
            worker_id: id,
            provider: ProviderId::Codex,
            session_key: "thread".to_owned(),
            model: "model-a".to_owned(),
            trust_tier: TrustTier::Restricted,
            cwd: "/work".to_owned(),
            in_home: false,
            capabilities: listed_session(id, 5).capabilities,
            started_at_ms: 5,
            resumed: false,
        };
        let listed = facts.snapshot(
            Some("model-b"),
            None,
            vec![question("b", 2), question("c", 1), question("a", 2)],
        );
        let ids: Vec<&str> = listed
            .open_permissions
            .iter()
            .map(|open| open.request_id.as_str())
            .collect();
        assert_eq!(
            (ids, listed.model.as_str()),
            (vec!["c", "a", "b"], "model-b")
        );
        let started = facts.started();
        assert_eq!(started.model, "model-a");
        assert_eq!(
            (started.trust_tier, started.resumed),
            (Some(TrustTier::Restricted), None)
        );
        let resumed = SessionFacts {
            resumed: true,
            ..facts
        };
        assert_eq!(resumed.started().resumed, Some(true));
    }
}
