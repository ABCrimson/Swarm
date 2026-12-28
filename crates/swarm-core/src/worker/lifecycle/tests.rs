//! Unit tests for [`super`].

use std::assert_matches;
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

use tracing_subscriber::fmt::format::FmtSpan;

use super::*;
use crate::events::emitter::WriterMsg;
use crate::git::test_support::{TempRepo, arm, git_in, install_hook, lead_astray};
use crate::test_support::{SharedBuf, capture_logs};
use crate::worker::registry::WorkerId;

/// How long a test waits for a real shell to react.
const SHELL_TIMEOUT: Duration = Duration::from_secs(30);

fn test_sink() -> (EventSink, Receiver<WriterMsg>) {
    let (tx, rx) = channel();
    (EventSink::new(tx), rx)
}

/// A handle with no PTY, for state and input tests.
fn make_handle(state: WorkerState) -> WorkerHandle {
    WorkerHandle {
        id: Uuid::new_v4(),
        state,
        name: "test-worker".to_owned(),
        pid: Some(9999),
        started_at: 0,
        pty_writer: None,
        child: None,
        worktree_path: None,
        repo_root: None,
        branch: None,
        base_commit: None,
        last_shipped_seq: None,
        last_shipped_commit: None,
    }
}

fn make_handle_with_writer(
    state: WorkerState,
    writer: impl Write + Send + 'static,
) -> WorkerHandle {
    WorkerHandle {
        pty_writer: Some(Arc::new(Mutex::new(Box::new(writer)))),
        ..make_handle(state)
    }
}

fn make_handle_with_pty(state: WorkerState) -> (WorkerHandle, Arc<Mutex<Vec<u8>>>) {
    let buf = Arc::new(Mutex::new(Vec::new()));
    (
        make_handle_with_writer(state, SharedBuf(Arc::clone(&buf))),
        buf,
    )
}

/// The next event on `rx` that is not `worker_output` (a real shell
/// prints its prompt concurrently with everything else).
fn next_event(rx: &Receiver<WriterMsg>) -> WriterMsg {
    let deadline = Instant::now() + SHELL_TIMEOUT;
    loop {
        let msg = rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .expect("timed out waiting for an event");
        if !matches!(msg.event, SwarmEvent::WorkerOutput(_)) {
            return msg;
        }
    }
}

/// Every non-output event already queued on `rx`.
fn queued_events(rx: &Receiver<WriterMsg>) -> Vec<SwarmEvent> {
    rx.try_iter()
        .map(|msg| msg.event)
        .filter(|event| !matches!(event, SwarmEvent::WorkerOutput(_)))
        .collect()
}

/// Reads `worker_output` from `rx` until it contains `needle`;
/// panics with everything read on timeout.
fn wait_for_output(rx: &Receiver<WriterMsg>, needle: &str) -> String {
    let deadline = Instant::now() + SHELL_TIMEOUT;
    let mut output = String::new();
    while !output.contains(needle) {
        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(WriterMsg {
                event: SwarmEvent::WorkerOutput(p),
                ..
            }) => output.push_str(&p.data),
            Ok(_) => {}
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => {
                panic!("never saw {needle:?} in the worker's output: {output:?}")
            }
        }
    }
    output
}

/// Writes `data` to a worker as terminal input.
fn type_into(sink: &EventSink, registry: &WorkerRegistry, id: Uuid, data: &str) {
    do_worker_input(
        sink,
        registry,
        id,
        data.as_bytes(),
        InputSource::Terminal,
        Provenance::default(),
        None,
    )
    .expect("the worker accepts input");
}

/// Makes a freshly spawned default shell ready for input: on
/// Windows, answers the pseudoconsole's cursor-position query (see
/// the `pty` module doc), which xterm.js would otherwise answer.
fn attach_headless_terminal(sink: &EventSink, registry: &WorkerRegistry, id: Uuid) {
    if cfg!(windows) {
        type_into(sink, registry, id, "\x1b[1;1R");
    }
}

/// A command line for the default shell that prints `swarm-42-ok`
/// without that text appearing in the echoed input.
const fn marker_command() -> (&'static str, &'static str) {
    if cfg!(windows) {
        ("echo \"swarm-$(40+2)-ok\"\r", "swarm-42-ok")
    } else {
        ("echo swarm-$((40+2))-ok\r", "swarm-42-ok")
    }
}

// ── state transitions ────────────────────────────────────────────

#[test]
fn test_pause_then_resume_transition_and_emit_worker_state() {
    let registry = WorkerRegistry::new();
    let id = registry
        .register(make_handle(WorkerState::Running))
        .unwrap();
    let (sink, rx) = test_sink();
    let provenance = Provenance {
        origin_worker: Some(Uuid::new_v4()),
        cause_seq: Some(7),
    };

    do_pause_worker(&sink, &registry, id, provenance).unwrap();
    assert_eq!(registry.get_worker(&id).unwrap().state, WorkerState::Paused);
    let msg = rx.try_recv().unwrap();
    assert_eq!(msg.provenance.cause_seq, Some(7));
    assert_matches!(
        msg.event,
        SwarmEvent::WorkerState(WorkerStatePayload { worker_id, state: WorkerState::Paused }) if worker_id == id
    );

    do_resume_worker(&sink, &registry, id, Provenance::default()).unwrap();
    assert_eq!(
        registry.get_worker(&id).unwrap().state,
        WorkerState::Running
    );
    assert_matches!(
        rx.try_recv().unwrap().event,
        SwarmEvent::WorkerState(WorkerStatePayload {
            state: WorkerState::Running,
            ..
        })
    );
}

/// Emitting under the registry entry lock keeps event order equal to
/// mutation order: whichever of a pause and a shell exit mutates
/// last also emits last, so the final `worker_state` event always
/// names the worker's final state.
#[test]
fn test_pause_racing_shell_exit_emits_in_mutation_order() {
    let status = ExitStatus::with_exit_code(0);
    for _ in 0..500 {
        let registry = WorkerRegistry::new();
        let id = registry
            .register(make_handle(WorkerState::Running))
            .unwrap();
        let (sink, rx) = test_sink();
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|s| {
            s.spawn(|| {
                barrier.wait();
                let _ = do_pause_worker(&sink, &registry, id, Provenance::default());
            });
            s.spawn(|| {
                barrier.wait();
                on_shell_exit(&sink, &registry, id, &status);
            });
        });

        let last = rx
            .try_iter()
            .filter_map(|m| match m.event {
                SwarmEvent::WorkerState(p) => Some(p.state),
                _ => None,
            })
            .last()
            .expect("the exit always announces");
        assert_eq!(last, registry.get_worker(&id).unwrap().state);
        assert_eq!(last, WorkerState::Error, "an exit is never overwritten");
    }
}

#[test]
fn test_pause_rejects_a_worker_that_is_not_running() {
    for state in [WorkerState::Paused, WorkerState::Idle, WorkerState::Error] {
        let registry = WorkerRegistry::new();
        let id = registry.register(make_handle(state)).unwrap();
        let (sink, rx) = test_sink();

        let err = do_pause_worker(&sink, &registry, id, Provenance::default()).unwrap_err();
        assert_matches!(err, AppError::Ipc(_));
        assert!(err.to_string().contains(&format!("from {state}")), "{err}");
        assert_eq!(registry.get_worker(&id).unwrap().state, state, "unchanged");
        assert!(rx.try_recv().is_err(), "a refused pause emits nothing");
    }
}

