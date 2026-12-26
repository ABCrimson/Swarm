//! What must hold in every log an adapter writes, checked over envelopes as
//! they are on the wire. Each rule holds for every prefix of a true log.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

/// One line per broken rule about questions; empty when the log is honest.
pub(crate) fn question_faults(events: &[Value]) -> Vec<String> {
    let mut faults = Vec::new();
    // (worker, request id) of each open question, and the turn that asked.
    let mut open: HashMap<(String, String), String> = HashMap::new();
    for event in events {
        let (kind, payload) = (event["type"].as_str().unwrap_or(""), &event["payload"]);
        let text = |key: &str| payload[key].as_str().unwrap_or("").to_owned();
        let key = (text("workerId"), text("requestId"));
        match kind {
            "agent_permission_request" if payload["suggestedDecision"].is_null() => {
                if open.insert(key.clone(), text("turnId")).is_some() {
                    faults.push(format!("{key:?} asked again while open"));
                }
            }
            "agent_permission_resolved" => {
                if open.remove(&key).is_none() {
                    faults.push(format!("{key:?} ended twice, or was never asked"));
                }
                let by_user = payload["by"] == "user";
                if by_user == payload["decision"].is_null() {
                    faults.push(format!(
                        "{key:?} by {} with decision {}",
                        payload["by"], payload["decision"]
                    ));
                }
            }
            "agent_turn_settled" => {
                for (left, turn) in &open {
                    if left.0 == key.0 && *turn == text("turnId") {
                        faults.push(format!("turn {turn} settled with {left:?} open"));
                    }
                }
            }
            "agent_session_exited" => {
                for left in open.keys().filter(|left| left.0 == key.0) {
                    faults.push(format!("the session exited with {left:?} open"));
                }
            }
            _ => {}
        }
    }
    faults
}

