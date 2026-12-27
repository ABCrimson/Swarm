//! The `claude` child process: binary resolution, stdin writer, spawn,
//! reap and the `initialize` handshake.

use std::ffi::OsStr;
use std::io::Write;
use std::mem::DropGuard;
use std::path::{Path, PathBuf};
use std::process::ExitStatus;
use std::sync::Arc;

use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use super::tier::child_env;
use super::wire::{self, ControlResponse, Inbound, InitializeResponse};
use super::{EXIT_POLL_INTERVAL, SHUTDOWN_GRACE};
use crate::agent::child_leases::ChildLease;
use crate::agent::delivery::{self, Delivery};
use crate::agent::is_executable_file;
use crate::error::AppError;
use crate::worker::proc::{PipedHandle, StderrTail, TreeChild, spawn_piped, write_to_piped};

// ── Binary resolution ────────────────────────────────────────────────

/// Where an npm install of `@anthropic-ai/claude-code` keeps the real
/// executable, relative to the directory holding its `claude.cmd` shim:
/// the package's `bin` entry is `"claude": "bin/claude.exe"`.
const NPM_CLAUDE_EXE: [&str; 5] = [
    "node_modules",
    "@anthropic-ai",
    "claude-code",
    "bin",
    "claude.exe",
];

/// The executable to start for `program`. An absolute `program` is used
/// as given; any other name with a directory in it is refused (`None`).
/// A bare name is looked up in the ABSOLUTE entries of `path` only, in
/// order: a relative or empty entry would resolve against the child's
/// working directory, the repo, once the spawn changes into it (Unix
/// changes directory before its `PATH` search). The current directory is
/// never searched.
///
/// With `windows`, a directory matches on `<program>.exe`, or, for
/// `claude`, on an npm `claude.cmd` shim whose package executable
/// ([`NPM_CLAUDE_EXE`]) exists, which is returned instead of the shim.
/// Otherwise a directory matches on an executable file named `program`.
/// Touches the file system: call it off the async threads.
pub(super) fn resolve_program(
    program: &str,
    path: Option<&OsStr>,
    windows: bool,
) -> Option<PathBuf> {
    let given = Path::new(program);
    if given.is_absolute() {
        return Some(given.to_path_buf());
    }
    if given.components().count() != 1 {
        return None;
    }
    std::env::split_paths(path?)
        .filter(|dir| dir.is_absolute())
        .find_map(|dir| program_in(&dir, program, windows))
}

/// `program` in `dir` under [`resolve_program`]'s matching rules.
fn program_in(dir: &Path, program: &str, windows: bool) -> Option<PathBuf> {
    if !windows {
        let candidate = dir.join(program);
        return is_executable_file(&candidate).then_some(candidate);
    }
    let exe = dir.join(format!("{program}.exe"));
    if exe.is_file() {
        return Some(exe);
    }
    let npm_exe = NPM_CLAUDE_EXE
        .iter()
        .fold(dir.to_path_buf(), |path, part| path.join(part));
    (program == "claude" && dir.join("claude.cmd").is_file() && npm_exe.is_file())
        .then_some(npm_exe)
}

// ── Child process plumbing ───────────────────────────────────────────

/// One line bound for the child's stdin, with an optional completion
/// signal for callers that need to know the write landed, and the
/// [`Delivery`] of a line that may be voided before it is written.
struct StdinFrame {
    line: String,
    delivery: Option<Arc<Delivery>>,
    ack: Option<oneshot::Sender<Result<(), String>>>,
}

/// Owns the child's stdin on a dedicated OS thread. Writes are blocking
/// syscalls that can stall for as long as the child leaves its pipe
/// full, so none of them ever runs on a Tokio worker; callers only queue
/// lines. Closing the queue ([`Self::close`]) lets the thread write what
/// is left and drop stdin, which the CLI reads as EOF. Killing the child
/// unblocks a stuck write with a broken-pipe error, which ends the thread.
pub(super) struct StdinWriter {
    queue: parking_lot::Mutex<Option<mpsc::UnboundedSender<StdinFrame>>>,
}

