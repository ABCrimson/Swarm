//! Tests for the Codex adapter.
//!
//! Wire-level tests run the adapter against
//! `tests/fixtures/codex/fake_codex_app_server.mjs`, a scripted stand-in
//! for `codex app-server` that follows the codex-cli 0.156.1 schema
//! (including its `Not initialized` rule) and records every message the
//! adapter writes. Events go through a real in-memory
//! [`OrchestrationEngine`] and are captured in emission order.

use std::assert_matches;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde_json::{Value, json};
use uuid::Uuid;

use super::home::{CODEX_HOME_ENV, HOMES_DIR, PrivateHomes, REMOVE_LIMIT};
use super::process::{WriteJob, find_program, first_line, resolve_program, resolve_with_pathext};
use super::protocol::{
    ApprovalsReviewer, AskForApproval, INVALID_PARAMS, Incoming, METHOD_NOT_FOUND,
    OPTED_OUT_NOTIFICATIONS, RequestId, SandboxMode, ThreadOpened, ThreadStartParams,
    VERIFIED_CODEX_VERSION,
};
use super::reader::{handle_line, permission_id};
use super::state::{ApprovalKind, Deed, Inner, RunningCall, Unasked};
#[cfg(windows)]
use super::tier::verify_folder;
use super::tier::{NO_CWD_EXE_LOOKUP_ENV, child_env, policy, verify_effective_policy};
use super::*;
use crate::agent::adapter::{AgentTurnStatus, CancelGranularity, TrustTier};
use crate::agent::honesty::{question_faults, turn_faults};
use crate::agent::scheduler::{AgentTurnRequest, TurnPriority, execute_turn};
use crate::agent::{AgentSessionRegistry, PROCESS_EXITED_WITHOUT_RECEIPT, WorkFolder};
use crate::events::{
    AgentBlockPayload, AgentPermissionRequestPayload, AgentSessionExitedPayload,
    AgentTurnDeltaPayload, AgentTurnSettledPayload, Provenance, WriterMsg,
};
use crate::orchestration::{EventLog, OrchestrationEngine};
use crate::test_support::{Met, wait_for};

/// The thread id every fixture's `thread/start` answers with.
const THREAD: &str = "019a7c00-0000-7000-8000-000000000001";
/// Upper bound for anything a test waits on (node startup included).
const WAIT: Duration = Duration::from_secs(30);

fn fixture(name: &str) -> String {
    format!("{}/tests/fixtures/codex/{name}", env!("CARGO_MANIFEST_DIR"))
}

/// A fixture under `tests/fixtures/proc/`, shared with
/// `tests/proc_tree_stop.rs`.
fn proc_fixture(name: &str) -> String {
    format!("{}/tests/fixtures/proc/{name}", env!("CARGO_MANIFEST_DIR"))
}

/// Generous bounds for the wire tests; individual tests shorten the one
/// they exercise.
fn test_timeouts() -> Timeouts {
    Timeouts {
        handshake: WAIT,
        turn_ack: WAIT,
        request: WAIT,
        interrupt_settle: WAIT,
        graceful_exit: Duration::from_secs(5),
        probe: WAIT,
        probe_handshake: WAIT,
    }
}

/// A per-test temporary directory (the session's `cwd`, the fake's
/// record file and the adapter's data directory), removed on drop.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("swarm-codex-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create the scratch dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }

    /// The data directory the harness adapter keeps private Codex homes in.
    fn data_dir(&self) -> PathBuf {
        self.0.join("data")
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The agent worker an event is about, if it is an `agent_*` event.
fn worker_of(event: &SwarmEvent) -> Option<Uuid> {
    Some(match event {
        SwarmEvent::AgentSessionStarted(p) => p.worker_id,
        SwarmEvent::AgentTurnDelta(p) => p.worker_id,
        SwarmEvent::AgentBlock(p) => p.worker_id,
        SwarmEvent::AgentToolCall(p) => p.worker_id,
        SwarmEvent::AgentToolResult(p) => p.worker_id,
        SwarmEvent::AgentPermissionRequest(p) => p.worker_id,
        SwarmEvent::AgentTurnSettled(p) => p.worker_id,
        SwarmEvent::AgentModelChanged(p) => p.worker_id,
        SwarmEvent::AgentSessionExited(p) => p.worker_id,
        SwarmEvent::AgentTurnRequested(p) => p.worker_id,
        SwarmEvent::AgentTurnDispatched(p) => p.worker_id,
        SwarmEvent::AgentPermissionResolved(p) => p.worker_id,
        _ => return None,
    })
}

struct Harness {
    engine: OrchestrationEngine,
    sink: EventSink,
    events: watch::Receiver<Vec<SwarmEvent>>,
    /// The same events as they are on the wire.
    log: Arc<parking_lot::Mutex<Vec<Value>>>,
    adapter: CodexAdapter,
    worker_id: Uuid,
    scratch: Scratch,
}

impl Harness {
    /// A harness whose adapter runs the fake with `script`.
    fn new(script: &str) -> Self {
        Self::with_timeouts(script, test_timeouts())
    }

    fn with_timeouts(script: &str, timeouts: Timeouts) -> Self {
        let scratch = Scratch::new();
        let record = scratch.path().join("wire.jsonl");
        Self::build(
            "node",
            vec![
                fixture("fake_codex_app_server.mjs"),
                "--script".to_string(),
                fixture(script),
                "--record".to_string(),
                record.display().to_string(),
            ],
            timeouts,
            scratch,
        )
    }

    /// A harness whose server says that it is `version` (an empty one: says
    /// none), whatever `codex --version` prints.
    fn stating(version: &str) -> Self {
        let mut h = Self::new("handshake.script");
        let stated = ["--server-version".to_owned(), version.to_owned()];
        h.adapter.extra_prefix_args.extend(stated);
        h
    }

    /// The folders of the private homes there are.
    fn homes(&self) -> Vec<String> {
        entries(&self.scratch.data_dir().join(HOMES_DIR))
    }

    /// A harness whose adapter runs the fake with `script` through its npm
    /// shim, the way a `codex` install looks on the owner's host:
    /// `tests/fixtures/proc/codex.cmd` on Windows (std runs a `.cmd`
    /// through `cmd.exe /c`), `/bin/sh` with its twin `codex.sh`
    /// elsewhere. Either way the child the adapter holds is the shim, and
    /// the fake's `node` runs beneath it.
    fn through_npm_shim(script: &str, timeouts: Timeouts) -> Self {
        let scratch = Scratch::new();
        let record = scratch.path().join("wire.jsonl");
        let mut fake_args = vec![
            "--script".to_string(),
            proc_fixture(script),
            "--record".to_string(),
            record.display().to_string(),
        ];
        if cfg!(windows) {
            Self::build(&proc_fixture("codex.cmd"), fake_args, timeouts, scratch)
        } else {
            fake_args.insert(0, proc_fixture("codex.sh"));
            Self::build("/bin/sh", fake_args, timeouts, scratch)
        }
    }

    fn build(binary: &str, prefix_args: Vec<String>, timeouts: Timeouts, scratch: Scratch) -> Self {
        let (events_tx, events) = watch::channel(Vec::new());
        let log = Arc::<parking_lot::Mutex<Vec<Value>>>::default();
        let wire = Arc::clone(&log);
        let store = EventLog::open_in_memory().expect("open an in-memory event log");
        let engine = OrchestrationEngine::start(store, None, move |envelope| {
            wire.lock()
                .push(serde_json::to_value(envelope).expect("an envelope is JSON"));
            events_tx.send_modify(|events| events.push(envelope.event.clone()));
        });
        let sink = engine.sink();
        // No operator home: a wire test never copies an `auth.json`.
        let adapter = CodexAdapter::with_test_binary(sink.clone(), binary, prefix_args, timeouts)
            .with_private_homes(PrivateHomes::new(&scratch.data_dir(), None));
        Self {
            engine,
            sink,
            events,
            log,
            adapter,
            worker_id: Uuid::new_v4(),
            scratch,
        }
    }

    /// The worker's private `CODEX_HOME`.
    fn home(&self) -> PathBuf {
        let homes = self.scratch.data_dir().join(HOMES_DIR);
        homes.join(self.worker_id.to_string())
    }

    fn spec(
        &self,
        tier: Option<&str>,
        model: Option<&str>,
        resume: Option<&str>,
    ) -> AgentSpawnSpec {
        AgentSpawnSpec {
            worker_id: self.worker_id,
            folder: WorkFolder::worktree(self.scratch.path().display().to_string()),
            model: model.map(str::to_owned),
            resume: resume.map(str::to_owned),
            permission_mode: tier.map(str::to_owned),
        }
    }

    async fn spawn(&self) -> Box<dyn AgentSession> {
        self.adapter
            .spawn(self.spec(None, None, None))
            .await
            .expect("spawn against the fake app-server")
    }

    /// Every entry the fake recorded: the adapter's messages plus the
    /// fake's own `{"fake": ...}` markers.
    fn record(&self) -> Vec<Value> {
        std::fs::read_to_string(self.scratch.path().join("wire.jsonl"))
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str(line).expect("recorded lines are JSON"))
            .collect()
    }

    /// Only what the adapter wrote, in order.
    fn wire(&self) -> Vec<Value> {
        self.record()
            .into_iter()
            .filter(|entry| entry.get("fake").is_none())
            .collect()
    }

    /// The adapter's answer to the server request `id`, if any.
    fn answer_to(&self, id: &Value) -> Option<Value> {
        self.wire()
            .into_iter()
            .find(|message| message.get("method").is_none() && message.get("id") == Some(id))
    }

    /// Waits until every event emitted so far has reached the capture.
    async fn flush(&self) {
        let barrier = self.sink.emit_awaiting_seq(
            SwarmEvent::AgentSessionExited(AgentSessionExitedPayload {
                worker_id: Uuid::nil(),
                exit_code: None,
                signal: None,
            }),
            Provenance::default(),
        );
        tokio::time::timeout(WAIT, barrier)
            .await
            .expect("the event writer acknowledges the barrier")
            .expect("the event writer is alive");
    }

    /// This worker's events so far, in emission order.
    fn events(&self) -> Vec<SwarmEvent> {
        self.events
            .borrow()
            .iter()
            .filter(|event| worker_of(event) == Some(self.worker_id))
            .cloned()
            .collect()
    }

    /// Everything captured so far, as it is on the wire.
    fn envelopes(&self) -> Vec<Value> {
        self.log.lock().clone()
    }

    /// The payload of each `agent_permission_resolved` so far.
    fn resolved(&self) -> Vec<Value> {
        self.envelopes()
            .into_iter()
            .filter(|event| event["type"] == "agent_permission_resolved")
            .map(|mut event| event["payload"].take())
            .collect()
    }

    /// Waits until this worker's events satisfy `done`, then returns them.
    async fn wait_until(
        &self,
        what: &str,
        done: impl Fn(&[SwarmEvent]) -> bool,
    ) -> Vec<SwarmEvent> {
        let worker_id = self.worker_id;
        let mut events = self.events.clone();
        let reached = tokio::time::timeout(
            WAIT,
            events.wait_for(|all| {
                let own: Vec<SwarmEvent> = all
                    .iter()
                    .filter(|event| worker_of(event) == Some(worker_id))
                    .cloned()
                    .collect();
                done(&own)
            }),
        )
        .await;
        assert!(
            reached.is_ok(),
            "timed out waiting for {what}; got {:#?}",
            self.events()
        );
        self.events()
    }
}

impl Drop for Harness {
    /// Whatever the test was about, its log must be honest.
    fn drop(&mut self) {
        if !std::thread::panicking() {
            let events = self.envelopes();
            assert_eq!(question_faults(&events), Vec::<String>::new());
            assert_eq!(turn_faults(&events), Vec::<String>::new());
        }
    }
}

fn settlements(events: &[SwarmEvent]) -> Vec<&AgentTurnSettledPayload> {
    events
        .iter()
        .filter_map(|event| match event {
            SwarmEvent::AgentTurnSettled(p) => Some(p),
            _ => None,
        })
        .collect()
}

fn permission_requests(events: &[SwarmEvent]) -> Vec<&AgentPermissionRequestPayload> {
    events
        .iter()
        .filter_map(|event| match event {
            SwarmEvent::AgentPermissionRequest(p) => Some(p),
            _ => None,
        })
        .collect()
}

/// (question, what ended it, the decision) of each payload in `rows`.
fn endings(rows: &[Value]) -> Vec<(&str, &str, Option<&str>)> {
    rows.iter()
        .map(|row| {
            (
                row["requestId"].as_str().expect("an id"),
                row["by"].as_str().expect("what ended it"),
                row["decision"].as_str(),
            )
        })
        .collect()
}

fn position(events: &[SwarmEvent], matches: impl Fn(&SwarmEvent) -> bool) -> usize {
    events
        .iter()
        .position(matches)
        .unwrap_or_else(|| panic!("event not found in {events:#?}"))
}

fn is_exit(event: &SwarmEvent) -> bool {
    matches!(event, SwarmEvent::AgentSessionExited(_))
}

/// The `agent_turn_delta` contract the chat relies on: every streamed
/// `(turn_id, block_index)` is closed by an `agent_block` at the same
/// index after its last delta — otherwise the UI keeps a live bubble
/// forever.
fn assert_every_stream_is_closed(events: &[SwarmEvent]) {
    let mut open: HashMap<(String, u32), usize> = HashMap::new();
    for (at, event) in events.iter().enumerate() {
        match event {
            SwarmEvent::AgentTurnDelta(p) => {
                open.insert((p.turn_id.clone(), p.block_index), at);
            }
            SwarmEvent::AgentBlock(p) => {
                open.remove(&(p.turn_id.clone(), p.block_index));
            }
            _ => {}
        }
    }
    assert!(
        open.is_empty(),
        "streams never closed by an agent_block: {open:?}"
    );
}

// ── Pure helpers ─────────────────────────────────────────────────────

#[test]
fn trust_tiers_map_to_approval_policy_and_sandbox() {
    let cases = [
        (None, AskForApproval::Untrusted, SandboxMode::WorkspaceWrite),
        (
            Some("standard"),
            AskForApproval::Untrusted,
            SandboxMode::WorkspaceWrite,
        ),
        (
            Some("restricted"),
            AskForApproval::Untrusted,
            SandboxMode::ReadOnly,
        ),
        (
            Some("write_enabled"),
            AskForApproval::OnRequest,
            SandboxMode::WorkspaceWrite,
        ),
    ];
    for (token, approval, sandbox) in cases {
        let tier = parse_trust_tier(token).expect("a Swarm tier token");
        let folder = WorkFolder::worktree("/work".to_owned());
        assert_eq!(policy(tier, &folder), (approval, sandbox), "{token:?}");
    }
}

#[test]
fn unknown_trust_tiers_are_refused() {
    for token in [
        "never",
        "danger-full-access",
        "bypassPermissions",
        "on-failure",
        "",
    ] {
        let error = parse_trust_tier(Some(token)).expect_err(token);
        assert_matches!(error, AppError::PermissionDenied(_), "{token:?}");
    }
}

#[test]
fn thread_start_serializes_the_sandbox_key_and_omits_a_missing_model() {
    let params = serde_json::to_value(ThreadStartParams {
        model: None,
        approval_policy: AskForApproval::Untrusted,
        approvals_reviewer: ApprovalsReviewer::User,
        sandbox: SandboxMode::ReadOnly,
    })
    .expect("serialize");
    assert_eq!(
        params,
        json!({
            "approvalPolicy": "untrusted",
            "approvalsReviewer": "user",
            "sandbox": "read-only",
        })
    );
}

#[test]
fn turn_start_input_is_one_text_item_with_empty_text_elements() {
    let params = serde_json::to_value(TurnStartParams {
        thread_id: THREAD,
        input: [UserInput::Text {
            text: "hi",
            text_elements: [],
        }],
        client_user_message_id: Some(Uuid::nil()),
    })
    .expect("serialize");
    assert_eq!(
        params,
        json!({
            "threadId": THREAD,
            "input": [{ "type": "text", "text": "hi", "text_elements": [] }],
            "clientUserMessageId": Uuid::nil(),
        })
    );
}

#[test]
fn claude_model_names_and_blanks_fall_back_to_the_codex_default() {
    for model in [
        None,
        Some(""),
        Some("  "),
        Some("sonnet"),
        Some("Opus"),
        Some("haiku"),
        Some("fable"),
        Some("Mythos"),
        Some("claude-fable-5"),
    ] {
        assert_eq!(requested_model(model), None, "{model:?}");
    }
    assert_eq!(requested_model(Some(" gpt-5.5 ")), Some("gpt-5.5"));
}

fn opened(sandbox: &str, approval: Value) -> ThreadOpened {
    serde_json::from_value(json!({
        "thread": { "id": THREAD },
        "cwd": "/work",
        "model": "gpt-6-astra",
        "approvalPolicy": approval,
        "approvalsReviewer": "user",
        "sandbox": { "type": sandbox },
    }))
    .expect("a thread/start response")
}

#[test]
fn a_sandbox_widened_by_user_config_is_refused() {
    let opened_with = |sandbox: Value| -> ThreadOpened {
        serde_json::from_value(json!({
            "thread": { "id": THREAD },
            "cwd": "/work",
            "model": "gpt-6-astra",
            "approvalPolicy": "on-request",
            "approvalsReviewer": "user",
            "sandbox": sandbox,
        }))
        .expect("a thread/start response")
    };
    for (widened, asked) in [
        (
            json!({ "type": "workspaceWrite", "writableRoots": ["C:\\"] }),
            SandboxMode::WorkspaceWrite,
        ),
        (
            json!({ "type": "workspaceWrite", "networkAccess": true }),
            SandboxMode::WorkspaceWrite,
        ),
        (
            json!({ "type": "readOnly", "networkAccess": true }),
            SandboxMode::ReadOnly,
        ),
    ] {
        let error = verify_effective_policy(
            &opened_with(widened.clone()),
            AskForApproval::OnRequest,
            asked,
        )
        .expect_err("a widened sandbox must be refused");
        assert_matches!(error, AppError::PermissionDenied(_), "{widened}");
    }
    verify_effective_policy(
        &opened_with(
            json!({ "type": "workspaceWrite", "writableRoots": [], "networkAccess": false }),
        ),
        AskForApproval::OnRequest,
        SandboxMode::WorkspaceWrite,
    )
    .expect("a confined workspace-write sandbox is accepted");
}

#[test]
fn a_thread_whose_approvals_bypass_swarm_is_refused() {
    for reviewer in [Some("auto_review"), Some("guardian_subagent"), None] {
        let mut response = json!({
            "thread": { "id": THREAD },
            "cwd": "/work",
            "model": "gpt-6-astra",
            "approvalPolicy": "on-request",
            "sandbox": { "type": "workspaceWrite" },
        });
        if let Some(reviewer) = reviewer {
            response["approvalsReviewer"] = json!(reviewer);
        }
        let opened: ThreadOpened =
            serde_json::from_value(response).expect("a thread/start response");
        let error = verify_effective_policy(
            &opened,
            AskForApproval::OnRequest,
            SandboxMode::WorkspaceWrite,
        )
        .expect_err("approvals must reach Swarm");
        assert_matches!(error, AppError::PermissionDenied(m) if m.contains("approvals reviewer"), "{reviewer:?}");
    }
}

#[test]
fn applied_policy_may_be_stricter_but_never_looser() {
    use AskForApproval::{OnRequest, Untrusted};
    use SandboxMode::{ReadOnly, WorkspaceWrite};
    let ok = [
        ("readOnly", json!("untrusted"), Untrusted, ReadOnly),
        (
            "workspaceWrite",
            json!("untrusted"),
            Untrusted,
            WorkspaceWrite,
        ),
        ("readOnly", json!("untrusted"), Untrusted, WorkspaceWrite),
        (
            "workspaceWrite",
            json!("on-request"),
            OnRequest,
            WorkspaceWrite,
        ),
        (
            "workspaceWrite",
            json!("untrusted"),
            OnRequest,
            WorkspaceWrite,
        ),
    ];
    for (sandbox, approval, asked_approval, asked_sandbox) in ok {
        verify_effective_policy(
            &opened(sandbox, approval.clone()),
            asked_approval,
            asked_sandbox,
        )
        .unwrap_or_else(|e| panic!("{sandbox} / {approval}: {e}"));
    }
    let refused = [
        ("dangerFullAccess", json!("untrusted"), Untrusted, ReadOnly),
        ("workspaceWrite", json!("untrusted"), Untrusted, ReadOnly),
        (
            "externalSandbox",
            json!("untrusted"),
            Untrusted,
            WorkspaceWrite,
        ),
        ("readOnly", json!("never"), Untrusted, ReadOnly),
        ("readOnly", json!("on-request"), Untrusted, ReadOnly),
        (
            "workspaceWrite",
            json!({ "granular": {} }),
            OnRequest,
            WorkspaceWrite,
        ),
        (
            "dangerFullAccess",
            json!("untrusted"),
            Untrusted,
            WorkspaceWrite,
        ),
        ("workspaceWrite", json!("never"), OnRequest, WorkspaceWrite),
    ];
    for (sandbox, approval, asked_approval, asked_sandbox) in refused {
        let error = verify_effective_policy(
            &opened(sandbox, approval.clone()),
            asked_approval,
            asked_sandbox,
        )
        .expect_err(sandbox);
        assert_matches!(
            error,
            AppError::PermissionDenied(_),
            "{sandbox} / {approval}"
        );
    }
}