#[test]
fn test_resume_rejects_a_worker_that_is_not_paused() {
    for state in [WorkerState::Running, WorkerState::Idle, WorkerState::Error] {
        let registry = WorkerRegistry::new();
        let id = registry.register(make_handle(state)).unwrap();
        let (sink, rx) = test_sink();

        let err = do_resume_worker(&sink, &registry, id, Provenance::default()).unwrap_err();
        assert!(err.to_string().contains(&format!("from {state}")), "{err}");
        assert_eq!(registry.get_worker(&id).unwrap().state, state, "unchanged");
        assert!(rx.try_recv().is_err(), "a refused resume emits nothing");
    }
}

#[test]
fn test_every_operation_reports_an_unknown_worker() {
    let registry = WorkerRegistry::new();
    let repo_locks = RepoLocks::new();
    let (sink, _rx) = test_sink();
    let id = Uuid::new_v4();
    let none = Provenance::default;

    assert_matches!(
        do_pause_worker(&sink, &registry, id, none()),
        Err(AppError::WorkerNotFound { .. })
    );
    assert_matches!(
        do_resume_worker(&sink, &registry, id, none()),
        Err(AppError::WorkerNotFound { .. })
    );
    assert_matches!(
        do_resize_worker(&registry, id, 24, 80),
        Err(AppError::WorkerNotFound { .. })
    );
    assert_matches!(
        do_worker_input(
            &sink,
            &registry,
            id,
            b"x",
            InputSource::Terminal,
            none(),
            None
        ),
        Err(AppError::WorkerNotFound { .. })
    );
    assert_matches!(
        do_kill_worker(&sink, &registry, &repo_locks, id, none()),
        Err(AppError::WorkerNotFound { .. })
    );
}

// ── input ────────────────────────────────────────────────────────

#[test]
fn test_worker_input_no_pty_writer() {
    let registry = WorkerRegistry::new();
    let id = registry
        .register(make_handle(WorkerState::Running))
        .unwrap();
    let (sink, _rx) = test_sink();

    let err = do_worker_input(
        &sink,
        &registry,
        id,
        b"hello",
        InputSource::Terminal,
        Provenance::default(),
        None,
    )
    .unwrap_err();
    assert!(err.to_string().contains("no PTY writer"), "{err}");
}

#[test]
fn test_worker_input_rejects_a_worker_whose_shell_exited() {
    let registry = WorkerRegistry::new();
    let (handle, buf) = make_handle_with_pty(WorkerState::Error);
    let id = registry.register(handle).unwrap();
    let (sink, rx) = test_sink();

    let err = do_worker_input(
        &sink,
        &registry,
        id,
        b"ls\n",
        InputSource::Tool,
        Provenance::default(),
        None,
    )
    .unwrap_err();
    assert!(err.to_string().contains("has exited"), "{err}");
    assert!(buf.lock().is_empty(), "nothing was written");
    assert!(rx.try_recv().is_err(), "nothing was recorded");
}

/// `do_worker_input` writes to the PTY, then emits a `worker_input`
/// event carrying the caller's provenance (tool-driven input).
#[test]
fn test_worker_input_writes_then_emits_stamped_event() {
    let registry = WorkerRegistry::new();
    let (handle, buf) = make_handle_with_pty(WorkerState::Running);
    let id = registry.register(handle).unwrap();
    let (sink, rx) = test_sink();
    let origin = Uuid::new_v4();

    do_worker_input(
        &sink,
        &registry,
        id,
        b"pnpm build\n",
        InputSource::Tool,
        Provenance {
            origin_worker: Some(origin),
            cause_seq: Some(41),
        },
        None,
    )
    .expect("write should succeed");

    assert_eq!(buf.lock().as_slice(), b"pnpm build\n");

    let msg = rx.recv().expect("worker_input message on writer channel");
    assert_eq!(msg.provenance.origin_worker, Some(origin));
    assert_eq!(msg.provenance.cause_seq, Some(41));
    let SwarmEvent::WorkerInput(p) = msg.event else {
        panic!("expected WorkerInput, got {:?}", msg.event);
    };
    assert_eq!(p.worker_id, id);
    assert_eq!(p.bytes, 11);
    assert_eq!(p.source, InputSource::Tool);
    // A line end reads as a space, then the trailing one is trimmed.
    assert_eq!(p.preview.as_deref(), Some("pnpm build"));
}

/// A writer whose PTY is gone: every write fails.
struct FailingWriter;