impl StdinWriter {
    pub(super) fn start(mut stdin: Box<dyn Write + Send>) -> std::io::Result<Self> {
        let (queue, mut frames) = mpsc::unbounded_channel::<StdinFrame>();
        std::thread::Builder::new()
            .name("claude-code-stdin".to_owned())
            .spawn(move || {
                while let Some(StdinFrame {
                    line,
                    delivery,
                    ack,
                }) = frames.blocking_recv()
                {
                    if delivery.as_ref().is_some_and(|delivery| !delivery.begin()) {
                        if let Some(ack) = ack {
                            ack.send(Err(delivery::WITHDRAWN.to_owned())).ok();
                        }
                        continue;
                    }
                    let written = write_to_piped(stdin.as_mut(), line.as_bytes())
                        .map_err(|error| format!("{error:#}"));
                    let failed = written.is_err();
                    // Before the acknowledgement, so whoever it wakes finds
                    // the outcome here.
                    if let Some(delivery) = delivery {
                        delivery.finish(!failed);
                    }
                    if let Some(ack) = ack {
                        // The caller may have stopped waiting; the write
                        // happened (or failed) either way.
                        ack.send(written).ok();
                    }
                    if failed {
                        break;
                    }
                }
            })?;
        Ok(Self {
            queue: parking_lot::Mutex::new(Some(queue)),
        })
    }

    fn enqueue(&self, frame: StdinFrame) -> bool {
        self.queue
            .lock()
            .as_ref()
            .is_some_and(|queue| queue.send(frame).is_ok())
    }

    /// Queues `line` without waiting for the write. The reader task uses
    /// only this: it must never wait on stdin, or a child blocked writing
    /// stdout while not reading stdin would deadlock the pair.
    pub(super) fn send(&self, line: String) -> bool {
        self.enqueue(StdinFrame {
            line,
            delivery: None,
            ack: None,
        })
    }

    /// Queues `line` at once; the future resolves once it has been written
    /// and flushed, or skipped because `delivery` was voided first.
    pub(super) fn write(
        &self,
        line: String,
        delivery: &Arc<Delivery>,
    ) -> impl Future<Output = Result<(), String>> + use<> {
        let (ack, written) = oneshot::channel();
        let queued = self.enqueue(StdinFrame {
            line,
            delivery: Some(Arc::clone(delivery)),
            ack: Some(ack),
        });
        async move {
            if !queued {
                return Err("Stdin Is Closed".to_owned());
            }
            written
                .await
                .unwrap_or_else(|_| Err("The Stdin Writer Stopped".to_owned()))
        }
    }

    /// Closes stdin once every queued line has been written.
    pub(super) fn close(&self) {
        drop(self.queue.lock().take());
    }
}

/// A `claude` child and its worker's [`ChildLease`] (a probe's child has
/// none). Every path that ends the child releases the lease only after
/// the child has been reaped, so a kill waiting on the worker's leases
/// waits for the child.
pub(super) struct LeasedChild {
    pub(super) child: TreeChild,
    lease: Option<ChildLease>,
}

/// A [`LeasedChild`] that is killed and reaped if it is dropped while
/// still armed. A [`TreeChild`] does not kill on drop, so a
/// future dropped mid-handshake would otherwise leave the CLI running.
/// [`DropGuard::dismiss`] hands the child on once its owner takes over.
pub(super) type GuardedChild = DropGuard<LeasedChild, fn(LeasedChild)>;

/// Arms [`kill_and_reap_detached`] over `child`.
fn guard_child(child: LeasedChild) -> GuardedChild {
    DropGuard::new(child, kill_and_reap_detached as fn(LeasedChild))
}

/// The guard's drop action: kills the child's tree at once, a hook that the
/// CLI runs at its start included, and waits for the child on the blocking
/// pool, so no Tokio worker thread waits inside `Drop`, then releases its
/// lease. The kill waits for nothing, and a child that already exited makes
/// it a no-op. With no runtime on the dropping
/// thread (it is not a Tokio worker either) the wait runs inline. A
/// runtime that is shutting down drops the queued wait unrun, which
/// releases the lease; the child is already killed and stays a zombie
/// only until this process exits.
fn kill_and_reap_detached(leased: LeasedChild) {
    let LeasedChild { mut child, lease } = leased;
    crate::worker::tree_kill::kill(&mut child);
    let wait = move || {
        child.wait().ok();
        drop(lease);
    };
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) => drop(runtime.spawn_blocking(wait)),
        Err(_) => wait(),
    }
}

