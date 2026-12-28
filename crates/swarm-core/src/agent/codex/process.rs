//! The child process: program resolution, starting the child under its
//! private home, the stdin writer thread, reaping, the probe subprocesses
//! and the `initialize` + thread-open handshake.

use std::io::Write;
use std::mem::DropGuard;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Context as _;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use super::floor;
use super::home::{CODEX_HOME_ENV, PrivateHomes};
use super::protocol::{
    ApprovalsReviewer, AskForApproval, ClientInfo, InitializeCapabilities, InitializeParams,
    InitializeResponse, OPTED_OUT_NOTIFICATIONS, SandboxMode, ThreadOpened, ThreadResumeParams,
    ThreadStartParams, VERIFIED_CODEX_VERSION, method,
};
use super::state::{RequestFailure, Shared};
use super::tier::{NO_CWD_EXE_LOOKUP_ENV, child_env, verify_effective_policy, verify_folder};
use super::{CLIENT_NAME, CLIENT_TITLE};

use crate::agent::adapter::AgentSpawnSpec;
use crate::agent::child_leases::ChildLease;
use crate::agent::delivery::{self, Delivery};
use crate::agent::is_executable_file;
use crate::error::AppError;
use crate::worker::proc::{PipedHandle, spawn_piped, stop_tree_and_leftovers, write_to_piped};

/// `CREATE_NO_WINDOW`: keeps the probe's console subprocesses from
/// flashing a window from the GUI app.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Resolves a bare program name the way a Windows shell would: the first
/// absolute `PATH` directory holding `program` + a `PATHEXT` extension.
/// Rust's `Command` only appends `.exe`, but an npm install of Codex puts
/// `codex.cmd` on `PATH`. Names with an extension or a directory are left
/// alone (`None`). Relative and empty `PATH` entries are skipped, since
/// they name whatever directory the lookup happens to run in, and the
/// current directory is never searched. Nor is it searched by the shim's
/// own `node` lookup: [`super::tier::child_env`] sets
/// `NoDefaultCurrentDirectoryInExePath`.
pub(super) fn resolve_with_pathext(
    program: &str,
    path: Option<&std::ffi::OsStr>,
    pathext: Option<&str>,
) -> Option<std::path::PathBuf> {
    let bare = std::path::Path::new(program);
    if bare.extension().is_some() || bare.components().count() != 1 {
        return None;
    }
    let extensions: Vec<&str> = pathext
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(".COM;.EXE;.BAT;.CMD")
        .split(';')
        .map(str::trim)
        .filter(|ext| !ext.is_empty())
        .collect();
    std::env::split_paths(path?)
        .filter(|dir| dir.is_absolute())
        .find_map(|dir| {
            extensions
                .iter()
                .map(|ext| dir.join(format!("{program}{ext}")))
                .find(|candidate| candidate.is_file())
        })
}

/// The executable to start for `program`, looked up in the ABSOLUTE
/// entries of `path` only, on every OS: a relative or empty entry names the
/// child's working directory, the worktree, once the spawn changes into it
/// (Unix changes directory before its `PATH` search), so it could resolve a
/// binary the repo planted. An absolute `program` is used as given. With
/// `windows`, a directory matches through `PATHEXT`
/// ([`resolve_with_pathext`]); otherwise on an executable file named
/// `program`. Nothing found is `None`, never the bare name. Touches the file
/// system: call it off the async threads.
pub(super) fn find_program(
    program: &str,
    path: Option<&std::ffi::OsStr>,
    pathext: Option<&str>,
    windows: bool,
) -> Option<std::path::PathBuf> {
    let given = std::path::Path::new(program);
    if given.is_absolute() {
        return Some(given.to_path_buf());
    }
    if windows {
        return resolve_with_pathext(program, path, pathext);
    }
    if given.components().count() != 1 {
        return None;
    }
    std::env::split_paths(path?)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(program))
        .find(|candidate| is_executable_file(candidate))
}

