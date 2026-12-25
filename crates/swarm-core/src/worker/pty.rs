//! Running a worker's shell on a pseudo-terminal.
//!
//! `portable-pty` supplies the platform PTY (ConPTY on Windows, a Unix
//! pty elsewhere). [`spawn_pty`] opens a pair, starts the shell on the
//! slave side and returns every handle the worker keeps ([`PtySpawn`]).
//! Three named threads per worker then do the ongoing work. The reader
//! and the watcher are created parked ([`Parked`]), and the emitter waits
//! for the reader's text, so the caller can register the worker and emit
//! `worker_spawned` before any of them acts:
//!
//! - [`spawn_output_pump`] streams the master's output as ordered
//!   `worker_output` events: `pty-<id8>` reads and decodes it,
//!   `pty-emit-<id8>` joins what arrives close together into one event.
//! - [`spawn_exit_watcher`] (`pty-exit-<id8>`) notices the shell exiting
//!   on its own.
//!
//! ```text
//! ┌──────────────┐ blocking read ┌──────────────────┐ channel ┌─────────────────┐  emit  ┌───────────┐
//! │  PTY master  │──────────────▶│ pty-<id8>        │────────▶│ pty-emit-<id8>  │───────▶│ EventSink │
//! │ (reader dup) │  up to 8 KiB  │ UTF-8 carry-over │         │ 8 ms, 64 KiB    │        │ (ordered) │
//! └──────────────┘               └──────────────────┘         └─────────────────┘        └───────────┘
//! ```
//!
//! # Handle lifetimes
//!
//! - **Slave**: dropped as soon as the shell is spawned; the shell holds
//!   its own copy of the terminal.
//! - **Master**: kept for the worker's lifetime. It is the only handle
//!   that can resize the terminal, and on Windows it owns the
//!   pseudoconsole: dropping it calls `ClosePseudoConsole`, which tears
//!   the console down under the shell. The kill path releases it only
//!   after the shell has been reaped, and drains a clone of its reader
//!   ([`drain_output`]) while it waits on a shell that did not exit at
//!   once.
//! - **Reader**: moved into the output pump, which ends at end of
//!   stream: on Unix once every holder of the slave side is gone, on
//!   Windows once the pseudoconsole closes. `portable-pty`'s readers
//!   report both (the kernel's `EIO`, a broken pipe) as an ordinary
//!   zero-length read, so any read error is a real failure. On Windows
//!   the stream does not end when the shell exits (the pseudoconsole
//!   outlives it), which is why exits are detected by polling the
//!   process rather than by the end of its output. The reader is a dup
//!   of the master, so on Linux it alone would keep the terminal open
//!   for a background job that outlives a killed shell: there the pump
//!   also ends at the first output after the kill, which hangs the
//!   terminal up.
//! - **Writer**: the shell's stdin; see [`write_to_pty`].
//!
//! # Windows: the cursor-position query
//!
//! `portable-pty` creates the pseudoconsole with
//! `PSEUDOCONSOLE_INHERIT_CURSOR`, so its first output is a
//! cursor-position query (`ESC [ 6 n`) and it renders nothing else until
//! the terminal answers with a cursor-position report. xterm.js answers
//! it once the worker's terminal is attached; a headless consumer has to
//! write a report such as `ESC [ 1 ; 1 R` itself.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::sync::{LazyLock, Weak};
use std::thread::{JoinHandle, Thread};
use std::time::{Duration, Instant};

use anyhow::Context;
use parking_lot::Mutex;
use portable_pty::{Child, CommandBuilder, ExitStatus, MasterPty, PtySize, native_pty_system};
use uuid::Uuid;

use super::short_id8;
use crate::events::{EventSink, SwarmEvent, WorkerOutputPayload};

/// Size of each blocking read from the PTY master.
const READ_CHUNK: usize = 8 * 1024;

/// Decoded reads that may wait for the emitter; a full channel stops the
/// reader.
const PUMP_QUEUE: usize = 64;

/// How long the emitter gathers output after an event before it sends the
/// next one.
const COALESCE_WINDOW: Duration = Duration::from_millis(8);

/// Bytes of gathered text that the emitter sends without waiting for the
/// window to close.
const COALESCE_MAX: usize = 64 * 1024;

/// How often the exit watcher polls the shell between wake-ups.
const EXIT_POLL: Duration = Duration::from_millis(250);

