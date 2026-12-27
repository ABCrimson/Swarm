//! Test fixtures shared by the crate's unit tests: each defined once so
//! no module grows its own copy of the temp-path, cleanup and capture
//! plumbing.

use std::io;
use std::mem::DropGuard;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};

use parking_lot::Mutex;
use tracing::subscriber::{DefaultGuard, NoSubscriber};
use tracing::{Dispatch, Level};
use tracing_subscriber::fmt::format::FmtSpan;

/// A `Write` over a shared buffer: a stand-in PTY writer, and the sink
/// for a captured tracing subscriber.
#[derive(Clone, Default)]
pub(crate) struct SharedBuf(pub(crate) Arc<Mutex<Vec<u8>>>);

impl io::Write for SharedBuf {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for SharedBuf {
    type Writer = Self;
    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

/// A registered dispatcher that lives for the whole process, so once a
/// capture registers, tracing-core's dispatcher list never again holds
/// just one live entry.
///
/// With one live dispatcher, tracing-core takes its "just one" path
/// (`Dispatchers::rebuilder` returns `Rebuilder::JustOne`, in its
/// `callsite.rs`): the thread that first reaches a callsite computes and
/// caches its interest from that thread's own default subscriber, without
/// a lock. A test thread with no subscriber caches `never`, and a capture
/// on another thread then loses every line from that callsite. With two
/// or more, interest comes from every live dispatcher under the registry
/// lock (`rebuild_callsite_interest`): this one answers `never`, a capture
/// `always`, combined `sometimes`, so each event asks its own thread's
/// default. Its missing level hint also keeps the global max level at
/// `TRACE` (`Callsites::rebuild_interest`).
static MULTI_DISPATCH_KEEPALIVE: LazyLock<Dispatch> =
    LazyLock::new(|| Dispatch::new(NoSubscriber::new()));

/// Tracing output captured on the calling thread until this drops.
pub(crate) struct LogCapture {
    buf: SharedBuf,
    _default: DefaultGuard,
}

impl LogCapture {
    /// Everything captured so far.
    pub(crate) fn text(&self) -> String {
        String::from_utf8_lossy(&self.buf.0.lock()).into_owned()
    }
}

/// Makes a plain-text formatting subscriber (`max_level`, `span_events`)
/// the calling thread's default and captures what it writes. A line the
/// thread logs is captured even when another thread, with no subscriber
/// of its own, reached that callsite first.
///
/// One window stays open, once per process: a thread that loaded
/// `has_just_one` as true (tracing-core's `Dispatchers::rebuilder`) just
/// before the first capture registers still caches its own interest
/// without a lock (`Rebuilder::for_each`), and can store `never` after
/// that capture's rebuild; nothing outside tracing-core can close it.
pub(crate) fn capture_logs(max_level: Level, span_events: FmtSpan) -> LogCapture {
    LazyLock::force(&MULTI_DISPATCH_KEEPALIVE);
    let buf = SharedBuf::default();
    let default = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_writer(buf.clone())
            .with_max_level(max_level)
            .with_span_events(span_events)
            .with_ansi(false)
            .finish(),
    );
    LogCapture {
        buf,
        _default: default,
    }
}

/// A fresh, empty directory removed (with everything in it) on drop,
/// so a failing assertion still cleans up.
pub(crate) fn temp_dir(label: &str) -> (PathBuf, DropGuard<PathBuf, impl FnOnce(PathBuf)>) {
    let dir = std::env::temp_dir().join(format!("swarm-{label}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let guard = DropGuard::new(dir.clone(), |dir| {
        let _ = std::fs::remove_dir_all(dir);
    });
    (dir, guard)
}

/// A not-yet-created SQLite database path in the temp directory,
/// removed on drop together with its `-wal` and `-shm` siblings.
pub(crate) fn temp_db() -> (PathBuf, DropGuard<PathBuf, impl FnOnce(PathBuf)>) {
    let path = std::env::temp_dir().join(format!("swarm-test-{}.db", uuid::Uuid::new_v4()));
    let guard = DropGuard::new(path.clone(), |path| {
        for suffix in ["-wal", "-shm"] {
            let mut sibling = path.clone().into_os_string();
            sibling.push(suffix);
            let _ = std::fs::remove_file(sibling);
        }
        let _ = std::fs::remove_file(&path);
    });
    (path, guard)
}

/// Whether `pid` names a live process. A zombie (Unix) counts as gone:
/// it has exited and only waits for its reaper.
pub(crate) fn is_running(pid: u32) -> bool {
    if cfg!(windows) {
        let output = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .output()
            .expect("tasklist runs");
        String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\""))
    } else {
        let output = std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .expect("ps runs");
        let stat = String::from_utf8_lossy(&output.stdout);
        output.status.success() && !stat.trim().is_empty() && !stat.trim_start().starts_with('Z')
    }
}