impl Write for FailingWriter {
    fn write(&mut self, _buf: &[u8]) -> io::Result<usize> {
        Err(io::ErrorKind::BrokenPipe.into())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// `worker_input` is emitted only after a successful write.
#[test]
fn test_worker_input_failed_write_emits_nothing() {
    let registry = WorkerRegistry::new();
    let id = registry
        .register(make_handle_with_writer(WorkerState::Running, FailingWriter))
        .unwrap();
    let (sink, rx) = test_sink();
    let err = do_worker_input(
        &sink,
        &registry,
        id,
        b"ls\n",
        InputSource::Tool,
        Provenance::default(),
        None,
    )
    .unwrap_err();
    assert_matches!(err, AppError::Ipc(_));
    assert!(rx.try_recv().is_err(), "a failed write records nothing");
}

/// Terminal input never carries a preview: human keystrokes are
/// recorded as a byte count only.
#[test]
fn test_worker_input_terminal_source_has_no_preview() {
    let registry = WorkerRegistry::new();
    let (handle, _buf) = make_handle_with_pty(WorkerState::Running);
    let id = registry.register(handle).unwrap();
    let (sink, rx) = test_sink();

    do_worker_input(
        &sink,
        &registry,
        id,
        b"super-secret-password\n",
        InputSource::Terminal,
        Provenance::default(),
        None,
    )
    .unwrap();

    let SwarmEvent::WorkerInput(p) = rx.recv().unwrap().event else {
        panic!("expected WorkerInput");
    };
    assert_eq!(p.preview, None, "terminal input must never carry a preview");
    assert_eq!(p.bytes, 22);
}

/// Line ends before the 120-character cut become spaces, so the preview
/// holds no control characters; the cut applies after that.
#[test]
fn test_worker_input_preview_flattens_line_ends_and_truncates() {
    let registry = WorkerRegistry::new();
    let (handle, _buf) = make_handle_with_pty(WorkerState::Running);
    let id = registry.register(handle).unwrap();
    let (sink, rx) = test_sink();

    let data = format!("{}\r\n{}", "a".repeat(10), "b".repeat(200)).into_bytes();

    do_worker_input(
        &sink,
        &registry,
        id,
        &data,
        InputSource::Automation,
        Provenance::default(),
        None,
    )
    .unwrap();

    let SwarmEvent::WorkerInput(p) = rx.recv().unwrap().event else {
        panic!("expected WorkerInput");
    };
    let preview = p.preview.expect("automation input carries a preview");
    assert_eq!(preview, format!("{}  {}", "a".repeat(10), "b".repeat(108)));
    assert_eq!(preview.chars().count(), 120);
    assert!(
        !preview.chars().any(char::is_control),
        "preview must hold no control characters, got: {preview:?}"
    );
}

/// Machine-issued input can carry a typed credential; the preview is
/// the only durable copy, so it is redacted before it is stamped.
#[test]
fn test_worker_input_preview_redacts_credentials() {
    let registry = WorkerRegistry::new();
    let (handle, _buf) = make_handle_with_pty(WorkerState::Running);
    let id = registry.register(handle).unwrap();
    let (sink, rx) = test_sink();

    do_worker_input(
        &sink,
        &registry,
        id,
        b"export K=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n",
        InputSource::Tool,
        Provenance::default(),
        None,
    )
    .unwrap();

    let SwarmEvent::WorkerInput(p) = rx.recv().unwrap().event else {
        panic!("expected WorkerInput");
    };
    let preview = p.preview.expect("tool input carries a preview");
    assert!(preview.contains("[REDACTED]"), "got: {preview:?}");
    assert!(!preview.contains("sk-ant-api03"), "got: {preview:?}");

    // CR and LF are word breaks: a key between them must be redacted
    // on the raw text.
    for (input, leak) in [
        (
            concat!("echo ok\rAKIA", "IOSFODNN7EXAMPLE\rls\r").as_bytes(),
            concat!("AKIA", "IOSFODNN7EXAMPLE"),
        ),
        (
            &b"cat <<EOF\nsk-proj-abcdefghijklmnopqrstuvwxyz\nEOF\n"[..],
            "sk-proj-",
        ),
    ] {
        do_worker_input(
            &sink,
            &registry,
            id,
            input,
            InputSource::Tool,
            Provenance::default(),
            None,
        )
        .unwrap();
        let SwarmEvent::WorkerInput(p) = rx.recv().unwrap().event else {
            panic!("expected WorkerInput");
        };
        let preview = p.preview.expect("tool input carries a preview");
        assert!(!preview.contains(leak), "got: {preview:?}");
    }
}

/// A writer that blocks until released, like a PTY whose
/// foreground program stopped reading its input.
struct BlockedWriter {
    entered: std::sync::mpsc::Sender<()>,
    release: Receiver<()>,
}

impl Write for BlockedWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let _ = self.entered.send(());
        let _ = self.release.recv();
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// A write blocked on a full PTY input queue must not hold the
/// registry's shard lock, or the kill that would unblock it could
/// never run.
#[test]
fn test_kill_is_not_blocked_by_an_input_write_in_progress() {
    let registry = WorkerRegistry::new();
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();
    let (entered_tx, entered) = channel();
    let (release, release_rx) = channel();
    let id = registry
        .register(make_handle_with_writer(
            WorkerState::Running,
            BlockedWriter {
                entered: entered_tx,
                release: release_rx,
            },
        ))
        .unwrap();

    std::thread::scope(|scope| {
        let writing = scope.spawn(|| {
            do_worker_input(
                &sink,
                &registry,
                id,
                b"a large paste",
                InputSource::Terminal,
                Provenance::default(),
                None,
            )
        });
        entered
            .recv_timeout(SHELL_TIMEOUT)
            .expect("the write started");

        let (killed_tx, killed) = channel();
        let (sink, registry, repo_locks) = (&sink, &registry, &repo_locks);
        scope.spawn(move || {
            let result = do_kill_worker(sink, registry, repo_locks, id, Provenance::default());
            killed_tx.send(result).unwrap();
        });
        let kill_result = killed.recv_timeout(Duration::from_secs(10));
        // Unblock the writer whatever happened, so the scope can end.
        release.send(()).unwrap();

        kill_result
            .expect("the kill must not wait for the blocked write")
            .expect("the kill succeeds");
        writing.join().unwrap().expect("the write itself completes");
    });

    assert_eq!(registry.count(), 0);
    assert!(
        queued_events(&rx)
            .iter()
            .any(|e| matches!(e, SwarmEvent::WorkerKilled(_)))
    );
}

// ── resize ───────────────────────────────────────────────────────

#[test]
fn test_resize_rejects_zero_dimensions_and_workers_without_a_pty() {
    let registry = WorkerRegistry::new();
    let id = registry
        .register(make_handle(WorkerState::Running))
        .unwrap();

    for (rows, cols) in [(0, 80), (24, 0)] {
        let err = do_resize_worker(&registry, id, rows, cols).unwrap_err();
        assert!(err.to_string().contains("at least 1"), "{err}");
    }
    let err = do_resize_worker(&registry, id, 24, 80).unwrap_err();
    assert!(err.to_string().contains("has no PTY"), "{err}");
}

// ── tracing never records env values ─────────────────────────────

const SECRET: &str = "sk-ant-super-secret-value-should-never-be-logged";

/// Runs `do_spawn_worker` with a secret-bearing env under a
/// subscriber that prints every event and every span's fields as
/// the span opens, and returns the spawn result and all output.
fn spawn_under_capture(shell: &str) -> (Result<Uuid, AppError>, String, WorkerRegistry) {
    let registry = WorkerRegistry::new();
    let repo_locks = RepoLocks::new();
    let (sink, _rx) = test_sink();
    let config = WorkerConfig {
        name: "Secret Bearer".to_owned(),
        shell: shell.to_owned(),
        env: [("ANTHROPIC_API_KEY".to_owned(), SECRET.to_owned())].into(),
        ..WorkerConfig::default()
    };

    let capture = capture_logs(tracing::Level::DEBUG, FmtSpan::NEW);
    let result = do_spawn_worker(&sink, &registry, &repo_locks, config, Provenance::default());
    let captured = capture.text();
    drop(capture);
    if let Ok(id) = result {
        do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();
    }
    (result, captured, registry)
}

/// `spawn_pty`'s span records `env_key_count`, never `env` values, so
/// nothing logged inside it, and no span-printing layer, can leak
/// per-profile API keys. Asserted with span fields printed, so the
/// test cannot pass vacuously.
#[test]
fn test_spawn_never_records_env_values_in_events_or_spans() {
    let (result, captured, _) = spawn_under_capture("");
    result.expect("the default shell spawns");
    assert!(
        !captured.contains(SECRET),
        "tracing output leaked an env value: {captured}"
    );
    assert!(
        captured.contains("spawn_pty") && captured.contains("env_key_count=1"),
        "spawn_pty's span (with its redacted fields) must have been printed: {captured}"
    );
    assert!(
        captured.contains("Secret Bearer"),
        "the spawn's redacted summary must have been printed: {captured}"
    );
}

/// A failed spawn logs `PTY spawn failed` in `do_spawn_worker`'s span,
/// after `spawn_pty`'s span (printed with its redacted fields) has
/// closed: still no secret.
#[test]
fn test_a_failed_spawn_never_records_env_values() {
    let (result, captured, registry) = spawn_under_capture("swarm-no-such-shell-xyz");
    assert_matches!(result, Err(AppError::PtySpawn(_)));
    assert!(
        captured.contains("PTY spawn failed"),
        "the failure must have been logged: {captured}"
    );
    assert!(
        !captured.contains(SECRET),
        "tracing output leaked an env value: {captured}"
    );
    assert_eq!(registry.count(), 0);
}

// ── real shells ──────────────────────────────────────────────────

/// On Windows the pseudoconsole outlives `spawn_pty`'s return: the
/// shell must be alive after the spawn and answer input.
#[test]
fn test_spawned_shell_stays_alive_and_answers_input() {
    let registry = WorkerRegistry::new();
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();

    let id = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        WorkerConfig::default(),
        Provenance::default(),
    )
    .expect("the default shell spawns");
    assert_matches!(
        next_event(&rx).event,
        SwarmEvent::WorkerSpawned(WorkerSpawnedPayload { worker_id, .. }) if worker_id == id
    );

    attach_headless_terminal(&sink, &registry, id);
    let (command, marker) = marker_command();
    type_into(&sink, &registry, id, command);
    wait_for_output(&rx, marker);

    let still_running = registry
        .workers
        .get(&id)
        .unwrap()
        .child
        .as_ref()
        .unwrap()
        .process
        .lock()
        .try_wait()
        .unwrap()
        .is_none();
    assert!(still_running, "the shell is still running after answering");
    assert_eq!(
        registry.get_worker(&id).unwrap().state,
        WorkerState::Running
    );

    do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();
}

/// The kill path reaps a shell whose output nobody reads (a stalled
/// output pump). macOS (XNU `proc_exit` -> `ttywait`) holds a dying
/// session leader until its terminal's output queue drains, with no
/// timeout, so without the kill path's drain `wait` never returns there.
/// Linux does not hold it, so this test passes there with or without the
/// drain: the `macos-26` CI leg is the run that proves it.
#[cfg(unix)]
#[test]
fn test_reap_returns_for_a_shell_whose_output_nobody_reads() {
    let id = Uuid::new_v4();
    let spawned = pty::spawn_pty(
        id,
        Some("/bin/sh"),
        "",
        &std::collections::HashMap::new(),
        PtySize::default(),
    )
    .expect("/bin/sh spawns on a PTY");
    // Held open and never read, like a pump that stopped reading.
    let _stalled_reader = spawned.reader;
    let mut writer = spawned.writer;
    // Builtins only, so the shell itself is what fills the output queue.
    pty::write_to_pty(
        writer.as_mut(),
        b"while :; do echo 0123456789abcdef0123456789abcdef0123456789abcdef; done\n",
    )
    .expect("the flood command is typed");

    let (master, mut child) = (spawned.master, spawned.child);
    let (done_tx, done) = channel();
    std::thread::spawn(move || {
        reap(child.as_mut(), master.as_ref(), id);
        done_tx.send(()).unwrap();
    });
    done.recv_timeout(SHELL_TIMEOUT)
        .expect("the kill path reaps the shell");
}

/// A killed worker's background job cannot keep its output pump running:
/// once the kill has reaped the shell, the pump stops at the job's next
/// output, so every sender of the event channel is gone. Only Linux fails
/// without that stop: macOS revokes the terminal when the shell exits,
/// which ends the pump by itself. The job is `yes`, which the hangup ends;
/// a shell's own echo loop survives it.
#[cfg(unix)]
#[test]
fn test_kill_ends_the_output_of_a_background_job() {
    let registry = WorkerRegistry::new();
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();
    let id = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        WorkerConfig {
            shell: "/bin/sh".to_owned(),
            ..WorkerConfig::default()
        },
        Provenance::default(),
    )
    .expect("/bin/sh spawns");
    type_into(&sink, &registry, id, "yes swarm-probe &\n");
    wait_for_output(&rx, "\nswarm-probe\r\nswarm-probe");