/// The build number of the Windows this process runs on (`26300`), `None`
/// on every other system. Read once per process.
///
/// It goes out with every worker because the worker's terminal must know
/// that its PTY is a ConPTY, and of which build: ConPTY reprints the screen
/// after a resize, which xterm.js accounts for in its scrollback, and builds
/// before 21376 do not reflow wrapped lines. A client cannot tell by itself,
/// since a browser may run on another system than the daemon.
pub fn windows_build() -> Option<u32> {
    static BUILD: LazyLock<Option<u32>> = LazyLock::new(|| {
        if !cfg!(windows) {
            return None;
        }
        sysinfo::System::kernel_version().ok()?.parse().ok()
    });
    *BUILD
}

/// Every handle a freshly spawned PTY worker owns.
pub struct PtySpawn {
    /// Master side of the PTY: resize, and (Windows) the pseudoconsole
    /// itself. Must outlive the shell; see the module doc.
    pub master: Box<dyn MasterPty + Send>,
    /// The shell's stdin.
    pub writer: Box<dyn Write + Send>,
    /// The shell's output, for [`spawn_output_pump`].
    pub reader: Box<dyn Read + Send>,
    /// The shell process.
    pub child: Box<dyn Child + Send + Sync>,
    /// OS process ID of the shell, if the OS reported one.
    pub pid: Option<u32>,
}

/// Opens a PTY of `size` and starts `shell` on it.
///
/// `shell` is a program path or a name resolved on `PATH`, with no
/// arguments; `None` selects the platform default:
///
/// | Platform | Default shell |
/// |----------|---------------|
/// | Unix     | the user's shell (`$SHELL`, else the passwd entry, else `/bin/sh`), started as a login shell |
/// | Windows  | `pwsh.exe` (PowerShell 7+) when it is on `PATH`, else `powershell.exe` |
///
/// The shell inherits the process environment plus `env`, and starts in
/// `cwd` (the user's home directory when `cwd` is empty or not a
/// directory). `TERM=xterm-256color` (Unix) and `COLORTERM=truecolor`
/// describe the xterm.js frontend unless `env` overrides them: a desktop
/// app launched from a GUI has no `TERM` of its own, and full-screen
/// programs refuse to run without one.
///
/// # Errors
///
/// Fails if the PTY cannot be opened, the shell cannot be spawned (for
/// example a `shell` that does not exist), or the master's reader or
/// writer cannot be obtained. The error chain keeps `portable-pty`'s
/// underlying OS error.
//
// `skip_all`: `env` carries per-profile API keys, and every captured
// span field is printed by the fmt/json subscribers alongside any event
// raised inside the span (including `portable-pty`'s own `log` records
// when a spawn fails). Only the key count is recorded.
#[tracing::instrument(
    skip_all,
    fields(
        %worker_id,
        shell = shell.unwrap_or("<platform default>"),
        cwd = %cwd,
        rows = size.rows,
        cols = size.cols,
        env_key_count = env.len(),
    )
)]
pub fn spawn_pty(
    worker_id: Uuid,
    shell: Option<&str>,
    cwd: &str,
    env: &HashMap<String, String>,
    size: PtySize,
) -> anyhow::Result<PtySpawn> {
    let pair = native_pty_system()
        .openpty(size)
        .context("failed to open a PTY pair")?;

    let mut cmd = shell.map_or_else(default_shell_command, CommandBuilder::new);
    if !cwd.is_empty() {
        cmd.cwd(cwd);
    }
    #[cfg(unix)]
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    for (key, value) in env {
        cmd.env(key, value);
    }

    // Every fallible step comes before the spawn: an error after it would
    // drop the child without killing or reaping it.
    let writer = pair
        .master
        .take_writer()
        .context("failed to take the PTY master writer")?;
    let reader = pair
        .master
        .try_clone_reader()
        .context("failed to clone the PTY master reader")?;
    let child = pair
        .slave
        .spawn_command(cmd)
        .context("failed to spawn the shell on the PTY")?;
    // The shell holds its own handle to the terminal; ours is not needed.
    drop(pair.slave);
    let pid = child.process_id();

    Ok(PtySpawn {
        master: pair.master,
        writer,
        reader,
        child,
        pid,
    })
}