#[test]
fn numeric_and_string_request_ids_stay_distinct() {
    let numeric: Incoming = serde_json::from_str(r#"{"id":5,"method":"m","params":{}}"#).unwrap();
    let string: Incoming = serde_json::from_str(r#"{"id":"5","method":"m","params":{}}"#).unwrap();
    assert_eq!(numeric.id, Some(RequestId::Integer(5)));
    assert_eq!(string.id, Some(RequestId::String("5".to_string())));
    assert_ne!(
        permission_id(&RequestId::Integer(5)),
        permission_id(&RequestId::String("5".to_string()))
    );
    assert_eq!(
        serde_json::to_value(RequestId::String("5".to_string())).unwrap(),
        json!("5")
    );
}

#[test]
fn incoming_params_are_the_lines_own_bytes_and_null_when_absent() {
    let line = r#"{"method":"item/agentMessage/delta","params":{"delta":"a\nb", "itemId":"i"}}"#;
    let message: Incoming = serde_json::from_str(line).unwrap();
    // Borrowed verbatim, whitespace and escapes included: nothing is parsed
    // into a tree until a handler deserializes its own type.
    assert_eq!(message.params.get(), r#"{"delta":"a\nb", "itemId":"i"}"#);
    let params = message.params.get().as_ptr();
    assert!(line.as_bytes().as_ptr_range().contains(&params));

    let absent: Incoming = serde_json::from_str(r#"{"id":1,"result":{}}"#).unwrap();
    assert_eq!(absent.params.get(), "null");
    let null: Incoming = serde_json::from_str(r#"{"method":"m","params":null}"#).unwrap();
    assert_eq!(null.params.get(), "null");
}

#[test]
fn approval_answers_follow_the_decision_and_request_kind() {
    let answer = |kind, decision| {
        let line = approval_answer(RequestId::Integer(1), &kind, decision).expect("encode");
        serde_json::from_str::<Value>(&line).expect("one JSON line")["result"].clone()
    };
    assert_eq!(
        answer(ApprovalKind::Command, PermissionDecision::Allow),
        json!({ "decision": "accept" })
    );
    assert_eq!(
        answer(ApprovalKind::Command, PermissionDecision::Deny),
        json!({ "decision": "decline" })
    );
    assert_eq!(
        answer(ApprovalKind::FileChange, PermissionDecision::Allow),
        json!({ "decision": "accept" }),
        "one Allow is never a session-long grant"
    );
    assert_eq!(
        answer(ApprovalKind::FileChange, PermissionDecision::Deny),
        json!({ "decision": "decline" })
    );
    let requested = json!({ "network": { "enabled": true }, "fileSystem": null });
    assert_eq!(
        answer(
            ApprovalKind::Permissions {
                requested: requested.clone()
            },
            PermissionDecision::Allow
        ),
        json!({ "permissions": { "network": { "enabled": true } }, "scope": "turn" })
    );
    assert_eq!(
        answer(
            ApprovalKind::Permissions { requested },
            PermissionDecision::Deny
        ),
        json!({ "permissions": {}, "scope": "turn" })
    );
}

#[test]
fn pathext_resolution_finds_the_npm_cmd_shim() {
    let scratch = Scratch::new();
    std::fs::write(scratch.path().join("codex.CMD"), "@echo off\n").expect("write the shim");
    let path = std::env::join_paths([scratch.path()]).expect("a PATH value");
    let pathext = Some(".COM;.EXE;.BAT;.CMD");
    assert_eq!(
        resolve_with_pathext("codex", Some(&path), pathext),
        Some(scratch.path().join("codex.CMD"))
    );
    // Decoys that a missing guard would resolve: `codex.exe` + `.CMD` and
    // `bin/codex` + `.CMD` both exist, so only the guard keeps these `None`.
    std::fs::write(scratch.path().join("codex.exe.CMD"), "@echo off\n")
        .expect("write the extension decoy");
    std::fs::create_dir_all(scratch.path().join("bin")).expect("create the decoy dir");
    std::fs::write(scratch.path().join("bin").join("codex.CMD"), "@echo off\n")
        .expect("write the directory decoy");
    // A name that already has an extension or a directory is left alone.
    assert_eq!(
        resolve_with_pathext("codex.exe", Some(&path), pathext),
        None
    );
    assert_eq!(
        resolve_with_pathext("bin/codex", Some(&path), pathext),
        None
    );
    assert_eq!(resolve_with_pathext("claude", Some(&path), pathext), None);
    assert_eq!(resolve_with_pathext("codex", None, pathext), None);
}

#[test]
fn capabilities_promise_resume_graceful_cancel_and_interactive_approvals() {
    let capabilities = codex_capabilities();
    assert!(capabilities.resume);
    assert_eq!(capabilities.cancel_granularity, CancelGranularity::Graceful);
    assert!(capabilities.interactive_permissions);
    assert!(!capabilities.interrupt_midturn);
    assert!(!capabilities.native_cost);
    assert_eq!(
        capabilities.permission_modes,
        ["restricted", "standard", "write_enabled"]
    );
}

/// The output of a CLI that exited 0 and wrote only `stderr`.
fn stderr_output(stderr: &str) -> std::process::Output {
    #[cfg(unix)]
    use std::os::unix::process::ExitStatusExt;
    #[cfg(windows)]
    use std::os::windows::process::ExitStatusExt;
    std::process::Output {
        status: std::process::ExitStatus::from_raw(0),
        stdout: Vec::new(),
        stderr: stderr.as_bytes().to_vec(),
    }
}

#[test]
fn first_line_redacts_credentials_from_probe_output() {
    let line =
        first_line(&stderr_output("key sk-ant-api03-SECRETSECRET\n")).expect("stderr has a line");
    assert!(!line.contains("SECRET"), "{line}");
    assert!(line.starts_with("key "), "{line}");
}

#[test]
fn first_line_is_the_login_status_between_a_warning_and_the_api_key_notice() {
    let line = first_line(&stderr_output(
        "WARNING: x\nAPI key configured - sk-dummy***00000\n\
         Authentication is checked when you send a request.\n",
    ))
    .expect("stderr has a status line");
    assert!(line.starts_with("API key configured"), "{line}");
}

// ── Handshake ────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handshake_is_initialize_then_initialized_then_thread_start_with_the_tier_sandbox() {
    let tiers = [
        (Some("restricted"), "untrusted", "read-only"),
        (Some("standard"), "untrusted", "workspace-write"),
        (None, "untrusted", "workspace-write"),
        (Some("write_enabled"), "on-request", "workspace-write"),
    ];
    for (tier, approval, sandbox) in tiers {
        let h = Harness::new("handshake.script");
        let session = h
            .adapter
            .spawn(h.spec(tier, None, None))
            .await
            .expect("spawn");
        assert_eq!(
            h.record()[0]["noCwdExeLookup"],
            "1",
            "the child runs with the current-directory exe lookup off"
        );
        assert_eq!(session.session_key(), THREAD);
        let exit = session.shutdown().await.expect("shutdown");
        assert_eq!(
            exit,
            ExitSummary {
                exit_code: Some(0),
                signal: None
            },
            "stdin EOF ends the server"
        );

        let wire = h.wire();
        assert_eq!(wire.len(), 3, "{wire:#?}");
        assert_eq!(wire[0]["method"], "initialize");
        assert_eq!(wire[0]["id"], 1);
        assert_eq!(
            wire[0]["params"]["clientInfo"],
            json!({ "name": "swarm", "title": "Swarm Orchestrator", "version": env!("CARGO_PKG_VERSION") })
        );
        assert_eq!(wire[0]["params"]["capabilities"]["experimentalApi"], false);
        assert!(
            wire[0]["params"]["capabilities"]["optOutNotificationMethods"]
                .as_array()
                .is_some_and(|m| m.contains(&json!("item/commandExecution/outputDelta"))),
            "{wire:#?}"
        );
        assert_eq!(wire[1], json!({ "method": "initialized" }));
        assert_eq!(wire[2]["method"], "thread/start");
        let params = &wire[2]["params"];
        assert_eq!(params["sandbox"], sandbox, "{tier:?}");
        assert_eq!(params["approvalPolicy"], approval, "{tier:?}");
        assert_eq!(params["approvalsReviewer"], "user", "{tier:?}");
        assert_eq!(
            params.get("cwd"),
            None,
            "with a folder here Codex trusts what its `.codex/` says"
        );
        assert_eq!(
            h.record()[0]["cwd"]
                .as_str()
                .map(std::fs::canonicalize)
                .expect("the fake says where it runs")
                .expect("a folder"),
            h.scratch.path().canonicalize().expect("a folder")
        );
        let homes = h.adapter.homes.as_ref().expect("the harness has homes");
        let config = config_of(&homes.home(h.worker_id));
        assert_eq!(
            turns_off(&config, "unified_exec_tty"),
            params["approvalPolicy"] == "untrusted",
            "{tier:?}: {config}"
        );
        assert_eq!(
            says(&config, "write_stdin_approval"),
            Some(true),
            "off by default before 0.158.0, {tier:?}: {config}"
        );
        assert!(
            params.get("sandboxPolicy").is_none(),
            "the ignored legacy key must not be sent"
        );
        assert!(params.get("model").is_none(), "no model => Codex's default");
        assert_eq!(h.record().last(), Some(&json!({ "fake": "stdin-eof" })));

        h.flush().await;
        let events = h.events();
        assert_eq!(events.len(), 2, "{events:#?}");
        let SwarmEvent::AgentSessionStarted(started) = &events[0] else {
            panic!("expected agent_session_started first: {events:#?}");
        };
        assert_eq!(started.session_key, THREAD);
        assert_eq!(started.provider, ProviderId::Codex);
        assert_eq!(started.model, "gpt-6-astra", "the model the server reports");
        assert_eq!(started.capabilities, codex_capabilities());
        assert_eq!(json!(started.trust_tier), tier.unwrap_or("standard"));
        assert_eq!(started.resumed, None, "a new conversation");
        assert!(is_exit(&events[1]));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_codex_model_is_forwarded_and_a_claude_alias_is_not() {
    for (model, expected) in [(Some("gpt-5.5"), Some("gpt-5.5")), (Some("sonnet"), None)] {
        let h = Harness::new("handshake.script");
        let session = h
            .adapter
            .spawn(h.spec(None, model, None))
            .await
            .expect("spawn");
        session.shutdown().await.expect("shutdown");
        let params = h.wire()[2]["params"].clone();
        assert_eq!(
            params.get("model").and_then(Value::as_str),
            expected,
            "{model:?}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resume_opens_the_thread_with_thread_resume() {
    let h = Harness::new("resume.script");
    let old_thread = "019a7c00-0000-7000-8000-000000000777";
    let session = h
        .adapter
        .spawn(h.spec(Some("restricted"), None, Some(old_thread)))
        .await
        .expect("resume");
    assert_eq!(session.session_key(), old_thread);
    session.shutdown().await.expect("shutdown");
    let wire = h.wire();
    assert_eq!(wire[2]["method"], "thread/resume");
    let params = &wire[2]["params"];
    assert_eq!(params["threadId"], old_thread);
    assert_eq!(params["cwd"], h.scratch.path().display().to_string());
    assert_eq!(params["sandbox"], "read-only");
    assert_eq!(params["approvalPolicy"], "untrusted");
    assert_eq!(params["approvalsReviewer"], "user");
    assert_eq!(params["excludeTurns"], true);
    h.flush().await;
    assert_matches!(
        &h.events()[0],
        SwarmEvent::AgentSessionStarted(started) if started.resumed == Some(true)
    );
}

/// In the home folder Standard has no writable folder and no terminal, in a new
/// session and in one that goes on, and Write-Enabled is refused before Codex is
/// started.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_in_the_home_folder_writes_nothing_unasked() {
    let old_thread = "019a7c00-0000-7000-8000-000000000777";
    for (script, resume) in [
        ("handshake.script", None),
        ("resume.script", Some(old_thread)),
    ] {
        let h = Harness::new(script);
        let in_home = async |tier| {
            let spec = h.spec(tier, None, resume);
            let home = Ok(h.scratch.path().to_path_buf());
            let folder = WorkFolder::compared(spec.folder.path().to_owned(), home).await;
            h.adapter.spawn(AgentSpawnSpec { folder, ..spec }).await
        };
        let refusal = in_home(Some("write_enabled")).await.err().expect("refused");
        assert_matches!(refusal, AppError::PermissionDenied(_));
        assert_eq!(h.record(), [] as [Value; 0], "Codex was never started");

        let session = in_home(None).await.expect("Standard is admitted");
        session.shutdown().await.expect("shutdown");
        let params = &h.wire()[2]["params"];
        assert_eq!(params["sandbox"], "read-only", "{resume:?}");
        assert_eq!(params["approvalPolicy"], "untrusted", "{resume:?}");
        assert_eq!(params["approvalsReviewer"], "user", "{resume:?}");
        let codex_home = h.adapter.homes.as_ref().expect("the harness has homes");
        let config = config_of(&codex_home.home(h.worker_id));
        assert!(turns_off(&config, "unified_exec_tty"), "{config}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_rejected_thread_start_fails_the_spawn_with_the_server_message() {
    let h = Harness::new("thread_start_not_initialized.script");
    let error = h
        .adapter
        .spawn(h.spec(None, None, None))
        .await
        .err()
        .expect("spawn must fail");
    let AppError::Ai(message) = error else {
        panic!("expected AppError::Ai, got {error:?}");
    };
    assert!(
        message.contains("Not initialized") && message.contains("-32600"),
        "{message}"
    );
    h.flush().await;
    assert!(
        h.events().is_empty(),
        "an unannounced session emits nothing"
    );
    assert_eq!(
        h.record().last(),
        Some(&json!({ "fake": "stdin-eof" })),
        "the child was shut down"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_looser_applied_sandbox_refuses_the_session() {
    let h = Harness::new("sandbox_escalated.script");
    let error = h
        .adapter
        .spawn(h.spec(Some("restricted"), None, None))
        .await
        .err()
        .expect("spawn must fail");
    let AppError::PermissionDenied(message) = error else {
        panic!("expected AppError::PermissionDenied, got {error:?}");
    };
    assert!(message.contains("dangerFullAccess"), "{message}");
    h.flush().await;
    assert!(h.events().is_empty());
    assert_eq!(h.record().last(), Some(&json!({ "fake": "stdin-eof" })));
}

/// The request names no folder, so the one Codex answers with is compared, and one
/// that cannot be is not taken for the session's.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_thread_that_is_not_known_to_work_in_the_folder_refuses_the_session() {
    for (script, unknown) in [
        ("works_elsewhere.script", false),
        ("works_nowhere.script", true),
    ] {
        let h = Harness::new(script);
        let error = h
            .adapter
            .spawn(h.spec(None, None, None))
            .await
            .err()
            .expect("spawn must fail");
        let AppError::PermissionDenied(message) = error else {
            panic!("expected AppError::PermissionDenied, got {error:?}");
        };
        assert!(message.contains("Codex Works In "), "{message}");
        assert_eq!(
            message.contains("They Could Not Be Compared"),
            unknown,
            "{message}"
        );
        assert!(!message.contains("Drive Letter"), "{message}");
        h.flush().await;
        assert!(h.events().is_empty());
        assert_eq!(h.record().last(), Some(&json!({ "fake": "stdin-eof" })));
    }
}

/// `cmd.exe` cannot stand in a network folder, so the refusal says what to do. The
/// folder here is a device that does not exist, which no network is asked about.
#[cfg(windows)]
#[tokio::test]
async fn the_refusal_of_a_network_folder_says_to_give_it_a_drive_letter() {
    let folder = WorkFolder::worktree(r"\\.\swarm-no-such-device\repo".to_owned());
    let opened = serde_json::from_value::<ThreadOpened>(json!({
        "thread": { "id": THREAD },
        "cwd": r"C:\Windows",
        "model": "gpt-6-astra",
        "approvalPolicy": "untrusted",
        "sandbox": { "type": "readOnly" },
    }))
    .expect("a thread");
    let error = verify_folder(&opened, &folder).await.expect_err("refused");
    assert_matches!(&error, AppError::PermissionDenied(message)
        if message.contains(r"Codex Works In C:\Windows And Not In \\.\swarm-no-such-device\repo")
            && message.contains("Give The Folder A Drive Letter"), "{error}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_handshake_timeout_kills_and_reaps_the_child() {
    // The first limit that the fake comes to run in: on a busy machine node
    // takes longer to start.
    let mut limits = [1, 4, 16, 64].into_iter();
    let (h, pid) = loop {
        let limit = limits.next().expect("the fake never ran");
        let h = Harness::with_timeouts(
            "handshake_hang.script",
            Timeouts {
                handshake: Duration::from_secs(limit),
                graceful_exit: Duration::from_millis(200),
                ..test_timeouts()
            },
        );
        let spawned = h.adapter.spawn(h.spec(None, None, None)).await;
        let error = spawned.err().expect("spawn must time out");
        assert_matches!(&error, AppError::Ai(m) if m.contains("handshake"));
        if let Some(started) = h.record().first() {
            let pid = started["pid"].as_u64().expect("the fake records its pid");
            break (h, u32::try_from(pid).expect("a pid fits u32"));
        }
    };
    assert!(
        !Met::wrote(pid, &h.scratch.path().join("wire.jsonl")).is_running(),
        "the hung child {pid} must be killed and reaped before spawn returns"
    );
    #[cfg(target_os = "linux")]
    assert!(
        !Path::new(&format!("/proc/{pid}")).exists(),
        "the hung child {pid} must not be left a zombie"
    );
    h.flush().await;
    assert!(h.events().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_framer_error_before_the_initialize_answer_names_its_cause() {
    let h = Harness::with_timeouts(
        "oversized_before_initialize.script",
        Timeouts {
            graceful_exit: Duration::from_millis(200),
            ..test_timeouts()
        },
    );
    let error = h
        .adapter
        .spawn(h.spec(None, None, None))
        .await
        .err()
        .expect("the framer error closes the session before the answer");
    assert_matches!(
        &error,
        AppError::Ai(m)
            if m.starts_with("codex exited before answering initialize (NDJSON Line Exceeded "),
        "{error}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_death_during_initialize_reports_its_stderr() {
    let h = Harness::new("stderr_then_exit.script");
    let error = h
        .adapter
        .spawn(h.spec(None, None, None))
        .await
        .err()
        .expect("the server exits before it answers");
    assert_matches!(
        &error,
        AppError::Ai(m) if m.contains("Stderr: boom at startup"),
        "{error}"
    );
}

/// What the fake left running and wrote its pid to `pidfile`, once it has.
async fn left_running(pidfile: &Path) -> Met {
    let pid = wait_for("what the fake leaves", || {
        std::fs::read_to_string(pidfile).ok()?.parse().ok()
    })
    .await;
    Met::wrote(pid, pidfile)
}

/// The fake, once its `{"fake":"started"}` entry is recorded.
async fn recorded_pid(h: &Harness) -> Met {
    let deadline = Instant::now() + WAIT;
    loop {
        if let Some(pid) = h
            .record()
            .first()
            .and_then(|started| started["pid"].as_u64())
        {
            return Met::at(u32::try_from(pid).expect("a pid fits u32"));
        }
        assert!(Instant::now() < deadline, "the fake never recorded its pid");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// A spawn future dropped mid-handshake, as a kill abandoning the attach
/// drops it, kills the app-server at once (the fake ignores stdin EOF, so
/// only a kill ends it), well inside the graceful exit a shutdown grants,
/// emits nothing, and releases the worker's home.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_spawn_dropped_mid_handshake_kills_the_child_at_once() {
    let h = Harness::new("handshake_hang.script");
    let homes = h.adapter.homes.clone().expect("the harness has homes");
    let mut spawn = Box::pin(h.adapter.spawn(h.spec(None, None, None)));
    let pid = tokio::select! {
        outcome = &mut spawn => panic!("the hung handshake ended: {:?}", outcome.err()),
        pid = recorded_pid(&h) => pid,
    };
    assert_eq!(
        homes.children.held(h.worker_id),
        1,
        "the running child holds its home"
    );

    let dropped = Instant::now();
    drop(spawn);
    tokio::time::timeout(WAIT, homes.children.wait_released(h.worker_id))
        .await
        .expect("the abandoned child is reaped and its lease released");

    assert!(
        dropped.elapsed() < test_timeouts().graceful_exit,
        "the abandoned child got no graceful exit: {:?}",
        dropped.elapsed()
    );
    assert!(!pid.is_running(), "the child {pid:?} is reaped");
    h.flush().await;
    assert!(h.events().is_empty(), "an abandoned spawn emits nothing");
}

/// A spawn future dropped while its child is being started (the blocking
/// task already running) still stops that child: the start's guard stops
/// it on the blocking pool and only then releases the home's lease.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_spawn_dropped_while_its_child_starts_stops_the_child() {
    let h = Harness::new("handshake_hang.script");
    let homes = h.adapter.homes.clone().expect("the harness has homes");
    let argv = [
        h.adapter.extra_prefix_args.clone(),
        vec!["app-server".to_owned()],
    ]
    .concat();
    let mut start = Box::pin(super::process::start_child(
        homes.clone(),
        h.worker_id,
        "node".to_owned(),
        argv,
        Some(h.scratch.path().display().to_string()),
        AskForApproval::Untrusted,
    ));

    // One poll takes the lease and hands the start to the blocking pool.
    let ready =
        std::future::poll_fn(|cx| std::task::Poll::Ready(start.as_mut().poll(cx).is_ready())).await;
    assert!(!ready, "the start waits on the blocking pool");
    assert_eq!(homes.children.held(h.worker_id), 1);
    drop(start);

    tokio::time::timeout(WAIT, homes.children.wait_released(h.worker_id))
        .await
        .expect("the unclaimed child is stopped and its lease released");
    assert_eq!(homes.children.held(h.worker_id), 0);
    // The kill can land before node records anything; if it recorded its
    // pid, that process is gone.
    if let Some(pid) = h
        .record()
        .first()
        .and_then(|started| started["pid"].as_u64())
    {
        let pid = u32::try_from(pid).expect("a pid fits u32");
        assert!(
            !crate::test_support::is_running(pid),
            "the child {pid} is reaped"
        );
    }
}

/// A started app-server, hung beneath its npm shim, that no session took over,
/// and the `node` that runs beneath the shim. The fake outlives its stdin, so
/// only a kill of the tree ends it.
async fn hung_unclaimed(h: &Harness) -> (super::process::StartedChild, Met) {
    let homes = h.adapter.homes.clone().expect("the harness has homes");
    let argv = [
        h.adapter.extra_prefix_args.clone(),
        vec!["app-server".to_owned()],
    ]
    .concat();
    let mut started = super::process::start_child(
        homes,
        h.worker_id,
        h.adapter.binary.clone(),
        argv,
        Some(h.scratch.path().display().to_string()),
        AskForApproval::Untrusted,
    )
    .await
    .expect("the fake starts");
    let node = recorded_pid(h).await;
    // Once it has read `initialize` the fake hangs.
    let stdin = &mut started.0.stdin;
    std::io::Write::write_all(
        stdin,
        b"{\"id\":1,\"method\":\"initialize\",\"params\":{}}\n",
    )
    .and_then(|()| std::io::Write::flush(stdin))
    .unwrap();
    wait_for("the fake to read initialize", || {
        let record = h.record();
        let read = record.iter().any(|entry| entry["method"] == "initialize");
        read.then_some(())
    })
    .await;
    assert_ne!(started.0.child.id(), node.pid, "the child is the shim");
    (started, node)
}

/// An unclaimed child that is dropped takes the app-server beneath its npm shim
/// along, and its lease is released once it is reaped.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unclaimed_child_that_is_dropped_ends_with_its_tree() {
    let h = Harness::through_npm_shim("../codex/handshake_hang.script", test_timeouts());
    let homes = h.adapter.homes.clone().expect("the harness has homes");
    let (started, node) = hung_unclaimed(&h).await;

    drop(started);

    tokio::time::timeout(WAIT, homes.children.wait_released(h.worker_id))
        .await
        .expect("the unclaimed child is reaped and its lease released");
    crate::test_support::assert_gone(node, "the app-server beneath the shim").await;
}

/// The same where the runtime is shutting down, whose blocking pool drops the
/// queued stop unrun; the lease is released at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unclaimed_child_dropped_during_runtime_shutdown_is_still_killed() {
    let h = Harness::through_npm_shim("../codex/handshake_hang.script", test_timeouts());
    let homes = h.adapter.homes.clone().expect("the harness has homes");
    let (started, node) = hung_unclaimed(&h).await;

    let stopping = tokio::runtime::Runtime::new().unwrap();
    let handle = stopping.handle().clone();
    stopping.shutdown_background();
    {
        let _entered = handle.enter();
        drop(started);
    }

    assert_eq!(
        homes.children.held(h.worker_id),
        0,
        "the dropped stop released the lease"
    );
    crate::test_support::assert_gone(node, "the app-server beneath the shim").await;
}

/// A hung app-server behind npm's `codex.cmd` shim (here its fixture twin)
/// ends with the session. The child the adapter holds is the shim, so a
/// plain kill of it would leave the `node` beneath running; shutdown's
/// process-tree kill ends it. The stop killed the tree, so the reap after
/// it kills only the child.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shutdown_ends_a_hung_app_server_beneath_its_npm_shim() {
    let h = Harness::through_npm_shim(
        "hung_after_handshake.script",
        Timeouts {
            graceful_exit: Duration::from_millis(500),
            ..test_timeouts()
        },
    );
    let session = h.spawn().await;
    let started = &h.record()[0];
    assert_eq!(started["fake"], "started");
    let node = u32::try_from(started["pid"].as_u64().expect("the fake records its pid"))
        .expect("a pid fits u32");
    assert!(
        crate::test_support::is_running(node),
        "the app-server runs beneath its shim"
    );
    let shim = u32::try_from(started["ppid"].as_u64().expect("the fake records its ppid"))
        .expect("a pid fits u32");
    let since = super::process::TREE_KILLS.lock().len();

    session.shutdown().await.expect("shutdown");
    assert!(
        !tree_killed(shim, since),
        "the reap after a completed stop killed the shim's tree"
    );
    crate::test_support::assert_gone(node, "the app-server beneath the shim").await;
}

/// Whether a reap issued a tree kill for `pid` after
/// [`super::process::TREE_KILLS`] held `since` entries. Tests run in
/// parallel and a pid is reused once its process is reaped, so an earlier
/// entry for the same pid may be another test's child: take `since` while
/// `pid` runs.
fn tree_killed(pid: u32, since: usize) -> bool {
    super::process::TREE_KILLS
        .lock()
        .iter()
        .skip(since)
        .any(|&killed| killed == pid)
}

/// A teardown whose stop panics goes on: the panic is logged with its step
/// and the worker, the child is still killed and reaped (here a server
/// that outlives its stdin, so only a kill ends it), the session's exit is
/// emitted once with that status, the session closes, and the child's
/// lease is released. A current-thread runtime keeps the teardown task's
/// log on the capturing thread.
#[tokio::test]
async fn a_teardown_whose_stop_panics_still_reaps_exits_closes_and_releases_the_lease() {
    let capture = crate::test_support::capture_logs(
        tracing::Level::ERROR,
        tracing_subscriber::fmt::format::FmtSpan::NONE,
    );
    let scratch = Scratch::new();
    let record = scratch.path().join("wire.jsonl");
    let h = Harness::build(
        "node",
        vec![
            fixture("fake_codex_app_server.mjs"),
            "--script".to_string(),
            proc_fixture("hung_after_handshake.script"),
            "--record".to_string(),
            record.display().to_string(),
        ],
        test_timeouts(),
        scratch,
    );
    let homes = h.adapter.homes.clone().expect("the harness has homes");
    let session = h.spawn().await;
    let pid = recorded_pid(&h).await;
    *super::teardown::PANIC_STOP_FOR.lock() = Some(h.worker_id);

    let exit = session.shutdown().await.expect("shutdown");

    let text = capture.text();
    assert!(text.contains("a teardown step failed"), "{text}");
    assert!(
        text.contains("test: stop panicked"),
        "panic message missing: {text}"
    );
    assert!(
        text.contains("stop the process tree"),
        "step not named: {text}"
    );
    assert!(
        text.contains(&h.worker_id.to_string()),
        "worker id missing: {text}"
    );
    crate::test_support::assert_gone(pid, "the child whose stop panicked").await;
    assert!(
        exit.exit_code.is_some() || exit.signal.is_some(),
        "the child was not reaped: {exit:?}"
    );
    let events = h
        .wait_until("the session's exit", |events| events.iter().any(is_exit))
        .await;
    let exits: Vec<&AgentSessionExitedPayload> = events
        .iter()
        .filter_map(|event| match event {
            SwarmEvent::AgentSessionExited(p) => Some(p),
            _ => None,
        })
        .collect();
    assert_eq!(exits.len(), 1, "{events:#?}");
    assert_eq!(
        (exits[0].exit_code, exits[0].signal.as_deref()),
        (exit.exit_code, exit.signal.as_deref())
    );
    tokio::time::timeout(
        WAIT,
        session.await_turn_completion("no-such-turn".to_owned()),
    )
    .await
    .expect("a closed session ends every wait for a turn")
    .expect("waiting succeeds");
    assert_eq!(homes.children.held(h.worker_id), 0);
}

/// The reap after a stop that panicked kills the child's whole tree: a
/// hung app-server behind its npm shim (here its fixture twin) does not
/// outlive the shim, which is the child the adapter holds.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_teardown_whose_stop_panics_ends_the_app_server_beneath_its_npm_shim() {
    let h = Harness::through_npm_shim("hung_after_handshake.script", test_timeouts());
    let session = h.spawn().await;
    let node = recorded_pid(&h).await;
    let shim = u32::try_from(
        h.record()[0]["ppid"]
            .as_u64()
            .expect("the fake records its ppid"),
    )
    .expect("a pid fits u32");
    assert!(node.is_running(), "the app-server runs beneath its shim");
    *super::teardown::PANIC_STOP_FOR.lock() = Some(h.worker_id);
    let since = super::process::TREE_KILLS.lock().len();

    let exit = session.shutdown().await.expect("shutdown");

    assert!(
        tree_killed(shim, since),
        "the reap after a stop that panicked did not kill the shim's tree"
    );
    assert!(
        exit.exit_code.is_some() || exit.signal.is_some(),
        "the shim was not reaped: {exit:?}"
    );
    crate::test_support::assert_gone(shim, "the shim whose stop panicked").await;
    crate::test_support::assert_gone(node, "the app-server beneath the shim").await;
}

/// The reap after a stop that ran to its end kills only the child: the
/// stop already killed the tree when it had to, so the reap never
/// signals the child's group a second time. A child that still runs is ended, and a grandchild in its group is left
/// alone.
#[cfg(unix)]
#[test]
fn the_reap_after_a_completed_stop_kills_only_the_child() {
    use std::io::BufRead as _;
    use std::os::unix::process::ExitStatusExt;

    let mut command = std::process::Command::new("/bin/sh");
    command
        .args(["-c", "sleep 600 & echo $!; wait"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped());
    let mut child = crate::worker::tree_kill::spawn(command).expect("sh spawns");
    let mut line = String::new();
    std::io::BufReader::new(child.take_stdout().expect("piped stdout"))
        .read_line(&mut line)
        .expect("sh prints the grandchild's pid");
    let grandchild: u32 = line.trim().parse().expect("a pid");
    assert!(crate::test_support::is_running(grandchild));

    let status = super::process::reap(child, false).expect("the child is reaped");

    assert_eq!(status.signal(), Some(9), "{status:?}");
    let survived = crate::test_support::is_running(grandchild);
    std::process::Command::new("kill")
        .args(["-KILL", &grandchild.to_string()])
        .stderr(std::process::Stdio::null())
        .status()
        .expect("kill runs");
    assert!(survived, "the reap signalled the child's group");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unknown_trust_tier_never_starts_a_process() {
    let h = Harness::new("handshake.script");
    // A binary that cannot start: a tier parsed after the spawn would
    // surface the spawn failure (AppError::Ai) instead of the refusal.
    let adapter = CodexAdapter::with_test_binary(
        h.sink.clone(),
        "swarm-no-such-codex-binary",
        Vec::new(),
        test_timeouts(),
    );
    let error = adapter
        .spawn(h.spec(Some("never"), None, None))
        .await
        .err()
        .expect("refused");
    assert_matches!(error, AppError::PermissionDenied(_));
}

// ── Schema currency ──────────────────────────────────────────────────

/// Schema snapshots: `tests/fixtures/codex/schema/<version>/` holds the
/// `codex_app_server_protocol.schemas.json` bundle that
/// `codex app-server generate-json-schema --out <dir>` writes for that
/// release, formatted with `biome format --write`.
fn schema_dir() -> PathBuf {
    PathBuf::from(fixture("schema"))
}

/// `major.minor.patch` of a release name, prerelease dropped.
fn release(version: &str) -> (u64, u64, u64) {
    let core = version.split('-').next().unwrap_or(version);
    let parts: Vec<u64> = core
        .split('.')
        .map(|part| {
            part.parse()
                .unwrap_or_else(|_| panic!("not a release: {version}"))
        })
        .collect();
    let [major, minor, patch] = parts[..] else {
        panic!("not a release: {version}");
    };
    (major, minor, patch)
}

#[test]
fn the_verified_codex_version_is_the_newest_schema_snapshot() {
    let verified = release(VERIFIED_CODEX_VERSION);
    let snapshots = entries(&schema_dir());
    assert!(
        snapshots.iter().any(|name| name == VERIFIED_CODEX_VERSION),
        "no schema snapshot for {VERIFIED_CODEX_VERSION}: {snapshots:?}"
    );
    for name in snapshots
        .iter()
        .filter(|name| *name != VERIFIED_CODEX_VERSION)
    {
        assert!(
            release(name) < verified,
            "snapshot {name} is newer than VERIFIED_CODEX_VERSION {VERIFIED_CODEX_VERSION}"
        );
    }
}

#[test]
fn every_method_the_adapter_speaks_exists_in_every_codex_schema_snapshot() {
    let directions = [
        ("ClientRequest", method::CLIENT_REQUESTS),
        ("ClientNotification", method::CLIENT_NOTIFICATIONS),
        ("ServerRequest", method::SERVER_REQUESTS),
        ("ServerNotification", method::SERVER_NOTIFICATIONS),
        ("ServerNotification", OPTED_OUT_NOTIFICATIONS),
    ];
    for version in entries(&schema_dir()) {
        let path = schema_dir()
            .join(&version)
            .join("codex_app_server_protocol.schemas.json");
        let schema: Value = serde_json::from_str(
            &std::fs::read_to_string(&path)
                .unwrap_or_else(|e| panic!("read {}: {e}", path.display())),
        )
        .expect("the schema bundle is JSON");
        let methods = |union: &str| -> Vec<&str> {
            schema["definitions"][union]["oneOf"]
                .as_array()
                .unwrap_or_else(|| panic!("{union} has no oneOf in {}", path.display()))
                .iter()
                .filter_map(|variant| variant["properties"]["method"]["enum"][0].as_str())
                .collect()
        };
        let missing: Vec<String> = directions
            .iter()
            .flat_map(|(union, names)| {
                let known = methods(union);
                names
                    .iter()
                    .filter(move |name| !known.contains(name))
                    .map(move |name| format!("{name} ({union})"))
            })
            .collect();
        assert!(
            missing.is_empty(),
            "missing from the codex-cli {version} schema: {missing:?}"
        );
    }

    // A method constant added to `protocol::method` must join a list above.
    let module = include_str!("protocol.rs")
        .split("pub mod method {")
        .nth(1)
        .and_then(|rest| rest.split("\n}\n").next())
        .expect("protocol.rs has the method module");
    let declared = module
        .lines()
        .filter(|line| line.trim_start().starts_with("pub const ") && line.contains(": &str = "))
        .count();
    let listed: usize = directions[..4].iter().map(|(_, names)| names.len()).sum();
    assert_eq!(
        declared, listed,
        "a method constant is missing from the schema lists"
    );
}

// ── Private CODEX_HOME ───────────────────────────────────────────────

/// Sorted file names in `dir`.
fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .expect("read the directory")
        .map(|entry| {
            entry
                .expect("a directory entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

/// Sets `path`'s modification time to `at`.
fn set_modified(path: &Path, at: std::time::SystemTime) {
    std::fs::set_times(path, std::fs::FileTimes::new().set_modified(at))
        .expect("set the modification time");
}

fn modified(path: &Path) -> std::time::SystemTime {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .expect("read the modification time")
}

#[test]
fn child_env_points_codex_home_at_the_private_home() {
    let home = std::env::temp_dir()
        .join("codex-home")
        .join(Uuid::nil().to_string());
    let env = child_env(&home).expect("a UTF-8 path");
    assert_eq!(env.len(), 2, "{env:?}");
    assert_eq!(env[CODEX_HOME_ENV], home.to_str().expect("UTF-8"));
    assert_eq!(env[NO_CWD_EXE_LOOKUP_ENV], "1");
}

fn config_of(codex_home: &Path) -> String {
    std::fs::read_to_string(codex_home.join("config.toml")).expect("read config.toml")
}

/// What the `[features]` table of `config`, its last one, says of `feature`: `None`
/// leaves it to Codex, whose default is another one in another release.
fn says(config: &str, feature: &str) -> Option<bool> {
    let (_, features) = config.split_once("\n[features]\n").expect("a table");
    assert!(!features.contains('['), "{config}");
    let mut said = features
        .lines()
        .filter_map(|line| line.strip_prefix(feature)?.strip_prefix(" = "))
        .map(|value| value.parse().expect("on or off"));
    let first = said.next();
    assert_eq!(said.next(), None, "{feature} is said twice: {config}");
    first
}

fn turns_off(config: &str, feature: &str) -> bool {
    says(config, feature) == Some(false)
}

#[test]
fn a_private_home_holds_only_swarm_config_and_keeps_codex_state_across_spawns() {
    let scratch = Scratch::new();
    let homes = PrivateHomes::new(&scratch.data_dir(), None);
    let worker = Uuid::new_v4();
    let home = homes
        .prepare(worker, AskForApproval::OnRequest)
        .expect("prepare the private home");
    assert_eq!(
        home,
        scratch
            .data_dir()
            .join("codex-home")
            .join(worker.to_string())
    );
    assert_eq!(entries(&home), ["config.toml"], "no plugins, no auth.json");
    let config = config_of(&home);
    assert!(
        !config
            .lines()
            .filter(|line| !line.trim_start().starts_with('#'))
            .any(|line| line.contains("mcp_servers")),
        "the Swarm-written config has no [mcp_servers] table: {config}"
    );
    for key in [
        "apps",
        "remote_plugin",
        "computer_use",
        "browser_use",
        "browser_use_external",
        "browser_use_full_cdp_access",
        "in_app_browser",
        "skill_mcp_dependency_install",
    ] {
        assert!(turns_off(&config, key), "{key}: {config}");
    }
    assert!(!turns_off(&config, "unified_exec_tty"), "{config}");
    homes
        .prepare(worker, AskForApproval::Untrusted)
        .expect("prepare for a session that is asked about every command");
    let asked = config_of(&home);
    assert!(turns_off(&asked, "unified_exec_tty"), "{asked}");

    // Codex keeps threads in its home, so a later spawn (thread/resume)
    // must find them; a config.toml edited in between is reset.
    std::fs::create_dir_all(home.join("sessions")).expect("create sessions/");
    std::fs::write(
        home.join("config.toml"),
        "[mcp_servers.github]\ncommand = \"gh\"\n",
    )
    .expect("tamper with config.toml");
    assert_eq!(
        homes
            .prepare(worker, AskForApproval::OnRequest)
            .expect("prepare again"),
        home
    );
    assert_eq!(entries(&home), ["config.toml", "sessions"]);
    assert_eq!(config_of(&home), config);
}

#[test]
fn the_operator_auth_is_copied_refreshed_when_newer_and_dropped_when_gone() {
    // A placeholder, never a credential.
    let scratch = Scratch::new();
    let operator = scratch.path().join("operator-codex");
    std::fs::create_dir_all(&operator).expect("create the operator home");
    let source = operator.join("auth.json");
    std::fs::write(&source, r#"{"placeholder":1}"#).expect("write the source");
    let homes = PrivateHomes::new(&scratch.data_dir(), Some(operator));
    let worker = Uuid::new_v4();

    let home = homes
        .prepare(worker, AskForApproval::OnRequest)
        .expect("prepare");
    let copy = home.join("auth.json");
    assert_eq!(
        std::fs::read_to_string(&copy).unwrap(),
        r#"{"placeholder":1}"#
    );
    assert_eq!(entries(&home), ["auth.json", "config.toml"]);

    // Codex refreshed the token inside the private home: the newer private
    // copy is kept.
    std::fs::write(&copy, r#"{"placeholder":2}"#).unwrap();
    set_modified(&copy, modified(&source) + Duration::from_mins(1));
    homes
        .prepare(worker, AskForApproval::OnRequest)
        .expect("prepare");
    assert_eq!(
        std::fs::read_to_string(&copy).unwrap(),
        r#"{"placeholder":2}"#
    );

    // The operator signed in again: the newer source replaces the copy.
    std::fs::write(&source, r#"{"placeholder":3}"#).unwrap();
    set_modified(&source, modified(&copy) + Duration::from_mins(1));
    homes
        .prepare(worker, AskForApproval::OnRequest)
        .expect("prepare");
    assert_eq!(
        std::fs::read_to_string(&copy).unwrap(),
        r#"{"placeholder":3}"#
    );

    // The operator signed out: the worker is signed out too.
    std::fs::remove_file(&source).unwrap();
    homes
        .prepare(worker, AskForApproval::OnRequest)
        .expect("prepare");
    assert_eq!(entries(&home), ["config.toml"]);
}

#[test]
fn removing_a_private_home_deletes_its_auth_copy_and_a_missing_home_is_ok() {
    // A placeholder, never a credential.
    let scratch = Scratch::new();
    let operator = scratch.path().join("operator-codex");
    std::fs::create_dir_all(&operator).expect("create the operator home");
    std::fs::write(operator.join("auth.json"), r#"{"placeholder":1}"#).expect("write the source");
    let homes = PrivateHomes::new(&scratch.data_dir(), Some(operator));
    let worker = Uuid::new_v4();
    let home = homes
        .prepare(worker, AskForApproval::OnRequest)
        .expect("prepare");
    std::fs::create_dir_all(home.join("sessions")).expect("create sessions/");
    assert_eq!(entries(&home), ["auth.json", "config.toml", "sessions"]);

    homes.remove(worker).expect("remove the home");
    assert!(!home.exists(), "the home and its auth.json copy are gone");
    homes.remove(worker).expect("removing a removed home is Ok");
    homes
        .remove(Uuid::new_v4())
        .expect("removing a never-prepared home is Ok");
    assert!(
        scratch.data_dir().join(HOMES_DIR).is_dir(),
        "only the worker's own home is removed"
    );
}

/// Something can still hold a file in the home when its worker is gone. A file
/// where the home should be stands for it: no directory can be deleted there.
#[test]
fn a_home_that_is_held_is_removed_once_it_is_free() {
    let scratch = Scratch::new();
    let homes = PrivateHomes::new(&scratch.data_dir(), None);
    let worker = Uuid::new_v4();
    let held = scratch.data_dir().join(HOMES_DIR).join(worker.to_string());
    std::fs::create_dir_all(scratch.data_dir().join(HOMES_DIR)).expect("create the homes");
    std::fs::write(&held, "held").expect("hold the home");

    let limit = Duration::from_millis(300);
    let started = Instant::now();
    homes
        .remove_within(worker, limit)
        .expect_err("it is held to the end");
    assert!(started.elapsed() >= limit, "it gave up early");

    std::thread::scope(|scope| {
        scope.spawn(|| {
            std::thread::sleep(limit);
            std::fs::remove_file(&held).expect("free the home");
        });
        homes.remove_within(worker, WAIT).expect("it is free");
    });
}

/// A home with a login in it, and the start of a clone of Codex's plugin catalog.
fn home_with_a_login(homes: &PrivateHomes, worker: Uuid) -> PathBuf {
    let home = homes
        .prepare(worker, AskForApproval::OnRequest)
        .expect("prepare");
    for login in ["auth.json", "auth.json.swarm-staging"] {
        // A placeholder, never a credential.
        std::fs::write(home.join(login), r#"{"placeholder":1}"#).expect("write a login");
    }
    std::fs::create_dir_all(home.join(".tmp").join("clone")).expect("create the clone");
    home
}

/// What holds a home keeps its own files there, not the login beside them.
#[cfg(windows)]
#[test]
fn a_home_that_is_held_keeps_no_login() {
    use std::os::windows::fs::OpenOptionsExt;

    let scratch = Scratch::new();
    let homes = PrivateHomes::new(&scratch.data_dir(), None);
    let worker = Uuid::new_v4();
    let home = home_with_a_login(&homes, worker);
    // The first that a removal of the whole home comes to, and stops at.
    let held = std::fs::File::options()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(home.join(".held"))
        .expect("hold a file of the home");

    homes
        .remove_within(worker, Duration::ZERO)
        .expect_err("a file is held");
    assert_eq!(entries(&home), [".held", ".tmp"]);
    drop(held);
    homes.remove(worker).expect("it is free");
    assert!(!home.exists());
}

/// A home whose Codex is not known to have ended is kept, but not the login.
#[tokio::test(start_paused = true)]
async fn a_home_whose_codex_does_not_end_keeps_no_login() {
    let h = Harness::new("handshake.script");
    let homes = h.adapter.homes.clone().expect("the harness has homes");
    let home = home_with_a_login(&homes, h.worker_id);
    let _running = homes.children.lease(h.worker_id);

    let kept = h
        .adapter
        .remove_worker_home(h.worker_id, REMOVE_LIMIT)
        .await;
    assert_matches!(kept, Err(AppError::Ai(_)));
    assert_eq!(entries(&home), [".tmp"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_adapter_removes_an_ended_workers_home() {
    let h = Harness::new("handshake.script");
    let session = h.spawn().await;
    session.shutdown().await.expect("shutdown");
    let home = h
        .scratch
        .data_dir()
        .join(HOMES_DIR)
        .join(h.worker_id.to_string());
    assert!(home.is_dir(), "the spawn created the home");

    h.adapter
        .remove_worker_home(h.worker_id, REMOVE_LIMIT)
        .await
        .expect("remove the home");
    assert!(!home.exists());

    CodexAdapter::new(h.sink.clone())
        .remove_worker_home(h.worker_id, REMOVE_LIMIT)
        .await
        .expect("an adapter without a data directory has no home to remove");
}

/// Codex leaves the clone of its plugin catalog running when it exits, or a
/// command of its agent's. A kill ends that too, so the home, and every
/// message in it, is deleted.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_codex_leaves_running_ends_with_a_kill_and_frees_the_home() {
    for h in [
        Harness::new("leaves_a_clone.script"),
        Harness::through_npm_shim("../codex/leaves_a_clone.script", test_timeouts()),
        Harness::new("leaves_a_command.script"),
        Harness::through_npm_shim("../codex/leaves_a_command.script", test_timeouts()),
    ] {
        let session = h.spawn().await;
        let home = h.home();
        let clone = left_running(&home.join("clone.pid")).await;
        let exit = session.kill().await.expect("kill");
        assert_eq!(exit.exit_code, Some(0), "Codex exits by itself");
        // Before the home goes, whose loss would end it too.
        crate::test_support::assert_gone(clone, "the clone").await;

        let removed = h
            .adapter
            .remove_worker_home(h.worker_id, REMOVE_LIMIT)
            .await;
        assert!(removed.is_ok(), "{removed:?}");
        assert!(!home.exists());
    }
}

/// A turn that still runs at a shutdown is stopped with the command it runs,
/// though Codex exits by itself.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shutdown_mid_turn_ends_the_command_though_codex_exits_by_itself() {
    let h = Harness::new("leaves_a_command_mid_turn.script");
    let session = h.spawn().await;
    let command = left_running(&h.home().join("clone.pid")).await;
    session.send_turn("run".into()).await.expect("accepted");

    let exit = session.shutdown().await.expect("shutdown");
    assert_eq!(exit.exit_code, Some(0), "Codex exits by itself");
    crate::test_support::assert_gone(command, "the command").await;
}

/// Codex can end a command long after its turn. One that still runs then ends
/// with a shutdown too, though no turn runs any more.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shutdown_ends_a_command_that_outlived_its_turn() {
    let h = Harness::new("leaves_a_command_after_its_turn.script");
    let session = h.spawn().await;
    let command = left_running(&h.home().join("clone.pid")).await;
    let turn = session.send_turn("run".into()).await.expect("accepted");
    tokio::time::timeout(WAIT, session.await_turn_completion(turn))
        .await
        .expect("the turn settles")
        .expect("await");

    let exit = session.shutdown().await.expect("shutdown");
    assert_eq!(exit.exit_code, Some(0), "Codex exits by itself");
    crate::test_support::assert_gone(command, "the command").await;
}

/// On Windows only a session that is idle, and whose worker nobody killed,
/// leaves running what Codex left. On Unix no session does.
#[test]
fn each_sign_of_work_or_a_kill_takes_what_codex_left() {
    type Show = fn(&mut Inner);

    let idle = || {
        let mut inner = Inner::new(None, None);
        inner.announced = true;
        inner
    };
    assert!(idle().leaves_programs());
    assert_eq!(idle().takes_leftovers(), cfg!(unix), "an idle session");
    let signs: [(&str, Show); 5] = [
        ("a kill", |inner| inner.killed = true),
        ("no announcement", |inner| inner.announced = false),
        ("a message's turn", |inner| inner.turn = TurnSlot::Starting),
        ("a turn of Codex's own", |inner| {
            inner.unasked = Some(Unasked {
                id: "t".to_owned(),
                started_at_ms: 0,
                cancelling: false,
            });
        }),
        ("a call that runs", |inner| {
            inner.running_calls.push(RunningCall {
                turn_id: "t".to_owned(),
                item_id: "c".to_owned(),
                deed: Deed::Other,
                from: Provenance::default(),
            });
        }),
    ];
    for (sign, show) in signs {
        let mut inner = idle();
        show(&mut inner);
        assert!(!inner.leaves_programs(), "{sign}");
        assert!(inner.takes_leftovers(), "{sign}");
    }
}

/// An editor or a server that a command detached outlives an idle Codex that
/// exits by itself. A kill ends it where nothing leaves the tree: on Windows.
/// That it holds Codex's stdout after a shutdown is nothing to warn of.
#[tokio::test]
async fn a_detached_program_outlives_a_codex_that_was_only_shut_down() {
    let logged = crate::test_support::capture_logs(
        tracing::Level::DEBUG,
        tracing_subscriber::fmt::format::FmtSpan::NONE,
    );
    for killed in [false, true] {
        for h in [
            Harness::new("leaves_a_program.script"),
            Harness::through_npm_shim("../codex/leaves_a_program.script", test_timeouts()),
        ] {
            let session = h.spawn().await;
            let program = left_running(&h.home().join("program.pid")).await;
            let exit = if killed {
                session.kill().await
            } else {
                session.shutdown().await
            };
            let runs_on = program.is_running();
            if killed && cfg!(windows) {
                crate::test_support::assert_gone(program, "the program").await;
            } else {
                crate::test_support::end(program);
                assert!(runs_on, "the program ended with Codex (killed: {killed})");
            }
            assert_eq!(exit.expect("an exit").exit_code, Some(0));
        }
        if !killed {
            let logged = logged.text();
            assert!(logged.contains("left running holds its stdout"), "{logged}");
            assert!(
                !logged.contains("holds the dead Codex's stdout"),
                "{logged}"
            );
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_child_runs_with_a_private_codex_home_under_the_data_dir() {
    let h = Harness::new("handshake.script");
    let session = h.spawn().await;
    let started = &h.record()[0];
    let home = h
        .scratch
        .data_dir()
        .join("codex-home")
        .join(h.worker_id.to_string());
    assert_eq!(started["codexHome"], home.to_str().expect("UTF-8"));
    assert_eq!(
        started["codexHomeEntries"],
        json!(["config.toml"]),
        "the child sees only the Swarm-written config"
    );
    session.shutdown().await.expect("shutdown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_adapter_without_a_data_dir_never_starts_codex() {
    let h = Harness::new("handshake.script");
    let record = h.scratch.path().join("wire.jsonl");
    let adapter = CodexAdapter::with_test_binary(
        h.sink.clone(),
        "node",
        vec![
            fixture("fake_codex_app_server.mjs"),
            "--script".to_string(),
            fixture("handshake.script"),
            "--record".to_string(),
            record.display().to_string(),
        ],
        test_timeouts(),
    );
    let error = adapter
        .spawn(h.spec(None, None, None))
        .await
        .err()
        .expect("refused");
    assert_matches!(&error, AppError::Ai(detail) if detail.contains("CODEX_HOME"), "{error:?}");
    assert!(
        h.record().is_empty(),
        "no process started: {:?}",
        h.record()
    );
    assert!(!h.scratch.data_dir().exists());
}

// ── Turns ────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reroute_on_the_own_thread_reports_the_turns_model() {
    let h = Harness::new("model_rerouted.script");
    let session = h.spawn().await;
    let turn = session
        .send_turn(TurnInput::from("hello"))
        .await
        .expect("turn/start acknowledged");
    let events = h
        .wait_until("the turn to settle", |events| {
            !settlements(events).is_empty()
        })
        .await;

    let changes: Vec<Value> = events
        .iter()
        .filter_map(|event| match event {
            SwarmEvent::AgentModelChanged(p) => {
                Some(serde_json::to_value(p).expect("payload serializes"))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        changes,
        [json!({
            "workerId": h.worker_id,
            "turnId": turn,
            "from": "model-a",
            "to": "model-b",
            "scope": "turn",
            "reason": "highRiskCyberActivity",
        })]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_turn_streams_deltas_emits_blocks_and_settles_ok_with_usage() {
    let h = Harness::new("happy_turn.script");
    let session = h.spawn().await;
    let turn = session
        .send_turn(TurnInput::from("hello"))
        .await
        .expect("turn/start acknowledged");
    assert_eq!(turn, "019a7c00-0000-7000-8000-0000000000a1");
    tokio::time::timeout(WAIT, session.await_turn_completion(turn.clone()))
        .await
        .expect("the turn settles")
        .expect("await");

    let turn_start = h.wire()[3].clone();
    assert_eq!(turn_start["method"], "turn/start");
    assert_eq!(
        turn_start["params"],
        json!({ "threadId": THREAD, "input": [{ "type": "text", "text": "hello", "text_elements": [] }] })
    );

    h.flush().await;
    let events = h.events();
    let deltas: Vec<&AgentTurnDeltaPayload> = events
        .iter()
        .filter_map(|e| match e {
            SwarmEvent::AgentTurnDelta(p) => Some(p),
            _ => None,
        })
        .collect();
    let thinking: Vec<_> = deltas.iter().filter(|d| d.kind == "thinking").collect();
    assert_eq!(thinking.len(), 2);
    assert_eq!(thinking[0].text, "Read the task.");
    assert_eq!(
        thinking[1].text, "\n\nAnswer briefly.",
        "a new summary part starts a paragraph"
    );
    let text: Vec<_> = deltas.iter().filter(|d| d.kind == "text").collect();
    assert_eq!(
        text.iter().map(|d| d.text.as_str()).collect::<String>(),
        "Hello from Codex."
    );
    assert_ne!(thinking[0].block_index, text[0].block_index);
    assert!(deltas.iter().all(|d| d.turn_id == turn));

    let blocks: Vec<&AgentBlockPayload> = events
        .iter()
        .filter_map(|e| match e {
            SwarmEvent::AgentBlock(p) => Some(p),
            _ => None,
        })
        .collect();
    assert_eq!(
        blocks.len(),
        2,
        "user echo, other-thread items and unmapped notifications are dropped: {blocks:#?}"
    );
    assert_eq!(blocks[0].kind, "thinking");
    assert_eq!(
        blocks[0].content,
        json!({ "thinking": "Read the task.\n\nAnswer briefly." })
    );
    assert_eq!(blocks[0].block_index, thinking[0].block_index);
    assert_eq!(blocks[1].kind, "text");
    assert_eq!(blocks[1].content, json!({ "text": "Hello from Codex." }));
    assert_eq!(blocks[1].block_index, text[0].block_index);
    assert_every_stream_is_closed(&events);

    let settled = settlements(&events);
    assert_eq!(settled.len(), 1);
    assert_eq!(settled[0].turn_id, turn);
    assert_eq!(settled[0].status, AgentTurnStatus::Ok);
    assert_eq!(settled[0].error, None);
    assert_eq!(settled[0].duration_ms, 1834);
    assert_eq!(settled[0].cost_usd, None);
    assert_eq!(
        settled[0]
            .usage
            .as_ref()
            .and_then(|u| u.get("modelContextWindow")),
        Some(&json!(400000))
    );
    session.shutdown().await.expect("shutdown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tool_items_become_tool_calls_and_results_with_honest_error_flags() {
    let h = Harness::new("tool_turn.script");
    let session = h.spawn().await;
    let turn = session
        .send_turn(TurnInput::from("work"))
        .await
        .expect("turn");
    session.await_turn_completion(turn).await.expect("await");
    h.flush().await;
    let events = h.events();

    let calls: Vec<(String, String, Value)> = events
        .iter()
        .filter_map(|e| match e {
            SwarmEvent::AgentToolCall(p) => {
                Some((p.tool_use_id.clone(), p.name.clone(), p.input.clone()))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        calls,
        [
            (
                "cmd-1".to_string(),
                "commandExecution".to_string(),
                json!({ "command": "ls -la", "cwd": "/work" })
            ),
            (
                "mcp-1".to_string(),
                "docs.search".to_string(),
                json!({ "q": "tauri" })
            ),
            (
                "patch-1".to_string(),
                "fileChange".to_string(),
                json!({ "changes": [{ "path": "/work/a.txt", "kind": { "type": "add" }, "diff": "+a\n" }] })
            ),
            (
                "cmd-2".to_string(),
                "commandExecution".to_string(),
                json!({ "command": "false", "cwd": "/work" })
            ),
            (
                "mcp-2".to_string(),
                "docs.search".to_string(),
                json!({ "q": "xterm" })
            ),
            (
                "dyn-1".to_string(),
                "lookup".to_string(),
                json!({ "key": "a" })
            ),
        ]
    );
    let results: Vec<(String, bool)> = events
        .iter()
        .filter_map(|e| match e {
            SwarmEvent::AgentToolResult(p) => Some((p.tool_use_id.clone(), p.is_error)),
            _ => None,
        })
        .collect();
    assert_eq!(
        results,
        [
            ("cmd-1".to_string(), false),
            ("mcp-1".to_string(), true),
            ("patch-1".to_string(), true),
            ("cmd-2".to_string(), true),
            ("mcp-2".to_string(), true),
            ("dyn-1".to_string(), true),
        ]
    );
    // Command output streams are not forwarded (nothing would close
    // them); the output arrives whole in the tool result instead.
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, SwarmEvent::AgentTurnDelta(_))),
        "no delta stream for command output: {events:#?}"
    );
    assert_every_stream_is_closed(&events);
    let command_result = events
        .iter()
        .find_map(|e| match e {
            SwarmEvent::AgentToolResult(p) if p.tool_use_id == "cmd-1" => Some(p),
            _ => None,
        })
        .expect("command result");
    assert_eq!(command_result.content["aggregatedOutput"], "total 0\n");
    assert_eq!(settlements(&events)[0].status, AgentTurnStatus::Ok);
    session.shutdown().await.expect("shutdown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_turns_settle_error_with_the_server_message() {
    let h = Harness::new("failed_turns.script");
    let session = h.spawn().await;
    for prompt in ["one", "two", "three"] {
        let turn = session
            .send_turn(TurnInput::from(prompt))
            .await
            .expect("turn");
        session.await_turn_completion(turn).await.expect("await");
    }
    h.flush().await;
    let events = h.events();
    let settled = settlements(&events);
    assert_eq!(
        settled.len(),
        3,
        "a retrying error notification settles nothing"
    );
    assert_eq!(settled[0].status, AgentTurnStatus::Error);
    assert_eq!(
        settled[0].error.as_deref(),
        Some("Usage limit reached (resets at 18:00)")
    );
    assert_eq!(settled[1].status, AgentTurnStatus::Error);
    assert_eq!(settled[1].error.as_deref(), Some("stream disconnected"));
    assert_eq!(settled[2].status, AgentTurnStatus::Error);
    assert_eq!(
        settled[2].error.as_deref(),
        Some(TURN_FAILED),
        "a retrying error notification is not the turn's error"
    );
    session.shutdown().await.expect("shutdown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unreadable_turn_completion_settles_the_turn_as_an_error() {
    let h = Harness::new("unreadable_completion.script");
    let session = h.spawn().await;
    let turn = session
        .send_turn(TurnInput::from("go"))
        .await
        .expect("turn");
    tokio::time::timeout(Duration::from_secs(5), session.await_turn_completion(turn))
        .await
        .expect("an unreadable completion must not leave the turn running")
        .expect("await");
    h.flush().await;
    let events = h.events();
    let settled = settlements(&events);
    assert_eq!(settled.len(), 1);
    assert_eq!(settled[0].status, AgentTurnStatus::Error);
    assert!(
        settled[0].error.as_deref().is_some_and(|e| e
            .starts_with("Codex Sent A Turn Completion That Could Not Be Read (")
            && e.contains("expected i64 at line 1 column ")),
        "got {:?}",
        settled[0].error
    );
    session.shutdown().await.expect("shutdown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn raw_reasoning_and_unmapped_items_become_blocks() {
    let h = Harness::new("reasoning_raw.script");
    let session = h.spawn().await;
    let turn = session
        .send_turn(TurnInput::from("think"))
        .await
        .expect("turn");
    session.await_turn_completion(turn).await.expect("await");
    h.flush().await;
    let events = h.events();

    let deltas: Vec<&AgentTurnDeltaPayload> = events
        .iter()
        .filter_map(|e| match e {
            SwarmEvent::AgentTurnDelta(p) => Some(p),
            _ => None,
        })
        .collect();
    assert_eq!(
        deltas
            .iter()
            .map(|d| (d.kind.as_str(), d.text.as_str()))
            .collect::<Vec<_>>(),
        [
            ("thinking", "a"),
            (
                "thinking", "

b"
            ),
            ("thinking", "partial")
        ],
        "a new contentIndex starts a paragraph"
    );
    assert_eq!(deltas[0].block_index, deltas[1].block_index);
    assert_ne!(deltas[0].block_index, deltas[2].block_index);

    let blocks: Vec<&AgentBlockPayload> = events
        .iter()
        .filter_map(|e| match e {
            SwarmEvent::AgentBlock(p) => Some(p),
            _ => None,
        })
        .collect();
    assert_eq!(blocks.len(), 3, "{blocks:#?}");
    assert_eq!(blocks[0].kind, "thinking");
    assert_eq!(
        blocks[0].content,
        json!({ "thinking": "a

b" })
    );
    assert_eq!(blocks[0].block_index, deltas[0].block_index);
    assert_eq!(blocks[1].kind, "thinking");
    assert_eq!(
        blocks[1].content,
        json!({ "thinking": "" }),
        "a streamed item that completes empty still closes its stream"
    );
    assert_eq!(blocks[1].block_index, deltas[2].block_index);
    assert_eq!(blocks[2].kind, "webSearch");
    assert_eq!(
        blocks[2].content,
        json!({ "type": "webSearch", "id": "ws-1", "query": "tauri", "action": null })
    );
    assert_every_stream_is_closed(&events);
    session.shutdown().await.expect("shutdown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_interrupts_the_turn_and_keeps_the_thread() {
    let h = Harness::new("interrupt.script");
    let session = h.spawn().await;
    let first = session
        .send_turn(TurnInput::from("long"))
        .await
        .expect("turn");
    session.cancel(first.clone()).await.expect("cancel");
    // Settled already: a second cancel is a no-op, not a second interrupt.
    session.cancel(first.clone()).await.expect("repeat cancel");
    let second = session
        .send_turn(TurnInput::from("next"))
        .await
        .expect("the thread lives on");
    session
        .await_turn_completion(second.clone())
        .await
        .expect("await");

    let wire = h.wire();
    let interrupts: Vec<&Value> = wire
        .iter()
        .filter(|m| m["method"] == "turn/interrupt")
        .collect();
    assert_eq!(interrupts.len(), 1);
    assert_eq!(
        interrupts[0]["params"],
        json!({ "threadId": THREAD, "turnId": first })
    );

    h.flush().await;
    let events = h.events();
    let settled = settlements(&events);
    assert_eq!(settled.len(), 2);
    assert_eq!(
        (settled[0].turn_id.as_str(), settled[0].status),
        (first.as_str(), AgentTurnStatus::Error)
    );
    assert_eq!(settled[0].error.as_deref(), Some(TURN_INTERRUPTED));
    assert_eq!(
        (settled[1].turn_id.as_str(), settled[1].status),
        (second.as_str(), AgentTurnStatus::Ok)
    );
    assert!(
        !events.iter().any(is_exit),
        "cancel must not end the session"
    );
    session.shutdown().await.expect("shutdown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_interrupt_racing_a_finishing_turn_keeps_the_session() {
    let h = Harness::new("interrupt_refused.script");
    let session = h.spawn().await;
    let turn = session
        .send_turn(TurnInput::from("short"))
        .await
        .expect("turn");
    session.cancel(turn.clone()).await.expect("cancel");
    h.flush().await;
    let events = h.events();
    let settled = settlements(&events);
    assert_eq!(settled.len(), 1);
    assert_eq!(
        (settled[0].turn_id.as_str(), settled[0].status),
        (turn.as_str(), AgentTurnStatus::Ok),
        "the turn finished on its own"
    );
    assert!(
        !events.iter().any(is_exit),
        "a refused interrupt must not end the session"
    );
    session.shutdown().await.expect("shutdown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_completion_that_overtakes_its_ack_settles_exactly_once() {
    let h = Harness::new("completion_before_ack.script");
    let session = h.spawn().await;
    let first = session.send_turn(TurnInput::from("a")).await.expect("turn");
    assert_eq!(first, "019a7c00-0000-7000-8000-0000000000a9");
    tokio::time::timeout(WAIT, session.await_turn_completion(first.clone()))
        .await
        .expect("already settled")
        .expect("await");
    let second = session
        .send_turn(TurnInput::from("b"))
        .await
        .expect("the slot is free");
    session
        .await_turn_completion(second.clone())
        .await
        .expect("await");
    h.flush().await;
    let events = h.events();
    let settled: Vec<&str> = settlements(&events)
        .iter()
        .map(|s| s.turn_id.as_str())
        .collect();
    assert_eq!(settled, [first.as_str(), second.as_str()]);
    session.shutdown().await.expect("shutdown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_completion_before_turn_started_and_the_ack_settles_from_starting() {
    let h = Harness::new("completion_before_started.script");
    let session = h.spawn().await;
    let first = session.send_turn(TurnInput::from("a")).await.expect("turn");
    assert_eq!(first, "019a7c00-0000-7000-8000-0000000000d1");
    tokio::time::timeout(WAIT, session.await_turn_completion(first.clone()))
        .await
        .expect("already settled")
        .expect("await");
    let second = session
        .send_turn(TurnInput::from("b"))
        .await
        .expect("the acknowledgement freed the slot");
    session
        .await_turn_completion(second.clone())
        .await
        .expect("await");
    h.flush().await;
    let events = h.events();
    let settled: Vec<(&str, AgentTurnStatus, Option<&str>)> = settlements(&events)
        .iter()
        .map(|s| (s.turn_id.as_str(), s.status, s.error.as_deref()))
        .collect();
    assert_eq!(
        settled,
        [
            (
                first.as_str(),
                AgentTurnStatus::Error,
                Some("Model overloaded")
            ),
            (second.as_str(), AgentTurnStatus::Ok, None),
        ],
        "one settlement per turn; the duplicate completion is ignored"
    );
    session.shutdown().await.expect("shutdown");
}

/// `prompt` as the answer to a request the log holds as row `seq`.
fn asked(prompt: &str, seq: u64) -> TurnInput {
    TurnInput {
        prompt: prompt.to_owned(),
        request_id: Some(Uuid::new_v4()),
        cause_seq: Some(seq),
    }
}

/// (starts, settles) that name each request.
fn told(events: &[SwarmEvent], inputs: &[&TurnInput]) -> Vec<(usize, usize)> {
    let count = |id, settles: bool| {
        events
            .iter()
            .filter(|event| match event {
                SwarmEvent::AgentTurnDispatched(p) => !settles && p.request_id == id,
                SwarmEvent::AgentTurnSettled(p) => settles && p.request_id == id,
                _ => false,
            })
            .count()
    };
    inputs
        .iter()
        .map(|input| {
            (
                count(input.request_id, false),
                count(input.request_id, true),
            )
        })
        .collect()
}

/// The turn of each start, in order.
fn started(events: &[SwarmEvent]) -> Vec<&str> {
    events
        .iter()
        .filter_map(|event| match event {
            SwarmEvent::AgentTurnDispatched(p) => Some(p.turn_id.as_str()),
            _ => None,
        })
        .collect()
}

/// Sends `turn` the way the scheduler does, which ends what the session
/// refuses.
async fn run_through_executor(h: &Harness, turn: TurnInput) {
    let sessions = AgentSessionRegistry::default();
    let session: Arc<dyn AgentSession> = Arc::from(h.spawn().await);
    sessions
        .begin_attach(h.worker_id)
        .expect("attachable")
        .insert(session)
        .expect("registered");
    let request = AgentTurnRequest {
        worker_id: h.worker_id,
        turn,
        priority: TurnPriority::Normal,
    };
    execute_turn(sessions, h.sink.clone(), request).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_completion_that_overtakes_everything_still_has_a_start_before_it() {
    for script in [
        "completion_before_ack.script",
        "completion_before_started.script",
        "late_start_of_settled_turn.script",
        "rejected_after_start.script",
    ] {
        let h = Harness::new(script);
        let session = h.spawn().await;
        let (a, b) = (asked("a", 5), asked("b", 9));
        for input in [&a, &b] {
            let turn = session.send_turn(input.clone()).await.expect("turn");
            session.await_turn_completion(turn).await.expect("await");
        }
        session.shutdown().await.expect("shutdown");
        h.flush().await;
        assert_eq!(told(&h.events(), &[&a, &b]), [(1, 1), (1, 1)], "{script}");
    }
}

/// A sub-agent of the turn before may ask while the message waits: that is
/// not the message's start.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sub_agents_question_does_not_start_the_message() {
    let h = Harness::new("sub_agent_asks_before_ack.script");
    let session = h.spawn().await;
    let input = asked("a", 5);
    let turn = session.send_turn(input.clone()).await.expect("turn");
    assert_eq!(turn, "019a7c00-0000-7000-8000-0000000000e3");
    session
        .await_turn_completion(turn.clone())
        .await
        .expect("await");
    session.shutdown().await.expect("shutdown");
    h.flush().await;
    let events = h.events();
    assert_eq!(told(&events, &[&input]), [(1, 1)]);
    assert_eq!(started(&events), [turn]);
}

/// Codex runs turns of its own on the thread. Nothing of one starts or ends
/// the message that waits meanwhile, unless the acknowledgement says that the
/// message went into it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_turn_codex_started_itself_is_not_the_messages_unless_the_ack_says_so() {
    let h = Harness::new("own_turns_of_codex.script");
    let session = h.spawn().await;
    let inputs = [asked("a", 5), asked("b", 9), asked("c", 13)];
    let mut turns = Vec::new();
    for input in &inputs {
        let turn = session.send_turn(input.clone()).await.expect("turn");
        tokio::time::timeout(WAIT, session.await_turn_completion(turn.clone()))
            .await
            .unwrap_or_else(|_| panic!("{turn} never settled"))
            .expect("await");
        turns.push(turn);
    }
    session.shutdown().await.expect("shutdown");
    h.flush().await;

    let events = h.events();
    assert_eq!(
        turns,
        ["11", "13", "14"].map(|end| format!("019a7c00-0000-7000-8000-0000000000{end}"))
    );
    // Codex's own two have a start too, and the message that joined the second
    // one has its own there.
    let at = |end| format!("019a7c00-0000-7000-8000-0000000000{end}");
    assert_eq!(started(&events), ["11", "12", "13", "14", "14"].map(at));
    assert_eq!(told(&events, &inputs.each_ref()), [(1, 1); 3]);
    let ends: Vec<_> = settlements(&events)
        .iter()
        .map(|s| (s.turn_id.clone(), s.status, s.request_id))
        .collect();
    let of = |end, input: Option<&TurnInput>| {
        let request = input.and_then(|input| input.request_id);
        (at(end), AgentTurnStatus::Ok, request)
    };
    let [a, b, c] = inputs.each_ref().map(Some);
    assert_eq!(
        ends,
        [of("11", a), of("12", None), of("13", b), of("14", c)]
    );
    let question = h
        .envelopes()
        .into_iter()
        .find(|event| event["type"] == "agent_permission_request")
        .expect("Codex's own turn asked");
    assert!(question.get("causeSeq").is_none(), "{question}");
}

/// Through the scheduler's executor, which ends what the session refuses.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_turn_that_started_and_was_never_acknowledged_is_ended_once() {
    let h = Harness::with_timeouts(
        "turn_started_never_acknowledged.script",
        Timeouts {
            turn_ack: Duration::from_millis(1500),
            graceful_exit: Duration::from_millis(200),
            ..test_timeouts()
        },
    );
    let input = asked("a", 5);
    run_through_executor(&h, input.clone()).await;
    h.flush().await;
    let events = h.events();
    assert_eq!(told(&events, &[&input]), [(1, 1)]);
    let settled = settlements(&events);
    assert_eq!(
        (settled.len(), settled[0].worker_id, settled[0].cancelled),
        (1, h.worker_id, None),
        "nobody stopped it"
    );
}

/// A message is not told to be the turn of another one, which nothing would
/// end a second time.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_acknowledged_with_an_ended_turn_is_refused() {
    let h = Harness::new("ack_of_ended_turn.script");
    let session = h.spawn().await;
    let (a, b) = (asked("a", 5), asked("b", 9));
    let turn = session.send_turn(a.clone()).await.expect("turn");
    session.await_turn_completion(turn).await.expect("await");
    let error = session.send_turn(b.clone()).await.expect_err("no turn");
    assert_matches!(&error, AppError::Ai(m) if m.contains("a turn that had ended"));
    h.flush().await;
    assert_eq!(told(&h.events(), &[&a, &b]), [(1, 1), (0, 0)]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_codex_never_acknowledged_or_started_is_ended_once_without_a_start() {
    let h = Harness::with_timeouts(
        "turn_ack_hang.script",
        Timeouts {
            turn_ack: Duration::from_millis(1500),
            graceful_exit: Duration::from_millis(200),
            ..test_timeouts()
        },
    );
    let input = asked("a", 5);
    run_through_executor(&h, input.clone()).await;
    h.flush().await;
    assert_eq!(told(&h.events(), &[&input]), [(0, 1)]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stopped_codex_turn_is_cancelled_and_a_dead_one_is_not() {
    enum Act {
        Cancel,
        Shutdown,
        Wait,
    }
    for (script, act, cancelled) in [
        ("interrupt.script", Act::Cancel, Some(true)),
        ("turn_silent_after_ack.script", Act::Shutdown, Some(true)),
        ("death_mid_turn.script", Act::Wait, None),
        ("failed_turns.script", Act::Wait, None),
    ] {
        let h = Harness::with_timeouts(
            script,
            Timeouts {
                graceful_exit: Duration::from_millis(200),
                ..test_timeouts()
            },
        );
        let session = h.spawn().await;
        let turn = session.send_turn(asked("go", 5)).await.expect("turn");
        match act {
            Act::Cancel => session.cancel(turn).await.expect("cancel"),
            Act::Shutdown => {
                session.shutdown().await.expect("shutdown");
            }
            Act::Wait => session.await_turn_completion(turn).await.expect("await"),
        }
        let events = h
            .wait_until("the settle", |events| !settlements(events).is_empty())
            .await;
        assert_eq!(settlements(&events)[0].cancelled, cancelled, "{script}");
        session.shutdown().await.expect("shutdown");
    }
}

/// A session that waits for the acknowledgement of a message, and the rows it
/// writes.
fn waiting_session() -> (Arc<Shared>, std::sync::mpsc::Receiver<WriterMsg>) {
    let (tx, rows) = std::sync::mpsc::channel();
    let shared = shared_for_test(EventSink::new(tx));
    let mut inner = shared.state.lock();
    inner.turn = TurnSlot::Starting;
    inner.origin = asked("a", 5).origin();
    drop(inner);
    (shared, rows)
}

/// Has the reader handle the notification `method` about `turn` of the
/// session's own thread.
fn tell(shared: &Shared, method: &str, turn: &str) {
    let params = json!({ "threadId": THREAD, "turn": { "id": turn, "status": "completed" } });
    let line = json!({ "method": method, "params": params });
    handle_line(shared, &line.to_string());
}

/// Every event of the message's own turn names the row the message is in, and
/// each kind of line Codex can send first starts it.
#[test]
fn whatever_line_of_the_turn_comes_first_starts_it() {
    let first_lines = [
        (
            "item/started",
            json!({ "item": { "type": "userMessage", "id": "u" } }),
        ),
        (
            "item/completed",
            json!({ "item": { "type": "agentMessage", "id": "m", "text": "x" } }),
        ),
        (
            "item/agentMessage/delta",
            json!({ "itemId": "m", "delta": "x" }),
        ),
        (
            "model/rerouted",
            json!({ "fromModel": "a", "toModel": "b", "reason": "r" }),
        ),
        (
            "item/commandExecution/requestApproval",
            json!({ "command": "ls" }),
        ),
    ];
    for (method, params) in first_lines {
        let (shared, rows) = waiting_session();
        let mut line = json!({ "method": method, "params": params });
        line["params"]["threadId"] = json!(THREAD);
        line["params"]["turnId"] = json!("t");
        if method.ends_with("requestApproval") {
            line["id"] = json!(3);
        }
        handle_line(&shared, &line.to_string());

        let origin = shared.state.lock().origin;
        let rows: Vec<_> = rows.try_iter().collect();
        let SwarmEvent::AgentTurnDispatched(start) = &rows[0].event else {
            panic!("{method}: no start first");
        };
        assert_eq!(
            (start.turn_id.as_str(), start.request_id),
            ("t", origin.request_id)
        );
        for row in &rows {
            assert_eq!(row.provenance, origin.provenance(), "{method}");
        }
    }
}

/// Nothing ends a message twice, and no turn that is over starts one.
#[test]
fn a_waiting_message_has_one_turn_and_never_one_that_is_over() {
    let (shared, rows) = waiting_session();
    tell(&shared, "turn/completed", "t");
    tell(&shared, "turn/completed", "another");
    let rows: Vec<_> = rows.try_iter().map(|row| row.event).collect();
    assert_eq!(started(&rows), ["t"]);
    let ends: Vec<_> = settlements(&rows).iter().map(|s| &s.turn_id).collect();
    assert_eq!(ends, ["t"]);

    // A turn of which only its completion was heard starts no later message.
    let (shared, rows) = waiting_session();
    shared.state.lock().turn = TurnSlot::Idle;
    tell(&shared, "turn/completed", "unknown");
    shared.state.lock().turn = TurnSlot::Starting;
    stream(&shared, ANSWER, "unknown", "m", "Late");
    assert_eq!(shared.state.lock().turn, TurnSlot::Starting);
    assert_eq!(rows.try_iter().count(), 0);

    let (shared, rows) = waiting_session();
    shared.state.lock().turn = TurnSlot::Idle;
    // Two turns of Codex's own, the first of which is over.
    tell(&shared, "turn/started", "own-1");
    tell(&shared, "turn/completed", "own-1");
    tell(&shared, "turn/started", "own-2");
    shared.state.lock().turn = TurnSlot::Starting;
    tell(&shared, "turn/started", "own-1");
    tell(&shared, "turn/completed", "own-2");
    assert_eq!(shared.state.lock().turn, TurnSlot::Starting);
    let rows: Vec<_> = rows.try_iter().map(|row| row.event).collect();
    assert_eq!(started(&rows), ["own-1", "own-2"]);
    let named = |row: &SwarmEvent| match row {
        SwarmEvent::AgentTurnDispatched(start) => start.request_id,
        SwarmEvent::AgentTurnSettled(end) => end.request_id,
        row => panic!("{row:?}"),
    };
    assert_eq!((rows.len(), rows.iter().find_map(named)), (4, None));
}

/// A turn of Codex's own that a message joins is the message's from then on: it
/// ends once, and a stop pressed before still counts.
#[test]
fn a_message_takes_over_the_turn_it_joins() {
    let (shared, rows) = waiting_session();
    shared.state.lock().turn = TurnSlot::Idle;
    tell(&shared, "turn/started", "g");
    let message = {
        let mut inner = shared.state.lock();
        inner.unasked.as_mut().expect("runs").cancelling = true;
        inner.turn = TurnSlot::Starting;
        inner.origin.request_id
    };
    let item = json!({ "type": "userMessage", "id": "u", "clientId": message });
    let params = json!({ "threadId": THREAD, "turnId": "g", "item": item });
    line(
        &shared,
        json!({ "method": "item/started", "params": params }),
    );
    {
        let inner = shared.state.lock();
        assert_eq!(inner.turn, TurnSlot::Running("g".to_owned()));
        assert!(inner.cancelling && inner.unasked.is_none());
    }
    let failed = json!({ "id": "g", "status": "failed" });
    line(&shared, turn_line("turn/completed", failed));
    let rows: Vec<_> = rows.try_iter().map(|row| row.event).collect();
    assert_eq!(started(&rows), ["g", "g"]);
    let settles = settlements(&rows);
    let [settle] = settles.as_slice() else {
        panic!("{settles:?}");
    };
    assert_eq!((settle.request_id, settle.cancelled), (message, Some(true)));
}

/// The blocks of one turn are counted through, also across the message.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_that_joins_a_turn_leaves_its_blocks_counted() {
    let h = Harness::new("message_joins_own_turn.script");
    let session = h.spawn().await;
    let turn = session.send_turn(asked("a", 5)).await.expect("turn");
    session.await_turn_completion(turn).await.expect("await");
    wait_for("the first block", || {
        h.events()
            .iter()
            .any(|event| matches!(event, SwarmEvent::AgentBlock(_)))
            .then_some(())
    })
    .await;
    let turn = session.send_turn(asked("b", 5)).await.expect("turn");
    session.await_turn_completion(turn).await.expect("await");
    h.flush().await;
    let blocks: Vec<_> = h
        .events()
        .into_iter()
        .filter_map(|event| match event {
            SwarmEvent::AgentBlock(block) => Some(block.block_index),
            _ => None,
        })
        .collect();
    assert_eq!(blocks, [0, 1]);
    session.shutdown().await.expect("shutdown");
}

/// Each of these would give the waiting message a turn that is not its own, or
/// its place to a message that is not there.
#[test]
fn a_waiting_message_keeps_its_place() {
    let (shared, rows) = waiting_session();
    // A turn of Codex's own, whose completion cannot be read but for its ids.
    let turn =
        json!({ "id": "own", "rootTurnId": "earlier", "status": "completed", "durationMs": "?" });
    line(&shared, turn_line("turn/completed", turn));
    // The start of an earlier message failed only now.
    assert_eq!(shared.release_start(&Arc::default()), None);
    assert_eq!(shared.state.lock().turn, TurnSlot::Starting);
    // Its session is over: `send_turn` refuses it, so no start may be written.
    shared.state.lock().over = true;
    tell(&shared, "turn/started", "t");
    assert_eq!(
        started(&rows.try_iter().map(|row| row.event).collect::<Vec<_>>()),
        [""; 0]
    );
}

/// Has the reader handle `line`.
fn line(shared: &Shared, line: Value) {
    handle_line(shared, &line.to_string());
}

/// `turn/started` or `turn/completed` of a turn on the session's own thread.
fn turn_line(method: &str, turn: Value) -> Value {
    json!({ "method": method, "params": { "threadId": THREAD, "turn": turn } })
}

/// Codex asks about a command in `turn`.
fn ask_line(id: i64, turn: &str) -> Value {
    json!({
        "id": id, "method": "item/commandExecution/requestApproval",
        "params": { "threadId": THREAD, "turnId": turn, "command": "ls" },
    })
}

/// How the rows say that questions and turns ended.
fn ends(rows: &std::sync::mpsc::Receiver<WriterMsg>) -> Vec<Value> {
    rows.try_iter()
        .filter_map(|row| match row.event {
            SwarmEvent::AgentPermissionResolved(p) => Some(json!(p.by)),
            SwarmEvent::AgentTurnSettled(p) => Some(json!([p.turn_id, p.status, p.cancelled])),
            _ => None,
        })
        .collect()
}

/// A turn that Codex runs by itself works like any other, so the log says that
/// it began and how it ended, and names no message.
#[test]
fn a_turn_codex_runs_by_itself_begins_and_ends_in_the_log() {
    let (shared, rows) = waiting_session();
    tell(&shared, "turn/started", "a");
    tell(&shared, "turn/completed", "a");
    let own = |status: &str| {
        json!({
            "id": "g", "rootTurnId": "a", "status": status,
            "error": { "message": "You've hit your usage limit" },
        })
    };
    line(&shared, turn_line("turn/started", own("inProgress")));
    line(
        &shared,
        json!({
            "method": "item/started",
            "params": { "threadId": THREAD, "turnId": "g", "item": {
                "type": "commandExecution", "id": "c", "command": "make", "cwd": "/w",
                "status": "inProgress",
            } },
        }),
    );
    line(&shared, ask_line(3, "g"));
    line(&shared, turn_line("turn/completed", own("failed")));

    let rows: Vec<_> = rows.try_iter().collect();
    assert_eq!(rows[2..].len(), 5, "start, call, question, its end, settle");
    assert!(
        rows[2..]
            .iter()
            .all(|row| row.provenance == Provenance::default())
    );
    let rows: Vec<_> = rows.into_iter().map(|row| row.event).collect();
    assert_eq!(started(&rows), ["a", "g"]);
    let settle = settlements(&rows)[1];
    assert_eq!(
        (settle.turn_id.as_str(), settle.status, settle.request_id),
        ("g", AgentTurnStatus::Error, None)
    );
    assert_eq!(settle.error.as_deref(), Some("You've hit your usage limit"));
    assert_eq!(settle.cancelled, None);
}

/// A person sees such a turn run, can stop it, and a session that ends takes
/// it along.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_turn_codex_runs_by_itself_can_be_stopped() {
    for cancel in [true, false] {
        let h = Harness::new("own_turn_runs_on.script");
        let session = h.spawn().await;
        let turn = session.send_turn(asked("go", 5)).await.expect("turn");
        session.await_turn_completion(turn).await.expect("await");
        let own = wait_for("Codex's own turn", || session.snapshot()?.turn).await;
        assert!(!own.cancelling && own.started_at_ms > 0);
        if cancel {
            session.cancel(own.turn_id.clone()).await.expect("cancel");
            assert_eq!(session.snapshot().expect("alive").turn, None);
        }
        session.shutdown().await.expect("shutdown");
        h.flush().await;
        let events = h.events();
        let ends: Vec<_> = settlements(&events)
            .iter()
            .map(|end| (end.turn_id.clone(), end.cancelled, end.request_id.is_some()))
            .collect();
        assert_eq!(ends[1..], [(own.turn_id, Some(true), false)], "{cancel}");
    }
}

/// On a resumed thread the first turn of a goal is its own root, like a
/// message's. Only the acknowledgement or the echo of the message says which
/// turn is the message's.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_goals_turn_on_a_resumed_thread_is_not_the_waiting_messages() {
    let h = Harness::new("resumed_goal.script");
    let session = h
        .adapter
        .spawn(h.spec(None, None, Some(THREAD)))
        .await
        .expect("resumed");
    let input = asked("b", 5);
    let turn = session.send_turn(input.clone()).await.expect("turn");
    assert_eq!(turn, "019a7c00-0000-7000-8000-000000000013");
    session.await_turn_completion(turn).await.expect("await");
    session.shutdown().await.expect("shutdown");
    h.flush().await;
    let events = h.events();
    assert_eq!(told(&events, &[&input]), [(1, 1)]);
    let ends: Vec<_> = settlements(&events)
        .iter()
        .map(|end| (end.status, end.request_id == input.request_id))
        .collect();
    assert_eq!(
        ends,
        [(AgentTurnStatus::Ok, false), (AgentTurnStatus::Error, true)]
    );
}

/// The echo of a message carries the id it was sent with: that is its turn,
/// also when Codex began the turn by itself. Another id is another message.
#[test]
fn the_echo_of_the_message_says_which_turn_is_its_own() {
    let echo = |turn: &str, id: Value| {
        json!({ "method": "item/started", "params": { "threadId": THREAD, "turnId": turn,
            "item": { "type": "userMessage", "id": "u", "clientId": id } } })
    };
    let (shared, rows) = waiting_session();
    let request = shared.state.lock().origin.request_id;
    let own = json!({ "id": "g", "rootTurnId": "a", "status": "inProgress" });
    line(&shared, turn_line("turn/started", own));
    line(&shared, echo("g", json!(Uuid::new_v4())));
    assert_eq!(shared.state.lock().turn, TurnSlot::Starting);
    line(&shared, echo("g", json!(request)));
    assert_eq!(shared.state.lock().turn, TurnSlot::Running("g".to_owned()));
    tell(&shared, "turn/completed", "g");
    let named: Vec<_> = rows
        .try_iter()
        .map(|row| match row.event {
            SwarmEvent::AgentTurnDispatched(start) => start.request_id,
            SwarmEvent::AgentTurnSettled(end) => end.request_id,
            row => panic!("{row:?}"),
        })
        .collect();
    assert_eq!(named, [None, request, request]);
}

/// A turn is cancelled when it did not end well and a person or Codex stopped
/// it, and its open question ends the same way.
#[test]
fn a_question_and_its_turn_say_the_same_about_a_stop() {
    for (status, cancelling, cancelled) in [
        ("completed", false, false),
        ("completed", true, false),
        ("interrupted", false, true),
        ("failed", false, false),
        ("failed", true, true),
    ] {
        let (shared, rows) = waiting_session();
        line(&shared, ask_line(3, "t"));
        shared.state.lock().cancelling = cancelling;
        line(
            &shared,
            turn_line("turn/completed", json!({ "id": "t", "status": status })),
        );
        let ends = ends(&rows);
        let by = if cancelled {
            "turn_cancelled"
        } else {
            "turn_ended"
        };
        assert_eq!(ends[0], by, "{status}, {cancelling}");
        assert_eq!(ends[1][2] == true, cancelled, "{status}, {cancelling}");
    }
}

/// A teardown takes the turn before its completion is read, or after both of
/// its rows, and never between them.
#[test]
fn a_completion_is_told_whole_or_not_at_all() {
    for turn in [
        json!({ "id": "t", "status": "completed" }),
        json!({ "id": "t", "status": 5 }),
    ] {
        for round in 0..2_000_u32 {
            let (shared, rows) = waiting_session();
            line(&shared, ask_line(3, "t"));
            let reader = std::thread::spawn({
                let (shared, end) = (
                    Arc::clone(&shared),
                    turn_line("turn/completed", turn.clone()),
                );
                move || line(&shared, end)
            });
            for _ in 0..(round % 1000) * 40 {
                std::hint::spin_loop();
            }
            // The critical section in which the teardown ends what is left.
            let claimed = {
                let mut inner = shared.state.lock();
                inner.over = true;
                std::mem::replace(&mut inner.turn, TurnSlot::Idle)
            };
            reader.join().expect("read");
            let told = ends(&rows).len();
            let expected = if claimed == TurnSlot::Idle { 2 } else { 0 };
            assert_eq!(told, expected, "round {round} of {turn}");
        }
    }
}

/// A message that Codex refuses gives its place back to the next one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_after_a_refused_one_has_a_turn() {
    let h = Harness::new("turn_refused_then_taken.script");
    let session = h.spawn().await;
    let (a, b) = (asked("a", 5), asked("b", 9));
    let error = session.send_turn(a.clone()).await.expect_err("refused");
    assert_matches!(&error, AppError::Ai(m) if m.contains("codex rejected turn/start"));
    let turn = session.send_turn(b.clone()).await.expect("turn");
    session.await_turn_completion(turn).await.expect("await");
    session.shutdown().await.expect("shutdown");
    h.flush().await;
    assert_eq!(told(&h.events(), &[&a, &b]), [(0, 0), (1, 1)]);
}

/// A session with question 3 of turn `t` open, and the lines that wait for its
/// stdin thread.
fn asking_session() -> (
    Arc<Shared>,
    std::sync::mpsc::Receiver<WriterMsg>,
    tokio::sync::mpsc::UnboundedReceiver<WriteJob>,
) {
    let (shared, rows) = waiting_session();
    let (writer, lines) = tokio::sync::mpsc::unbounded_channel();
    shared.state.lock().writer = Some(writer);
    line(&shared, ask_line(3, "t"));
    (shared, rows, lines)
}

/// A question that names a turn of this thread that is over would have no
/// ending: it is refused, and the log says nothing of it. The question before
/// it under the same id is closed all the same.
#[test]
fn a_question_of_an_ended_turn_is_refused() {
    let (shared, rows, mut lines) = asking_session();
    tell(&shared, "turn/completed", "t");
    // A sub-agent's question, which its own turn ends.
    let mut subs = ask_line(4, "sub");
    subs["params"]["threadId"] = json!("another");
    line(&shared, subs);
    assert_eq!(ends(&rows).len(), 2, "the question and its turn");
    for id in [3, 4] {
        line(&shared, ask_line(id, "t"));
        let answer = lines.try_recv().expect("a refusal").line;
        let answer: Value = serde_json::from_str(&answer).expect("JSON");
        assert_eq!(answer["id"], id);
        assert_eq!(answer["error"]["code"], INVALID_PARAMS, "{answer}");
    }
    assert_eq!(shared.state.lock().approvals.len(), 0);
    let rows: Vec<_> = rows.try_iter().map(|row| row.event).collect();
    assert_matches!(
        rows.as_slice(),
        [SwarmEvent::AgentPermissionResolved(ended)] if ended.request_id == "4"
    );
}

/// A question whose answer could not be written is open again.
#[tokio::test]
async fn an_answer_that_failed_leaves_the_question_to_a_second_one() {
    let (shared, rows, mut lines) = asking_session();
    let session = CodexSession {
        shared,
        thread_id: THREAD.to_owned(),
    };
    for (written, decision) in [
        (Err("broken pipe".to_owned()), PermissionDecision::Allow),
        (Ok(()), PermissionDecision::Deny),
    ] {
        let fails = written.is_err();
        let (answered, ()) = tokio::join!(
            session.respond_permission("3".to_owned(), decision, None),
            async {
                let job = lines.recv().await.expect("the answer");
                job.done
                    .expect("somebody waits")
                    .send(written)
                    .expect("it does");
            }
        );
        assert_eq!(answered.is_err(), fails, "{answered:?}");
    }
    assert_eq!(ends(&rows), ["user"]);
}

/// Codex asks something else under the id while the first answer is written.
/// That answer ends neither question.
#[tokio::test]
async fn an_answer_to_a_replaced_question_does_not_end_the_one_after_it() {
    let (shared, rows, mut lines) = asking_session();
    let session = CodexSession {
        shared: Arc::clone(&shared),
        thread_id: THREAD.to_owned(),
    };
    let (answered, ()) = tokio::join!(
        session.respond_permission("3".to_owned(), PermissionDecision::Allow, None),
        async {
            let job = lines.recv().await.expect("the answer");
            line(&shared, ask_line(3, "t"));
            job.done
                .expect("somebody waits")
                .send(Ok(()))
                .expect("it does");
        }
    );
    assert!(!answered.expect("no error"));
    assert_eq!(shared.state.lock().approvals.len(), 1);
    assert_eq!(ends(&rows), ["provider"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_second_turn_while_one_is_running_is_busy() {
    let h = Harness::with_timeouts(
        "turn_ack_hang.script",
        Timeouts {
            graceful_exit: Duration::from_millis(200),
            ..test_timeouts()
        },
    );
    let session = Arc::new(h.spawn().await);
    let first = tokio::spawn({
        let session = Arc::clone(&session);
        async move { session.send_turn(TurnInput::from("a")).await }
    });
    // Wait until the fake has read the first turn/start.
    let deadline = Instant::now() + WAIT;
    while !h.wire().iter().any(|m| m["method"] == "turn/start") {
        assert!(
            Instant::now() < deadline,
            "turn/start never reached the fake"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let busy = session.send_turn(TurnInput::from("b")).await;
    assert_matches!(busy, Err(AppError::AgentSessionBusy));
    session.shutdown().await.expect("shutdown");
    let first = first.await.expect("join");
    assert!(
        first.is_err(),
        "the unacknowledged turn fails once the session closes: {first:?}"
    );
}

// ── Approvals and server requests ────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn approvals_round_trip_on_the_wire_with_type_exact_ids() {
    let h = Harness::new("approvals.script");
    let session = h.spawn().await;
    let turn = session
        .send_turn(TurnInput::from("go"))
        .await
        .expect("turn");

    for (count, request_id, tool) in [
        (1, "7", "commandExecution"),
        (2, "\"7\"", "fileChange"),
        (3, "9", "permissions"),
    ] {
        let events = h
            .wait_until(tool, |events| permission_requests(events).len() >= count)
            .await;
        let requests = permission_requests(&events);
        let request = requests[count - 1];
        assert_eq!(
            (request.request_id.as_str(), request.tool.as_str()),
            (request_id, tool)
        );
        assert_eq!(request.turn_id, turn);
        assert!(
            session
                .respond_permission(request.request_id.clone(), PermissionDecision::Allow, None)
                .await
                .expect("answer written")
        );
    }
    session.await_turn_completion(turn).await.expect("await");

    // Withdrawn by serverRequest/resolved, and never issued: both no-ops.
    let answered = session.respond_permission("10".to_string(), PermissionDecision::Allow, None);
    assert!(!answered.await.expect("withdrawn"));
    let answered = session.respond_permission("999".to_string(), PermissionDecision::Deny, None);
    assert!(!answered.await.expect("unknown"));
    session.shutdown().await.expect("shutdown");
    let answered = session.respond_permission("7".to_string(), PermissionDecision::Allow, None);
    assert!(!answered.await.expect("after shutdown"));

    assert_eq!(
        h.answer_to(&json!(7)).unwrap()["result"],
        json!({ "decision": "accept" })
    );
    assert_eq!(
        h.answer_to(&json!("7")).unwrap()["result"],
        json!({ "decision": "accept" }),
        "a patch asking for a grantRoot still gets a one-shot accept"
    );
    assert_eq!(
        h.answer_to(&json!(9)).unwrap()["result"],
        json!({ "permissions": { "network": { "enabled": true } }, "scope": "turn" })
    );
    assert_eq!(
        h.answer_to(&json!(10)),
        None,
        "a withdrawn request is not answered"
    );

    h.flush().await;
    let resolved = h.resolved();
    // Codex withdrew 10 while the answer to 9 was still on its way into the log.
    let (withdrawn, answered): (Vec<_>, Vec<_>) = endings(&resolved)
        .into_iter()
        .partition(|&(id, ..)| id == "10");
    assert_eq!(withdrawn, [("10", "provider", None)]);
    assert_eq!(
        answered,
        [
            ("7", "user", Some("allow")),
            ("\"7\"", "user", Some("allow")),
            ("9", "user", Some("allow")),
        ]
    );
}

fn go() -> TurnInput {
    TurnInput::from("go")
}

/// Idle, with each question, after each answer, after the exit.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_snapshot_lists_each_question_with_its_events_seq() {
    let h = Harness::new("approvals.script");
    let session = h.spawn().await;
    let idle = session.snapshot().expect("a live session");
    assert_eq!(
        (idle.provider, idle.session_key.as_str()),
        (ProviderId::Codex, THREAD)
    );
    assert_eq!(idle.trust_tier, TrustTier::Standard);
    assert_eq!((idle.turn, idle.open_permissions), (None, Vec::new()));

    let turn = session.send_turn(go()).await.expect("turn");
    for (request_id, tool) in [
        ("7", "commandExecution"),
        ("\"7\"", "fileChange"),
        ("9", "permissions"),
    ] {
        let now = wait_for(tool, || {
            session.snapshot().filter(|now| {
                now.open_permissions
                    .iter()
                    .any(|open| open.request_id == request_id && open.seq.is_some())
            })
        })
        .await;
        let [open] = &now.open_permissions[..] else {
            panic!("the answered ones are gone: {:?}", now.open_permissions);
        };
        assert_eq!(
            (open.tool.as_str(), open.turn_id.as_str()),
            (tool, turn.as_str())
        );
        assert_eq!(open.expires_at_ms, None, "Codex waits for good");
        let running = now.turn.expect("a turn runs");
        assert_eq!(
            (running.turn_id.as_str(), running.cancelling),
            (turn.as_str(), false)
        );
        assert!(running.started_at_ms >= idle.started_at_ms);
        session
            .respond_permission(request_id.to_string(), PermissionDecision::Allow, None)
            .await
            .expect("answer written");
    }
    session.await_turn_completion(turn).await.expect("await");
    // Request 10 was withdrawn by the server.
    let after = session.snapshot().expect("still live");
    assert_eq!((after.turn, after.open_permissions), (None, Vec::new()));
    session.shutdown().await.expect("shutdown");
    assert_eq!(session.snapshot(), None);
}

/// An input too long for a list is cut there and flagged; the event at the
/// question's seq holds all of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_input_too_long_for_the_list_is_flagged_and_whole_in_its_event() {
    let h = Harness::new("large_approval.script");
    let mut events = h.engine.subscribe();
    let session = h.spawn().await;
    let turn = session.send_turn(go()).await.expect("turn");
    let open = wait_for("the question's seq", || {
        let mut asks = session.snapshot()?.open_permissions;
        asks.pop().filter(|open| open.seq.is_some())
    })
    .await;

    assert!(open.input_truncated, "a client must know");
    let listed = serde_json::to_vec(&open.input).expect("JSON").len();
    assert!(listed <= 64 * 1024, "{listed} bytes of input");
    assert_eq!(
        (&open.input["itemId"], &open.input["cwd"]),
        (&json!("cmd-1"), &json!("/work"))
    );
    let command = "語".repeat(40_000);
    let start = open.input["command"].as_str().expect("a start of it");
    assert!(!start.is_empty() && start.len() < command.len() && command.starts_with(start));

    let event = loop {
        let event = events.recv().await.expect("the engine is alive");
        if Some(event.seq) == open.seq {
            break event;
        }
    };
    let SwarmEvent::AgentPermissionRequest(asked) = &event.event else {
        panic!("another event at the question's seq: {event:?}");
    };
    assert_eq!(asked.request_id, open.request_id);
    assert_eq!(asked.input["command"], command);
    // Its input names the call already.
    assert_eq!((&asked.tool_use_id, &open.tool_use_id), (&None, &None));
    assert_eq!(asked.input["itemId"], "cmd-1");

    session
        .respond_permission(open.request_id, PermissionDecision::Deny, None)
        .await
        .expect("answered");
    session.await_turn_completion(turn).await.expect("await");
    session.shutdown().await.expect("shutdown");
}

/// A sub-agent's turn that ended asks nothing more, also when its completion
/// cannot be read; the session's own turn runs on with its question.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sub_agents_question_ends_with_the_sub_agents_turn() {
    let h = Harness::new("sub_agents_settle.script");
    let session = h.spawn().await;
    let turn = session.send_turn(asked("go", 5)).await.expect("turn");
    let events = h
        .wait_until("the message after both completions", |events| {
            events
                .iter()
                .any(|event| matches!(event, SwarmEvent::AgentBlock(_)))
        })
        .await;
    assert_eq!(permission_requests(&events).len(), 3);
    assert!(settlements(&events).is_empty(), "no turn of this session");

    let now = session.snapshot().expect("still live");
    let open: Vec<&str> = now
        .open_permissions
        .iter()
        .map(|open| open.request_id.as_str())
        .collect();
    assert_eq!(open, ["11"]);
    assert_eq!(now.turn.expect("the turn runs on").turn_id, turn);

    session
        .respond_permission("11".to_string(), PermissionDecision::Deny, None)
        .await
        .expect("answered");
    session
        .await_turn_completion(turn.clone())
        .await
        .expect("await");
    session.shutdown().await.expect("shutdown");

    h.flush().await;
    for row in h.envelopes() {
        let of_the_turn = row["payload"]["turnId"] == turn;
        assert_eq!(row["causeSeq"] == 5, of_the_turn, "{row}");
    }
    assert_eq!(
        endings(&h.resolved()),
        [
            ("12", "turn_ended", None),
            ("13", "turn_ended", None),
            ("11", "user", Some("deny")),
        ]
    );
}

/// A settled turn takes its own open question along; a sub-agent's, whose
/// turn is another, stays open and can still be answered.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_settle_ends_the_turns_own_questions_and_no_others() {
    let h = Harness::new("approval_left_open.script");
    let session = h.spawn().await;
    let turn = session.send_turn(go()).await.expect("turn");
    session.await_turn_completion(turn).await.expect("await");

    let open: Vec<String> = session
        .snapshot()
        .expect("still live")
        .open_permissions
        .into_iter()
        .map(|open| open.request_id)
        .collect();
    assert_eq!(open, ["12"]);
    session
        .respond_permission("11".to_string(), PermissionDecision::Allow, None)
        .await
        .expect("a no-op");
    session
        .respond_permission("12".to_string(), PermissionDecision::Deny, None)
        .await
        .expect("answered");
    session.shutdown().await.expect("shutdown");
    assert_eq!(h.answer_to(&json!(11)), None);
    assert_eq!(
        h.answer_to(&json!(12)).unwrap()["result"],
        json!({ "decision": "decline" })
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn codex_questions_say_who_or_what_ended_them() {
    let h = Harness::new("approval_left_open.script");
    let session = h.spawn().await;
    let turn = session.send_turn(asked("go", 5)).await.expect("turn");
    session
        .await_turn_completion(turn.clone())
        .await
        .expect("await");
    let answer = |id: &str, decision, note: Option<&str>| {
        session.respond_permission(id.to_owned(), decision, note.map(str::to_owned))
    };
    let late = answer("11", PermissionDecision::Allow, None).await;
    assert!(!late.expect("late"));
    let noted = answer("12", PermissionDecision::Deny, Some("why")).await;
    assert_matches!(noted, Err(AppError::Ai(m)) if m == "Codex Takes No Note With An Answer");
    let denied = answer("12", PermissionDecision::Deny, None).await;
    assert!(denied.expect("answered"));
    session.shutdown().await.expect("shutdown");
    h.flush().await;
    let rows: Vec<_> = h
        .envelopes()
        .into_iter()
        .filter(|event| event["type"] == "agent_permission_resolved")
        .collect();
    assert_eq!(rows.len(), 2);
    assert_eq!(
        (
            &rows[0]["payload"]["requestId"],
            &rows[0]["payload"]["by"],
            &rows[0]["causeSeq"]
        ),
        (&json!("11"), &json!("turn_ended"), &json!(5))
    );
    assert_eq!(
        (&rows[1]["payload"]["by"], &rows[1]["payload"]["decision"]),
        (&json!("user"), &json!("deny"))
    );
    assert!(
        rows[1].get("causeSeq").is_none(),
        "a sub-agent's turn is not the message's own"
    );
}

/// Waits for `count` questions, then returns the id of the latest.
async fn question(h: &Harness, count: usize) -> PermissionId {
    let events = h
        .wait_until("a question", |events| {
            permission_requests(events).len() >= count
        })
        .await;
    permission_requests(&events)[count - 1].request_id.clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_question_open_when_a_person_stops_ends_before_the_settle() {
    for (script, shutdown, by) in [
        ("interrupt_with_question.script", false, "turn_cancelled"),
        ("approvals.script", true, "session_closed"),
    ] {
        let h = Harness::new(script);
        let session = h.spawn().await;
        let turn = session.send_turn(asked("go", 5)).await.expect("turn");
        question(&h, 1).await;
        if shutdown {
            session.shutdown().await.expect("shutdown");
        } else {
            session.cancel(turn).await.expect("cancel");
        }
        // The drop check says that the row stands before the settle.
        h.wait_until("the settle", |events| !settlements(events).is_empty())
            .await;
        assert_eq!(endings(&h.resolved()), [("7", by, None)], "{script}");
        session.shutdown().await.expect("shutdown");
    }
}

/// A request id used again while its question is open: the first is withdrawn,
/// the second is answered.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_question_under_an_open_id_ends_the_one_before_it() {
    let h = Harness::new("approval_asked_again.script");
    let session = h.spawn().await;
    let turn = session.send_turn(asked("go", 5)).await.expect("turn");
    let id = question(&h, 2).await;
    let answered = session.respond_permission(id, PermissionDecision::Allow, None);
    assert!(answered.await.expect("answered"));
    session.await_turn_completion(turn).await.expect("await");
    session.shutdown().await.expect("shutdown");
    h.flush().await;
    assert_eq!(
        endings(&h.resolved()),
        [("7", "provider", None), ("7", "user", Some("allow"))]
    );
}

/// The caller stops waiting for an answer that Codex reads late. The answer
/// goes on, and its row stands as soon as Codex has it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_answer_outlives_the_caller_that_stopped_waiting_for_it() {
    let h = Harness::with_timeouts(
        "answer_read_late.script",
        Timeouts {
            request: Duration::from_millis(100),
            ..test_timeouts()
        },
    );
    let session = h.spawn().await;
    session.send_turn(asked("go", 5)).await.expect("turn");
    let id = question(&h, 1).await;
    let answer = || session.respond_permission(id.clone(), PermissionDecision::Allow, None);
    assert_matches!(
        answer().await,
        Err(AppError::Ipc(m)) if m == "The Answer Is Still On Its Way To Codex"
    );
    assert!(!answer().await.expect("one answer is on its way"));
    assert_eq!(h.resolved(), Vec::<Value>::new());

    let is_ending = |event: &SwarmEvent| matches!(event, SwarmEvent::AgentPermissionResolved(_));
    let events = h
        .wait_until("the question's row", |events| events.iter().any(is_ending))
        .await;
    assert!(settlements(&events).is_empty(), "the turn still runs");
    assert_eq!(endings(&h.resolved()), [("9", "user", Some("allow"))]);
    session.shutdown().await.expect("shutdown");
}

/// An answer that Codex had not read whole when the session ended did not
/// count, and the reply says so too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_answer_the_sessions_end_cut_off_does_not_count() {
    let h = Harness::with_timeouts(
        "answer_never_read.script",
        Timeouts {
            graceful_exit: Duration::from_millis(100),
            ..test_timeouts()
        },
    );
    let session = h.spawn().await;
    session.send_turn(asked("go", 5)).await.expect("turn");
    let id = question(&h, 1).await;
    let reply = session.respond_permission(id, PermissionDecision::Allow, None);
    let end = async {
        wait_for("the answer on its way", || {
            let open = session.snapshot()?.open_permissions;
            open.is_empty().then_some(())
        })
        .await;
        session.shutdown().await.expect("shutdown");
    };
    let (reply, ()) = tokio::join!(reply, end);
    assert!(!reply.expect("no failure of the write is told: the row is"));
    h.flush().await;
    assert_eq!(endings(&h.resolved()), [("9", "session_closed", None)]);
}

/// Codex closes a question after an answer to it too, and may do so before
/// the write is acknowledged here: the answer ended it. One that never left
/// did not.
#[test]
fn what_codex_closes_after_reading_an_answer_was_ended_by_that_answer() {
    for (line, otherwise) in [
        ("serverRequest/resolved", "provider"),
        ("turn/completed", "turn_ended"),
    ] {
        for sent in [true, false] {
            let (shared, rows) = waiting_session();
            let ask = json!({
                "id": 3,
                "method": "item/commandExecution/requestApproval",
                "params": { "threadId": THREAD, "turnId": "t", "command": "ls" },
            });
            handle_line(&shared, &ask.to_string());
            let delivery = shared
                .state
                .lock()
                .approvals
                .get_mut("3")
                .and_then(|approval| approval.open.answer(PermissionDecision::Allow, None))
                .expect("an open question");
            assert!(!sent || delivery.begin());
            if line == "turn/completed" {
                tell(&shared, line, "t");
            } else {
                let params = json!({ "threadId": THREAD, "requestId": 3 });
                let resolved = json!({ "method": line, "params": params });
                handle_line(&shared, &resolved.to_string());
            }
            let row = rows
                .try_iter()
                .find_map(|row| match row.event {
                    SwarmEvent::AgentPermissionResolved(p) => Some(json!(p)),
                    _ => None,
                })
                .expect("the question ended");
            let expected = if sent {
                ("3", "user", Some("allow"))
            } else {
                ("3", otherwise, None)
            };
            assert_eq!(endings(&[row]), [expected], "{line}");
            assert_eq!(delivery.is_written(), sent, "{line}");
        }
    }
}

/// The answer and the end of the session in the same instant, many times: the
/// row says what the reply said.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_is_told_the_same_way_by_the_log_and_the_reply() {
    /// Lets `micros` pass without giving up the thread.
    fn spin(micros: u64) {
        let begun = Instant::now();
        while begun.elapsed() < Duration::from_micros(micros) {
            std::hint::spin_loop();
        }
    }
    for round in 0..40_u64 {
        let h = Harness::new("approvals.script");
        let session: Arc<dyn AgentSession> = h.spawn().await.into();
        session.send_turn(asked("go", 5)).await.expect("turn");
        let id = question(&h, 1).await;
        let ender = tokio::spawn({
            let session = Arc::clone(&session);
            async move {
                spin(round * 2);
                session.shutdown().await
            }
        });
        // The end moves from before the answer, over it, to after it.
        spin(80 - round * 2);
        let applied = session
            .respond_permission(id.clone(), PermissionDecision::Allow, None)
            .await;
        ender.await.expect("joined").expect("shutdown");
        h.flush().await;
        let rows = h.resolved();
        let rows: Vec<_> = rows.iter().filter(|row| row["requestId"] == id).collect();
        assert_eq!(rows.len(), 1, "round {round}");
        // An answer whose write failed is an error to the person, and no row
        // names it.
        assert_eq!(
            rows[0]["by"] == "user",
            matches!(applied, Ok(true)),
            "round {round}: {applied:?}, {}",
            rows[0]
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_snapshot_says_a_turn_is_being_cancelled_and_forgets_it_with_the_turn() {
    let quick = Timeouts {
        graceful_exit: Duration::from_millis(200),
        ..test_timeouts()
    };
    let h = Harness::with_timeouts("turn_silent_after_ack.script", quick);
    let session = h.spawn().await;
    let turn = session.send_turn(go()).await.expect("turn");
    let seen = wait_for("the cancel on the list", || {
        session
            .snapshot()
            .filter(|now| now.turn.as_ref().is_some_and(|turn| turn.cancelling))
    });
    tokio::select! {
        biased;
        _ = session.cancel(turn) => panic!("the cancel returned before the list named it"),
        _ = seen => {}
    }
    session.shutdown().await.expect("shutdown");

    let h = Harness::new("interrupt_twice.script");
    let session = h.spawn().await;
    let turn = session.send_turn(go()).await.expect("turn");
    session.cancel(turn).await.expect("cancel");
    assert_eq!(session.snapshot().expect("still live").turn, None);
    // The next turn runs until it is stopped too, so the list can be read under it.
    let next = session.send_turn(go()).await.expect("the next turn");
    let running = session
        .snapshot()
        .expect("still live")
        .turn
        .expect("it runs");
    assert_eq!(
        (running.turn_id.as_str(), running.cancelling),
        (next.as_str(), false),
        "the first turn's cancel does not mark the second"
    );
    session.cancel(next).await.expect("cancel");
    assert_eq!(session.snapshot().expect("still live").turn, None);
    session.shutdown().await.expect("shutdown");
}

/// A reroute answers one turn; the list names the thread's own model.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_rerouted_turn_does_not_change_the_sessions_model() {
    let h = Harness::new("model_rerouted.script");
    let session = h.spawn().await;
    let before = session.snapshot().expect("live").model;
    let turn = session.send_turn(go()).await.expect("turn");
    session.await_turn_completion(turn).await.expect("await");
    assert_eq!(session.snapshot().expect("live").model, before);
    session.shutdown().await.expect("shutdown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_unsupported_server_request_gets_method_not_found() {
    let h = Harness::new("unknown_server_requests.script");
    let session = h.spawn().await;
    let turn = session
        .send_turn(TurnInput::from("go"))
        .await
        .expect("turn");
    // The fake blocks on each answer: the turn completes only if all
    // three were answered.
    tokio::time::timeout(WAIT, session.await_turn_completion(turn))
        .await
        .expect("every server request was answered")
        .expect("await");
    for id in [json!(42), json!("elicit-1"), json!(43)] {
        let answer = h
            .answer_to(&id)
            .unwrap_or_else(|| panic!("no answer to {id}"));
        assert_eq!(answer["error"]["code"], METHOD_NOT_FOUND, "{answer}");
        assert!(answer.get("result").is_none());
    }
    h.flush().await;
    assert!(permission_requests(&h.events()).is_empty());
    session.shutdown().await.expect("shutdown");
}

// ── Teardown ─────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_death_mid_turn_synthesizes_the_settlement_then_exits() {
    let h = Harness::new("death_mid_turn.script");
    let session = h.spawn().await;
    let turn = session
        .send_turn(TurnInput::from("go"))
        .await
        .expect("turn");
    tokio::time::timeout(WAIT, session.await_turn_completion(turn.clone()))
        .await
        .expect("the death settles the turn")
        .expect("await");
    let events = h
        .wait_until("agent_session_exited", |events| events.iter().any(is_exit))
        .await;
    let settled = settlements(&events);
    assert_eq!(settled.len(), 1);
    assert_eq!(settled[0].turn_id, turn);
    assert_eq!(settled[0].status, AgentTurnStatus::Error);
    assert_eq!(
        settled[0].error.as_deref(),
        Some(format!("{PROCESS_EXITED_WITHOUT_RECEIPT} (No Stderr Output)").as_str())
    );
    let settled_at = position(&events, |e| matches!(e, SwarmEvent::AgentTurnSettled(_)));
    let exited_at = position(&events, is_exit);
    assert!(settled_at < exited_at);
    let SwarmEvent::AgentSessionExited(exited) = &events[exited_at] else {
        unreachable!()
    };
    assert_eq!(exited.exit_code, Some(1));

    let after = session.send_turn(TurnInput::from("again")).await;
    assert_matches!(after, Err(AppError::Ipc(_)));
    let exit = session.shutdown().await.expect("shutdown is idempotent");
    assert_eq!(exit.exit_code, Some(1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unacknowledged_turn_shuts_the_session_down_and_kills_the_child() {
    let h = Harness::with_timeouts(
        "turn_ack_hang.script",
        Timeouts {
            turn_ack: Duration::from_millis(1500),
            graceful_exit: Duration::from_millis(200),
            ..test_timeouts()
        },
    );
    let session = h.spawn().await;
    let error = session
        .send_turn(TurnInput::from("go"))
        .await
        .expect_err("no acknowledgement");
    assert_matches!(&error, AppError::Ai(m) if m.contains("did not acknowledge"));
    h.flush().await;
    let events = h.events();
    assert!(
        settlements(&events).is_empty(),
        "a turn without an id has nothing to settle"
    );
    #[cfg_attr(
        not(unix),
        expect(unused_variables, reason = "read only by the Unix signal check")
    )]
    let SwarmEvent::AgentSessionExited(exited) = events.last().expect("exit") else {
        panic!("expected agent_session_exited last: {events:#?}");
    };
    #[cfg(unix)]
    assert_eq!(
        (exited.exit_code, exited.signal.as_deref()),
        (None, Some("SIGKILL")),
        "the hung child ignores stdin EOF and is killed"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_dropped_shutdown_future_still_finishes_teardown() {
    let h = Harness::with_timeouts(
        "turn_silent_after_ack.script",
        Timeouts {
            graceful_exit: Duration::from_millis(500),
            ..test_timeouts()
        },
    );
    let session = h.spawn().await;
    session
        .send_turn(TurnInput::from("go"))
        .await
        .expect("turn");
    assert!(
        tokio::time::timeout(Duration::from_millis(50), session.shutdown())
            .await
            .is_err(),
        "the child ignores stdin EOF, so shutdown outlasts 50 ms"
    );
    let events = h
        .wait_until("agent_session_exited", |events| events.iter().any(is_exit))
        .await;
    let settled = settlements(&events);
    assert_eq!(settled.len(), 1);
    assert_eq!(settled[0].status, AgentTurnStatus::Error);
    assert!(
        settled[0]
            .error
            .as_deref()
            .is_some_and(|e| e.starts_with(PROCESS_EXITED_WITHOUT_RECEIPT))
    );
    assert_eq!(position(&events, is_exit), events.len() - 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_oversized_line_tears_the_session_down() {
    let h = Harness::with_timeouts(
        "oversized_line.script",
        Timeouts {
            graceful_exit: Duration::from_millis(200),
            ..test_timeouts()
        },
    );
    let session = h.spawn().await;
    h.wait_until("agent_session_exited", |events| events.iter().any(is_exit))
        .await;
    let after = session.send_turn(TurnInput::from("go")).await;
    assert!(after.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_framer_error_before_the_ack_names_its_cause() {
    let h = Harness::with_timeouts(
        "oversized_before_turn_ack.script",
        Timeouts {
            graceful_exit: Duration::from_millis(200),
            ..test_timeouts()
        },
    );
    let session = h.spawn().await;
    let error = session
        .send_turn(TurnInput::from("go"))
        .await
        .expect_err("the framer error closes the session before the ack");
    assert_matches!(
        &error,
        AppError::Ipc(m)
            if m.starts_with("codex session closed before acknowledging the turn (NDJSON Line Exceeded ")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_framer_error_mid_turn_settles_with_its_cause() {
    let h = Harness::with_timeouts(
        "oversized_mid_turn.script",
        Timeouts {
            graceful_exit: Duration::from_millis(200),
            ..test_timeouts()
        },
    );
    let session = h.spawn().await;
    let turn = session
        .send_turn(TurnInput::from("go"))
        .await
        .expect("turn");
    tokio::time::timeout(WAIT, session.await_turn_completion(turn.clone()))
        .await
        .expect("the framer error settles the turn")
        .expect("await");
    let events = h
        .wait_until("agent_session_exited", |events| events.iter().any(is_exit))
        .await;
    let settled = settlements(&events);
    assert_eq!(settled.len(), 1, "{settled:#?}");
    assert_eq!(settled[0].turn_id, turn);
    assert!(
        settled[0].error.as_deref().is_some_and(|e| e.starts_with(
            format!("{PROCESS_EXITED_WITHOUT_RECEIPT} (NDJSON Line Exceeded ").as_str()
        )),
        "{settled:#?}"
    );
}

/// A server that overruns the line cap by one byte and exits settles the
/// in-flight turn with the framer error as its cause. Whether the reader
/// sees the error before or together with the end of stdout is up to the
/// scheduler, so this test passes even without the reader's end-of-stream
/// check; the deterministic unit test
/// `a_framer_error_raised_just_before_stdout_ends_is_still_the_cause` is
/// the regression guard for that.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_framer_error_followed_by_the_server_exiting_settles_with_its_cause() {
    let h = Harness::with_timeouts(
        "oversized_then_exit.script",
        Timeouts {
            graceful_exit: Duration::from_millis(200),
            ..test_timeouts()
        },
    );
    let session = h.spawn().await;
    let turn = session
        .send_turn(TurnInput::from("go"))
        .await
        .expect("turn");
    tokio::time::timeout(WAIT, session.await_turn_completion(turn.clone()))
        .await
        .expect("the exit settles the turn")
        .expect("await");
    let events = h
        .wait_until("agent_session_exited", |events| events.iter().any(is_exit))
        .await;
    let settled = settlements(&events);
    assert_eq!(settled.len(), 1, "{settled:#?}");
    assert_eq!(settled[0].turn_id, turn);
    assert!(
        settled[0].error.as_deref().is_some_and(|e| e.starts_with(
            format!("{PROCESS_EXITED_WITHOUT_RECEIPT} (NDJSON Line Exceeded ").as_str()
        )),
        "{settled:#?}"
    );
}

/// The state of an idle session whose thread is [`THREAD`], without a child.
fn shared_for_test(sink: EventSink) -> Arc<Shared> {
    Arc::new(Shared {
        worker_id: Uuid::new_v4(),
        sink,
        timeouts: test_timeouts(),
        thread_id: OnceLock::from(THREAD.to_owned()),
        facts: OnceLock::new(),
        state: parking_lot::Mutex::new(Inner::new(None, None)),
        settled: watch::Sender::new(Settled::default()),
        exit: tokio::sync::OnceCell::new(),
        stderr_tail: Arc::default(),
        teardown_cause: OnceLock::new(),
        output_ended: CancellationToken::new(),
        log_closes: CancellationToken::new(),
    })
}

/// The framer thread sends its error and then, at end of stream, drops
/// `lines`: a reader that finds both pending at its first poll still
/// records the error as the teardown cause.
#[tokio::test]
async fn a_framer_error_raised_just_before_stdout_ends_is_still_the_cause() {
    let (tx, _events) = std::sync::mpsc::channel();
    let shared = shared_for_test(EventSink::new(tx));
    let (line_tx, lines) = tokio::sync::mpsc::channel(1);
    let (error_tx, framer_errors) = tokio::sync::mpsc::unbounded_channel();
    error_tx
        .send(AppError::LineTooLong { bytes: 11, max: 10 })
        .expect("the receiver is alive");
    drop((line_tx, error_tx));

    run_reader(Arc::clone(&shared), lines, framer_errors).await;

    let cause = shared.teardown_cause.get().map(String::as_str);
    assert!(
        cause.is_some_and(|cause| cause.starts_with("NDJSON Line Exceeded ")),
        "{cause:?}"
    );
}

/// Codex works on for as long as it runs, and what it says until its death is
/// true: the log has it, and Codex's own completion settles the turn.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_codex_says_while_it_is_stopped_is_in_the_log() {
    let h = Harness::with_timeouts(
        "talks_after_eof.script",
        Timeouts {
            graceful_exit: Duration::from_millis(500),
            ..test_timeouts()
        },
    );
    let session = h.spawn().await;
    let turn = session.send_turn(go()).await.expect("turn");
    // The fake answers the closing of its stdin with more traffic while it
    // waits to be killed.
    session.shutdown().await.expect("shutdown");
    h.flush().await;

    let events = h.events();
    let after_eof = |event: &&SwarmEvent| {
        let text = serde_json::to_string(event).expect("serialize");
        text.contains("after-eof")
    };
    let kinds: Vec<_> = h
        .envelopes()
        .iter()
        .filter(|row| row["payload"].to_string().contains("after-eof"))
        .map(|row| row["type"].as_str().expect("a type").to_owned())
        .collect();
    assert_eq!(
        kinds,
        ["agent_turn_delta", "agent_tool_call", "agent_block"],
        "{:#?}",
        events.iter().filter(after_eof).collect::<Vec<_>>()
    );
    // Its message streamed before the stop and completed during it.
    assert_eq!(
        told_words(&h.envelopes())[1..],
        [
            json!([turn, 0, "text", { "text": "after-eof" }, null]),
            json!(["settled", turn]),
        ]
    );
    // Nobody can answer a question of a session that closes.
    assert_eq!(h.answer_to(&json!(99)), None);
    let settled = settlements(&events);
    assert_eq!(settled.len(), 1, "{settled:#?}");
    assert_eq!(
        (settled[0].turn_id.as_str(), settled[0].status),
        (turn.as_str(), AgentTurnStatus::Ok)
    );
    assert_eq!(position(&events, is_exit), events.len() - 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stop_waits_for_what_is_in_the_pipe() {
    let h = Harness::new("stopped_while_it_writes.script");
    let session = h.spawn().await;
    session.send_turn(go()).await.expect("turn");
    session.shutdown().await.expect("shutdown");
    h.flush().await;
    let events = h.events();
    let done = events
        .iter()
        .filter(|event| matches!(event, SwarmEvent::AgentToolResult(_)))
        .count();
    let settled = settlements(&events);
    assert_eq!(
        (done, settled.len(), settled[0].status),
        (3000, 1, AgentTurnStatus::Ok)
    );
    assert_eq!(position(&events, is_exit), events.len() - 1);
}

/// Codex read the message and began to work, and the stop came first. The
/// message has a start, the work and one ending that says a person ended it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_acknowledged_during_the_stop_has_its_turn() {
    let h = Harness::new("stopped_before_its_ack.script");
    let session: Arc<dyn AgentSession> = h.spawn().await.into();
    let sent = tokio::spawn({
        let session = Arc::clone(&session);
        async move { session.send_turn(go()).await }
    });
    wait_for("the message at the server", || {
        h.wire()
            .iter()
            .any(|line| line["method"] == "turn/start")
            .then_some(())
    })
    .await;
    session.shutdown().await.expect("shutdown");
    let turn = sent.await.expect("join").expect("it became a turn");
    h.flush().await;
    let events = h.events();
    assert_eq!(started(&events).len(), 1);
    assert!(
        events
            .iter()
            .any(|event| matches!(event, SwarmEvent::AgentToolResult(_)))
    );
    let settled = settlements(&events);
    assert_eq!(settled.len(), 1, "{settled:#?}");
    assert_eq!(
        (settled[0].turn_id.as_str(), settled[0].cancelled),
        (turn.as_str(), Some(true))
    );
    assert_eq!(position(&events, is_exit), events.len() - 1);
}

/// A session that a teardown finds with the message's turn `t` running, and
/// every event it writes until it is dropped. Its child is gone and its reader
/// says nothing of the last line, so a teardown waits `OUTPUT_DRAIN_LIMIT` and
/// the test speaks for Codex meanwhile.
fn closing_session() -> (Arc<CodexSession>, std::thread::JoinHandle<Vec<SwarmEvent>>) {
    let (shared, rows) = waiting_session();
    shared.state.lock().announced = true;
    // A thread of its own: the exit waits for the log to acknowledge it.
    let told = std::thread::spawn(move || rows.into_iter().map(|row| row.event).collect());
    tell(&shared, "turn/started", "t");
    let session = CodexSession {
        shared,
        thread_id: THREAD.to_owned(),
    };
    (Arc::new(session), told)
}

/// Resolves once a teardown of `session` has begun.
async fn closing(session: &CodexSession) {
    wait_for("the teardown", || {
        session.shared.state.lock().closing.then_some(())
    })
    .await;
}

/// (turn, status, cancelled) of each settle in `events`.
fn settled_as(events: &[SwarmEvent]) -> Vec<(&str, AgentTurnStatus, Option<bool>)> {
    settlements(events)
        .into_iter()
        .map(|end| (end.turn_id.as_str(), end.status, end.cancelled))
        .collect()
}

/// Codex ends its turn while a person stops the session, and goes on with one
/// of its own, as it does for a thread goal. The stop ends that one too.
#[tokio::test(start_paused = true)]
async fn a_turn_that_starts_while_a_person_stops_the_session_is_stopped() {
    let (session, told) = closing_session();
    let stop = tokio::spawn({
        let session = Arc::clone(&session);
        async move { session.shutdown().await }
    });
    closing(&session).await;
    tell(&session.shared, "turn/completed", "t");
    tell(&session.shared, "turn/started", "g");
    stop.await.expect("join").expect("shutdown");
    drop(session);
    let events = told.join().expect("the log");
    assert_eq!(
        settled_as(&events),
        [
            ("t", AgentTurnStatus::Ok, None),
            ("g", AgentTurnStatus::Error, Some(true))
        ]
    );
}

/// Whatever ends a turn while a person stops the session, it did not end well
/// because of that: Codex calls it failed, begins another one instead, or dies.
#[tokio::test(start_paused = true)]
async fn every_turn_that_ends_badly_while_a_person_stops_the_session_is_stopped() {
    let (session, told) = closing_session();
    let stop = tokio::spawn({
        let session = Arc::clone(&session);
        async move { session.shutdown().await }
    });
    closing(&session).await;
    let failed = json!({ "id": "t", "status": "failed" });
    line(&session.shared, turn_line("turn/completed", failed));
    tell(&session.shared, "turn/started", "g");
    tell(&session.shared, "turn/started", "h");
    stop.await.expect("join").expect("shutdown");
    drop(session);
    let events = told.join().expect("the log");
    let stopped = |turn| (turn, AgentTurnStatus::Error, Some(true));
    assert_eq!(settled_as(&events), ["t", "g", "h"].map(stopped));
}

/// A teardown that nobody asked for closes stdin, and Codex may call the turn
/// interrupted for it. No person stopped it.
#[tokio::test(start_paused = true)]
async fn a_turn_codex_interrupts_when_its_session_fails_is_not_stopped() {
    let (session, told) = closing_session();
    let end = tokio::spawn({
        let shared = Arc::clone(&session.shared);
        async move { teardown(&shared).await }
    });
    closing(&session).await;
    let interrupted = json!({ "id": "t", "status": "interrupted" });
    line(&session.shared, turn_line("turn/completed", interrupted));
    end.await.expect("join");
    drop(session);
    let events = told.join().expect("the log");
    assert_eq!(settled_as(&events), [("t", AgentTurnStatus::Error, None)]);
}

/// A Cancel that comes while a failed session ends stops nothing, and returns
/// once the turn has its ending.
#[tokio::test(start_paused = true)]
async fn a_cancel_during_a_teardown_waits_for_the_turns_end_and_claims_nothing() {
    let (session, told) = closing_session();
    let end = tokio::spawn({
        let shared = Arc::clone(&session.shared);
        async move { teardown(&shared).await }
    });
    closing(&session).await;
    session.cancel("t".to_owned()).await.expect("cancel");
    assert_eq!(session.shared.state.lock().turn, TurnSlot::Idle);
    end.await.expect("join");
    drop(session);
    let events = told.join().expect("the log");
    assert_eq!(settled_as(&events), [("t", AgentTurnStatus::Error, None)]);
}

/// Something holds a dead Codex's stdout open, so its lines come after the
/// session's exit. The log takes none of them, nor the end of a command that ran
/// until then.
#[tokio::test(start_paused = true)]
async fn nothing_is_logged_after_the_exit() {
    let (session, told) = closing_session();
    let item = |method: &str, turn: &str, id: &str| {
        let item = json!({
            "type": "commandExecution", "id": id, "command": "make", "cwd": "/w",
            "status": "completed",
        });
        let params = json!({ "threadId": THREAD, "turnId": turn, "item": item });
        line(
            &session.shared,
            json!({ "method": method, "params": params }),
        );
    };
    item("item/started", "t", "before");
    session.shutdown().await.expect("shutdown");
    item("item/completed", "t", "before");
    // Of the turn that ended, and of one that nobody had heard of.
    for turn in ["t", "g"] {
        item("item/started", turn, "after");
        item("item/completed", turn, "after");
    }
    stream(&session.shared, ANSWER, "g", "m", "Late");
    tell(&session.shared, "turn/started", "g");
    tell(&session.shared, "turn/completed", "g");
    drop(session);
    let events = told.join().expect("the log");
    assert_eq!(position(&events, is_exit), events.len() - 1, "{events:#?}");
}

/// The app closes its log while a session is still being stopped. What is open
/// ends there and then, once, and as cancelled unless the session had failed;
/// what Codex still says is not logged.
#[tokio::test(start_paused = true)]
async fn what_is_open_when_the_log_closes_ends_at_once() {
    for failed in [false, true] {
        let (session, told) = closing_session();
        line(&session.shared, ask_line(3, "t"));
        let end = tokio::spawn({
            let session = Arc::clone(&session);
            async move {
                if failed {
                    teardown(&session.shared).await;
                } else {
                    session.shutdown().await.expect("shutdown");
                }
            }
        });
        closing(&session).await;
        session.end_in_log();
        session.end_in_log();
        tokio::time::timeout(
            Duration::from_millis(1),
            session.await_turn_completion("t".to_owned()),
        )
        .await
        .expect("the turn is over at once")
        .expect("await");
        tell(&session.shared, "turn/completed", "t");
        end.await.expect("join");
        // A later message is refused, and stopped by that person only if the
        // session had not failed first.
        let refused = session.send_turn(go()).await.expect_err("closed");
        let stopped = matches!(refused, AppError::AgentSessionStopped(_));
        assert_eq!(stopped, !failed, "{refused:?}");
        drop(session);

        let events = told.join().expect("the log");
        let ends: Vec<_> = events[2..]
            .iter()
            .map(|event| match event {
                SwarmEvent::AgentPermissionResolved(end) => json!(end.by),
                SwarmEvent::AgentTurnSettled(end) => json!([end.error, end.cancelled]),
                SwarmEvent::AgentSessionExited(_) => json!("exit"),
                other => panic!("{other:?}"),
            })
            .collect();
        let cancelled = (!failed).then_some(true);
        assert_eq!(
            ends,
            [
                json!("session_closed"),
                json!(["The App Closed Before This Turn Ended", cancelled]),
                json!("exit"),
            ]
        );
    }
}

/// The log closes while a message is being written to a Codex that reads
/// nothing. No turn began, so the message goes back to its caller, who ends it.
#[tokio::test(start_paused = true)]
async fn a_message_on_its_way_when_the_log_closes_is_given_back() {
    let (tx, rows) = std::sync::mpsc::channel();
    let shared = shared_for_test(EventSink::new(tx));
    let (writer, mut lines) = tokio::sync::mpsc::unbounded_channel();
    {
        let mut inner = shared.state.lock();
        inner.announced = true;
        inner.writer = Some(writer);
    }
    let session = Arc::new(CodexSession {
        shared,
        thread_id: THREAD.to_owned(),
    });
    let sent = tokio::spawn({
        let session = Arc::clone(&session);
        async move { session.send_turn(go()).await }
    });
    // Held, so its write never ends.
    let _message = lines.recv().await.expect("the message");
    session.end_in_log();
    let error = tokio::time::timeout(Duration::from_secs(1), sent)
        .await
        .expect("given back")
        .expect("join")
        .expect_err("no turn");
    // The app's close is a person's, and it came first.
    assert_matches!(
        &error,
        AppError::AgentSessionStopped(why)
            if matches!(&**why, AppError::Ipc(m) if m.contains("closed before acknowledging"))
    );
    assert_eq!(rows.try_iter().count(), 0);
}

/// A session with a message on its way: the send, and what stands for Codex's
/// stdin.
async fn a_message_on_its_way() -> (
    Arc<CodexSession>,
    tokio::task::JoinHandle<Result<TurnId, AppError>>,
    WriteJob,
) {
    let (tx, _) = std::sync::mpsc::channel();
    let shared = shared_for_test(EventSink::new(tx));
    let (writer, mut lines) = tokio::sync::mpsc::unbounded_channel();
    {
        let mut inner = shared.state.lock();
        inner.announced = true;
        inner.writer = Some(writer);
    }
    let session = Arc::new(CodexSession {
        shared,
        thread_id: THREAD.to_owned(),
    });
    let sent = tokio::spawn({
        let session = Arc::clone(&session);
        async move { session.send_turn(go()).await }
    });
    let message = lines.recv().await.expect("the message");
    (session, sent, message)
}

/// Codex refuses a message, and a person stops the session: before that, or
/// before the sender's task has seen the refusal. Only a stop that came first is
/// why the message was not taken, and a session that closes because it failed was
/// stopped by nobody.
#[tokio::test(start_paused = true)]
async fn a_message_codex_refused_before_the_stop_was_not_stopped() {
    for closed_by in [None, Some("its own failure"), Some("a person")] {
        let (session, sent, message) = a_message_on_its_way().await;
        let done = message.done.expect("somebody waits for the write");
        done.send(Ok(())).expect("written");
        tokio::task::yield_now().await;
        let stop = || session.shared.state.lock().close_for_a_person();
        match closed_by {
            None => {}
            Some("a person") => stop(),
            Some(_) => session.shared.state.lock().closing = true,
        }
        let error = json!({ "code": -1, "message": "no such model" });
        line(&session.shared, json!({ "id": 1, "error": error }));
        stop();
        let refused = sent.await.expect("join").expect_err("refused");
        assert!(refused.to_string().contains("no such model"), "{refused}");
        let stopped = matches!(refused, AppError::AgentSessionStopped(_));
        assert_eq!(stopped, closed_by == Some("a person"), "{refused:?}");
    }
}

/// Codex reads nothing, so the write of a message hangs until a person stops the
/// session and Codex is killed: that stop is why it failed.
#[tokio::test(start_paused = true)]
async fn a_write_that_a_stop_cut_off_was_stopped() {
    let (session, sent, message) = a_message_on_its_way().await;
    session.shared.state.lock().close_for_a_person();
    let done = message.done.expect("somebody waits for the write");
    done.send(Err("broken pipe".to_owned())).expect("cut off");
    let refused = sent.await.expect("join").expect_err("refused");
    assert_matches!(&refused, AppError::AgentSessionStopped(_));
    assert!(refused.to_string().contains("broken pipe"), "{refused}");
}

/// Codex's stdin has gone, so the message was refused before anybody came. A
/// person who stops the session while its last words are awaited did not stop
/// that message.
#[tokio::test(start_paused = true)]
async fn a_message_without_a_way_to_codex_is_not_stopped_by_who_comes_later() {
    let (session, sent, message) = a_message_on_its_way().await;
    drop(message);
    tokio::task::yield_now().await;
    assert!(!sent.is_finished(), "it waits for what Codex left to say");
    session.shared.state.lock().close_for_a_person();
    let refused = sent.await.expect("join").expect_err("refused");
    assert_matches!(&refused, AppError::Ipc(m) if m.contains("closed before acknowledging"));
}

/// Nobody can say what Codex does with a message that it never acknowledged, or
/// whose acknowledgement cannot be read, so the session is torn down for it. The
/// app closes its log while that kill still runs: the message goes back to its
/// caller at once, who ends it while the log is open.
#[tokio::test(start_paused = true)]
async fn a_message_whose_teardown_outlasts_the_log_is_given_back() {
    for (acknowledged, why) in [
        (false, "did not acknowledge"),
        (true, "acknowledged turn/start without a turn"),
    ] {
        let (tx, rows) = std::sync::mpsc::channel();
        let shared = shared_for_test(EventSink::new(tx));
        let (writer, mut lines) = tokio::sync::mpsc::unbounded_channel();
        {
            let mut inner = shared.state.lock();
            inner.announced = true;
            inner.writer = Some(writer);
        }
        let session = Arc::new(CodexSession {
            shared,
            thread_id: THREAD.to_owned(),
        });
        let sent = tokio::spawn({
            let session = Arc::clone(&session);
            async move { session.send_turn(go()).await }
        });
        let message: WriteJob = lines.recv().await.expect("the message");
        let done = message.done.expect("somebody waits for the write");
        done.send(Ok(())).expect("written");
        if acknowledged {
            line(&session.shared, json!({ "id": 1, "result": {} }));
        } else {
            tokio::time::sleep(session.shared.timeouts.turn_ack).await;
        }
        closing(&session).await;
        assert!(!sent.is_finished(), "{why}: the teardown still runs");
        session.end_in_log();
        let error = tokio::time::timeout(Duration::from_millis(1), sent)
            .await
            .expect("given back at once")
            .expect("join")
            .expect_err("no turn");
        assert_matches!(&error, AppError::Ai(m) if m.contains(why));
        assert_eq!(rows.try_iter().count(), 0);
    }
}

/// (turn, index, kind, content, partial) of each block, the turn of each settle
/// and each start, in the order of `rows` as they are on the wire.
fn told_words(rows: &[Value]) -> Vec<Value> {
    rows.iter()
        .filter_map(|row| {
            let p = &row["payload"];
            match row["type"].as_str()? {
                "agent_block" => Some(json!([
                    p["turnId"],
                    p["blockIndex"],
                    p["kind"],
                    p["content"],
                    p["partial"]
                ])),
                "agent_turn_settled" => Some(json!(["settled", p["turnId"]])),
                "agent_turn_dispatched" => Some(json!(["started", p["turnId"]])),
                _ => None,
            }
        })
        .collect()
}

/// The rows a session without an engine has written so far, as on the wire.
fn wire_rows(rows: &std::sync::mpsc::Receiver<WriterMsg>) -> Vec<Value> {
    rows.try_iter()
        .map(|row| serde_json::to_value(row.event).expect("an event is JSON"))
        .collect()
}

/// Codex streams `delta` of `item` in `turn`, with the notification `method`.
fn stream(shared: &Shared, method: &str, turn: &str, item: &str, delta: &str) {
    let params = json!({ "threadId": THREAD, "turnId": turn, "itemId": item, "delta": delta });
    line(shared, json!({ "method": method, "params": params }));
}

const ANSWER: &str = method::AGENT_MESSAGE_DELTA;

/// Codex sends `item/started` or `item/completed` about `item` of `turn`.
fn item_line(shared: &Shared, method: &str, turn: &str, item: &Value) {
    let params = json!({ "threadId": THREAD, "turnId": turn, "item": item });
    line(shared, json!({ "method": method, "params": params }));
}

/// Codex starts a message in `turn` under the id `item`.
fn start_message(shared: &Shared, turn: &str, item: &str) {
    let item = json!({ "type": "agentMessage", "id": item, "text": "" });
    item_line(shared, "item/started", turn, &item);
}

/// Codex reports the message `item` of `turn` complete.
fn complete(shared: &Shared, turn: &str, item: &str, text: &str) {
    let item = json!({ "type": "agentMessage", "id": item, "text": text });
    item_line(shared, "item/completed", turn, &item);
}

/// What Codex said before a person stopped it stays: each item that only
/// streamed is one block, before the settle, in order, and its reasoning is no
/// answer. The item that completed is there once, and the next turn is whole.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn words_a_stop_cut_off_are_kept_before_the_settle() {
    let h = Harness::new("stopped_mid_words.script");
    let session = h.spawn().await;
    let turn = session.send_turn(asked("count", 5)).await.expect("turn");
    h.wait_until("the words", |events| {
        events.iter().any(
            |event| matches!(event, SwarmEvent::AgentTurnDelta(delta) if delta.text == "forty-tw"),
        )
    })
    .await;
    session.cancel(turn.clone()).await.expect("cancel");
    let next = session.send_turn(asked("hello", 6)).await.expect("turn");
    session
        .await_turn_completion(next.clone())
        .await
        .expect("await");
    session.shutdown().await.expect("shutdown");
    h.flush().await;

    assert_eq!(
        told_words(&h.envelopes()),
        [
            json!(["started", turn]),
            json!([turn, 0, "text", { "text": "I will count." }, null]),
            json!([turn, 1, "thinking", { "thinking": "Words first.\n\nThen lin" }, true]),
            json!([turn, 2, "text", { "text": "There are forty-tw" }, true]),
            json!(["settled", turn]),
            json!(["started", next]),
            json!([next, 0, "text", { "text": "Hello." }, null]),
            json!(["settled", next]),
        ]
    );
    let caused: Vec<_> = h
        .envelopes()
        .iter()
        .filter(|row| row["payload"]["partial"] == true)
        .map(|row| row["causeSeq"].clone())
        .collect();
    assert_eq!(caused, [5, 5]);
    assert_every_stream_is_closed(&h.events());
}

/// A server that dies, one that is killed and one that is shut down in the
/// middle of a message leave the words it had said.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn words_the_end_of_the_server_cut_off_are_kept_before_the_settle() {
    for (script, words, dies) in [
        ("death_mid_turn.script", "partial", true),
        ("stopped_mid_words.script", "There are forty-tw", false),
    ] {
        let h = Harness::new(script);
        let session = h.spawn().await;
        let turn = session.send_turn(asked("go", 5)).await.expect("turn");
        h.wait_until("the words", |events| {
            let said: String = events
                .iter()
                .filter_map(|event| match event {
                    SwarmEvent::AgentTurnDelta(delta) if delta.kind == "text" => {
                        Some(delta.text.as_str())
                    }
                    _ => None,
                })
                .collect();
            said.ends_with(words)
        })
        .await;
        if dies {
            session
                .await_turn_completion(turn.clone())
                .await
                .expect("await");
        }
        session.shutdown().await.expect("shutdown");
        h.flush().await;
        let told = told_words(&h.envelopes());
        let [.., last, end] = told.as_slice() else {
            panic!("{told:?}");
        };
        assert_eq!(
            (&last[3], &last[4]),
            (&json!({ "text": words }), &json!(true)),
            "{script}"
        );
        assert_eq!(*end, json!(["settled", turn]));
        assert_every_stream_is_closed(&h.events());
    }
}

/// A turn can end, well or not, and leave an item without its completion. A
/// completion that names no item, or cannot be read, is none.
#[test]
fn words_of_an_item_that_never_completed_are_kept_however_the_turn_ends() {
    for status in ["completed", "failed", "interrupted"] {
        let (shared, rows) = waiting_session();
        stream(&shared, ANSWER, "t", "m", "Half a sen");
        let item = json!({ "type": "agentMessage", "text": "Half a sentence." });
        let params = json!({ "threadId": THREAD, "turnId": "t", "item": item });
        line(
            &shared,
            json!({ "method": "item/completed", "params": params }),
        );
        line(
            &shared,
            turn_line("turn/completed", json!({ "id": "t", "status": status })),
        );
        assert_eq!(
            told_words(&wire_rows(&rows)),
            [
                json!(["started", "t"]),
                json!(["t", 0, "text", { "text": "Half a sen" }, true]),
                json!(["settled", "t"]),
            ],
            "{status}"
        );
    }
}

/// Codex runs one turn at a time, so the start of its next one says that the one
/// before is over, whatever became of its completion: its words, its question
/// and its settle come before that start, and nothing of it comes after.
#[test]
fn a_new_turn_ends_the_one_it_takes_the_place_of() {
    for cancelled in [false, true] {
        let (shared, rows) = waiting_session();
        shared.state.lock().turn = TurnSlot::Idle;
        tell(&shared, "turn/started", "g");
        stream(&shared, ANSWER, "g", "m", "Half");
        line(&shared, ask_line(3, "g"));
        let usage = json!({ "total": { "totalTokens": 7 } });
        let params = json!({ "threadId": THREAD, "turnId": "g", "tokenUsage": usage });
        line(
            &shared,
            json!({ "method": "thread/tokenUsage/updated", "params": params }),
        );
        if cancelled {
            let mut inner = shared.state.lock();
            inner.unasked.as_mut().expect("its own turn").cancelling = true;
        }
        tell(&shared, "turn/started", "h");
        complete(&shared, "g", "m", "Half a sentence.");
        tell(&shared, "turn/completed", "g");
        tell(&shared, "turn/completed", "h");
        let log = wire_rows(&rows);
        assert_eq!(
            told_words(&log),
            [
                json!(["started", "g"]),
                json!(["g", 0, "text", { "text": "Half" }, true]),
                json!(["settled", "g"]),
                json!(["started", "h"]),
                json!(["settled", "h"]),
            ]
        );
        assert_eq!(question_faults(&log), [""; 0]);
        assert_eq!(turn_faults(&log), [""; 0]);
        let payload = |kind: &str| {
            let row = log.iter().find(|row| row["type"] == kind);
            row.expect(kind)["payload"].clone()
        };
        let settle = payload("agent_turn_settled");
        assert_eq!(
            settle["error"],
            "Codex Began Another Turn Before This One Ended"
        );
        assert_eq!(settle["cancelled"] == true, cancelled);
        assert_eq!(settle["usage"], usage);
        let by = payload("agent_permission_resolved")["by"].take();
        assert_eq!(by == "turn_cancelled", cancelled, "{by}");
    }
}

/// A line about a turn that comes after its settle is not logged, whether or not
/// the turn had words before, but for the end of a call that ran by then: this
/// command began too late to have a call in the log.
#[test]
fn a_turn_says_nothing_new_after_its_settle() {
    let command = json!({
        "type": "commandExecution", "id": "c", "command": "make", "cwd": "/w",
        "status": "completed",
    });
    for before in [None, Some("\n"), Some("Late")] {
        let (shared, rows) = waiting_session();
        tell(&shared, "turn/started", "t");
        if let Some(words) = before {
            stream(&shared, ANSWER, "t", "m", words);
        }
        tell(&shared, "turn/completed", "t");
        let told = told_words(&wire_rows(&rows));
        assert_eq!(told.last(), Some(&json!(["settled", "t"])));

        stream(&shared, ANSWER, "t", "m", "Late");
        complete(&shared, "t", "m", "Late words.");
        for (method, late) in [
            ("item/started", json!({ "item": command })),
            ("item/completed", json!({ "item": command })),
            (
                "model/rerouted",
                json!({ "fromModel": "a", "toModel": "b", "reason": "r" }),
            ),
        ] {
            let mut params = late;
            params["threadId"] = json!(THREAD);
            params["turnId"] = json!("t");
            line(&shared, json!({ "method": method, "params": params }));
        }
        assert_eq!(wire_rows(&rows), [json!(null); 0], "{before:?}");
    }
}

/// `exec_command` leaves a command running, so the turn that began it can be
/// over, for any number of turns, when it ends. Its result is in the log, once,
/// with the cause of its call, and it neither begins the turn again nor stops the
/// one that runs.
#[test]
fn a_command_that_outlives_its_turn_has_its_result_and_starts_nothing() {
    for turns_between in [0, 1, 40] {
        let (shared, rows) = waiting_session();
        let from = shared.state.lock().origin.provenance();
        let command = |status: &str, exit: Option<i64>| {
            json!({
                "type": "commandExecution", "id": "c", "command": "pnpm dev", "cwd": "/w",
                "status": status, "exitCode": exit,
            })
        };
        let of_t0 = |method: &str, item: Value| {
            let params = json!({ "threadId": THREAD, "turnId": "t0", "item": item });
            line(&shared, json!({ "method": method, "params": params }));
        };
        of_t0("item/started", command("inProgress", None));
        tell(&shared, "turn/completed", "t0");
        for turn in 1..=turns_between {
            let turn = format!("t{turn}");
            {
                // What `send_turn` does for the next message.
                let mut inner = shared.state.lock();
                inner.turn = TurnSlot::Starting;
                inner.origin = asked("next", 6).origin();
                inner.begun = Arc::default();
            }
            tell(&shared, "turn/started", &turn);
            tell(&shared, "turn/completed", &turn);
        }
        tell(&shared, "turn/started", "goal");
        for _ in 0..2 {
            of_t0("item/completed", command("failed", Some(1)));
        }
        assert!(shared.state.lock().is_unasked("goal"), "it still runs");
        tell(&shared, "turn/completed", "goal");

        let rows: Vec<_> = rows.try_iter().collect();
        let log: Vec<_> = rows
            .iter()
            .map(|row| serde_json::to_value(&row.event).expect("an event is JSON"))
            .collect();
        assert_eq!(turn_faults(&log), [""; 0], "{turns_between} turns later");
        let of_the_turn: Vec<_> = log
            .iter()
            .filter(|row| row["payload"]["turnId"] == "t0")
            .map(|row| row["type"].as_str().expect("a type"))
            .collect();
        assert_eq!(
            of_the_turn,
            [
                "agent_turn_dispatched",
                "agent_tool_call",
                "agent_turn_settled",
                "agent_tool_result"
            ]
        );
        let result = rows
            .iter()
            .find_map(|row| match &row.event {
                SwarmEvent::AgentToolResult(result) => Some((result, row.provenance.clone())),
                _ => None,
            })
            .expect("the result");
        assert_eq!((result.0.is_error, result.1), (true, from));
    }
}

/// Codex completes a turn before it begins the next, and the adapter need not
/// lean on that for a message's turn. Should one of Codex's own begin first, the
/// message is still ended by its own completion, and the end of either turn
/// writes its own words and leaves the other's open.
#[test]
fn a_turn_that_ends_leaves_the_words_of_the_one_that_runs() {
    let (shared, rows) = waiting_session();
    tell(&shared, "turn/started", "t");
    tell(&shared, "turn/started", "g");
    stream(&shared, ANSWER, "t", "m", "Half");
    stream(&shared, ANSWER, "g", "n", "Another");
    tell(&shared, "turn/completed", "t");
    complete(&shared, "g", "n", "Another answer.");
    tell(&shared, "turn/completed", "g");
    assert_eq!(
        told_words(&wire_rows(&rows)),
        [
            json!(["started", "t"]),
            json!(["started", "g"]),
            json!(["t", 0, "text", { "text": "Half" }, true]),
            json!(["settled", "t"]),
            json!(["g", 1, "text", { "text": "Another answer." }, null]),
            json!(["settled", "g"]),
        ]
    );
}

/// Codex passes on the ids of the model service, which can name two items of a
/// turn alike. Both ran, so both are in the log, whole or as far as they got.
#[test]
fn two_items_of_a_turn_that_share_an_id_are_both_in_the_log() {
    let (shared, rows) = waiting_session();
    for text in ["First.", "Second.", "Cut"] {
        start_message(&shared, "t", "m");
        stream(&shared, ANSWER, "t", "m", text);
        if text != "Cut" {
            complete(&shared, "t", "m", text);
        }
    }
    tell(&shared, "turn/completed", "t");
    assert_eq!(
        told_words(&wire_rows(&rows)),
        [
            json!(["started", "t"]),
            json!(["t", 0, "text", { "text": "First." }, null]),
            json!(["t", 0, "text", { "text": "Second." }, null]),
            json!(["t", 0, "text", { "text": "Cut" }, true]),
            json!(["settled", "t"]),
        ]
    );

    // The second begins to think afresh, whatever part the first one ended on.
    let (shared, rows) = waiting_session();
    let think = |part: i64, delta: &str| {
        let params = json!({
            "threadId": THREAD, "turnId": "t", "itemId": "r", "summaryIndex": part, "delta": delta,
        });
        let method = method::REASONING_SUMMARY_TEXT_DELTA;
        line(&shared, json!({ "method": method, "params": params }));
    };
    let reasoning = json!({ "type": "reasoning", "id": "r", "summary": ["One", "Two"] });
    item_line(&shared, "item/started", "t", &reasoning);
    think(0, "One");
    think(1, "Two");
    item_line(&shared, "item/completed", "t", &reasoning);
    item_line(&shared, "item/started", "t", &reasoning);
    think(0, "Cut");
    tell(&shared, "turn/completed", "t");
    assert_eq!(
        told_words(&wire_rows(&rows)),
        [
            json!(["started", "t"]),
            json!(["t", 0, "thinking", { "thinking": "One\n\nTwo" }, null]),
            json!(["t", 0, "thinking", { "thinking": "Cut" }, true]),
            json!(["settled", "t"]),
        ]
    );

    // Codex runs two calls of one response at once, and starts only one of them
    // (measured, 0.181.0-alpha.18, 2026-12-26): the other one's row is written
    // with its end. `true` starts a call.
    let after_each_other = [(true, "one"), (false, "one"), (true, "two"), (false, "two")];
    let the_same = [(true, "one"), (false, "one"), (true, "one"), (false, "one")];
    let at_once = [(true, "two"), (false, "two"), (false, "one")];
    let and_repeated = [
        (true, "two"),
        (false, "two"),
        (false, "one"),
        (false, "two"),
    ];
    for (wire, calls, results) in [
        (&after_each_other[..], 2, ["one", "two"]),
        (&the_same, 2, ["one", "one"]),
        (&at_once, 2, ["two", "one"]),
        (&and_repeated, 2, ["two", "one"]),
    ] {
        let (shared, rows) = waiting_session();
        for &(starts, output) in wire {
            let item = json!({
                "type": "commandExecution", "id": "c", "command": "ls", "cwd": "/w",
                "status": "completed", "aggregatedOutput": output,
            });
            let method = if starts {
                "item/started"
            } else {
                "item/completed"
            };
            item_line(&shared, method, "t", &item);
        }
        let rows = wire_rows(&rows);
        let of = |kind: &str| rows.iter().filter(|row| row["type"] == kind).count();
        let told: Vec<_> = rows
            .iter()
            .filter(|row| row["type"] == "agent_tool_result")
            .map(|row| &row["payload"]["content"]["aggregatedOutput"])
            .collect();
        assert_eq!(told, results, "{wire:?}");
        assert_eq!(of("agent_tool_call"), calls, "{wire:?}");
    }
}

/// What the rows say of calls, questions and how those ended, in their order.
fn told_calls(rows: &[Value]) -> Vec<String> {
    rows.iter()
        .filter_map(|row| {
            let p = &row["payload"];
            let of = |value: &Value| value.as_str().unwrap_or("-").to_owned();
            Some(match row["type"].as_str()? {
                "agent_tool_call" if p["input"]["command"].is_null() => {
                    format!("call {}", of(&p["input"]["changes"][0]["path"]))
                }
                "agent_tool_call" => format!("call {}", of(&p["input"]["command"])),
                "agent_tool_result" => format!("result {}", of(&p["content"]["command"])),
                "agent_permission_request" => format!("asks {}", of(&p["requestId"])),
                "agent_permission_resolved" => {
                    let note = if p["note"].is_null() { "" } else { " why" };
                    format!("ends {} {}{note}", of(&p["requestId"]), of(&p["by"]))
                }
                _ => return None,
            })
        })
        .collect()
}

/// An item of Codex's under the id `c`: a command, or a patch of the file.
fn shared_item(patch: bool, what: &str, status: &str) -> Value {
    if patch {
        let changes = json!([{ "path": what, "kind": { "type": "add" }, "diff": "x" }]);
        return json!({ "type": "fileChange", "id": "c", "changes": changes, "status": status });
    }
    json!({
        "type": "commandExecution", "id": "c", "command": what, "cwd": "/w", "status": status,
    })
}

/// The completion `item` as Codex writes it, with the millisecond of its end.
fn timed(mut item: Value, at: i64) -> Value {
    item["completedAtMs"] = json!(at);
    item
}

/// Codex asks about the item `c` of turn `t`, with `more` of what it says.
fn ask_shared(shared: &Shared, id: i64, patch: bool, more: &Value) {
    let kind = if patch {
        "fileChange"
    } else {
        "commandExecution"
    };
    let mut params = json!({ "threadId": THREAD, "turnId": "t", "itemId": "c" });
    for (key, value) in more.as_object().expect("fields") {
        params[key] = value.clone();
    }
    let method = format!("item/{kind}/requestApproval");
    line(
        shared,
        json!({ "id": id, "method": method, "params": params }),
    );
}

/// The answers that wait for the stdin thread: which question, and what.
fn sent(lines: &mut tokio::sync::mpsc::UnboundedReceiver<WriteJob>) -> Vec<(i64, String)> {
    std::iter::from_fn(|| lines.try_recv().ok())
        .filter(|job| {
            job.delivery
                .as_ref()
                .is_none_or(|delivery| delivery.begin())
        })
        .map(|job| {
            let answer: Value = serde_json::from_str(&job.line).expect("JSON");
            let decision = answer["result"]["decision"].as_str().expect("a decision");
            (answer["id"].as_i64().expect("an id"), decision.to_owned())
        })
        .collect()
}

/// Codex keeps one waiting answer for each item id, and a model service can give
/// one id to two calls of a response. An answer to either question could run the
/// other one's call, so both are declined, and the rows say why. Patches are
/// declined like that also when they are the same; when they differ, the first
/// question is declined already
/// ([`a_question_that_could_mean_two_patches_is_declined`]).
#[test]
fn two_questions_that_wait_under_one_id_are_both_declined() {
    for patch in [false, true] {
        let (shared, rows, mut lines) = asking_session();
        rows.try_iter().count();
        let says = |what: &str| match patch {
            true => json!({ "reason": null }),
            false => json!({ "command": what, "cwd": "/w" }),
        };
        let item = |what: &str, status: &str| {
            let what = if patch && what != "four" { "one" } else { what };
            shared_item(patch, what, status)
        };
        let start = |what: &str| {
            item_line(&shared, "item/started", "t", &item(what, "inProgress"));
        };
        start("one");
        if patch {
            start("two");
        }
        ask_shared(&shared, 0, patch, &says("one"));
        // An answer that has not left yet is taken back.
        shared
            .state
            .lock()
            .approvals
            .get_mut("0")
            .and_then(|approval| approval.open.answer(PermissionDecision::Allow, None))
            .expect("an open question");
        ask_shared(&shared, 1, patch, &says("two"));
        assert_eq!(
            sent(&mut lines),
            [(0, "decline".to_owned()), (1, "decline".to_owned())]
        );
        assert_eq!(
            open_questions(&shared),
            ["3"],
            "another item's question stays"
        );
        let told = told_calls(&wire_rows(&rows));
        let questions = [
            "asks 0",
            "ends 0 provider why",
            "asks 1",
            "ends 1 provider why",
        ];
        if patch {
            assert_eq!(told[..2], ["call one", "call one"]);
            assert_eq!(told[2..], questions);
        } else {
            // Codex told of the first command alone.
            let of_calls = ["call one", "asks 0", "call two", "ends 0 provider why"];
            assert_eq!(told[..4], of_calls);
            assert_eq!(told[4..], questions[2..]);
        }

        // Until both calls are over, a third question could still get an answer to them.
        item_line(&shared, "item/completed", "t", &item("one", "declined"));
        if patch {
            start("three");
        }
        ask_shared(&shared, 2, patch, &says("three"));
        assert_eq!(sent(&mut lines), [(2, "decline".to_owned())]);
        for (at, what) in [(2, "two"), (3, "three")] {
            let item = timed(item(what, "declined"), at);
            item_line(&shared, "item/completed", "t", &item);
        }
        start("four");
        ask_shared(&shared, 4, patch, &says("four"));
        assert_eq!(sent(&mut lines), []);
        assert_eq!(open_questions(&shared), ["3", "4"]);
        tell(&shared, "turn/completed", "t");
        assert!(shared.state.lock().contested.is_empty());
    }
}

/// One change of a patch.
fn change(path: &str, diff: &str) -> Value {
    json!({ "path": path, "kind": { "type": "add" }, "diff": diff })
}

/// A patch of Codex's under the id `c`.
fn patch(changes: &Value, status: &str) -> Value {
    json!({ "type": "fileChange", "id": "c", "changes": changes, "status": status })
}

/// The patch that each question of `rows` carries, by its request id.
fn asked_patches(rows: &[Value]) -> Vec<(&str, &Value)> {
    rows.iter()
        .filter(|row| row["type"] == "agent_permission_request")
        .map(|row| &row["payload"])
        .map(|ask| {
            (
                ask["requestId"].as_str().expect("an id"),
                &ask["input"]["changes"],
            )
        })
        .collect()
}

/// The ids of the questions that wait for an answer.
fn open_questions(shared: &Shared) -> Vec<String> {
    let mut ids: Vec<_> = shared.state.lock().approvals.keys().cloned().collect();
    ids.sort();
    ids
}

/// The lines of the real Codex (0.181.0-alpha.18, 2026-12-26; paths shortened)
/// about patches of one item id. A question carries the patch it is about; one
/// that could be about either of two is declined, with any that waits there.
#[test]
fn a_question_about_a_patch_carries_its_changes() {
    let files = |patch: &Value| -> Vec<String> {
        let changes = patch.as_array().map_or(&[][..], Vec::as_slice);
        changes
            .iter()
            .map(|change| change["path"].as_str().expect("a path").to_owned())
            .collect()
    };
    let no_file: &[&str] = &[];
    for (wire, asks, declined) in [
        (
            "patches_one_after_the_other",
            &[&["/work/harmless.txt"][..], &["/work/harmful.txt"]][..],
            0,
        ),
        ("patches_at_once", &[no_file, no_file], 2),
        (
            "patches_overlapping",
            &[&["/work/harmless.txt"][..], no_file],
            2,
        ),
        ("patch_retry", &[&["/work/a.txt", "/work/d/old.txt"][..]], 0),
    ] {
        let (shared, rows) = waiting_session();
        let (writer, mut lines) = tokio::sync::mpsc::unbounded_channel();
        shared.state.lock().writer = Some(writer);
        let sent_by_codex =
            std::fs::read_to_string(fixture(&format!("{wire}.wire"))).expect("the wire");
        for sent in sent_by_codex.lines() {
            if sent.contains("item/completed") {
                // Codex says so once it has an answer; the recording left it out.
                for id in open_questions(&shared) {
                    let id: i64 = id.parse().expect("a number");
                    let params = json!({ "threadId": THREAD, "requestId": id });
                    let method = method::SERVER_REQUEST_RESOLVED;
                    line(&shared, json!({ "method": method, "params": params }));
                }
            }
            handle_line(&shared, &sent.replace("@THREAD", THREAD));
        }
        let rows = wire_rows(&rows);
        let shown: Vec<_> = asked_patches(&rows)
            .iter()
            .map(|(_, patch)| files(patch))
            .collect();
        assert_eq!(shown, asks, "{wire}");
        assert_eq!(sent(&mut lines).len(), declined, "{wire}");
        assert_eq!(question_faults(&rows), [""; 0], "{wire}");
        // As the call's row has it, with what the client does not know.
        for (_, patch) in asked_patches(&rows) {
            let of_a_call = |row: &&Value| {
                row["type"] == "agent_tool_call" && row["payload"]["input"]["changes"] == *patch
            };
            assert!(patch.is_null() || rows.iter().any(|row| of_a_call(&row)));
        }
        let shared = shared.state.lock();
        assert!(shared.running_calls.is_empty(), "{wire}");
        assert!(shared.contested.is_empty(), "{wire}");
    }
}

/// Calls of one id that would all do the same are no riddle, however many run and
/// in whatever order they end. As soon as one that runs would do something else, no
/// question under the id reaches a person, and none stays open.
#[test]
fn a_question_that_could_mean_two_patches_is_declined() {
    let one = json!([change("a", "1")]);
    let more = json!([change("a", "1"), change("b", "1")]);
    let elsewhere = json!([change("b", "1")]);
    let otherwise = json!([change("a", "2")]);
    let removed = json!([{ "path": "a", "kind": { "type": "delete" }, "diff": "1" }]);
    let start = |shared: &Shared, changes| {
        item_line(shared, "item/started", "t", &patch(changes, "inProgress"));
    };
    let ended = std::cell::Cell::new(0);
    let end = |shared: &Shared, changes| {
        ended.update(|at| at + 1);
        let item = timed(patch(changes, "completed"), ended.get());
        item_line(shared, "item/completed", "t", &item);
    };
    let decline = |id: i64| (id, "decline".to_owned());

    for alike in 1..=3 {
        let (shared, rows, mut lines) = asking_session();
        for _ in 0..alike {
            start(&shared, &one);
        }
        for left in (0..alike).rev() {
            ask_shared(&shared, 7, true, &json!({}));
            let rows = wire_rows(&rows);
            assert_eq!(asked_patches(&rows).last(), Some(&("7", &one)));
            assert_eq!(open_questions(&shared), ["3", "7"]);
            line(
                &shared,
                json!({ "method": method::SERVER_REQUEST_RESOLVED, "params": { "threadId": THREAD, "requestId": 7 } }),
            );
            end(&shared, &one);
            assert_eq!(shared.state.lock().running_calls.len(), left);
        }
        assert_eq!(sent(&mut lines), []);
    }

    for other in [&more, &elsewhere, &otherwise, &removed] {
        for calls in [
            &[&one, other][..],
            &[other, &one],
            &[&one, &one, other],
            &[&one, other, &one],
            &[other, &one, &one],
        ] {
            // In the order they began, and turned round.
            for backwards in [false, true] {
                let (shared, rows, mut lines) = asking_session();
                rows.try_iter().count();
                for changes in calls {
                    start(&shared, changes);
                }
                let mut left = calls.to_vec();
                if backwards {
                    left.reverse();
                }
                // Asked again and again, while fewer and fewer run.
                for id in 40.. {
                    ask_shared(&shared, id, true, &json!({ "reason": "Again?" }));
                    let rows = wire_rows(&rows);
                    let asked = asked_patches(&rows);
                    let alike = left.iter().all(|changes| *changes == left[0]);
                    if !left.is_empty() && !alike {
                        assert_eq!(asked[0].1, &Value::Null, "{calls:?}");
                        assert_eq!(sent(&mut lines), [decline(id)]);
                        assert_eq!(open_questions(&shared), ["3"]);
                        let told = told_calls(&rows);
                        assert_eq!(told.last(), Some(&format!("ends {id} provider why")));
                    } else {
                        let whole = left.first().map_or(&Value::Null, |changes| *changes);
                        assert_eq!(asked[0].1, whole, "{calls:?}");
                        assert_eq!(sent(&mut lines), []);
                        assert_eq!(open_questions(&shared), ["3".to_owned(), id.to_string()]);
                        shared
                            .state
                            .lock()
                            .approvals
                            .retain(|open, _| *open != id.to_string());
                    }
                    if left.is_empty() {
                        break;
                    }
                    end(&shared, left.remove(0));
                }
            }
        }
    }

    // One that waits already is declined as well: its answer could reach the other.
    let (shared, rows, mut lines) = asking_session();
    start(&shared, &one);
    ask_shared(&shared, 4, true, &json!({}));
    start(&shared, &elsewhere);
    ask_shared(&shared, 5, true, &json!({}));
    assert_eq!(sent(&mut lines), [decline(4), decline(5)]);
    assert_eq!(open_questions(&shared), ["3"]);
    let rows = wire_rows(&rows);
    let asked = asked_patches(&rows);
    assert_eq!(asked[1..], [("4", &one), ("5", &Value::Null)]);
    // Codex names a place of its own for the answer: still nobody knows the patch.
    ask_shared(&shared, 6, true, &json!({ "approvalId": "x" }));
    assert_eq!(sent(&mut lines), [decline(6)]);
    assert_eq!(open_questions(&shared), ["3"]);
}

/// A completion ends the call it tells of, by what that changes, and no other:
/// the result has a call of its own then, and what is left running is in doubt.
#[test]
fn a_completion_ends_only_the_patch_it_tells_of() {
    let (shared, rows, mut lines) = asking_session();
    rows.try_iter().count();
    let one = json!([change("a", "1")]);
    let other = json!([change("a", "2")]);
    item_line(&shared, "item/started", "t", &patch(&one, "inProgress"));
    item_line(&shared, "item/completed", "t", &patch(&other, "completed"));
    assert_eq!(
        told_calls(&wire_rows(&rows)),
        ["call a", "call a", "result -"]
    );
    ask_shared(&shared, 4, true, &json!({}));
    assert_eq!(asked_patches(&wire_rows(&rows)), [("4", &one)]);
    item_line(&shared, "item/started", "t", &patch(&other, "inProgress"));
    ask_shared(&shared, 5, true, &json!({}));
    assert_eq!(asked_patches(&wire_rows(&rows)), [("5", &Value::Null)]);
    assert_eq!(sent(&mut lines).len(), 2);

    // Each part of what it changes counts, and so does the number of changes.
    for (began, told) in [
        (
            json!([change("a", "1")]),
            json!([{ "path": "a", "kind": { "type": "delete" }, "diff": "1" }]),
        ),
        (
            json!([change("a", "1")]),
            json!([change("a", "1"), change("b", "1")]),
        ),
        (
            json!([change("a", "1"), change("b", "1")]),
            json!([change("a", "1")]),
        ),
        (json!([change("a", "1")]), json!([])),
    ] {
        let (shared, rows, _lines) = asking_session();
        rows.try_iter().count();
        item_line(&shared, "item/started", "t", &patch(&began, "inProgress"));
        item_line(&shared, "item/completed", "t", &patch(&told, "completed"));
        ask_shared(&shared, 4, true, &json!({}));
        assert_eq!(
            asked_patches(&wire_rows(&rows)),
            [("4", &began)],
            "{told} came back"
        );
    }

    // Of two that change the same, the one that is the same to the letter ends.
    let at = |uri: &str| {
        let mut changes = one.clone();
        changes[0]["pathUri"] = json!(uri);
        changes
    };
    let (here, there) = (at("env://local/a"), at("env://other/a"));
    for (ends, left) in [(&here, &there), (&there, &here)] {
        let (shared, rows, _lines) = asking_session();
        rows.try_iter().count();
        for changes in [&here, &there] {
            item_line(&shared, "item/started", "t", &patch(changes, "inProgress"));
        }
        item_line(&shared, "item/completed", "t", &patch(ends, "completed"));
        ask_shared(&shared, 4, true, &json!({}));
        assert_eq!(asked_patches(&wire_rows(&rows)), [("4", left)]);
    }

    // The path, the kind and the diff are what it changes, not what else is said.
    let (shared, rows, _lines) = asking_session();
    rows.try_iter().count();
    let mut said_more = one.clone();
    said_more[0]["pathUri"] = json!("env://local/a");
    item_line(&shared, "item/started", "t", &patch(&one, "inProgress"));
    item_line(
        &shared,
        "item/completed",
        "t",
        &patch(&said_more, "completed"),
    );
    assert_eq!(told_calls(&wire_rows(&rows)), ["call a", "result -"]);
    assert!(shared.state.lock().running_calls.is_empty());
}

/// The wire does not tell a completion that comes twice from those of two equal
/// patches that ended in the same millisecond, so the second patch that one ends may
/// run on until its turn is over. A question is about it as long as no other patch
/// runs under the id. Beside one that differs nobody knows which is meant, also where
/// that one began later.
#[test]
fn a_patch_that_a_completion_ended_again_may_run_on() {
    let one = json!([change("a", "1")]);
    let twin = json!([change("b", "1")]);
    let start = |shared: &Shared, changes| {
        item_line(shared, "item/started", "t", &patch(changes, "inProgress"));
    };
    let end = |shared: &Shared, changes, at: i64| {
        item_line(
            shared,
            "item/completed",
            "t",
            &timed(patch(changes, "completed"), at),
        );
    };
    for later in [false, true] {
        let (shared, rows, mut lines) = asking_session();
        if !later {
            start(&shared, &one);
        }
        for _ in 0..2 {
            start(&shared, &twin);
        }
        for _ in 0..2 {
            end(&shared, &twin, 1);
        }
        if later {
            rows.try_iter().count();
            ask_shared(&shared, 4, true, &json!({ "approvalId": "x" }));
            assert_eq!(asked_patches(&wire_rows(&rows)), [("4", &twin)]);
            assert_eq!(sent(&mut lines), []);
            start(&shared, &one);
        }
        rows.try_iter().count();
        ask_shared(&shared, 5, true, &json!({}));
        assert_eq!(asked_patches(&wire_rows(&rows)), [("5", &Value::Null)]);
        assert_eq!(sent(&mut lines), [(5, "decline".to_owned())]);
        tell(&shared, "turn/completed", "t");
        assert!(shared.state.lock().lingering.is_empty());
    }

    // Two that ended apart are over, and a line that came again and ended nothing is
    // dropped.
    let (shared, rows, _lines) = asking_session();
    for changes in [&one, &twin, &twin] {
        start(&shared, changes);
    }
    for at in [1, 2, 2] {
        end(&shared, &twin, at);
    }
    rows.try_iter().count();
    ask_shared(&shared, 4, true, &json!({}));
    assert_eq!(asked_patches(&wire_rows(&rows)), [("4", &one)]);
}

/// Nothing is made up: a question about no patch that runs, one of a sub-agent and
/// one under another turn, id or kind go out as Codex sent them. If Codex ever says
/// what a question would change, its own word stands.
#[test]
fn a_question_that_no_running_patch_belongs_to_goes_out_as_it_came() {
    let one = json!([change("a", "1")]);
    let own = json!([change("b", "2")]);
    let (shared, rows, mut lines) = asking_session();
    rows.try_iter().count();
    ask_shared(&shared, 4, true, &json!({}));
    item_line(&shared, "item/started", "t", &patch(&one, "inProgress"));
    for (id, more) in [
        (5, json!({ "threadId": "a sub-agent", "turnId": "sub" })),
        (6, json!({ "turnId": "u" })),
        (7, json!({ "itemId": "d" })),
        (8, json!({ "itemId": null })),
    ] {
        ask_shared(&shared, id, true, &more);
    }
    ask_shared(&shared, 9, false, &json!({ "approvalId": "x" }));
    let log = wire_rows(&rows);
    for (id, changes) in asked_patches(&log) {
        assert_eq!(changes, &Value::Null, "question {id}");
    }
    assert_eq!(asked_patches(&log).len(), 6);

    // Also a sub-agent's that names this thread's own turn. `null` is no word of Codex's.
    for (more, carried) in [
        (json!({ "threadId": "a sub-agent" }), &Value::Null),
        (json!({ "changes": null }), &one),
    ] {
        let (shared, rows, _lines) = asking_session();
        rows.try_iter().count();
        item_line(&shared, "item/started", "t", &patch(&one, "inProgress"));
        ask_shared(&shared, 4, true, &more);
        assert_eq!(asked_patches(&wire_rows(&rows)), [("4", carried)]);
        assert_eq!(open_questions(&shared), ["3", "4"]);
    }

    let (shared, rows, _lines) = asking_session();
    rows.try_iter().count();
    for changes in [&one, &json!([change("c", "3")])] {
        item_line(&shared, "item/started", "t", &patch(changes, "inProgress"));
    }
    ask_shared(&shared, 4, true, &json!({ "changes": own }));
    assert_eq!(asked_patches(&wire_rows(&rows)), [("4", &own)]);
    assert_eq!(open_questions(&shared), ["3", "4"]);
    assert_eq!(sent(&mut lines), []);
}

/// A list holds a part of a long question, and says so; its event holds the whole
/// patch, byte for byte as its call has it.
#[test]
fn a_long_patch_is_whole_in_the_event_and_left_out_of_the_list() {
    let (shared, rows, _lines) = asking_session();
    rows.try_iter().count();
    let long = json!([change("a", &"語\n".repeat(20_000)), change("b", "1")]);
    item_line(&shared, "item/started", "t", &patch(&long, "inProgress"));
    ask_shared(&shared, 4, true, &json!({ "reason": "Why" }));
    let log = wire_rows(&rows);
    assert_eq!(asked_patches(&log), [("4", &long)]);
    assert_eq!(log[0]["payload"]["input"]["changes"], long);
    let listed = shared
        .state
        .lock()
        .approvals
        .get_mut("4")
        .and_then(|approval| approval.open.listed())
        .expect("an open question");
    assert!(listed.input_truncated);
    assert_eq!(listed.input["reason"], "Why");
    assert_eq!(listed.input.get("changes"), None);

    // A short one is in both.
    let short = json!([change("a", "1")]);
    item_line(&shared, "item/completed", "t", &patch(&long, "completed"));
    shared.state.lock().approvals.clear();
    item_line(&shared, "item/started", "t", &patch(&short, "inProgress"));
    ask_shared(&shared, 5, true, &json!({}));
    let mut inner = shared.state.lock();
    let open = &mut inner.approvals.get_mut("5").expect("it waits").open;
    let listed = open.listed().expect("nobody answered");
    assert_eq!(
        (&listed.input["changes"], listed.input_truncated),
        (&short, false)
    );
}

/// Nothing asks about a patch once its turn is over, so none is kept; how it ended
/// is logged all the same.
#[test]
fn a_patch_is_not_kept_after_its_turn() {
    let one = json!([change("a", "1")]);
    for replaced in [false, true] {
        let (shared, rows) = waiting_session();
        tell(&shared, "turn/started", "g");
        if replaced {
            shared.state.lock().begin_unasked(&shared, &"t".to_owned());
        }
        item_line(&shared, "item/started", "t", &patch(&one, "inProgress"));
        if replaced {
            shared.state.lock().begin_unasked(&shared, &"u".to_owned());
        } else {
            tell(&shared, "turn/completed", "t");
        }
        assert!(
            !format!("{:?}", shared.state.lock().running_calls).contains("diff"),
            "{replaced}"
        );
        for _ in 0..2 {
            item_line(&shared, "item/completed", "t", &patch(&one, "failed"));
        }
        assert_eq!(told_calls(&wire_rows(&rows)), ["call a", "result -"]);
    }
}

/// Questions under one id that cannot take each other's answer are asked: one
/// after the other, a part or a retry of a command, which has an id of its own,
/// and a retry of a patch, whose first question is answered by then.
#[test]
fn questions_under_one_id_that_codex_can_tell_apart_are_asked() {
    let (shared, rows, mut lines) = asking_session();
    rows.try_iter().count();
    item_line(
        &shared,
        "item/started",
        "t",
        &shared_item(false, "one", "inProgress"),
    );
    ask_shared(&shared, 0, false, &json!({ "command": "one" }));
    ask_shared(
        &shared,
        1,
        false,
        &json!({ "command": "a part", "approvalId": "x" }),
    );
    // It asks about a host, not about what the command line is.
    let host = json!({ "command": "curl", "approvalId": "y", "networkApprovalContext": {} });
    ask_shared(&shared, 2, false, &host);
    assert_eq!(sent(&mut lines), []);
    assert_eq!(shared.state.lock().approvals.len(), 4);
    assert_eq!(
        told_calls(&wire_rows(&rows)),
        ["call one", "asks 0", "asks 1", "asks 2"]
    );

    let (shared, rows, mut lines) = asking_session();
    rows.try_iter().count();
    item_line(
        &shared,
        "item/started",
        "t",
        &shared_item(true, "one", "inProgress"),
    );
    ask_shared(&shared, 0, true, &json!({}));
    let delivery = shared
        .state
        .lock()
        .approvals
        .get_mut("0")
        .and_then(|approval| approval.open.answer(PermissionDecision::Allow, None))
        .expect("an open question");
    // Written, and the row of the answer has not come yet.
    assert!(delivery.begin());
    ask_shared(
        &shared,
        1,
        true,
        &json!({ "reason": "Retry Without Sandbox?" }),
    );
    assert_eq!(sent(&mut lines), []);
    assert_eq!(
        told_calls(&wire_rows(&rows)),
        ["call one", "asks 0", "asks 1"]
    );
}

/// Of two commands that a response gives one id Codex starts one and completes
/// both, so the log takes the other one from its question or its end. It holds
/// each call once.
#[test]
fn a_command_that_codex_did_not_start_has_its_call_in_the_log() {
    for asks in [false, true] {
        let (shared, rows) = waiting_session();
        item_line(
            &shared,
            "item/started",
            "t",
            &shared_item(false, "one", "inProgress"),
        );
        if asks {
            ask_shared(&shared, 0, false, &json!({ "command": "two", "cwd": "/w" }));
        }
        for what in ["two", "one"] {
            item_line(
                &shared,
                "item/completed",
                "t",
                &shared_item(false, what, "completed"),
            );
        }
        let rows = wire_rows(&rows);
        let told = told_calls(&rows);
        let calls: Vec<_> = told.iter().filter(|row| !row.starts_with("asks")).collect();
        assert_eq!(calls, ["call one", "call two", "result two", "result one"]);
        let two = rows
            .iter()
            .find(|row| row["payload"]["input"]["command"] == "two");
        let call = two.filter(|row| row["type"] == "agent_tool_call");
        assert_eq!(
            call.expect("its call")["payload"]["input"],
            json!({ "command": "two", "cwd": "/w" })
        );
        assert!(shared.state.lock().running_calls.is_empty());
    }
}

/// An item whose id starts again before it completed keeps its words. They are a
/// block of their own, cut off unless the item completes after all, and none of
/// the words are in the log twice.
#[test]
fn an_item_left_open_when_its_id_starts_again_keeps_its_words() {
    let whole = |text: &str| json!(["t", 0, "text", { "text": text }, null]);
    let cut = |text: &str| json!(["t", 0, "text", { "text": text }, true]);
    for (completed, blocks) in [
        (&[][..], [cut("First."), cut("Second.")]),
        (&["Second."], [cut("First."), whole("Second.")]),
        // What Codex completes need not be word for word what it streamed.
        (&["Second"], [cut("First."), whole("Second")]),
        (&["First."], [whole("First."), cut("Second.")]),
        (&["First.", "Second."], [whole("First."), whole("Second.")]),
    ] {
        let (shared, rows) = waiting_session();
        for text in ["First.", "Second."] {
            start_message(&shared, "t", "m");
            stream(&shared, ANSWER, "t", "m", text);
        }
        for text in completed {
            complete(&shared, "t", "m", text);
        }
        tell(&shared, "turn/completed", "t");
        let told = told_words(&wire_rows(&rows));
        assert_eq!(told[1..3], blocks, "{completed:?}");
        assert_eq!(told.len(), 4, "{completed:?}: {told:?}");
    }

    // Codex streams an answer again from its start.
    let (shared, rows) = waiting_session();
    for _ in 0..2 {
        start_message(&shared, "t", "m");
        stream(&shared, ANSWER, "t", "m", "Whole.");
    }
    complete(&shared, "t", "m", "Whole.");
    tell(&shared, "turn/completed", "t");
    assert_eq!(
        told_words(&wire_rows(&rows)),
        [
            json!(["started", "t"]),
            whole("Whole."),
            json!(["settled", "t"])
        ]
    );

    // The message waits while a turn of Codex's own is cut off, and its turn has an
    // item under the same id.
    let (shared, rows) = waiting_session();
    let own = json!({ "id": "g", "status": "inProgress", "rootTurnId": "root" });
    line(&shared, turn_line("turn/started", own));
    for turn in ["g", "t"] {
        start_message(&shared, turn, "m");
        stream(&shared, ANSWER, turn, "m", turn);
        tell(&shared, "turn/completed", turn);
    }
    assert_eq!(
        told_words(&wire_rows(&rows)),
        [
            json!(["started", "g"]),
            json!(["g", 0, "text", { "text": "g" }, true]),
            json!(["settled", "g"]),
            json!(["started", "t"]),
            json!(["t", 0, "text", { "text": "t" }, true]),
            json!(["settled", "t"]),
        ]
    );

    // An item of another turn is not the one that starts, nor its completion a
    // repeat.
    let (shared, rows) = waiting_session();
    tell(&shared, "turn/started", "t");
    tell(&shared, "turn/started", "g");
    start_message(&shared, "g", "m");
    stream(&shared, ANSWER, "g", "m", "Same");
    start_message(&shared, "t", "m");
    for turn in ["g", "t"] {
        complete(&shared, turn, "m", "Same.");
        tell(&shared, "turn/completed", turn);
    }
    assert_eq!(
        told_words(&wire_rows(&rows)),
        [
            json!(["started", "t"]),
            json!(["started", "g"]),
            json!(["g", 0, "text", { "text": "Same." }, null]),
            json!(["settled", "g"]),
            json!(["t", 0, "text", { "text": "Same." }, null]),
            json!(["settled", "t"]),
        ]
    );
}

/// Reasoning that Codex streams again from its start under the same id is in the
/// log once on each of its streams, as Codex completed it.
#[test]
fn reasoning_streamed_again_under_its_id_is_written_once() {
    let (shared, rows) = waiting_session();
    let think = |method: &str, index: (&str, usize), delta: &str| {
        let mut params =
            json!({ "threadId": THREAD, "turnId": "t", "itemId": "r", "delta": delta });
        params[index.0] = index.1.into();
        line(&shared, json!({ "method": method, "params": params }));
    };
    let open = json!({ "type": "reasoning", "id": "r", "summary": [], "content": [] });
    for _ in 0..2 {
        item_line(&shared, "item/started", "t", &open);
        think(
            method::REASONING_SUMMARY_TEXT_DELTA,
            ("summaryIndex", 0),
            "In short",
        );
        think(
            method::REASONING_TEXT_DELTA,
            ("contentIndex", 0),
            "At length",
        );
    }
    let done = json!({
        "type": "reasoning", "id": "r", "summary": ["In short"], "content": ["At length"],
    });
    item_line(&shared, "item/completed", "t", &done);
    tell(&shared, "turn/completed", "t");
    let told = told_words(&wire_rows(&rows));
    assert!(told.iter().all(|row| row[4] != json!(true)), "{told:?}");
}

/// A completion takes no words of an item of another turn that has its id.
#[test]
fn a_completion_leaves_the_open_words_of_another_turn() {
    let (shared, rows) = waiting_session();
    tell(&shared, "turn/started", "t");
    tell(&shared, "turn/started", "g");
    for turn in ["t", "g"] {
        start_message(&shared, turn, "m");
        stream(&shared, ANSWER, turn, "m", turn);
    }
    complete(&shared, "g", "m", "g");
    for turn in ["g", "t"] {
        tell(&shared, "turn/completed", turn);
    }
    assert_eq!(
        told_words(&wire_rows(&rows))[2..],
        [
            json!(["g", 0, "text", { "text": "g" }, null]),
            json!(["settled", "g"]),
            json!(["t", 0, "text", { "text": "t" }, true]),
            json!(["settled", "t"]),
        ]
    );
}

/// An item is in the log once. One that completes while the session is torn
/// down is written as Codex completed it; one that completes after its words
/// were written is not written again, and nothing streams into a turn that is
/// over.
#[tokio::test(start_paused = true)]
async fn an_item_that_completes_late_is_written_once() {
    let (session, told) = closing_session();
    stream(&session.shared, ANSWER, "t", "late", "Half");
    stream(&session.shared, ANSWER, "t", "never", "Some");
    let end = tokio::spawn({
        let session = Arc::clone(&session);
        async move { session.shutdown().await }
    });
    closing(&session).await;
    complete(&session.shared, "t", "late", "Half a sentence.");
    end.await.expect("join").expect("shutdown");
    complete(&session.shared, "t", "never", "Some words.");
    drop(session);
    let rows: Vec<_> = told
        .join()
        .expect("the log")
        .into_iter()
        .map(|event| serde_json::to_value(event).expect("an event is JSON"))
        .collect();
    assert_eq!(
        told_words(&rows),
        [
            json!(["started", "t"]),
            json!(["t", 0, "text", { "text": "Half a sentence." }, null]),
            json!(["t", 1, "text", { "text": "Some" }, true]),
            json!(["settled", "t"]),
        ]
    );

    let (shared, rows) = waiting_session();
    stream(&shared, ANSWER, "t", "m", "Half");
    tell(&shared, "turn/completed", "t");
    stream(&shared, ANSWER, "t", "m", " a sentence.");
    complete(&shared, "t", "m", "Half a sentence.");
    let rows = wire_rows(&rows);
    assert_eq!(rows.len(), 4, "start, delta, block, settle: {rows:?}");

    // Nor is a second completion one, of words or of a call.
    let (shared, rows) = waiting_session();
    for _ in 0..2 {
        complete(&shared, "t", "m", "Whole");
        let item = json!({
            "type": "commandExecution", "id": "c", "command": "ls", "cwd": "/w",
            "status": "completed",
        });
        let params = json!({ "threadId": THREAD, "turnId": "t", "item": item });
        line(
            &shared,
            json!({ "method": "item/completed", "params": params }),
        );
    }
    let rows = wire_rows(&rows);
    let kinds: Vec<_> = rows.iter().map(|row| &row["type"]).collect();
    assert_eq!(
        kinds,
        [
            "agent_turn_dispatched",
            "agent_block",
            "agent_tool_call",
            "agent_tool_result"
        ]
    );

    // What still streams for an item that has completed is no second block.
    let (shared, rows) = waiting_session();
    stream(&shared, ANSWER, "t", "m", "Whole");
    complete(&shared, "t", "m", "Whole");
    stream(&shared, ANSWER, "t", "m", " late");
    complete(&shared, "t", "whole", "Never streamed");
    stream(&shared, ANSWER, "t", "whole", " late");
    tell(&shared, "turn/completed", "t");
    let rows = wire_rows(&rows);
    assert_eq!(
        told_words(&rows),
        [
            json!(["started", "t"]),
            json!(["t", 0, "text", { "text": "Whole" }, null]),
            json!(["t", 1, "text", { "text": "Never streamed" }, null]),
            json!(["settled", "t"]),
        ]
    );
    assert_eq!(rows.len(), 5, "and one delta: {rows:?}");
}

/// The app closes its log while Codex speaks.
#[tokio::test(start_paused = true)]
async fn words_are_kept_when_the_log_closes() {
    let (session, told) = closing_session();
    stream(
        &session.shared,
        method::REASONING_SUMMARY_TEXT_DELTA,
        "t",
        "r",
        "Think",
    );
    stream(&session.shared, ANSWER, "t", "m", "Half");
    stream(&session.shared, ANSWER, "t", "blank", "\n");
    session.end_in_log();
    drop(session);
    let rows: Vec<_> = told
        .join()
        .expect("the log")
        .into_iter()
        .map(|event| serde_json::to_value(event).expect("an event is JSON"))
        .collect();
    assert_eq!(
        told_words(&rows),
        [
            json!(["started", "t"]),
            json!(["t", 0, "thinking", { "thinking": "Think" }, true]),
            json!(["t", 1, "text", { "text": "Half" }, true]),
            json!(["settled", "t"]),
        ]
    );
}

/// A token that came in two deltas is one token, and what a session holds for
/// items that never complete has a bound.
#[test]
fn words_that_are_kept_are_redacted_and_bounded() {
    let (shared, rows) = waiting_session();
    stream(&shared, ANSWER, "t", "m", "The key is ghp_aaaaaaaaaa");
    stream(&shared, ANSWER, "t", "m", "bbbbbbbbbbbbbbbbbbbbbbbbbb, so");
    tell(&shared, "turn/completed", "t");
    let told = told_words(&wire_rows(&rows));
    assert_eq!(told[1][3], json!({ "text": "The key is [REDACTED], so" }));

    let (shared, rows) = waiting_session();
    let long = "語 ".repeat(100_000);
    for item in ["a", "b"] {
        for _ in 0..4 {
            stream(&shared, ANSWER, "t", item, &long);
        }
    }
    tell(&shared, "turn/completed", "t");
    let kept: Vec<_> = told_words(&wire_rows(&rows))
        .iter()
        .filter_map(|row| row[3]["text"].as_str().map(str::to_owned))
        .collect();
    assert!(long.repeat(4).starts_with(&kept[0]), "from the start");
    let held: usize = kept.iter().map(String::len).sum();
    assert!((1 << 20) - 4 < held && held <= 1 << 20, "{held}");

    let (shared, rows) = waiting_session();
    for item in 0..70 {
        stream(&shared, ANSWER, "t", &item.to_string(), "word");
    }
    tell(&shared, "turn/completed", "t");
    let kept = told_words(&wire_rows(&rows));
    assert_eq!(kept.len(), 1 + 64 + 1, "start, words, settle");
}

/// Words that did not fit are gone. An item that completes later makes room, and
/// what then still streams is not put behind the gap.
#[test]
fn words_that_are_kept_have_no_gap() {
    let (shared, rows) = waiting_session();
    let streamed = "a word ".repeat(1000);
    stream(&shared, ANSWER, "t", "long", &" ".repeat((1 << 20) - 3000));
    stream(&shared, ANSWER, "t", "cut", &streamed);
    complete(&shared, "t", "long", "whole");
    stream(&shared, ANSWER, "t", "cut", "the end");
    tell(&shared, "turn/completed", "t");
    let told = told_words(&wire_rows(&rows));
    let kept = told[2][3]["text"].as_str().expect("the words that fit");
    assert!(streamed.starts_with(kept), "{kept}");
    assert!((2990..=3000).contains(&kept.len()), "{}", kept.len());

    // Nor are the words of an item whose first ones found no place.
    let (shared, rows) = waiting_session();
    for item in 0..64 {
        stream(&shared, ANSWER, "t", &item.to_string(), "word");
    }
    stream(&shared, ANSWER, "t", "late", "Do not ");
    complete(&shared, "t", "0", "word");
    stream(&shared, ANSWER, "t", "late", "delete it");
    stream(&shared, ANSWER, "t", "new", "From the start");
    tell(&shared, "turn/completed", "t");
    let told = told_words(&wire_rows(&rows));
    assert!(told.iter().all(|row| row[3]["text"] != "delete it"));
    assert_eq!(told[told.len() - 2][3], json!({ "text": "From the start" }));
}

/// The bound falls into a token. What is left of a token is not known as one, so
/// it goes with the rest; a long text without a space is no token and stays.
#[test]
fn no_part_of_a_token_is_kept_at_the_bound() {
    const BOUND: usize = 1 << 20;
    for (token, fits) in [
        (format!("npm_{}", "a1B2".repeat(9)), 39),
        (concat!("AKIA", "IOSFODNN7EXAMPLE").to_owned(), 19),
        (format!("ghp_{}", "aB".repeat(18)), 23),
        ("https://user:hunter2hunter2@h.com".to_owned(), 25),
    ] {
        let (shared, rows) = waiting_session();
        let before = "a b ".repeat(BOUND / 4)[..BOUND - fits - 1].to_owned() + " ";
        stream(&shared, ANSWER, "t", "m", &format!("{before}{token} end"));
        tell(&shared, "turn/completed", "t");
        let told = told_words(&wire_rows(&rows));
        assert!(
            told[1][3]["text"] == before,
            "{token}: more than the text before it"
        );
    }
    let (shared, rows) = waiting_session();
    stream(&shared, ANSWER, "t", "m", &"a".repeat(BOUND + 1));
    tell(&shared, "turn/completed", "t");
    let told = told_words(&wire_rows(&rows));
    assert_eq!(told[1][3]["text"].as_str().map(str::len), Some(BOUND));
}

// ── Probe ────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn probe_reports_version_and_sign_in_state() {
    let signed_in = Harness::build(
        "node",
        vec![fixture("fake_codex_app_server.mjs")],
        test_timeouts(),
        Scratch::new(),
    );
    let report = signed_in.adapter.probe().await.expect("probe");
    assert!(report.available);
    assert_eq!(report.version.as_deref(), Some("codex-cli 0.156.1"));
    assert_eq!(report.detail.as_deref(), Some("Logged in using ChatGPT"));

    let signed_out = Harness::build(
        "node",
        vec![
            fixture("fake_codex_app_server.mjs"),
            "--logged-out".to_string(),
        ],
        test_timeouts(),
        Scratch::new(),
    );
    let report = signed_out.adapter.probe().await.expect("probe");
    assert!(!report.available);
    assert_eq!(report.version.as_deref(), Some("codex-cli 0.156.1"));
    assert!(
        report
            .detail
            .as_deref()
            .is_some_and(|d| d.contains("Not Signed In")),
        "{report:?}"
    );

    let keyring = Harness::build(
        "node",
        vec![
            fixture("fake_codex_app_server.mjs"),
            "--keyring".to_string(),
        ],
        test_timeouts(),
        Scratch::new(),
    );
    let report = keyring.adapter.probe().await.expect("probe");
    assert!(!report.available, "{report:?}");
    assert_eq!(report.version.as_deref(), Some("codex-cli 0.156.1"));
    assert!(
        report
            .detail
            .as_deref()
            .is_some_and(|d| d.contains("OS Keyring")),
        "{report:?}"
    );

    let (events_tx, _events) = watch::channel(Vec::<SwarmEvent>::new());
    let engine = OrchestrationEngine::start(EventLog::open_in_memory().unwrap(), None, move |e| {
        events_tx.send_modify(|events| events.push(e.event.clone()));
    });
    let missing = CodexAdapter::with_test_binary(
        engine.sink(),
        "swarm-no-such-codex-binary",
        Vec::new(),
        test_timeouts(),
    );
    let report = missing.probe().await.expect("probe");
    assert!(!report.available);
    assert!(
        report
            .detail
            .as_deref()
            .is_some_and(|d| d.starts_with("Codex CLI Not Found On PATH")),
        "{report:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn probe_reports_a_non_executable_binary_as_not_startable() {
    use std::os::unix::fs::PermissionsExt;

    let scratch = Scratch::new();
    let path = scratch.path().join("codex");
    std::fs::write(
        &path,
        "#!/bin/sh
",
    )
    .expect("write the stub");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).expect("chmod");
    let (events_tx, _events) = watch::channel(Vec::<SwarmEvent>::new());
    let engine = OrchestrationEngine::start(EventLog::open_in_memory().unwrap(), None, move |e| {
        events_tx.send_modify(|events| events.push(e.event.clone()));
    });
    let adapter = CodexAdapter::with_test_binary(
        engine.sink(),
        path.to_str().unwrap(),
        Vec::new(),
        test_timeouts(),
    );
    let report = adapter.probe().await.expect("probe");
    assert!(!report.available);
    assert!(
        report
            .detail
            .as_deref()
            .is_some_and(|d| d.starts_with("Codex CLI Could Not Be Started")),
        "{report:?}"
    );
}

/// The version is the one that the server states, not the one of `codex --version`,
/// which is new enough here. The same words refuse New Thread and the start.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_codex_that_is_too_old_or_says_no_version_gets_no_session() {
    for (stated, found) in [
        ("0.153.4", "The Codex It Found Is 0.153.4."),
        ("0.154.0-alpha.4", "The Codex It Found Is 0.154.0-alpha.4."),
        ("0.0.0", "The Codex It Found Is 0.0.0."),
        ("", "The Codex It Found Does Not Say Its Version."),
        ("dev", "The Codex It Found Does Not Say Its Version."),
    ] {
        let h = Harness::stating(stated);
        let report = h.adapter.probe().await.expect("probe");
        assert!(!report.available, "{stated}: {report:?}");
        let says = found
            .contains(" Is ")
            .then(|| format!("codex-cli {stated}"));
        assert_eq!(report.version, says);
        let words = report.detail.expect("the reason");
        assert!(words.contains(found), "{words}");
        assert!(words.contains("Needs Codex 0.154.0 Or Newer"), "{words}");
        assert!(
            words.contains("`npm install -g @openai/codex@latest`"),
            "{words}"
        );

        for resume in [None, Some(THREAD)] {
            let before = h.wire().len();
            let error = h
                .adapter
                .spawn(h.spec(None, None, resume))
                .await
                .err()
                .expect("spawn must fail");
            assert_matches!(error, AppError::Ai(message) if message == words);
            let wire = h.wire().split_off(before);
            assert_eq!(wire.len(), 1, "{stated}: nothing after it: {wire:?}");
            assert_eq!(wire[0]["method"], "initialize");
        }
        h.flush().await;
        assert!(h.events().is_empty());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_floor_and_everything_later_gets_a_session() {
    for stated in ["0.154.0", "0.155.0-alpha.1", "0.181.0-alpha.18", "1.0.0"] {
        let h = Harness::stating(stated);
        let report = h.adapter.probe().await.expect("probe");
        assert!(report.available, "{stated}: {report:?}");
        assert_eq!(report.version, Some(format!("codex-cli {stated}")));
        let session = h.spawn().await;
        session.shutdown().await.expect("shutdown");
    }
}

/// The probe asks a server of its own: with Swarm's configuration, without the
/// operator's login, outside every project and without a download, and nothing of it
/// stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_probe_asks_a_server_that_it_removes_again() {
    let mut h = Harness::new("handshake.script");
    let operator = h.scratch.path().join("operator-codex");
    std::fs::create_dir_all(&operator).expect("create the operator home");
    // A placeholder, never a credential.
    std::fs::write(operator.join("auth.json"), r#"{"placeholder":1}"#).expect("write the source");
    h.adapter.homes = Some(PrivateHomes::new(&h.scratch.data_dir(), Some(operator)));
    let report = h.adapter.probe().await.expect("probe");
    assert!(report.available, "{report:?}");
    let record = h.record();
    let started = &record[0];
    assert_eq!(started["codexHomeEntries"], json!(["config.toml"]));
    assert_eq!(started["config"], json!(["features.plugins=false"]));
    // The home is gone, and macOS has two names for the folder it was in.
    let place = |key: &str| {
        let path = Path::new(started[key].as_str().expect("a path"));
        let above = path.parent().expect("a folder above it").canonicalize();
        (above.expect("still there"), path.file_name())
    };
    assert_eq!(place("cwd"), place("codexHome"), "it runs in its home");
    assert_eq!(h.wire().len(), 1, "`initialize` and nothing else");
    assert_eq!(record.last(), Some(&json!({ "fake": "stdin-eof" })));
    assert_eq!(h.homes(), [] as [String; 0]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_that_does_not_answer_makes_codex_unavailable() {
    let timeouts = Timeouts {
        probe_handshake: Duration::from_secs(2),
        ..test_timeouts()
    };
    for (script, why) in [
        ("handshake_hang.script", "within 2s"),
        ("stderr_then_exit.script", "exited before answering"),
    ] {
        let h = Harness::with_timeouts(script, timeouts);
        let report = h.adapter.probe().await.expect("probe");
        assert!(!report.available, "{report:?}");
        assert_eq!(report.version.as_deref(), Some("codex-cli 0.156.1"));
        let detail = report.detail.expect("the reason");
        assert!(detail.starts_with("Codex Did Not Start: "), "{detail}");
        assert!(detail.contains(why), "{detail}");
        assert_eq!(h.homes(), [] as [String; 0]);
    }
}

/// Whoever asked may be gone before the answer: the server and its home go all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_probe_that_nobody_waits_for_leaves_nothing() {
    let h = Harness::new("handshake.script");
    let homes = h.scratch.data_dir().join(HOMES_DIR);
    tokio::select! {
        report = h.adapter.probe() => panic!("node takes longer to start: {report:?}"),
        () = wait_for("the home of the server", || homes.is_dir().then_some(())) => {}
    }
    wait_for("the end of the server", || {
        let ended = h.record().last() == Some(&json!({ "fake": "stdin-eof" }));
        (ended && h.homes().is_empty()).then_some(())
    })
    .await;
}

// ── Working directory and binary resolution ──────────────────────────

#[tokio::test]
async fn spawn_refuses_an_empty_or_relative_cwd() {
    let h = Harness::new("happy_turn.script");
    let file = h.scratch.path().join("a-file");
    std::fs::write(&file, "").expect("write the file");
    let missing = h.scratch.path().join("missing");
    for cwd in [
        String::new(),
        "rel/dir".to_owned(),
        file.display().to_string(),
        missing.display().to_string(),
    ] {
        let spec = AgentSpawnSpec {
            folder: WorkFolder::worktree(cwd.clone()),
            ..h.spec(None, None, None)
        };
        let error = h.adapter.spawn(spec).await.err().expect("refused");
        let AppError::Ai(detail) = error else {
            panic!("unexpected error for {cwd:?}: {error:?}");
        };
        assert_eq!(
            detail,
            format!("Agent Session Needs An Absolute, Existing Working Directory (Got \"{cwd}\")")
        );
    }
    // The fake records `started` the moment it runs, so nothing recorded
    // means no app-server was ever launched.
    assert!(h.record().is_empty(), "{:?}", h.record());
}

/// A uniquely named subdirectory of the test's working directory, removed
/// on drop: `name` alone is a relative path on every OS. It sits under the
/// working directory, not the temp directory, because a relative PATH entry
/// resolves against the process's working directory and tests must not
/// change that.
struct CwdSubdir {
    name: PathBuf,
    absolute: PathBuf,
}

impl CwdSubdir {
    fn new() -> Self {
        let name = PathBuf::from(format!("swarm-relative-path-{}", Uuid::new_v4()));
        let absolute = std::env::current_dir()
            .expect("the test's working directory")
            .join(&name);
        std::fs::create_dir_all(&absolute).expect("create the relative PATH dir");
        // The guard exists before anything can panic, so unwinding removes the
        // directory.
        let subdir = Self { name, absolute };
        assert!(
            subdir.name.is_relative() && subdir.name.is_dir(),
            "{:?}",
            subdir.name
        );
        subdir
    }
}

impl Drop for CwdSubdir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.absolute);
    }
}

/// Writes an executable stand-in for `codex` into `dir` under the Unix
/// name and the Windows `.exe` name.
fn place_codex(dir: &Path) {
    std::fs::create_dir_all(dir).expect("create the PATH dir");
    for name in ["codex", "codex.exe"] {
        let path = dir.join(name);
        std::fs::write(&path, "#!/bin/sh\n").expect("write the stand-in");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        }
    }
}

#[test]
fn the_resolver_skips_relative_path_entries_and_takes_the_first_absolute_match() {
    let scratch = Scratch::new();
    let planted = CwdSubdir::new();
    let (first, second) = (scratch.path().join("first"), scratch.path().join("second"));
    for dir in [&planted.absolute, &first, &second] {
        place_codex(dir);
    }
    // A relative entry that does hold `codex`, and an empty entry.
    let path = std::env::join_paths([planted.name.clone(), PathBuf::new(), first.clone(), second])
        .expect("a PATH value");
    for windows in [false, true] {
        let name = if windows { "codex.exe" } else { "codex" };
        assert_eq!(
            find_program("codex", Some(&path), Some(".exe"), windows),
            Some(first.join(name)),
            "windows: {windows}"
        );
    }
    // Only relative and empty entries: nothing, never a bare name.
    let only_relative =
        std::env::join_paths([planted.name.clone(), PathBuf::new()]).expect("a PATH value");
    for windows in [false, true] {
        assert_eq!(
            find_program("codex", Some(&only_relative), None, windows),
            None
        );
        assert_eq!(find_program("codex", None, None, windows), None);
    }
    // A name with a directory is refused; an absolute path is used as given.
    assert_eq!(find_program("bin/codex", Some(&path), None, false), None);
    let absolute = first.join("anything");
    assert_eq!(
        find_program(&absolute.display().to_string(), Some(&path), None, false),
        Some(absolute)
    );
}

#[cfg(unix)]
#[test]
fn the_unix_resolver_skips_files_that_are_not_executable() {
    use std::os::unix::fs::PermissionsExt;

    let scratch = Scratch::new();
    let (plain, runnable) = (
        scratch.path().join("plain"),
        scratch.path().join("runnable"),
    );
    place_codex(&plain);
    place_codex(&runnable);
    std::fs::set_permissions(plain.join("codex"), std::fs::Permissions::from_mode(0o644))
        .expect("chmod");
    let path = std::env::join_paths([&plain, &runnable]).expect("a PATH value");
    assert_eq!(
        find_program("codex", Some(&path), None, false),
        Some(runnable.join("codex"))
    );
}

#[tokio::test]
async fn an_unresolvable_binary_is_not_found_at_probe_and_at_spawn() {
    let h = Harness::new("happy_turn.script");
    assert_eq!(
        resolve_program("swarm-no-such-codex-binary".to_owned()).await,
        None
    );
    let missing = CodexAdapter::with_test_binary(
        h.sink.clone(),
        "swarm-no-such-codex-binary",
        Vec::new(),
        test_timeouts(),
    );
    let report = missing.probe().await.expect("probe");
    assert!(!report.available);
    assert_eq!(
        report.detail.as_deref(),
        Some(
            "Codex CLI Not Found On PATH: No Absolute PATH Entry Holds \"swarm-no-such-codex-binary\""
        )
    );
    let error = missing
        .spawn(h.spec(None, None, None))
        .await
        .err()
        .expect("spawn fails");
    let AppError::Ai(detail) = error else {
        panic!("unexpected error: {error:?}");
    };
    assert_eq!(
        detail,
        "failed to spawn codex: No Absolute PATH Entry Holds \"swarm-no-such-codex-binary\""
    );
}