/// A started `claude` child before it becomes a session. Dropping it
/// before it is handed over kills and reaps the child.
pub(super) struct Process {
    pub(super) child: GuardedChild,
    pub(super) stdin: StdinWriter,
    pub(super) lines: mpsc::Receiver<String>,
    pub(super) framer_errors: mpsc::UnboundedReceiver<AppError>,
    pub(super) stderr_tail: Arc<StderrTail>,
}

impl Process {
    /// Starts `binary argv...` in `cwd`, holding `lease` (taken by the
    /// caller before this future is first polled, so a future dropped at
    /// any point leaves no unleased child) until the child is reaped.
    pub(super) async fn start(
        binary: &str,
        argv: &[String],
        cwd: &str,
        lease: Option<ChildLease>,
    ) -> anyhow::Result<Self> {
        // Process creation is a blocking syscall; keep it off the async
        // worker threads.
        let (binary, argv, cwd) = (binary.to_owned(), argv.to_vec(), cwd.to_owned());
        // A dropped caller leaves this blocking task running, so the child
        // is guarded on this thread before it is sent: a send that fails, or
        // that succeeds into a receiver dropped before it is polled (tokio
        // drops the unreceived value), drops the guard and kills the child.
        let (sent, received) = oneshot::channel();
        drop(tokio::task::spawn_blocking(move || {
            let spawned = spawn_piped(&binary, &argv, &cwd, &child_env()).map(|piped| {
                let PipedHandle {
                    stdin,
                    child,
                    lines,
                    framer_errors,
                    stderr_tail,
                } = piped;
                let child = guard_child(LeasedChild { child, lease });
                (child, stdin, lines, framer_errors, stderr_tail)
            });
            sent.send(spawned).ok();
        }));
        let (child, stdin, lines, framer_errors, stderr_tail) = received
            .await
            .map_err(|e| anyhow::anyhow!("the claude spawn task failed: {e}"))??;
        match StdinWriter::start(stdin) {
            Ok(stdin) => Ok(Self {
                child,
                stdin,
                lines,
                framer_errors,
                stderr_tail,
            }),
            Err(error) => {
                reap(DropGuard::dismiss(child)).await;
                Err(error.into())
            }
        }
    }

    /// Stops the child and returns the last stderr it wrote. When `graceful`
    /// its stdin closes first and it gets time to exit. Otherwise it is killed
    /// while its stdin is open: a CLI that exits at the end of it would leave
    /// what a hook of its own still runs.
    pub(super) async fn finish(self, graceful: bool) -> String {
        let mut child = self.child;
        if graceful {
            self.stdin.close();
            // The child stays guarded while it is given time to exit, so a
            // dropped `finish` still kills it.
            let deadline = tokio::time::Instant::now() + SHUTDOWN_GRACE;
            while tokio::time::Instant::now() < deadline
                && matches!(child.child.try_wait(), Ok(None))
            {
                tokio::time::sleep(EXIT_POLL_INTERVAL).await;
            }
        }
        reap(DropGuard::dismiss(child)).await;
        self.stdin.close();
        crate::agent::drained_stderr_snippet(&self.stderr_tail).await
    }
}

/// [`kill_tree_and_reap`] off the async threads, for the spawn-error path
/// in [`Process::start`] and the handshake/probe paths through
/// [`Process::finish`]. The lease is released once the child has been
/// reaped, even if this future is dropped first. A reap whose task panics
/// is logged with the child's pid (a session's handshake logs it with the
/// worker id) and yields no status.
pub(super) async fn reap(leased: LeasedChild) -> Option<ExitStatus> {
    let pid = leased.child.id();
    tokio::task::spawn_blocking(move || kill_tree_and_reap(leased))
        .await
        .inspect_err(|error| tracing::error!(pid, %error, "claude adapter: the reap task failed"))
        .ok()
        .flatten()
}