/// One line per broken rule about turns; empty when the log is honest.
pub(crate) fn turn_faults(events: &[Value]) -> Vec<String> {
    let mut faults = Vec::new();
    let (mut started, mut settled) = (HashSet::new(), HashSet::new());
    let (mut named, mut ended) = (HashSet::new(), HashSet::new());
    // The calls without a result. A command can outlive the turn that began it.
    let mut running = HashSet::new();
    for event in events {
        let (kind, payload) = (event["type"].as_str().unwrap_or(""), &event["payload"]);
        let Some(turn) = payload["turnId"].as_str() else {
            continue;
        };
        let request = payload["requestId"].as_str();
        match kind {
            "agent_turn_dispatched" => {
                // A turn that Codex began by itself can take a message in, and
                // then a second start names it.
                let joined = request.is_some() && named.insert(turn);
                if !started.insert(turn) && !joined || settled.contains(turn) {
                    faults.push(format!("turn {turn} started twice, or after its end"));
                }
            }
            "agent_block" | "agent_tool_call" | "agent_tool_result" | "agent_turn_delta" => {
                if !started.contains(turn) {
                    faults.push(format!("{kind} of turn {turn} before its start"));
                }
                let call = (turn, payload["toolUseId"].as_str());
                let ends_a_call = kind == "agent_tool_result" && running.remove(&call);
                if kind == "agent_tool_call" {
                    running.insert(call);
                }
                if settled.contains(turn) && !ends_a_call {
                    faults.push(format!("{kind} of turn {turn} after its end"));
                }
            }
            "agent_turn_settled" => {
                if !settled.insert(turn) {
                    faults.push(format!("turn {turn} settled twice"));
                }
                if let Some(request) = request
                    && !ended.insert(request)
                {
                    faults.push(format!("request {request} ended twice"));
                }
            }
            _ => {}
        }
    }
    faults
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn event(kind: &str, payload: Value) -> Value {
        json!({ "type": kind, "payload": payload })
    }

    fn asked(id: &str) -> Value {
        event(
            "agent_permission_request",
            json!({ "workerId": "w", "turnId": "t", "requestId": id }),
        )
    }

    fn resolved(id: &str, by: &str, decision: Option<&str>) -> Value {
        event(
            "agent_permission_resolved",
            json!({ "workerId": "w", "turnId": "t", "requestId": id, "by": by, "decision": decision }),
        )
    }

    fn settled(turn: &str) -> Value {
        event(
            "agent_turn_settled",
            json!({ "workerId": "w", "turnId": turn }),
        )
    }

    fn exited(worker: &str) -> Value {
        event("agent_session_exited", json!({ "workerId": worker }))
    }

    const NONE: [&str; 0] = [];

    #[test]
    fn a_question_ends_once_and_by_a_person_only_with_a_decision() {
        let key = r#"("w", "q")"#;
        for (log, fault) in [
            (vec![asked("q"), asked("q")], "asked again while open"),
            (
                vec![resolved("q", "timeout", None)],
                "ended twice, or was never asked",
            ),
            (
                vec![
                    asked("q"),
                    resolved("q", "user", Some("allow")),
                    resolved("q", "provider", None),
                ],
                "ended twice, or was never asked",
            ),
            (
                vec![asked("q"), resolved("q", "user", None)],
                r#"by "user" with decision null"#,
            ),
            (
                vec![asked("q"), resolved("q", "timeout", Some("deny"))],
                r#"by "timeout" with decision "deny""#,
            ),
        ] {
            assert_eq!(question_faults(&log), [format!("{key} {fault}")]);
        }
        let mut report = asked("q");
        report["payload"]["suggestedDecision"] = json!("deny");
        assert_eq!(
            question_faults(&[report, settled("t"), exited("w")]),
            NONE,
            "a report is no question"
        );
    }

    #[test]
    fn neither_a_turn_nor_a_session_ends_over_an_open_question() {
        let left = r#"("w", "q")"#;
        assert_eq!(
            question_faults(&[asked("q"), settled("t")]),
            [format!("turn t settled with {left} open")]
        );
        assert_eq!(
            question_faults(&[asked("q"), exited("w")]),
            [format!("the session exited with {left} open")]
        );
        assert_eq!(
            question_faults(&[asked("q"), settled("another"), exited("another")]),
            NONE,
            "another turn and another worker may end"
        );
        assert_eq!(
            question_faults(&[
                asked("q"),
                resolved("q", "user", Some("allow")),
                settled("t"),
                exited("w"),
            ]),
            NONE
        );
    }

    #[test]
    fn a_turn_starts_once_before_its_work_and_ends_once() {
        let of = |kind: &str| event(kind, json!({ "workerId": "w", "turnId": "t" }));
        let ended = |turn: &str| {
            event(
                "agent_turn_settled",
                json!({ "workerId": "w", "turnId": turn, "requestId": "r" }),
            )
        };
        let start = || of("agent_turn_dispatched");
        let twice = "turn t started twice, or after its end";
        for (log, fault) in [
            (vec![start(), start()], twice),
            (vec![settled("t"), start()], twice),
            (
                vec![of("agent_block")],
                "agent_block of turn t before its start",
            ),
            (
                vec![of("agent_tool_call")],
                "agent_tool_call of turn t before its start",
            ),
            (
                vec![of("agent_tool_result")],
                "agent_tool_result of turn t before its start",
            ),
            (
                vec![of("agent_turn_delta")],
                "agent_turn_delta of turn t before its start",
            ),
            (
                vec![start(), settled("t"), of("agent_block")],
                "agent_block of turn t after its end",
            ),
            (vec![settled("t"), settled("t")], "turn t settled twice"),
            (vec![ended("t"), ended("u")], "request r ended twice"),
        ] {
            assert_eq!(turn_faults(&log), [fault]);
        }
        assert_eq!(
            turn_faults(&[start(), of("agent_block"), ended("t"), exited("w")]),
            NONE
        );
        let joined = || {
            event(
                "agent_turn_dispatched",
                json!({ "workerId": "w", "turnId": "t", "requestId": "r" }),
            )
        };
        // The result of a call that ran when its turn ended, and only one.
        let (call, result) = (|| of("agent_tool_call"), || of("agent_tool_result"));
        let after = "agent_tool_result of turn t after its end";
        assert_eq!(turn_faults(&[start(), call(), ended("t"), result()]), NONE);
        for log in [
            vec![start(), ended("t"), result()],
            vec![start(), call(), result(), ended("t"), result()],
            vec![start(), call(), ended("t"), result(), result()],
        ] {
            assert_eq!(turn_faults(&log), [after]);
        }
        assert_eq!(turn_faults(&[start(), joined(), ended("t")]), NONE);
        assert_eq!(turn_faults(&[start(), joined(), joined()]), [twice]);
    }
}