/// Polls `probe` every 10 ms on Tokio's clock until it yields a value, and
/// panics naming `what` after 10 s of that clock. Under `start_paused` the
/// clock jumps ahead whenever the runtime is idle, so use it there only for
/// progress made by tasks on the same runtime; a condition another OS
/// thread or a child process brings about (a file, a pid, a reader thread)
/// needs an unpaused runtime.
pub(crate) async fn wait_for<T>(what: &str, mut probe: impl FnMut() -> Option<T>) -> T {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        if let Some(value) = probe() {
            return value;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {what}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

/// Arguments for a git whose alias starts a program in a shell of a shell, which
/// writes its pid to `pidfile` and sleeps until it is ended
/// (`tests/fixtures/proc/shell.mjs`, which says what is special in it). `tail`
/// ends the outer shell's line: `; :` keeps that waiting, ` & :` lets it, and git,
/// go.
pub(crate) fn git_args_of_a_sleeper(pidfile: &std::path::Path, tail: &str) -> Vec<String> {
    let fixture = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/proc/shell.mjs");
    let inner = "sh -c '\"$@\"; :' sh \"$@\"";
    // Not in the directory of the test, whose repository git may not know (WSL).
    let dir = pidfile.parent().expect("a file in a directory");
    vec![
        "-C".to_owned(),
        dir.display().to_string(),
        "-c".to_owned(),
        format!("alias.run=!f() {{ {inner}{tail}; }}; f"),
        "run".to_owned(),
        "node".to_owned(),
        fixture.replace('\\', "/"),
        "sleep".to_owned(),
        pidfile.display().to_string(),
    ]
}

/// The pid of a sleeper that `run` starts and that the end of its budget ends.
/// A budget in which it did not come to run on a busy machine shows nothing, so
/// `run` is called with a longer one then.
pub(crate) fn pid_of_a_timed_out(
    pidfile: &std::path::Path,
    mut run: impl FnMut(std::time::Duration),
) -> u32 {
    for budget in [1, 4, 16, 64] {
        run(std::time::Duration::from_secs(budget));
        if let Ok(pid) = std::fs::read_to_string(pidfile) {
            return pid.parse().expect("a pid");
        }
    }
    panic!("nothing ever ran");
}

/// The pid that a sleeper wrote to `pidfile`, once it has.
pub(crate) fn pid_in(pidfile: &std::path::Path) -> u32 {
    let deadline = std::time::Instant::now() + std::time::Duration::from_mins(2);
    loop {
        if let Ok(pid) = std::fs::read_to_string(pidfile) {
            return pid.parse().expect("a pid");
        }
        assert!(std::time::Instant::now() < deadline, "nothing ever ran");
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// Ends a process that a test left on purpose, by its number.
pub(crate) fn end(pid: u32) {
    let pid = pid.to_string();
    let (program, args) = if cfg!(windows) {
        ("taskkill", ["/F", "/PID", &pid])
    } else {
        ("kill", ["-s", "KILL", &pid])
    };
    let _ = std::process::Command::new(program).args(args).output();
}

/// Polls until `pid` is gone, or panics after 30 s.
pub(crate) async fn assert_gone(pid: u32, what: &str) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while is_running(pid) {
        assert!(
            std::time::Instant::now() < deadline,
            "{what} (pid {pid}) still runs after the stop"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

/// [`assert_gone`] without a runtime.
pub(crate) fn assert_gone_blocking(pid: u32, what: &str) {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .expect("a runtime");
    runtime.block_on(assert_gone(pid, what));
}

#[cfg(test)]
mod tests {
    use tracing::Level;
    use tracing_subscriber::fmt::format::FmtSpan;

    use super::capture_logs;

    /// A callsite only `test_a_capture_keeps_a_line_another_thread_reached_first`
    /// reaches, so it is still unregistered when that test starts.
    fn probe_line() {
        tracing::info!("capture probe line");
    }

    /// The flake this helper exists for: a thread with no subscriber
    /// registers the callsite first, then the capturing thread logs
    /// through it.
    #[test]
    fn test_a_capture_keeps_a_line_another_thread_reached_first() {
        let capture = capture_logs(Level::INFO, FmtSpan::NONE);
        std::thread::scope(|scope| {
            scope.spawn(probe_line);
        });
        probe_line();
        let captured = capture.text();
        assert!(
            captured.contains("capture probe line"),
            "the capturing thread's line was lost: {captured:?}"
        );
    }
}