/// The platform default shell; see [`spawn_pty`]'s table.
fn default_shell_command() -> CommandBuilder {
    cfg_select! {
        unix => CommandBuilder::new_default_prog(),
        windows => {
            let on_path = |exe: &str| {
                std::env::var_os("PATH").is_some_and(|path| {
                    std::env::split_paths(&path).any(|dir| dir.join(exe).is_file())
                })
            };
            CommandBuilder::new(if on_path("pwsh.exe") {
                "pwsh.exe"
            } else {
                "powershell.exe"
            })
        }
    }
}

/// A named thread held at its start line.
///
/// Its body runs only after [`Self::start`]; dropping the `Parked`
/// instead ends the thread without running the body.
#[must_use = "a parked thread does nothing until it is started"]
pub struct Parked {
    go: SyncSender<()>,
    thread: Thread,
}

impl Parked {
    /// Lets the thread run its body.
    pub fn start(self) {
        // The thread is blocked on this channel until it receives this
        // message or sees the sender dropped, so the send cannot fail.
        let _ = self.go.send(());
    }

    /// The parked thread, for [`Thread::unpark`].
    pub fn thread(&self) -> &Thread {
        &self.thread
    }
}

/// Spawns a thread named `name` that runs `body` once released by
/// [`Parked::start`].
fn spawn_parked(name: String, body: impl FnOnce() + Send + 'static) -> io::Result<Parked> {
    let (go, parked) = sync_channel::<()>(1);
    let handle = std::thread::Builder::new().name(name).spawn(move || {
        if parked.recv().is_ok() {
            body();
        }
    })?;
    Ok(Parked {
        go,
        thread: handle.thread().clone(),
    })
}

/// Spawns the two threads that stream `reader` as `worker_output` events;
/// they do nothing until [`Parked::start`].
///
/// `pty-<id8>` decodes the byte stream as UTF-8 across read boundaries:
/// a character split between two reads is emitted whole, and only
/// genuinely invalid bytes become U+FFFD. It hands the text to
/// `pty-emit-<id8>`, which emits it through `coalesce`: a read from
/// ConPTY averages about 70 bytes, and an event per read would cost every
/// client an envelope each and fill `swarmd`'s frame-counted queue early.
/// At end of stream the reader waits until the last event is emitted and
/// then calls `on_end`, which the lifecycle uses to wake the exit watcher.
///
/// Dropping the returned [`Parked`] unstarted ends both threads without
/// calling `on_end`.
///
/// `process` is the worker's shell; the kill path drops the last strong
/// reference once it has reaped it. On Unix the pump then stops at the
/// next output, discarding it and without calling `on_end` (the watcher
/// ends by itself). Linux hangs up only the terminal's foreground job when
/// the shell dies, and `reader` is a dup of the master: closing it hangs
/// the terminal up under a background job that is still writing. A silent
/// job keeps the terminal until it writes or exits. macOS revokes the
/// terminal when the shell exits, so the pump sees end of stream there.
/// On Windows the pump reads on to end of stream: `ClosePseudoConsole`,
/// which runs after the process is dropped, can block until the console's
/// output is read.
///
/// # Errors
///
/// Fails only if the OS refuses to create a thread.
pub fn spawn_output_pump(
    sink: EventSink,
    worker_id: Uuid,
    process: Weak<Mutex<Box<dyn Child + Send + Sync>>>,
    mut reader: Box<dyn Read + Send>,
    on_end: impl FnOnce() + Send + 'static,
) -> io::Result<Parked> {
    let id8 = short_id8(worker_id);
    let (tx, rx) = sync_channel::<String>(PUMP_QUEUE);
    // Ends once `tx` is dropped, whichever way the reader goes.
    let emitter = std::thread::Builder::new()
        .name(format!("pty-emit-{id8}"))
        .spawn(move || {
            coalesce(&rx, |data| {
                sink.emit(SwarmEvent::WorkerOutput(WorkerOutputPayload {
                    worker_id,
                    data,
                }));
            });
        })?;
    spawn_parked(format!("pty-{id8}"), move || {
        let mut decoder = Utf8Stream::default();
        let mut buf = [0u8; READ_CHUNK];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(_) if cfg!(unix) && process.strong_count() == 0 => {
                    tracing::debug!(%worker_id, "PTY output pump stopped: worker killed");
                    return;
                }
                Ok(n) => {
                    let text = decoder.decode(&buf[..n]);
                    if !text.is_empty() && tx.send(text).is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => {
                    tracing::error!(%worker_id, error = %e, "PTY read failed");
                    break;
                }
            }
        }
        if let Some(rest) = decoder.finish() {
            // Fails only if the emitter is gone, which the join reports.
            let _ = tx.send(rest);
        }
        drop(tx);
        if emitter.join().is_err() {
            tracing::error!(%worker_id, "PTY output emitter panicked");
        }
        tracing::debug!(%worker_id, "PTY output ended");
        on_end();
    })
}