    do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();
    drop(sink);

    let deadline = Instant::now() + SHELL_TIMEOUT;
    loop {
        // Checked here because a flood never lets `recv_timeout` time out.
        let left = deadline
            .checked_duration_since(Instant::now())
            .expect("the output pump ends after the kill");
        match rx.recv_timeout(left) {
            Ok(_) => {}
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => panic!("the output pump outlived the kill"),
        }
    }
}

/// The PTY master is kept, so the terminal can be resized after the
/// spawn and the shell sees the new size.
#[test]
fn test_resize_reaches_the_shell() {
    let registry = WorkerRegistry::new();
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();
    let id = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        WorkerConfig::default(),
        Provenance::default(),
    )
    .unwrap();
    attach_headless_terminal(&sink, &registry, id);

    do_resize_worker(&registry, id, 33, 101).expect("resize succeeds");

    let size = registry
        .workers
        .get(&id)
        .unwrap()
        .child
        .as_ref()
        .unwrap()
        .master
        .lock()
        .get_size()
        .unwrap();
    assert_eq!((size.rows, size.cols), (33, 101));
    let (command, marker) = if cfg!(windows) {
        (
            "echo \"size-$([Console]::WindowHeight)x$([Console]::WindowWidth)\"\r",
            "size-33x101",
        )
    } else {
        ("echo size-$(stty size | tr ' ' x)\r", "size-33x101")
    };
    type_into(&sink, &registry, id, command);
    wait_for_output(&rx, marker);

    do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();
}

/// A shell that exits on its own moves its worker to `error`,
/// announced by a `worker_state` event; the worker then refuses input
/// and is still killable.
#[test]
fn test_a_shell_that_exits_on_its_own_marks_its_worker_errored() {
    let registry = WorkerRegistry::new();
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();
    let id = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        WorkerConfig::default(),
        Provenance::default(),
    )
    .unwrap();
    assert_matches!(next_event(&rx).event, SwarmEvent::WorkerSpawned(_));

    attach_headless_terminal(&sink, &registry, id);
    type_into(&sink, &registry, id, "exit\r");
    loop {
        match next_event(&rx).event {
            SwarmEvent::WorkerInput(_) => {}
            SwarmEvent::WorkerState(p) => {
                assert_eq!((p.worker_id, p.state), (id, WorkerState::Error));
                break;
            }
            other => panic!("unexpected event {other:?}"),
        }
    }
    assert_eq!(registry.get_worker(&id).unwrap().state, WorkerState::Error);
    assert_eq!(registry.aggregate_metrics().errored, 1);
    let err = do_worker_input(
        &sink,
        &registry,
        id,
        b"echo hi\r",
        InputSource::Terminal,
        Provenance::default(),
        None,
    )
    .unwrap_err();
    assert!(err.to_string().contains("has exited"), "{err}");

    do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();
    assert_matches!(next_event(&rx).event, SwarmEvent::WorkerKilled(_));
    assert_eq!(registry.count(), 0);
}

#[test]
fn test_spawn_without_repo_root_is_unisolated() {
    let registry = WorkerRegistry::new();
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();

    let config = WorkerConfig {
        name: "Plain Worker".to_owned(),
        ..WorkerConfig::default()
    };
    assert!(config.repo_root.is_none());
    let id = do_spawn_worker(&sink, &registry, &repo_locks, config, Provenance::default())
        .expect("an unisolated spawn succeeds");

    let info = registry.get_worker(&id).unwrap();
    assert!(info.worktree_path.is_none());
    assert!(info.branch.is_none());

    // `worker_spawned` says `none`, and no `worktree_created` follows
    // (it would have been emitted before the spawn returned).
    let events = queued_events(&rx);
    let [SwarmEvent::WorkerSpawned(p)] = events.as_slice() else {
        panic!("expected exactly worker_spawned, got {events:?}");
    };
    assert_eq!(p.isolation.as_deref(), Some("none"));
    // The event and the `list_workers` row name the same ConPTY build, so a
    // client that restores the worker from either knows it.
    assert_eq!(p.windows_build, pty::windows_build());
    assert_eq!(info.windows_build, pty::windows_build());

    do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();
}

// ── worktree isolation ───────────────────────────────────────────

/// The worktrees root of `repo`'s isolated workers, beside the
/// repository, so it is deleted together with it.
fn worktrees_of(repo: &TempRepo) -> PathBuf {
    repo.base().join("worktrees")
}

/// A registry whose isolated workers live under [`worktrees_of`]
/// instead of the real `~/.swarm/worktrees`.
fn registry_for(repo: &TempRepo) -> WorkerRegistry {
    let registry = WorkerRegistry::new();
    registry.config.write().worktrees_root = Some(worktrees_of(repo));
    registry
}

fn isolated_config(repo: &TempRepo, name: &str) -> WorkerConfig {
    WorkerConfig {
        name: name.to_owned(),
        repo_root: Some(repo.root().display().to_string()),
        ..WorkerConfig::default()
    }
}

/// Output lines of `git <args>` run in `repo`.
fn git_lines(repo: &Path, args: &[&str]) -> Vec<String> {
    String::from_utf8_lossy(&git_in(repo, args).stdout)
        .lines()
        .map(str::to_owned)
        .collect()
}

fn swarm_branches(repo: &Path) -> Vec<String> {
    git_lines(repo, &["branch", "--list", "swarm/*"])
}