/// Kills `child`'s process tree if the child still runs
/// ([`crate::worker::tree_kill::kill`]), waits for the child, and only then
/// releases its lease. [`reap`] runs it, and so does the session teardown
/// after a [`crate::worker::proc::stop_tree`] that panicked, so a Bash tool
/// call's processes under the CLI are killed here. The tree kill polls the
/// child first and signals nothing once it has exited, so a reaped pid is
/// never signalled. Blocking: call it on the blocking pool.
pub(super) fn kill_tree_and_reap(leased: LeasedChild) -> Option<ExitStatus> {
    let LeasedChild { mut child, lease } = leased;
    #[cfg(test)]
    TREE_KILLS.lock().push(child.id());
    crate::worker::tree_kill::kill(&mut child);
    wait_and_release(child, lease)
}

/// Kills `child` itself, not its tree, waits for it, and only then
/// releases its lease. The session teardown calls it in the task whose
/// [`crate::worker::proc::stop_tree`] ran to its end: that stop already
/// killed the tree if anything still ran, and the child it killed may not
/// be reaped yet, so a second tree kill would signal its group again.
/// Blocking: call it on the blocking pool.
pub(super) fn reap_after_stop(leased: LeasedChild) -> Option<ExitStatus> {
    let LeasedChild { mut child, lease } = leased;
    // Killing a process that already exited is not an error worth
    // reporting: the end state is the same.
    child.kill().ok();
    wait_and_release(child, lease)
}

/// Waits for `child`, then releases `lease`.
fn wait_and_release(mut child: TreeChild, lease: Option<ChildLease>) -> Option<ExitStatus> {
    let status = child.wait().ok();
    drop(lease);
    #[cfg(test)]
    if *PANIC_REAP_FOR.lock() == Some(child.id()) {
        panic!("test: reap panicked");
    }
    status
}

/// The pid whose reap panics once the child is reaped and its lease
/// released: a test-only seam for a reap task that fails.
#[cfg(test)]
pub(super) static PANIC_REAP_FOR: parking_lot::Mutex<Option<u32>> = parking_lot::Mutex::new(None);

/// The pid of every child [`kill_tree_and_reap`] issued a tree kill for,
/// pushed just before the kill (which signals nothing once the child has
/// exited): a test-only record that pins which reaps kill a tree.
#[cfg(test)]
pub(super) static TREE_KILLS: parking_lot::Mutex<Vec<u32>> = parking_lot::Mutex::new(Vec::new());

/// Why the `initialize` handshake failed.
#[derive(Debug)]
pub(super) enum HandshakeError {
    /// The CLI answered `initialize` with an error response, or with a
    /// success payload the adapter cannot read.
    Rejected(String),
    /// The CLI wrote a `result` instead (e.g. `--resume` of an unknown
    /// session: "No conversation found with session ID: ...").
    StartupFailure(String),
    /// Stdout closed before an answer arrived.
    Exited,
}