/// Passes the text from `rx` to `emit`, in order, in as few calls as
/// keep a terminal responsive; returns once every sender is gone and the
/// rest is emitted.
///
/// Text that arrives after a pause is emitted at once, so a keystroke's
/// echo is never held back. What follows within [`COALESCE_WINDOW`] is
/// gathered and emitted when the window closes, or as soon as it reaches
/// [`COALESCE_MAX`] bytes; windows follow each other until one stays
/// empty.
fn coalesce(rx: &Receiver<String>, emit: impl Fn(String)) {
    while let Ok(first) = rx.recv() {
        emit(first);
        loop {
            let deadline = Instant::now() + COALESCE_WINDOW;
            let mut batch = String::new();
            let mut ended = false;
            while batch.len() < COALESCE_MAX {
                // Checked here because `recv_timeout` returns queued text
                // even with no time left.
                let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                match rx.recv_timeout(left) {
                    Ok(text) => batch.push_str(&text),
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => {
                        ended = true;
                        break;
                    }
                }
            }
            let idle = batch.is_empty();
            if !idle {
                emit(batch);
            }
            if ended {
                return;
            }
            if idle {
                break;
            }
        }
    }
}

/// Spawns the `pty-exit-<id8>` thread that detects the shell exiting on
/// its own, parked until [`Parked::start`].
///
/// Once started, it checks the shell with the non-blocking `try_wait`
/// every `EXIT_POLL`, and immediately whenever it is unparked (the
/// output pump unparks it at end of stream). When the shell has exited
/// it calls `on_exit` with the status and ends. It holds only a `Weak`
/// reference to the process: once the worker's handle is gone (the kill
/// path reaps the shell itself) it ends without calling `on_exit`.
///
/// # Errors
///
/// Fails only if the OS refuses to create the thread.
pub fn spawn_exit_watcher(
    worker_id: Uuid,
    process: Weak<Mutex<Box<dyn Child + Send + Sync>>>,
    on_exit: impl FnOnce(ExitStatus) + Send + 'static,
) -> io::Result<Parked> {
    spawn_parked(format!("pty-exit-{}", short_id8(worker_id)), move || {
        loop {
            let Some(process) = process.upgrade() else {
                return;
            };
            // Bind the result first: the guard must be released before
            // `on_exit` runs.
            let status = process.lock().try_wait();
            match status {
                Ok(Some(status)) => {
                    on_exit(status);
                    return;
                }
                Ok(None) => {}
                Err(e) => {
                    tracing::warn!(%worker_id, error = %e, "cannot poll the worker's shell; exit detection stopped");
                    return;
                }
            }
            drop(process);
            std::thread::park_timeout(EXIT_POLL);
        }
    })
}

/// Bytes [`spawn_drain`] discards before it stops reading.
///
/// A dying shell's unread output is at most its terminal's output queue
/// (a few KiB); the cap only bounds a drain that a still-running job on
/// the terminal keeps feeding.
const DRAIN_CAP: u64 = 1024 * 1024;

/// Starts the `pty-drain-<id8>` thread: reads and discards `reader` until
/// end of stream, a read error or `DRAIN_CAP` bytes. The thread is
/// detached by dropping the returned handle.
///
/// The kill path runs it on a fresh clone of the master's reader
/// ([`drain_output`]) before it waits on a shell that did not exit after
/// its kill. A Unix shell is its terminal's session leader, and macOS (XNU
/// `proc_exit` -> `ttywait`) holds a dying session leader, with no
/// timeout, until that terminal's output queue drains; a stalled output
/// pump would otherwise make the wait hang. It is a plain named thread,
/// not the runtime's blocking pool: it can block until the last holder
/// of the terminal exits, and a runtime does not shut down while a
/// blocking task still runs.
///
/// While it runs, its clone keeps the master open, so a process still
/// holding the terminal is not hung up when the kill path drops the
/// master; it keeps the terminal until it exits or the drain reaches its
/// cap.
///
/// # Errors
///
/// Fails only if the OS refuses to create the thread.
pub fn spawn_drain(worker_id: Uuid, reader: Box<dyn Read + Send>) -> io::Result<JoinHandle<()>> {
    std::thread::Builder::new()
        .name(format!("pty-drain-{}", short_id8(worker_id)))
        .spawn(
            move || match io::copy(&mut reader.take(DRAIN_CAP), &mut io::sink()) {
                Ok(bytes) => tracing::debug!(%worker_id, bytes, "PTY drain ended"),
                Err(e) => tracing::debug!(%worker_id, error = %e, "PTY drain read failed"),
            },
        )
}