/// Every `w-*` worktree directory under `worktrees`.
fn worktree_dirs(worktrees: &Path) -> Vec<PathBuf> {
    let Ok(repos) = std::fs::read_dir(worktrees) else {
        return Vec::new();
    };
    repos
        .flatten()
        .flat_map(|repo| {
            std::fs::read_dir(repo.path())
                .into_iter()
                .flatten()
                .flatten()
        })
        .map(|entry| entry.path())
        .collect()
}

/// `repo_root` that is not a git repository fails the whole spawn;
/// there is no fallback to an unisolated worker at `config.cwd`.
#[test]
fn test_spawn_hard_fails_when_repo_root_is_not_a_git_repo() {
    let (not_a_repo, _cleanup) = crate::test_support::temp_dir("not-a-repo");

    let registry = WorkerRegistry::new();
    registry.set_max_workers(1).unwrap();
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();
    let config = WorkerConfig {
        name: "Doomed Worker".to_owned(),
        repo_root: Some(not_a_repo.display().to_string()),
        isolation: WorkerIsolation::Worktree,
        ..WorkerConfig::default()
    };

    let result = do_spawn_worker(&sink, &registry, &repo_locks, config, Provenance::default());
    assert_matches!(result, Err(AppError::Git(_)));
    assert_eq!(registry.count(), 0, "nothing may be registered");
    assert!(rx.try_recv().is_err(), "nothing may be announced");
    assert!(
        registry.reserve().is_ok(),
        "the reserved slot was given back"
    );
}

/// `RegistryFull` is detected before any side effect, so a spawn at
/// capacity creates nothing: no worktree, branch or shell.
#[test]
fn test_spawn_at_capacity_creates_no_worktree_branch_or_shell() {
    let repo = TempRepo::new("lifecycle");
    let registry = registry_for(&repo);
    registry.set_max_workers(1).unwrap();
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();

    let first = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        isolated_config(&repo, "First"),
        Provenance::default(),
    )
    .unwrap();
    let before = queued_events(&rx).len();

    let second = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        isolated_config(&repo, "Second"),
        Provenance::default(),
    );
    assert_matches!(second, Err(AppError::RegistryFull { max: 1 }));

    assert_eq!(registry.count(), 1);
    assert_eq!(
        worktree_dirs(&worktrees_of(&repo)).len(),
        1,
        "no second worktree"
    );
    assert_eq!(swarm_branches(repo.root()).len(), 1, "no second branch");
    assert_eq!(
        git_lines(repo.root(), &["worktree", "list", "--porcelain"])
            .iter()
            .filter(|line| line.starts_with("worktree "))
            .count(),
        2,
        "the main worktree and the first worker's only"
    );
    assert_eq!(before, 2, "worker_spawned + worktree_created for the first");
    assert!(
        queued_events(&rx).is_empty(),
        "the refused spawn announced nothing"
    );

    do_kill_worker(&sink, &registry, &repo_locks, first, Provenance::default()).unwrap();
    assert_eq!(worktree_dirs(&worktrees_of(&repo)), [] as [PathBuf; 0]);
    assert_eq!(swarm_branches(repo.root()), [] as [&str; 0]);
}

/// The branch, the registry and the log see the same redacted name.
#[test]
fn test_a_secret_in_a_workers_name_reaches_neither_the_branch_nor_the_log() {
    let repo = TempRepo::new("lifecycle");
    let registry = registry_for(&repo);
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();
    let secret = "a".repeat(36);
    let config = isolated_config(&repo, &format!("fix ghp_{secret}"));
    let id = do_spawn_worker(&sink, &registry, &repo_locks, config, Provenance::default())
        .expect("spawned");

    let info = registry.get_worker(&id).unwrap();
    assert_eq!(info.name, "fix [REDACTED]");
    let shown = format!(
        "{:?} {:?} {:?}",
        info.branch,
        swarm_branches(repo.root()),
        queued_events(&rx)
    );
    assert!(
        shown.contains("swarm/fix-redacted") && !shown.contains(&secret),
        "{shown}"
    );
    do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();
}

/// A shell that cannot start rolls back the worktree it was going to
/// run in, including its branch, and gives the reserved slot back.
#[test]
fn test_failed_shell_spawn_rolls_back_worktree_branch_and_slot() {
    let repo = TempRepo::new("lifecycle");
    let registry = registry_for(&repo);
    registry.set_max_workers(1).unwrap();
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();

    let result = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        WorkerConfig {
            shell: "swarm-no-such-shell-xyz".to_owned(),
            ..isolated_config(&repo, "Broken Shell")
        },
        Provenance::default(),
    );
    assert_matches!(result, Err(AppError::PtySpawn(_)));
    assert_eq!(registry.count(), 0);
    assert!(
        worktree_dirs(&worktrees_of(&repo)).is_empty(),
        "worktree rolled back"
    );
    assert!(swarm_branches(repo.root()).is_empty(), "branch rolled back");
    assert!(rx.try_recv().is_err(), "nothing was announced");

    let id = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        WorkerConfig::default(),
        Provenance::default(),
    )
    .expect("the only slot is free again");
    do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();
}

/// End to end: an isolated worker gets its worktree and branch,
/// `worktree_created` describes them, and a clean kill removes the
/// worktree (`worktree_removed` `removed`) before `worker_killed`.
#[test]
fn test_spawn_and_kill_isolated_worker_full_cycle() {
    let repo = TempRepo::new("lifecycle");
    let registry = registry_for(&repo);
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();

    let id = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        isolated_config(&repo, "Research Agent"),
        Provenance::default(),
    )
    .expect("an isolated spawn succeeds against a real git repo");

    let info = registry.get_worker(&id).unwrap();
    let worktree_path = info.worktree_path.clone().expect("worktree_path is set");
    assert!(Path::new(&worktree_path).starts_with(worktrees_of(&repo)));
    assert!(worktree_path.contains("w-"));
    let branch = info.branch.expect("branch is set");
    assert!(branch.starts_with("swarm/research-agent-"));
    assert!(Path::new(&worktree_path).join("README.md").exists());

    let SwarmEvent::WorkerSpawned(spawned) = next_event(&rx).event else {
        panic!("expected worker_spawned");
    };
    assert_eq!(spawned.isolation.as_deref(), Some("worktree"));
    let SwarmEvent::WorktreeCreated(created) = next_event(&rx).event else {
        panic!("expected worktree_created");
    };
    assert_eq!(created.worker_id, id);
    assert_eq!(created.worktree_path, worktree_path);
    assert_eq!(created.branch, branch);
    assert_ne!(created.base_commit, "");

    do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();

    let SwarmEvent::WorktreeRemoved(removed) = next_event(&rx).event else {
        panic!("expected worktree_removed before worker_killed");
    };
    assert_eq!(removed.disposition, "removed");
    assert_eq!(removed.worktree_path, worktree_path);
    assert!(removed.reason.is_none());
    assert_matches!(
        next_event(&rx).event,
        SwarmEvent::WorkerKilled(WorkerKilledPayload { worker_id }) if worker_id == id
    );
    assert!(
        !Path::new(&worktree_path).exists(),
        "a clean worktree is removed from disk on kill"
    );
}

/// A clean kill whose branch tip is still the base commit (no
/// commits made) also deletes the branch, so `swarm/*` branches do
/// not pile up in the user's repository.
#[test]
fn test_kill_deletes_unchanged_isolation_branch() {
    let repo = TempRepo::new("lifecycle");
    let registry = registry_for(&repo);
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();

    let id = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        isolated_config(&repo, "Clean Agent"),
        Provenance::default(),
    )
    .unwrap();
    let branch = registry.get_worker(&id).unwrap().branch.unwrap();
    assert!(git::repo::rev_parse(repo.root(), &branch).is_ok());

    do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();

    let removed = queued_events(&rx).into_iter().find_map(|e| match e {
        SwarmEvent::WorktreeRemoved(p) => Some(p),
        _ => None,
    });
    assert_eq!(removed.unwrap().disposition, "removed");
    assert!(
        git::repo::rev_parse(repo.root(), &branch).is_err(),
        "an unchanged isolation branch is deleted after a clean kill"
    );
}