/// The program to run for `binary` — see [`find_program`] — or `None` when
/// no absolute `PATH` entry holds it. The `PATH` scan touches the file
/// system, so it runs on the blocking pool; a scan whose task panics is
/// logged and finds nothing.
pub(super) async fn resolve_program(binary: String) -> Option<String> {
    tokio::task::spawn_blocking(move || {
        find_program(
            &binary,
            std::env::var_os("PATH").as_deref(),
            std::env::var("PATHEXT").ok().as_deref(),
            cfg!(windows),
        )
        .map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .inspect_err(|error| tracing::error!(%error, "codex adapter: the PATH scan task failed"))
    .ok()
    .flatten()
}

/// One line for the child's stdin. `done`, when present, receives the
/// write's outcome. `delivery` is there for a line that may be voided
/// before it is written.
pub(super) struct WriteJob {
    pub(super) line: String,
    pub(super) delivery: Option<Arc<Delivery>>,
    pub(super) done: Option<oneshot::Sender<Result<(), String>>>,
}

/// Moves the child's blocking stdin onto a dedicated thread fed by a
/// channel, so no async task ever blocks on a pipe write (a full pipe
/// blocks until the child reads). Lines are written in queue order. The
/// thread ends when the channel closes or a write fails; dropping the
/// writer then closes the pipe, which app-server treats as a request to
/// exit.
pub(super) fn start_stdin_writer(
    worker_id: Uuid,
    mut stdin: Box<dyn Write + Send>,
) -> std::io::Result<mpsc::UnboundedSender<WriteJob>> {
    let (jobs, mut queue) = mpsc::unbounded_channel::<WriteJob>();
    std::thread::Builder::new()
        .name("codex-stdin".to_string())
        .spawn(move || {
            while let Some(WriteJob {
                line,
                delivery,
                done,
            }) = queue.blocking_recv()
            {
                if delivery.as_ref().is_some_and(|delivery| !delivery.begin()) {
                    if let Some(done) = done {
                        let _ = done.send(Err(delivery::WITHDRAWN.to_owned()));
                    }
                    continue;
                }
                let outcome =
                    write_to_piped(stdin.as_mut(), line.as_bytes()).map_err(|e| format!("{e:#}"));
                let failed = outcome.is_err();
                // Before the acknowledgement, so whoever it wakes finds the
                // outcome here.
                if let Some(delivery) = delivery {
                    delivery.finish(!failed);
                }
                match done {
                    Some(done) => {
                        // The requester may have given up waiting.
                        let _ = done.send(outcome);
                    }
                    None => {
                        if let Err(error) = &outcome {
                            tracing::warn!(%worker_id, %error, "codex adapter: stdin write failed");
                        }
                    }
                }
                if failed {
                    break;
                }
            }
        })?;
    Ok(jobs)
}

/// A started `codex app-server` child and its [`ChildLease`], before the
/// session's state takes them over ([`DropGuard::dismiss`]). Dropped
/// while still armed, it stops the child: see [`stop_unclaimed`].
pub(super) type StartedChild = DropGuard<(PipedHandle, ChildLease), fn((PipedHandle, ChildLease))>;

/// Prepares `worker_id`'s private home for a session under `approval` and starts
/// `program argv...` in `cwd` under it (`None`: in that home itself), on the blocking pool (file I/O and process creation
/// are blocking syscalls). A dropped caller leaves that blocking task
/// running, so the child is guarded on its thread before it is sent: a
/// send that fails, or that succeeds into a receiver dropped before it is
/// polled (tokio drops the unreceived value), drops the guard and stops
/// the child. The home's lease is taken before the child starts.
pub(super) async fn start_child(
    homes: PrivateHomes,
    worker_id: Uuid,
    program: String,
    argv: Vec<String>,
    cwd: Option<String>,
    approval: AskForApproval,
) -> Result<StartedChild, AppError> {
    let lease = homes.children.lease(worker_id);
    let (sent, received) = oneshot::channel();
    drop(tokio::task::spawn_blocking(move || {
        let started = start_in_home(&homes, worker_id, &program, &argv, cwd.as_deref(), approval)
            .map(|piped| DropGuard::new((piped, lease), stop_unclaimed as fn(_)));
        sent.send(started).ok();
    }));
    received
        .await
        .map_err(|e| AppError::Ai(format!("the codex spawn task failed: {e}")))?
        .map_err(|e| AppError::Ai(format!("failed to spawn codex: {e:#}")))
}

/// The blocking body of [`start_child`].
fn start_in_home(
    homes: &PrivateHomes,
    worker_id: Uuid,
    program: &str,
    argv: &[String],
    cwd: Option<&str>,
    approval: AskForApproval,
) -> anyhow::Result<PipedHandle> {
    let home = homes
        .prepare(worker_id, approval)
        .with_context(|| format!("preparing the private CODEX_HOME for worker {worker_id}"))?;
    let env = child_env(&home)?;
    let cwd = cwd.unwrap_or(&env[CODEX_HOME_ENV]);
    spawn_piped(program, argv, cwd, &env)
}

/// The [`StartedChild`] guard's drop action, for a spawn future dropped
/// before the session took the child over: kills the child's process tree
/// at once (no grace: nobody waits for this session any more; through
/// npm's `codex.cmd` only the tree kill reaches the app-server), closes
/// stdin, reaps the child and then releases its lease, all on the blocking
/// pool, or inline when the dropping thread has no runtime. A runtime that
/// is shutting down drops a queued blocking task unrun, so the stop is
/// armed with [`kill_unrun`] for that case.
fn stop_unclaimed(started: (PipedHandle, ChildLease)) {
    let unrun = DropGuard::new(started, kill_unrun as fn(_));
    let stop = move || {
        let (piped, lease) = DropGuard::dismiss(unrun);
        let PipedHandle {
            stdin, mut child, ..
        } = piped;
        stop_tree_and_leftovers(&mut child, || drop(stdin), Duration::ZERO);
        reap(child, false);
        drop(lease);
    };
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) => drop(runtime.spawn_blocking(stop)),
        Err(_) => stop(),
    }
}