/// Drains the terminal's output on a clone of `master`'s reader
/// ([`spawn_drain`]), so a shell that is being killed can finish exiting
/// even when nothing else reads its output. The bytes are discarded, and
/// a live output pump may lose the last ones it would have read. Failures
/// are logged: the kill goes on either way.
pub fn drain_output(master: &dyn MasterPty, worker_id: Uuid) {
    let started = master
        .try_clone_reader()
        // Dropping the handle detaches the thread.
        .and_then(|reader| Ok(spawn_drain(worker_id, reader).map(drop)?));
    if let Err(e) = started {
        tracing::warn!(%worker_id, error = %format!("{e:#}"), "cannot drain the PTY of a shell being killed");
    }
}

/// Incremental UTF-8 decoder for a byte stream delivered in arbitrary
/// chunks.
///
/// Holds back an incomplete trailing sequence (at most 3 bytes) until
/// the next chunk completes it; replaces each genuinely invalid
/// sequence with U+FFFD, as [`String::from_utf8_lossy`] does.
#[derive(Debug, Default)]
struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    /// Appends `bytes` and returns all text that is now complete.
    fn decode(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut text = String::with_capacity(self.pending.len());
        let mut keep_from = self.pending.len();
        let mut chunks = self.pending.utf8_chunks().peekable();
        while let Some(chunk) = chunks.next() {
            text.push_str(chunk.valid());
            let invalid = chunk.invalid();
            if invalid.is_empty() {
                continue;
            }
            // Only the stream's last bytes can be the start of a
            // character the next read completes.
            let incomplete_tail = chunks.peek().is_none()
                && std::str::from_utf8(invalid).is_err_and(|e| e.error_len().is_none());
            if incomplete_tail {
                keep_from = self.pending.len() - invalid.len();
            } else {
                text.push(char::REPLACEMENT_CHARACTER);
            }
        }
        self.pending.drain(..keep_from);
        text
    }

    /// Flushes a trailing incomplete sequence at end of stream (as
    /// U+FFFD); `None` when nothing is held back.
    fn finish(self) -> Option<String> {
        (!self.pending.is_empty()).then(|| String::from_utf8_lossy_owned(self.pending))
    }
}