/// A worker that committed in its worktree keeps its branch: the
/// commit leaves the tree clean (disposition `removed`), but the tip
/// has moved past the base commit. The commit is also merged into the
/// repo root's HEAD, so `git branch -d` alone would not keep it.
#[test]
fn test_kill_retains_diverged_isolation_branch() {
    let repo = TempRepo::new("lifecycle");
    let registry = registry_for(&repo);
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();

    let id = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        isolated_config(&repo, "Committing Agent"),
        Provenance::default(),
    )
    .unwrap();
    let info = registry.get_worker(&id).unwrap();
    let branch = info.branch.unwrap();
    let worktree = PathBuf::from(info.worktree_path.unwrap());

    std::fs::write(worktree.join("agent-output.txt"), "real work").unwrap();
    git_lines(&worktree, &["add", "-A"]);
    git_lines(&worktree, &["commit", "-m", "agent work"]);
    // Fast-forward the repo root's HEAD onto the worker's commit:
    // `git branch -d` would now delete the branch, so only the
    // tip-vs-base check can keep it.
    git_lines(repo.root(), &["merge", "--ff-only", branch.as_str()]);

    do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();

    let removed = queued_events(&rx).into_iter().find_map(|e| match e {
        SwarmEvent::WorktreeRemoved(p) => Some(p),
        _ => None,
    });
    assert_eq!(removed.unwrap().disposition, "removed");
    assert!(
        git::repo::rev_parse(repo.root(), &branch).is_ok(),
        "a diverged isolation branch must not be deleted"
    );
}

/// A failed unlock is reported as `failed` and the removal is not
/// attempted.
#[test]
fn test_kill_reports_failed_when_unlock_fails() {
    let repo = TempRepo::new("lifecycle");
    let registry = registry_for(&repo);
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();

    let id = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        isolated_config(&repo, "Unlock Fail Agent"),
        Provenance::default(),
    )
    .unwrap();
    let worktree_path = registry.get_worker(&id).unwrap().worktree_path.unwrap();

    // Unlock out of band first, so git reports "not locked".
    git::worktree::unlock(repo.root(), Path::new(&worktree_path)).unwrap();

    do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();

    let removed = queued_events(&rx).into_iter().find_map(|e| match e {
        SwarmEvent::WorktreeRemoved(p) => Some(p),
        _ => None,
    });
    let removed = removed.expect("worktree_removed is emitted");
    assert_eq!(removed.disposition, "failed");
    assert!(removed.reason.is_some());
    assert!(
        Path::new(&worktree_path).exists(),
        "remove() was never attempted"
    );
}

/// A worktree whose `.git` leads to another repository, or that has none, stays as
/// it is with its branch, no git runs in it, and the kill succeeds.
#[test]
fn test_kill_leaves_a_worktree_that_belongs_to_its_repository_no_more() {
    for is_led_away in [true, false] {
        let repo = TempRepo::new("lifecycle");
        let registry = registry_for(&repo);
        let repo_locks = RepoLocks::new();
        let (sink, rx) = test_sink();
        let config = isolated_config(&repo, "Astray Agent");
        let id = do_spawn_worker(&sink, &registry, &repo_locks, config, Provenance::default());
        let id = id.unwrap();
        let info = registry.get_worker(&id).unwrap();
        let worktree = PathBuf::from(info.worktree_path.unwrap());
        let led = is_led_away.then(|| lead_astray(&worktree));
        if !is_led_away {
            std::fs::remove_file(worktree.join(".git")).unwrap();
        }

        do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();

        let events = queued_events(&rx);
        let removed = events.iter().find_map(|event| match event {
            SwarmEvent::WorktreeRemoved(removed) => Some(removed),
            _ => None,
        });
        let removed = removed.expect("worktree_removed is emitted");
        assert_eq!(removed.disposition, "preserved_astray");
        assert_eq!(
            removed.reason.as_deref(),
            Some(&*git::belongs::Astray::GitFile.to_string())
        );
        assert_eq!(removed.head_commit, None);
        assert_matches!(events.last(), Some(SwarmEvent::WorkerKilled(_)));
        assert!(worktree.join("README.md").exists());
        assert!(git::repo::rev_parse(repo.root(), &info.branch.unwrap()).is_ok());
        let listed = git_lines(repo.root(), &["worktree", "list", "--porcelain"]);
        let is_locked = listed.iter().any(|line| line.starts_with("locked "));
        assert!(is_locked, "a prune must not take the entry: {listed:?}");
        let ran = led.is_some_and(|(_other, marker)| marker.exists());
        assert!(!ran, "a program of the other repository ran");
    }
}

/// Git looks into a repository that it does not know before it refuses to remove the
/// worktree, and on Windows that can be on another machine. This machine is the one
/// it names here.
#[cfg(windows)]
#[test]
fn test_kill_leaves_a_worktree_that_holds_a_way_to_another_machine() {
    let repo = TempRepo::new("lifecycle");
    let registry = registry_for(&repo);
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();
    let config = isolated_config(&repo, "Away Agent");
    let id = do_spawn_worker(&sink, &registry, &repo_locks, config, Provenance::default());
    let info = registry.get_worker(&id.unwrap()).unwrap();
    let worktree = PathBuf::from(info.worktree_path.unwrap());
    let away = "gitdir: //localhost/swarm-no-such-share/x\n";
    crate::git::test_support::write_file(&worktree, "n/.git", away);

    do_kill_worker(
        &sink,
        &registry,
        &repo_locks,
        info.id,
        Provenance::default(),
    )
    .unwrap();

    let removed = queued_events(&rx)
        .into_iter()
        .find_map(|event| match event {
            SwarmEvent::WorktreeRemoved(removed) => Some(removed),
            _ => None,
        });
    let removed = removed.expect("worktree_removed is emitted");
    assert_eq!(removed.disposition, "preserved_astray");
    assert_eq!(
        removed.reason.as_deref(),
        Some(
            "The Repository In `n` Leads Git To Another Machine, `localhost` — Move Its `.git` Out Of The Worktree, Then Refresh."
        )
    );
    assert!(worktree.join("README.md").exists());
    let listed = git_lines(repo.root(), &["worktree", "list", "--porcelain"]);
    assert!(listed.iter().any(|line| line.starts_with("locked ")));
}

/// A hook of the repository runs before the worktree is locked, and here it locks the
/// worktree itself and leads its entry to another repository, where the removal would
/// have git ask for changes. So the spawn fails, and the rollback leaves all as it is.
#[test]
fn test_the_rollback_of_a_spawn_runs_no_git_in_a_worktree_that_was_led_away() {
    let repo = TempRepo::new("lifecycle-hook");
    let theirs = TempRepo::new("lifecycle-theirs");
    let marker = arm(&theirs, theirs.root());
    let leads = theirs.root().join(".git").display().to_string();
    let hook = format!(
        "#!/bin/sh\ngit worktree lock .\necho '{}' > \"$(git rev-parse --git-dir)/commondir\"\n",
        leads.replace('\\', "/")
    );
    install_hook(&repo, "post-checkout", &hook);
    let registry = registry_for(&repo);
    let (sink, _rx) = test_sink();
    let config = isolated_config(&repo, "Hooked Agent");
    let failed = do_spawn_worker(
        &sink,
        &registry,
        &RepoLocks::new(),
        config,
        Provenance::default(),
    );

    let told = failed.unwrap_err().to_string();
    assert!(told.contains("git worktree lock failed"), "{told}");
    let kept = worktree_dirs(&worktrees_of(&repo));
    assert_eq!(kept.len(), 1);
    assert!(kept[0].join("README.md").exists());
    assert_eq!(swarm_branches(repo.root()).len(), 1);
    let listed = git_lines(repo.root(), &["worktree", "list", "--porcelain"]);
    assert!(listed.iter().any(|line| line == "locked"), "{listed:?}");
    assert!(!marker.exists(), "a program of the other repository ran");
}