/// [`stop_unclaimed`]'s fallback when the runtime drops its stop unrun:
/// kills the child's tree on Unix (`SIGKILL` to its process group, a
/// non-blocking syscall) and only the child itself on Windows, whose tree
/// kill waits on `taskkill`; then releases the lease. The child stays a
/// zombie until this process exits.
fn kill_unrun((mut piped, lease): (PipedHandle, ChildLease)) {
    #[cfg(unix)]
    crate::worker::tree_kill::kill(&mut piped.child);
    #[cfg(not(unix))]
    piped.child.kill().ok();
    drop(lease);
}

/// Collects `child`'s exit status, first killing it if it still runs.
/// With `kill_tree` (after a [`stop_tree_and_leftovers`] that
/// panicked) the kill takes the child's process tree
/// ([`crate::worker::tree_kill::kill`]), or an app-server behind npm's
/// `codex.cmd` shim would outlive the shim; the tree kill polls the child
/// again and signals nothing once it has exited, so a reaped pid is never
/// signalled. Without it only the child itself is killed: a stop that ran
/// to its end already killed the tree if anything still ran, and the child
/// it killed may not be reaped yet, so a second tree kill would signal its
/// group (or run `taskkill /T /F`) again. Blocking (on Windows a tree kill
/// waits for `taskkill`) — run it on the blocking pool.
pub(super) fn reap(
    mut child: std::process::Child,
    kill_tree: bool,
) -> Option<std::process::ExitStatus> {
    match child.try_wait() {
        Ok(Some(status)) => return Some(status),
        Ok(None) => {}
        Err(error) => tracing::warn!(%error, "codex adapter: polling the child's exit failed"),
    }
    if kill_tree {
        #[cfg(test)]
        TREE_KILLS.lock().push(child.id());
        crate::worker::tree_kill::kill(&mut child);
    } else if let Err(error) = child.kill() {
        tracing::debug!(%error, "codex adapter: kill failed (the child may have just exited)");
    }
    child
        .wait()
        .inspect_err(|error| tracing::warn!(%error, "codex adapter: reaping the child failed"))
        .ok()
}