/// Writes `data` to a PTY writer and flushes it.
///
/// Blocks while the terminal's input queue is full, which happens when
/// the program in the foreground is not reading its stdin; never call it
/// while holding a lock other callers need (see
/// [`super::handle::WorkerHandle::pty_writer`]).
///
/// # Errors
///
/// Fails if the write or the flush fails, for example once the shell
/// has exited.
pub fn write_to_pty(writer: &mut dyn Write, data: &[u8]) -> anyhow::Result<()> {
    writer
        .write_all(data)
        .context("failed to write to the PTY")?;
    writer.flush().context("failed to flush the PTY writer")
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::mpsc::channel;

    use portable_pty::ChildKiller;

    use super::*;
    use crate::events::WorkerKilledPayload;

    #[test]
    fn test_windows_build_is_known_exactly_on_windows() {
        assert_eq!(windows_build().is_some(), cfg!(windows));
        // 17763 is the first build with ConPTY.
        assert!(windows_build().is_none_or(|build| build >= 17_763));
    }

    const BOX_DRAWING: &str = "─│┌"; // 3 bytes each
    const EMOJI: &str = "🦀"; // 4 bytes

    #[test]
    fn test_utf8_stream_joins_a_character_split_across_reads() {
        for text in [BOX_DRAWING, EMOJI, "aé€🦀z"] {
            let bytes = text.as_bytes();
            for split in 1..bytes.len() {
                let mut stream = Utf8Stream::default();
                let mut out = stream.decode(&bytes[..split]);
                out.push_str(&stream.decode(&bytes[split..]));
                assert_eq!(out, text, "split at byte {split}");
                assert_eq!(stream.finish(), None);
            }
        }
    }

    #[test]
    fn test_utf8_stream_decodes_one_byte_at_a_time() {
        let text = "prompt ❯ ⠋ loading 🦀 done";
        let mut stream = Utf8Stream::default();
        let out: String = text
            .as_bytes()
            .iter()
            .map(|b| stream.decode(std::slice::from_ref(b)))
            .collect();
        assert_eq!(out, text);
    }

    #[test]
    fn test_utf8_stream_replaces_invalid_bytes_but_keeps_decoding() {
        let mut stream = Utf8Stream::default();
        assert_eq!(stream.decode(b"ok\xFFstill ok"), "ok\u{FFFD}still ok");
        // A lone continuation byte is invalid on its own, not a prefix.
        assert_eq!(stream.decode(b"\x80x"), "\u{FFFD}x");
        // An invalid byte followed by a split character: the first is
        // replaced, the second is held back and completed.
        let crab = EMOJI.as_bytes();
        assert_eq!(stream.decode(&[b'\xFF', crab[0], crab[1]]), "\u{FFFD}");
        assert_eq!(stream.decode(&crab[2..]), EMOJI);
    }

    #[test]
    fn test_utf8_stream_flushes_a_truncated_tail_at_end_of_stream() {
        let mut stream = Utf8Stream::default();
        let bytes = EMOJI.as_bytes();
        assert_eq!(stream.decode(&bytes[..2]), "");
        assert_eq!(stream.finish().as_deref(), Some("\u{FFFD}"));
    }

    /// A shell that never exits, for a pump that needs one to exist.
    #[derive(Debug)]
    struct RunningShell;

    impl ChildKiller for RunningShell {
        fn kill(&mut self) -> io::Result<()> {
            Ok(())
        }
        fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
            Box::new(Self)
        }
    }

    impl Child for RunningShell {
        fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
            Ok(None)
        }
        fn wait(&mut self) -> io::Result<ExitStatus> {
            Err(io::ErrorKind::Unsupported.into())
        }
        fn process_id(&self) -> Option<u32> {
            None
        }
        #[cfg(windows)]
        fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
            None
        }
    }

    fn running_shell() -> Arc<Mutex<Box<dyn Child + Send + Sync>>> {
        Arc::new(Mutex::new(Box::new(RunningShell)))
    }

    /// Yields one chunk per read, then blocks until the sender is dropped.
    struct ChunkReader(Receiver<Vec<u8>>);

    impl Read for ChunkReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let Ok(chunk) = self.0.recv() else {
                return Ok(0);
            };
            buf[..chunk.len()].copy_from_slice(&chunk);
            Ok(chunk.len())
        }
    }

    /// Many small reads become few events with the same text, and
    /// `on_end` runs only after the last of them is emitted.
    #[test]
    fn test_the_pump_joins_small_reads_and_ends_after_the_last_event() {
        let id = Uuid::new_v4();
        let (chunks, reader) = channel();
        let mut expected = String::new();
        for i in 0..1000 {
            let chunk = format!("{i:049}\n");
            expected.push_str(&chunk);
            chunks.send(chunk.into_bytes()).unwrap();
        }
        drop(chunks);
        let (tx, rx) = channel();
        let sink = EventSink::new(tx);
        let shell = running_shell();
        spawn_output_pump(
            sink.clone(),
            id,
            Arc::downgrade(&shell),
            Box::new(ChunkReader(reader)),
            // A marker on the same channel orders `on_end` among the events.
            move || {
                sink.emit(SwarmEvent::WorkerKilled(WorkerKilledPayload {
                    worker_id: id,
                }))
            },
        )
        .unwrap()
        .start();

        let (mut text, mut events) = (String::new(), 0);
        loop {
            match rx.recv_timeout(Duration::from_secs(10)).unwrap().event {
                SwarmEvent::WorkerOutput(output) => {
                    text.push_str(&output.data);
                    events += 1;
                }
                SwarmEvent::WorkerKilled(_) => break,
                other => panic!("unexpected event {other:?}"),
            }
        }
        assert_eq!(text, expected);
        assert!(events < 100, "{events} events for 1000 reads");
        assert!(rx.recv().is_err(), "nothing is emitted after `on_end`");
    }

    /// Output is delivered while the stream stays open and silent.
    #[test]
    fn test_the_pump_delivers_a_lone_chunk_before_end_of_stream() {
        let (chunks, reader) = channel();
        chunks.send(b"prompt> ".to_vec()).unwrap();
        let (tx, rx) = channel();
        let shell = running_shell();
        spawn_output_pump(
            EventSink::new(tx),
            Uuid::new_v4(),
            Arc::downgrade(&shell),
            Box::new(ChunkReader(reader)),
            || {},
        )
        .unwrap()
        .start();
        let event = rx.recv_timeout(Duration::from_secs(10)).unwrap().event;
        assert!(matches!(event, SwarmEvent::WorkerOutput(output) if output.data == "prompt> "));
        drop(chunks);
    }

    /// A pump dropped unstarted ends both its threads silently.
    #[test]
    fn test_a_pump_dropped_unstarted_never_calls_on_end() {
        let (ended_tx, ended) = channel::<()>();
        let (tx, rx) = channel();
        let shell = running_shell();
        drop(
            spawn_output_pump(
                EventSink::new(tx),
                Uuid::new_v4(),
                Arc::downgrade(&shell),
                Box::new(io::repeat(b'x')),
                move || ended_tx.send(()).unwrap(),
            )
            .unwrap(),
        );
        assert_eq!(
            ended.recv_timeout(Duration::from_secs(5)),
            Err(RecvTimeoutError::Disconnected)
        );
        assert!(
            matches!(
                rx.recv_timeout(Duration::from_secs(5)),
                Err(RecvTimeoutError::Disconnected)
            ),
            "the emitter ends without an event"
        );
    }

    #[test]
    fn test_a_parked_thread_runs_only_once_started() {
        let (tx, rx) = std::sync::mpsc::channel();
        let parked = spawn_parked("parked-test".to_owned(), move || tx.send(()).unwrap()).unwrap();
        assert_eq!(parked.thread().name(), Some("parked-test"));
        assert!(
            rx.recv_timeout(Duration::from_millis(100)).is_err(),
            "the body ran before start"
        );
        parked.start();
        rx.recv_timeout(Duration::from_secs(5))
            .expect("the body runs once started");
    }

    #[test]
    fn test_a_parked_thread_dropped_unstarted_never_runs() {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        drop(spawn_parked("dropped-test".to_owned(), move || tx.send(()).unwrap()).unwrap());
        // The body (the only holder of `tx`) is dropped without running.
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5)),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
        );
    }

    /// The drain stops at its cap even when the output never ends.
    #[test]
    fn test_drain_stops_at_its_cap() {
        let drain = spawn_drain(Uuid::new_v4(), Box::new(io::repeat(b'x'))).unwrap();
        assert!(
            drain
                .thread()
                .name()
                .is_some_and(|name| name.starts_with("pty-drain-"))
        );
        drain.join().expect("the drain ends at its cap");
    }

    /// The drain ends at end of stream.
    #[test]
    fn test_drain_ends_at_end_of_stream() {
        let drain = spawn_drain(Uuid::new_v4(), Box::new(io::empty())).unwrap();
        drain.join().expect("the drain ends at end of stream");
    }

    /// A real shell on a real PTY: the watcher reports its exit status
    /// once it exits, and stays silent while it runs.
    #[test]
    fn test_exit_watcher_reports_the_shells_exit() {
        let spawned = spawn_pty(
            Uuid::new_v4(),
            None,
            "",
            &HashMap::new(),
            PtySize::default(),
        )
        .expect("the platform default shell spawns");
        // Drain the shell's output, as the output pump does in a real
        // worker and the kill path does for a stalled one: on macOS an
        // unread prompt would keep the killed shell from ever becoming
        // waitable (see `spawn_drain`).
        spawn_drain(Uuid::new_v4(), spawned.reader).unwrap();
        let process = Arc::new(Mutex::new(spawned.child));
        let (tx, rx) = std::sync::mpsc::channel();
        spawn_exit_watcher(Uuid::new_v4(), Arc::downgrade(&process), move |status| {
            tx.send(status).unwrap();
        })
        .unwrap()
        .start();

        assert!(
            rx.recv_timeout(EXIT_POLL * 2).is_err(),
            "the shell is still running"
        );
        process.lock().kill().unwrap();
        let status = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("the watcher reports the exit");
        assert!(!status.success());
    }
}