/// A person can take the worktree of one worker for the folder of another. The new
/// one begins at its commit and is of the repository that the first one is of, so
/// nothing that the first agent writes later is obeyed for it.
#[test]
fn test_a_worker_from_another_ones_worktree_is_of_its_repository() {
    let repo = TempRepo::new("lifecycle-next");
    let registry = registry_for(&repo);
    let repo_locks = RepoLocks::new();
    let (sink, _rx) = test_sink();
    let spawn = |folder: &str| {
        let config = WorkerConfig {
            repo_root: Some(folder.to_owned()),
            ..isolated_config(&repo, "Agent")
        };
        let id = do_spawn_worker(&sink, &registry, &repo_locks, config, Provenance::default())?;
        registry.get_worker(&id)
    };
    let first = spawn(&repo.root().display().to_string()).unwrap();
    let folder = first.worktree_path.unwrap();
    let commit = ["commit", "-q", "--allow-empty", "-m", "of the first"];
    git_in(Path::new(&folder), &commit);
    let next = spawn(&folder).unwrap();
    assert_eq!(next.repo_root, first.repo_root);
    let head = git::repo::head_sha(Path::new(&folder)).unwrap();
    assert_eq!(next.base_commit, Some(head));

    let (_other, marker) = lead_astray(Path::new(&folder));
    let before = worktree_dirs(&worktrees_of(&repo));
    let refused = spawn(&folder).unwrap_err().to_string();
    assert_eq!(refused, git::belongs::Astray::GitFile.to_string());
    assert_eq!(worktree_dirs(&worktrees_of(&repo)), before);
    let end = |id| do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default());
    end(next.id).unwrap();
    assert_eq!(
        worktree_dirs(&worktrees_of(&repo)),
        [PathBuf::from(&folder)]
    );
    end(first.id).unwrap();
    assert!(!marker.exists(), "a program of the other repository ran");
}

/// A worktree that somebody deleted is told as git tells it.
#[test]
fn test_a_worktree_that_is_gone_is_not_called_changed() {
    let repo = TempRepo::new("lifecycle-gone");
    let worktree = repo.add_worktree("wt", "swarm/gone");
    let (root, id) = (repo.root(), Uuid::new_v4());
    git::worktree::lock(root, &worktree, "swarm worker").unwrap();
    std::fs::remove_dir_all(&worktree).unwrap();
    let locks = RepoLocks::new();
    let (told, head, _) = remove_worktree(&locks, id, root, &worktree, "swarm/gone", None);
    assert_ne!(told, WorktreeDisposition::PreservedAstray);
    assert_eq!(head, None);
}

/// Preserve-on-dirty through the real kill path: a worktree with
/// uncommitted work survives the kill (`preserved_dirty`, with git's
/// refusal as the reason), and so does the work.
#[test]
fn test_kill_preserves_dirty_worktree_instead_of_deleting_it() {
    let repo = TempRepo::new("lifecycle");
    let registry = registry_for(&repo);
    let repo_locks = RepoLocks::new();
    let (sink, rx) = test_sink();

    let id = do_spawn_worker(
        &sink,
        &registry,
        &repo_locks,
        isolated_config(&repo, "Dirty Agent"),
        Provenance::default(),
    )
    .unwrap();
    let worktree = PathBuf::from(registry.get_worker(&id).unwrap().worktree_path.unwrap());
    std::fs::write(worktree.join("scratch.txt"), "uncommitted agent output").unwrap();

    do_kill_worker(&sink, &registry, &repo_locks, id, Provenance::default()).unwrap();

    let removed = queued_events(&rx).into_iter().find_map(|e| match e {
        SwarmEvent::WorktreeRemoved(p) => Some(p),
        _ => None,
    });
    let removed = removed.expect("worktree_removed is emitted");
    assert_eq!(removed.disposition, "preserved_dirty");
    assert!(
        removed.reason.is_some(),
        "preserved_dirty carries git's refusal"
    );
    assert!(
        worktree.join("scratch.txt").exists(),
        "Swarm never force-removes"
    );
}

// -- stamped_preview: the redactor must read what the shell reads ---------

/// Backspace edits the line the shell receives, so the preview is
/// withheld rather than guessed.
#[test]
fn test_preview_withheld_when_credential_edited_with_backspace() {
    for input in [
        // Stripping BS leaves a redactable token; the shell sees a shorter one.
        &b"echo sk-ant-XX\x08\x08api03-abcdefghijklmnopqrstuvwx\n"[..],
        // A space-BS pair erases itself: the shell sees one whole key, the
        // stripped text a space-split fragment no pattern matches.
        b"echo sk-ant-api03 \x08-abcdefghijklmnopqrstuvwx\n",
    ] {
        assert_eq!(stamped_preview(input), "[preview withheld: line editing]");
    }
}

/// DEL anywhere withholds the whole preview, even with no credential.
#[test]
fn test_preview_withheld_on_del() {
    assert_eq!(
        stamped_preview(b"ls -la\x7f\x7f"),
        "[preview withheld: line editing]"
    );
}

/// Any control other than CR or LF withholds the whole preview: the shell
/// or terminal acts on it, so the stored text cannot show what arrives.
#[test]
fn test_preview_withheld_on_any_line_editing_control() {
    let key = "api03-abcdefghijklmnopqrstuvwx";
    let inputs = [
        // readline Ctrl-A, then a key typed before the cursor jump
        format!("{key}\x01echo sk-ant-\r"),
        // left arrows and Ctrl-B walk the cursor back over the key
        format!("{key}{}echo sk-ant-\r", "\x1b[D".repeat(24)),
        format!("{key}{}echo sk-ant-\r", "\x02".repeat(24)),
        // tab inside the key, and as the word break before a split AWS key
        "echo sk-ant-api03\t-abcdefghijklmnopqrstuvwx\n".to_owned(),
        "x\tAKIAIOSF\u{200B}ODNN7EXAMPLE".to_owned(),
        // CSI, CSI cut off by ESC, CSI cut off by a non-ASCII char
        "export K=sk-ant-api03\x1b[31m-abcdefghijklmnopqrstuvwx\n".to_owned(),
        "export K=sk-ant-api03\x1b[\x1b]0;t\x07-abcdefghijklmnopqrstuvwx\n".to_owned(),
        "export K=sk-ant-api03\x1b[é-abcdefghijklmnopqrstuvwx\n".to_owned(),
        // three-character ESC sequence, DCS ended at BEL then ST
        "export K=sk-ant-api03\x1b(=-abcdefghijklmnopqrstuvwx\n".to_owned(),
        "export K=sk-ant-api03\x1bPq\x07;\x1b\\-abcdefghijklmnopqrstuvwx\n".to_owned(),
        // 8-bit C1 forms: CSI with `;` parameters, OSC ended by ST
        "export K=sk-ant-api03\u{9b}1;31m-abcdefghijklmnopqrstuvwx\n".to_owned(),
        "export K=sk-ant-api03\u{9d}0;t\u{9c}-abcdefghijklmnopqrstuvwx\n".to_owned(),
        // ESC directly before the key
        "export K=\x1bsk-ant-api03-abcdefghijklmnopqrstuvwx\n".to_owned(),
    ];
    assert_eq!(inputs.len(), 13);
    for input in &inputs {
        assert_eq!(
            stamped_preview(input.as_bytes()),
            "[preview withheld: line editing]",
            "input: {input:?}"
        );
    }
}