/// The pid of every child [`reap`] issued a tree kill for, pushed just
/// before the kill (only for a child its poll found still running): a
/// test-only record that pins which reaps kill a tree.
#[cfg(test)]
pub(super) static TREE_KILLS: parking_lot::Mutex<Vec<u32>> = parking_lot::Mutex::new(Vec::new());

/// Why a probe subprocess produced no output.
pub(super) enum ProbeFailure {
    /// The CLI could not be started (or the blocking task running the
    /// probe panicked).
    Spawn(std::io::Error),
    /// The CLI started, but a thread to drain its output could not, so the
    /// child was killed and reaped unread.
    Reader(std::io::Error),
    /// The CLI did not exit, or its output pipes did not close, in time
    /// (or the blocking task running the probe was cancelled).
    TimedOut,
}

/// The pause between `try_wait` polls of a running probe.
const PROBE_POLL: Duration = Duration::from_millis(20);

/// Runs `program prefix... args...` with no stdin, bounded by `limit`.
/// Past `limit` the probe's whole process tree is killed: through npm's
/// `codex.cmd`, `node` and the native binary run beneath the shim, which a
/// drop-kill of the direct child would leave running. The limit also bounds
/// the wait for the output pipes to close after the child exits. The blocking
/// task enforces the limit even when this future is dropped.
pub(super) async fn run_cli(
    program: &str,
    prefix: &[String],
    args: &[&str],
    limit: Duration,
) -> Result<std::process::Output, ProbeFailure> {
    let mut command = std::process::Command::new(program);
    command
        .args(prefix)
        .args(args)
        .env(NO_CWD_EXE_LOOKUP_ENV, "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, CREATE_NO_WINDOW);
    crate::worker::tree_kill::lead_own_group(&mut command);
    match tokio::task::spawn_blocking(move || probe_blocking(command, limit)).await {
        Ok(outcome) => outcome,
        Err(error) if error.is_panic() => Err(ProbeFailure::Spawn(std::io::Error::other(error))),
        Err(_) => Err(ProbeFailure::TimedOut),
    }
}

/// The blocking body of [`run_cli`]: starts `command`, drains its output on
/// two threads (a full pipe would stall the child) and polls the child until
/// `limit`. A drain thread that cannot start kills the probe's tree, reaps
/// the child and fails the probe as [`ProbeFailure::Reader`]; a drain that
/// did start is left to end when its pipe closes, which a descendant
/// outside the tree can delay. At the deadline it kills the tree and reaps
/// the child; the drain threads are not joined, since a descendant outside
/// the tree may still hold the pipes. When the child
/// exits first, it waits for both drains until the same deadline: a pipe
/// still held then makes the probe `TimedOut` with nothing signalled,
/// because the reaped child's ids may belong to another process.
fn probe_blocking(
    mut command: std::process::Command,
    limit: Duration,
) -> Result<std::process::Output, ProbeFailure> {
    fn drain<R: std::io::Read + Send + 'static>(
        name: String,
        pipe: Option<R>,
    ) -> std::io::Result<std::thread::JoinHandle<Vec<u8>>> {
        std::thread::Builder::new().name(name).spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = pipe {
                // A read error keeps what arrived before it.
                pipe.read_to_end(&mut bytes).ok();
            }
            bytes
        })
    }
    let mut child = command.spawn().map_err(ProbeFailure::Spawn)?;
    let pid = child.id();
    let drains = drain(format!("probe-out-{pid}"), child.stdout.take()).and_then(|stdout| {
        Ok((
            stdout,
            drain(format!("probe-err-{pid}"), child.stderr.take())?,
        ))
    });
    let (stdout, stderr) = match drains {
        Ok(drains) => drains,
        Err(error) => {
            crate::worker::tree_kill::kill(&mut child);
            child
                .wait()
                .inspect_err(
                    |error| tracing::warn!(%error, "codex adapter: reaping a probe failed"),
                )
                .ok();
            return Err(ProbeFailure::Reader(error));
        }
    };
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                // A descendant that outlived the child can still hold a
                // pipe; the limit bounds the drain as it bounds the wait.
                while !(stdout.is_finished() && stderr.is_finished()) {
                    if Instant::now() >= deadline {
                        return Err(ProbeFailure::TimedOut);
                    }
                    std::thread::sleep(PROBE_POLL);
                }
                return Ok(std::process::Output {
                    status,
                    stdout: stdout.join().unwrap_or_default(),
                    stderr: stderr.join().unwrap_or_default(),
                });
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(PROBE_POLL),
            Ok(None) => break,
            Err(error) => {
                tracing::warn!(%error, "codex adapter: polling a probe failed");
                break;
            }
        }
    }
    crate::worker::tree_kill::kill(&mut child);
    child
        .wait()
        .inspect_err(|error| tracing::warn!(%error, "codex adapter: reaping a probe failed"))
        .ok();
    Err(ProbeFailure::TimedOut)
}

