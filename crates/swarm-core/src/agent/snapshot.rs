//! What a provider session keeps so that it can say where it stands
//! ([`super::adapter::AgentSession::snapshot`]): the facts it announced, and
//! for each open question what a client that attached late may see of it. The
//! types a client receives are in [`super::adapter`].

use serde::Serialize;
use serde_json::{Map, Value};
use tokio::sync::oneshot;
use tokio::sync::oneshot::error::TryRecvError;
use uuid::Uuid;

use super::adapter::{
    AgentSessionSnapshot, Capabilities, OpenPermission, OpenTurn, ProviderId, SessionKey, TrustTier,
};
use crate::events::AgentSessionStartedPayload;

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
            capabilities: self.capabilities.clone(),
            started_at_ms: self.started_at_ms,
            turn,
            open_permissions,
        }
    }
}

/// An open question as a list shows it, and the way its event's seq arrives.
#[derive(Debug)]
pub(super) struct OpenAsk {
    listed: OpenPermission,
    /// The writer's acknowledgement of the event, until it came or cannot.
    written: Option<oneshot::Receiver<u64>>,
}

impl OpenAsk {
    pub(super) fn new(listed: OpenPermission) -> Self {
        Self {
            listed,
            written: None,
        }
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

    /// The question now. Never waits: a seq that has not come is `None`, and
    /// stays `None` when the writer could not persist the event and dropped
    /// its end.
    pub(super) fn listed(&mut self) -> OpenPermission {
        match self.written.as_mut().map(oneshot::Receiver::try_recv) {
            Some(Ok(seq)) => {
                self.listed.seq = Some(seq);
                self.written = None;
            }
            Some(Err(TryRecvError::Closed)) => self.written = None,
            Some(Err(TryRecvError::Empty)) | None => {}
        }
        self.listed.clone()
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
            tool: "Bash".to_owned(),
            input: Value::Null,
            input_truncated: false,
            message: None,
            asked_at_ms,
            expires_at_ms: None,
        }
    }

    #[test]
    fn a_question_has_its_seq_from_the_moment_the_writer_acknowledged_it() {
        let mut ask = OpenAsk::new(question("r1", 1));
        assert_eq!(ask.listed().seq, None);
        let (ack, written) = oneshot::channel();
        ask.written_as(written);
        assert_eq!(ask.listed().seq, None);
        ack.send(42).expect("the ask still listens");
        assert_eq!(ask.listed().seq, Some(42));
        assert_eq!(ask.listed().seq, Some(42), "the seq outlives its channel");
    }

    #[test]
    fn a_question_whose_event_was_never_written_keeps_no_seq() {
        let mut ask = OpenAsk::new(question("r1", 1));
        let (ack, written) = oneshot::channel::<u64>();
        ask.written_as(written);
        drop(ack);
        assert_eq!(ask.listed().seq, None);
        assert_eq!(ask.listed().seq, None);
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