/// Every code point that renders as nothing can split a token the
/// terminal shows whole, not just the common zero-width ones.
#[test]
fn test_preview_redacts_credential_split_by_any_invisible_code_point() {
    for splitter in [
        '\u{00AD}',
        '\u{034F}',
        '\u{061C}',
        '\u{180E}',
        '\u{206A}',
        '\u{FE0F}',
        '\u{E0041}',
        '\u{E0100}',
    ] {
        let input = format!("echo ghp_abcdefghij{splitter}klmnopqrstuvwxyz0123\n");
        assert_eq!(
            stamped_preview(input.as_bytes()),
            "echo [REDACTED]",
            "splitter: U+{:04X}",
            u32::from(splitter)
        );
    }
    // The LF is the word break the AWS pattern needs; stripping it would
    // glue `x` to the key and hide the match.
    assert_eq!(
        stamped_preview("echo x\nAKIAIOSF\u{200B}ODNN7EXAMPLE\n".as_bytes()),
        "echo x [REDACTED]"
    );
}

/// CR and LF read as spaces, so they stay word breaks, and the 120-char
/// cut follows redaction: a key straddling it is masked whole.
#[test]
fn test_preview_line_ends_read_as_spaces_and_cut_follows_redaction() {
    assert_eq!(
        stamped_preview(b"cd web\rpnpm build\r\n"),
        "cd web pnpm build"
    );
    for pad in [100, 110, 115, 119] {
        let padding = "a".repeat(pad);
        let input = format!("{padding}sk-ant-api03-abcdefghijklmnopqrstuvwx tail");
        let want: String = format!("{padding}[REDACTED] tail")
            .chars()
            .take(120)
            .collect();
        assert_eq!(stamped_preview(input.as_bytes()), want, "pad: {pad}");
    }
}

/// A zero-width or bidi format character is not `is_control`, yet it
/// splits a token the terminal shows whole.
#[test]
fn test_preview_redacts_credential_split_by_format_character() {
    for splitter in ['\u{200B}', '\u{202E}', '\u{2060}', '\u{2066}', '\u{FEFF}'] {
        let input = format!("echo ghp_abcdefghij{splitter}klmnopqrstuvwxyz0123\n");
        let preview = stamped_preview(input.as_bytes());
        assert!(preview.contains("[REDACTED]"), "got: {preview:?}");
        assert!(!preview.contains("ghp_"), "got: {preview:?}");
        assert!(!preview.contains("klmnop"), "got: {preview:?}");
    }
}

/// Positive control: a plain credential is redacted, plain text is
/// untouched, and the cut is 120 characters after redaction.
#[test]
fn test_preview_plain_credential_redacted_and_plain_text_unchanged() {
    let preview = stamped_preview(b"export K=sk-ant-api03-abcdefghijklmnopqrstuvwx");
    assert_eq!(preview, "export K=[REDACTED]");
    assert_eq!(
        stamped_preview(b"pnpm build --filter web"),
        "pnpm build --filter web"
    );
    assert_eq!(
        stamped_preview("a".repeat(300).as_bytes()).chars().count(),
        120
    );
}

/// A running worker, what is queued for the log, and what reached its PTY.
struct InputFixture {
    sink: EventSink,
    events: Receiver<WriterMsg>,
    registry: WorkerRegistry,
    id: WorkerId,
    written: Arc<Mutex<Vec<u8>>>,
}

fn input_fixture() -> InputFixture {
    let (sink, events) = test_sink();
    let registry = WorkerRegistry::new();
    let (handle, written) = make_handle_with_pty(WorkerState::Running);
    let id = registry.register(handle).unwrap();
    InputFixture {
        sink,
        events,
        registry,
        id,
        written,
    }
}

fn input_events(events: &Receiver<WriterMsg>) -> usize {
    queued_events(events)
        .iter()
        .filter(|event| matches!(event, SwarmEvent::WorkerInput(_)))
        .count()
}

/// Two windows show one terminal, and both answer the program's question.
#[test]
fn test_an_answer_to_the_same_output_is_written_once() {
    let InputFixture {
        sink,
        events,
        registry,
        id,
        written,
    } = input_fixture();
    let answer = |seq, index| {
        do_worker_input(
            &sink,
            &registry,
            id,
            b"\x1b[1;1R",
            InputSource::Terminal,
            Provenance::default(),
            Some(Answers { seq, index }),
        )
        .unwrap();
    };
    answer(7, 0);
    answer(7, 0); // the other window
    answer(7, 1); // a second question in the same output
    answer(6, 0); // a window that is behind
    answer(9, 0);
    assert_eq!(written.lock().as_slice(), b"\x1b[1;1R\x1b[1;1R\x1b[1;1R");
    assert_eq!(input_events(&events), 3, "what was not written is no input");

    // What a person types is never an answer, however often it is the same.
    for _ in 0..2 {
        do_worker_input(
            &sink,
            &registry,
            id,
            b"y",
            InputSource::Terminal,
            Provenance::default(),
            None,
        )
        .unwrap();
    }
    assert!(written.lock().ends_with(b"yy"));
}

#[test]
fn test_the_answers_of_a_worker_go_with_it() {
    let InputFixture { registry, id, .. } = input_fixture();
    assert!(registry.claim_answer(&id, Answers { seq: 7, index: 0 }));
    registry.remove_worker(&id).unwrap();
    assert!(registry.claim_answer(&id, Answers { seq: 1, index: 0 }));
}

/// An answer is claimed when it can be written and not before: one that claims
/// first and then waits for the writer lets a later answer go ahead of it.
#[test]
fn test_an_answer_that_waits_for_the_writer_has_claimed_nothing() {
    let InputFixture {
        sink,
        registry,
        id,
        written,
        ..
    } = input_fixture();
    let writer = registry.workers.get(&id).unwrap().pty_writer.clone();
    let writer = writer.unwrap();
    let answers = Answers { seq: 7, index: 0 };
    std::thread::scope(|scope| {
        let held = writer.lock();
        let nobody_waits = Arc::strong_count(&writer);
        scope.spawn(|| {
            let from = Provenance::default();
            let source = InputSource::Terminal;
            do_worker_input(&sink, &registry, id, b"late", source, from, Some(answers)).unwrap();
        });
        while Arc::strong_count(&writer) == nobody_waits {
            std::thread::yield_now();
        }
        // It holds the writer now, and has one step to go to the lock.
        std::thread::sleep(Duration::from_millis(50));
        assert!(registry.claim_answer(&id, answers), "still free");
        drop(held);
    });
    assert!(written.lock().is_empty(), "somebody else had answered");
}

#[test]
fn test_windows_that_answer_at_the_same_time_write_one_answer() {
    let InputFixture {
        sink,
        events,
        registry,
        id,
        written,
    } = input_fixture();
    let barrier = std::sync::Barrier::new(8);
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                for seq in 1..=50 {
                    barrier.wait();
                    do_worker_input(
                        &sink,
                        &registry,
                        id,
                        format!("{seq};").as_bytes(),
                        InputSource::Terminal,
                        Provenance::default(),
                        Some(Answers { seq, index: 0 }),
                    )
                    .unwrap();
                }
            });
        }
    });
    let once: Vec<_> = (1..=50).map(|seq| format!("{seq};")).collect();
    assert_eq!(
        String::from_utf8(written.lock().clone()).unwrap(),
        once.concat()
    );
    assert_eq!(input_events(&events), 50);
}