/// The first non-empty output line (stdout, else stderr), with recognized
/// credentials redacted: it becomes `ProbeReport::version` or `detail`,
/// which every `agent_probe` caller receives, remote `swarmd` clients
/// included. A `WARNING:` line is skipped: the Codex CLI writes its startup
/// warnings to stderr ahead of `login status`'s own line, which is on stderr
/// too. An API-key login adds a notice line after its status, so the status is
/// the first other line, not the last.
pub(super) fn first_line(output: &std::process::Output) -> Option<String> {
    [&output.stdout, &output.stderr]
        .into_iter()
        .find_map(|bytes| {
            String::from_utf8_lossy(bytes)
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty() && !line.starts_with("WARNING:"))
                .map(crate::redact::redact)
        })
}

/// The spawn error for a handshake request `what` that failed. A session that
/// closed first says why: the child can exit before its stderr is read.
async fn handshake_failure(shared: &Shared, failure: RequestFailure, what: &str) -> AppError {
    match failure {
        RequestFailure::Closed => AppError::Ai(format!(
            "codex exited before answering {what} ({})",
            shared.close_detail().await
        )),
        other => other.into_app_error(what),
    }
}

/// The first request of every connection. The answer is the version that the server
/// states, `None` when it states none that can be read.
pub(super) async fn initialize(shared: &Shared) -> Result<Option<String>, AppError> {
    let params = InitializeParams {
        client_info: ClientInfo {
            name: CLIENT_NAME,
            title: CLIENT_TITLE,
            version: env!("CARGO_PKG_VERSION"),
        },
        capabilities: InitializeCapabilities {
            experimental_api: false,
            request_attestation: false,
            opt_out_notification_methods: OPTED_OUT_NOTIFICATIONS,
        },
    };
    let answer = match shared.request(method::INITIALIZE, params).await {
        Ok(answer) => answer,
        Err(failure) => return Err(handshake_failure(shared, failure, method::INITIALIZE).await),
    };
    let user_agent = serde_json::from_value::<InitializeResponse>(answer)
        .inspect_err(|error| {
            tracing::warn!(
                worker_id = %shared.worker_id,
                %error,
                verified_against = VERIFIED_CODEX_VERSION,
                "codex adapter: initialize response does not match the verified schema"
            );
        })
        .map(|response| response.user_agent)
        .unwrap_or_default();
    tracing::info!(
        worker_id = %shared.worker_id,
        user_agent,
        verified_against = VERIFIED_CODEX_VERSION,
        "codex app-server initialized"
    );
    Ok(floor::stated_version(&user_agent).map(str::to_owned))
}