/// Sends `initialize` (with `append_system_prompt` as its
/// `appendSystemPrompt`, when given; and, for the probe,
/// `get_binary_version`) and reads frames until every answer is in.
/// Pre-turn frames (hook notices) are skipped: nothing turn-scoped can
/// arrive before the first user message.
pub(super) async fn handshake(
    process: &mut Process,
    want_version: bool,
    append_system_prompt: Option<&str>,
) -> Result<(InitializeResponse, Option<String>), HandshakeError> {
    let init_id = format!("swarm-initialize-{}", Uuid::new_v4());
    let version_id = format!("swarm-version-{}", Uuid::new_v4());
    if !process
        .stdin
        .send(wire::initialize_request(&init_id, append_system_prompt))
        || (want_version
            && !process
                .stdin
                .send(wire::binary_version_request(&version_id)))
    {
        return Err(HandshakeError::Exited);
    }
    let mut init: Option<InitializeResponse> = None;
    let mut version = None;
    let mut version_pending = want_version;
    while let Some(line) = process.lines.recv().await {
        match serde_json::from_str::<Inbound>(&line) {
            Ok(Inbound::ControlResponse(frame)) if frame.response.request_id() == init_id => {
                match frame.response {
                    // An answer the adapter cannot read is no answer: a
                    // default would skip the spawn's permission-mode check
                    // and report the probe as signed out.
                    ControlResponse::Success { response, .. } => {
                        let payload = response.unwrap_or(Value::Null);
                        init = Some(serde_json::from_value(payload).map_err(|error| {
                            HandshakeError::Rejected(format!(
                                "Unreadable Initialize Response ({error})"
                            ))
                        })?);
                    }
                    ControlResponse::Error { error, .. } => {
                        return Err(HandshakeError::Rejected(error));
                    }
                }
            }
            Ok(Inbound::ControlResponse(frame)) if frame.response.request_id() == version_id => {
                version_pending = false;
                if let ControlResponse::Success {
                    response: Some(value),
                    ..
                } = frame.response
                {
                    version = serde_json::from_value::<wire::BinaryVersion>(value)
                        .ok()
                        .map(|answer| answer.version);
                }
            }
            Ok(Inbound::Result(result)) => {
                return Err(HandshakeError::StartupFailure(
                    result
                        .failure_text()
                        .unwrap_or_else(|| format!("Ended With {}", result.subtype)),
                ));
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(%error, "claude code: unreadable ndjson line during the handshake, skipping");
            }
        }
        if !version_pending && let Some(init) = init.take() {
            return Ok((init, version));
        }
    }
    Err(HandshakeError::Exited)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use parking_lot::{Condvar, Mutex};

    use super::*;

    #[derive(Default)]
    struct PipeState {
        open: bool,
        writing: bool,
        written: Vec<u8>,
    }

    /// A pipe whose reader takes nothing until its [`Gate`] opens.
    #[derive(Clone)]
    struct GatedPipe(Arc<(Mutex<PipeState>, Condvar)>);

    struct Gate(GatedPipe);

    impl Gate {
        fn open(&self) {
            let (state, changed) = &*self.0.0;
            state.lock().open = true;
            changed.notify_all();
        }
    }

    impl GatedPipe {
        fn new() -> (Gate, Self) {
            let pipe = Self(Arc::default());
            (Gate(pipe.clone()), pipe)
        }

        fn wait_while(&self, what: &str, mut waiting: impl FnMut(&PipeState) -> bool) {
            let (state, changed) = &*self.0;
            let mut state = state.lock();
            let result =
                changed.wait_while_for(&mut state, |state| waiting(state), Duration::from_secs(10));
            assert!(
                !result.timed_out(),
                "no {what}; the pipe holds {:?}",
                String::from_utf8_lossy(&state.written)
            );
        }

        fn wait_until_writing(&self) {
            self.wait_while("write", |state| !state.writing);
        }

        fn wait_for(&self, text: &str) {
            self.wait_while(text, |state| state.written != text.as_bytes());
        }
    }

    impl Write for GatedPipe {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            let (state, changed) = &*self.0;
            let mut state = state.lock();
            state.writing = true;
            changed.notify_all();
            changed.wait_while(&mut state, |state| !state.open);
            state.written.extend_from_slice(bytes);
            changed.notify_all();
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// A line voided while an earlier one holds the pipe never reaches it, and
    /// the lines after it still do.
    #[tokio::test]
    async fn test_a_voided_line_is_skipped_and_the_next_is_written() {
        let (gate, pipe) = GatedPipe::new();
        let stdin = StdinWriter::start(Box::new(pipe.clone())).unwrap();
        assert!(stdin.send("first\n".to_owned()));
        pipe.wait_until_writing();
        let voided = Arc::new(Delivery::default());
        let answer = stdin.write("answer\n".to_owned(), &voided);
        let answer = tokio::spawn(answer);
        tokio::task::yield_now().await;
        voided.void();
        assert!(stdin.send("last\n".to_owned()));
        gate.open();
        assert!(answer.await.unwrap().is_err());
        pipe.wait_for("first\nlast\n");
    }
}