/// The handshake: [`initialize`], `initialized`, then `thread/start` — or
/// `thread/resume` when `spec.resume` names a thread — under `policy`. What the
/// server applied is verified against it, and the folder it works in against
/// `spec.folder`. A server older than [`floor`] allows is refused before it hears of
/// a thread.
pub(super) async fn open_thread(
    shared: &Shared,
    spec: &AgentSpawnSpec,
    (approval_policy, sandbox): (AskForApproval, SandboxMode),
    model: Option<&str>,
) -> Result<ThreadOpened, AppError> {
    if let Some(refusal) = floor::refusal(initialize(shared).await?.as_deref()) {
        return Err(AppError::Ai(refusal));
    }
    shared.notify(method::INITIALIZED);

    let opened = match spec.resume.as_deref() {
        Some(thread_id) => match shared
            .request(
                method::THREAD_RESUME,
                ThreadResumeParams {
                    thread_id,
                    cwd: spec.folder.path(),
                    model,
                    approval_policy,
                    approvals_reviewer: ApprovalsReviewer::User,
                    sandbox,
                    exclude_turns: true,
                },
            )
            .await
        {
            Ok(opened) => opened,
            Err(failure) => {
                return Err(handshake_failure(shared, failure, method::THREAD_RESUME).await);
            }
        },
        None => match shared
            .request(
                method::THREAD_START,
                ThreadStartParams {
                    model,
                    approval_policy,
                    approvals_reviewer: ApprovalsReviewer::User,
                    sandbox,
                },
            )
            .await
        {
            Ok(opened) => opened,
            Err(failure) => {
                return Err(handshake_failure(shared, failure, method::THREAD_START).await);
            }
        },
    };
    let opened: ThreadOpened = serde_json::from_value(opened).map_err(|e| {
        AppError::Ai(format!(
            "codex answered the thread open with an unexpected shape: {e}"
        ))
    })?;
    verify_effective_policy(&opened, approval_policy, sandbox)?;
    verify_folder(&opened, &spec.folder).await?;
    Ok(opened)
}

/// The probe tests drive `/bin/sh`; the tree-kill test also reads `/proc`,
/// so it runs on Linux only.
#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// A scratch directory under the OS temp dir, removed on drop.
    #[cfg(target_os = "linux")]
    struct Scratch(std::path::PathBuf);

    #[cfg(target_os = "linux")]
    impl Scratch {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("swarm-probe-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&dir).expect("create the scratch dir");
            Self(dir)
        }
    }

    #[cfg(target_os = "linux")]
    impl Drop for Scratch {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }

    /// Whether `/proc/<pid>` names a live process (a zombie counts as gone).
    #[cfg(target_os = "linux")]
    fn is_alive(pid: &str) -> bool {
        std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .map(|stat| {
                stat.rsplit(')')
                    .next()
                    .is_some_and(|rest| !rest.trim_start().starts_with('Z'))
            })
            .unwrap_or(false)
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_timed_out_probe_kills_its_whole_tree() {
        let scratch = Scratch::new();
        let pid_file = scratch.0.join("gc.pid");
        let script = format!("sleep 30 & echo $! > '{}'; wait", pid_file.display());
        let started = Instant::now();
        let outcome = run_cli("/bin/sh", &[], &["-c", &script], Duration::from_millis(500)).await;
        assert!(matches!(outcome, Err(ProbeFailure::TimedOut)));
        assert!(started.elapsed() < Duration::from_secs(3));
        let pid = std::fs::read_to_string(&pid_file).expect("the grandchild wrote its pid");
        // SIGKILL is delivered asynchronously: spin (no sleep) until the
        // grandchild is gone or three seconds pass.
        let patience = Instant::now() + Duration::from_secs(3);
        while is_alive(pid.trim()) && Instant::now() < patience {
            std::thread::yield_now();
        }
        assert!(
            !is_alive(pid.trim()),
            "grandchild {} survived the kill",
            pid.trim()
        );
    }

    #[tokio::test]
    async fn a_descendant_holding_the_pipes_cannot_outlast_the_limit() {
        // The shell exits at once; its background `sleep` keeps stdout open.
        let started = Instant::now();
        let outcome = run_cli(
            "/bin/sh",
            &[],
            &["-c", "sleep 10 & echo hi"],
            Duration::from_millis(500),
        )
        .await;
        assert!(matches!(outcome, Err(ProbeFailure::TimedOut)));
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[tokio::test]
    async fn a_probe_that_exits_returns_its_output() {
        let outcome = run_cli("/bin/sh", &[], &["-c", "echo hi"], Duration::from_secs(10)).await;
        let Ok(output) = outcome else {
            panic!("the probe should finish");
        };
        assert_eq!(first_line(&output).as_deref(), Some("hi"));
    }
}
