//! Piped-stdio children for JSON-protocol provider CLIs.
//!
//! The agent adapters run Claude Code (`stream-json`) and Codex
//! (`app-server` JSON-RPC) through [`spawn_piped`]: stdin, stdout and
//! stderr are plain pipes, and stdout is framed into newline-delimited
//! JSON lines ([`NdjsonFramer`]).
//!
//! # Why not a PTY
//!
//! A terminal's line discipline echoes input back onto the stream the
//! structured output is read from, turns `\n` into `\r\n` (sometimes a
//! bare `\r`), and invites ANSI escape sequences from any program that
//! thinks it is talking to a terminal. Each of these corrupts NDJSON,
//! which assumes exactly one JSON value per `\n`-terminated line and
//! nothing else on the wire. Interactive shells stay on
//! [`super::pty::spawn_pty`], whose output is meant to be raw terminal
//! bytes; newline-delimited JSON over stdio always comes through here.

use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Context;
use parking_lot::Mutex;
use tokio::sync::mpsc;

use crate::error::AppError;

/// Hard cap on a single NDJSON line's buffered size before its
/// terminating `\n` arrives.
///
/// Real provider protocol lines (tool inputs, block content) stay far
/// below it. A provider that never terminates a line (protocol desync,
/// a bug, or a non-NDJSON stream) fails loudly with
/// [`AppError::LineTooLong`] instead of growing the buffer without
/// bound.
pub const MAX_LINE_BYTES: usize = 10 * 1024 * 1024;

/// Bytes of stderr kept for diagnostics (see
/// [`PipedHandle::stderr_tail`]): enough for a provider's fatal startup
/// message without buffering the whole stream.
pub(crate) const STDERR_TAIL_CAP: usize = 4096;

/// Size of each blocking read from the child's stdout and stderr.
const READ_CHUNK: usize = 4096;

/// A child's stderr as its `piped-err-<pid>` thread keeps it: the last
/// `STDERR_TAIL_CAP` bytes, and whether the thread has stopped reading
/// (end of stream, a read error, or a panic), after which the bytes no
/// longer change. A default tail has no reader, so it never ends.
#[derive(Debug, Default)]
pub struct StderrTail {
    bytes: Mutex<VecDeque<u8>>,
    ended: tokio::sync::watch::Sender<bool>,
}

impl StderrTail {
    /// The kept bytes, oldest first.
    pub fn bytes(&self) -> &Mutex<VecDeque<u8>> {
        &self.bytes
    }

    /// Waits until the reader has stopped, for at most `limit`, and
    /// returns whether it stopped. End of stream comes once the child and
    /// every process that inherited its stderr have exited or closed it.
    pub async fn ended_within(&self, limit: Duration) -> bool {
        let mut ended = self.ended.subscribe();
        matches!(
            tokio::time::timeout(limit, ended.wait_for(|&ended| ended)).await,
            Ok(Ok(_))
        )
    }

    /// Appends one read, keeping the last [`STDERR_TAIL_CAP`] bytes.
    fn push(&self, read: &[u8]) {
        let mut bytes = self.bytes.lock();
        bytes.extend(read);
        bytes.retain_back(STDERR_TAIL_CAP);
    }

    /// Marks the reader stopped. Needs no runtime.
    fn end(&self) {
        self.ended.send_replace(true);
    }
}

/// Capacity of the framed-lines channel. A slow consumer backs it up,
/// and through it the reader thread and the child's stdout pipe, rather
/// than anything being dropped. Buffering ahead of a slow consumer is
/// at most this many queued lines (each at most [`MAX_LINE_BYTES`] plus
/// one read), the lines of the read being sent together with the
/// framer's partial line (at most [`MAX_LINE_BYTES`] plus one read
/// between them), and the OS pipe buffer.
const CHANNEL_CAPACITY: usize = 4096;

/// Windows `CREATE_NO_WINDOW` process-creation flag: the child gets no
/// console window. Without it a console-subsystem child (`claude`,
/// `codex`, `node`) of the windowless release build of the desktop app
/// opens a visible console window of its own.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Incremental NDJSON line framer.
///
/// Buffers a partial line across [`Self::push`] calls and returns every
/// complete (`\n`-terminated), non-empty, whitespace-trimmed line.
///
/// # Guarantees
///
/// - **Linear work.** Each byte is examined by the `\n` search at most
///   once over the framer's lifetime, however the stream is chunked: the
///   search resumes where the previous `push` stopped instead of
///   rescanning the retained partial line. The buffer is compacted once
///   per `push`, not once per line.
/// - **Bounded memory.** A partial line longer than [`MAX_LINE_BYTES`]
///   is an error (see [`Self::push`]), never an unbounded buffer.
/// - **No fragments after an overrun.** Once a line has overrun the
///   cap, the rest of that line is discarded up to and including its
///   `\n`; framing resumes with the next line, so the tail of an
///   oversized value is never reported as a line of its own.
#[derive(Debug, Default)]
pub struct NdjsonFramer {
    buf: Vec<u8>,
    /// Offset into `buf` (after compaction) where the next `\n` search
    /// starts.
    scan_from: usize,
    /// `true` while dropping the rest of a line that overran
    /// [`MAX_LINE_BYTES`].
    discarding: bool,
    /// Bytes examined by `\n` searches so far, so a test can assert the
    /// linear-work guarantee with an exact count instead of a timing.
    #[cfg(test)]
    scan_bytes: u64,
}

impl NdjsonFramer {
    /// Creates an empty framer.
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds newly read bytes in and returns every line they complete
    /// (UTF-8-lossily decoded, trimmed, empty lines dropped). A trailing
    /// partial line is kept for the next call.
    ///
    /// # Errors
    ///
    /// [`AppError::LineTooLong`] once the buffered, unterminated line
    /// grows past [`MAX_LINE_BYTES`]. That push's complete lines are
    /// dropped with it, the buffer is cleared, and the rest of the
    /// oversized line is skipped by later calls; framing then continues
    /// normally. The caller must still treat the error as a failure of
    /// the whole session: a protocol message was lost.
    pub fn push(&mut self, mut bytes: &[u8]) -> Result<Vec<String>, AppError> {
        if self.discarding {
            let Some((_, rest)) = bytes.split_once(|&b| b == b'\n') else {
                return Ok(Vec::new());
            };
            self.discarding = false;
            bytes = rest;
        }
        self.buf.extend_from_slice(bytes);

        let mut lines = Vec::new();
        let mut start = 0;
        loop {
            let haystack = &self.buf[self.scan_from..];
            let found = haystack.iter().position(|&b| b == b'\n');
            #[cfg(test)]
            {
                self.scan_bytes += found.map_or(haystack.len(), |rel| rel + 1) as u64;
            }
            let Some(rel) = found else {
                self.scan_from = self.buf.len();
                break;
            };
            let end = self.scan_from + rel;
            let line = String::from_utf8_lossy(&self.buf[start..end]);
            let line = line.trim();
            if !line.is_empty() {
                lines.push(line.to_owned());
            }
            start = end + 1;
            self.scan_from = start;
        }

        self.buf.drain(..start);
        self.scan_from -= start;

        if self.buf.len() > MAX_LINE_BYTES {
            let bytes = self.buf.len();
            self.buf.clear();
            self.scan_from = 0;
            self.discarding = true;
            return Err(AppError::LineTooLong {
                bytes,
                max: MAX_LINE_BYTES,
            });
        }
        Ok(lines)
    }

    /// Bytes currently buffered as an incomplete trailing line.
    #[cfg(test)]
    fn buffered_len(&self) -> usize {
        self.buf.len()
    }

    /// Bytes examined by every `\n` search so far.
    #[cfg(test)]
    fn scan_bytes(&self) -> u64 {
        self.scan_bytes
    }
}

/// A child process spawned by [`spawn_piped`], with its stdin and its
/// framed stdout.
pub struct PipedHandle {
    /// The child's stdin, for protocol input (see [`write_to_piped`]).
    pub stdin: Box<dyn Write + Send>,
    /// The child process. [`Self::stop`] (or [`stop_tree`], once the
    /// handle is taken apart) ends it with its tree; a bare `kill` ends
    /// only the child, which on Windows can be the `cmd.exe` running a
    /// `.cmd` shim.
    pub child: Child,
    /// Complete NDJSON lines framed from the child's stdout, in order.
    /// Bounded: a slow consumer backs the stream up, nothing is dropped.
    /// Closes once stdout reaches end of stream: the child and every
    /// process that inherited its stdout have exited or closed it, so it
    /// can stay open after the child itself is gone.
    pub lines: mpsc::Receiver<String>,
    /// Receives the framer's [`AppError::LineTooLong`] if the child ever
    /// writes an unterminated line past [`MAX_LINE_BYTES`]. Framing goes
    /// on afterwards, but a value here means a protocol message was lost:
    /// the caller must treat it as a failure of the whole session.
    pub framer_errors: mpsc::UnboundedReceiver<AppError>,
    /// The last `STDERR_TAIL_CAP` bytes of the child's stderr, updated
    /// as they arrive, for diagnostics such as a provider's fatal startup
    /// message, and whether its end has been read. The `piped-err-<pid>`
    /// thread is the only writer.
    pub stderr_tail: Arc<StderrTail>,
}

/// How a provider is asked to exit before [`stop_tree`] force-kills its
/// process tree. Each provider picks the sequence its protocol defines as
/// a clean exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitSequence {
    /// Close stdin, then wait out the grace: for a provider that ends its
    /// session at stdin EOF (Codex `app-server`, Claude Code's
    /// `stream-json` input when idle).
    CloseStdinThenWait,
    /// Ask the whole tree to terminate (`SIGTERM` to the group on Unix;
    /// nothing on Windows, see `worker::tree_kill`), close stdin, then
    /// wait out the grace: for a provider that only exits mid-work on a
    /// signal.
    SignalThenCloseStdin,
}

/// How often [`stop_tree`] polls the child while it waits out the grace.
const EXIT_POLL: Duration = Duration::from_millis(20);

/// Stops `child` and its process tree: runs `sequence` (`close_stdin`
/// closes the child's stdin, however the caller holds it), gives the
/// child `grace` to exit, and force-kills the tree if it still runs
/// (`worker::tree_kill::kill`).
///
/// A zero `grace` is a forced stop: `sequence` is skipped, the tree is
/// killed first and stdin closed after it, so a provider that exits
/// cleanly at stdin EOF cannot end its work on its own before the kill
/// lands (on Windows `taskkill` takes milliseconds to start, and a
/// provider's EOF exit can take less).
///
/// `try_wait` comes before each step, and nothing is signalled once the
/// child has exited (its pid may already be reused); `close_stdin` runs
/// either way. The child is left for the caller to reap: `wait` returns
/// at once after this. Blocks for up to `grace` plus, on Windows, the run
/// of `taskkill`: call it on the blocking pool.
pub fn stop_tree(
    child: &mut Child,
    close_stdin: impl FnOnce(),
    sequence: ExitSequence,
    grace: Duration,
) {
    if grace.is_zero() {
        super::tree_kill::kill(child);
        close_stdin();
        return;
    }
    if sequence == ExitSequence::SignalThenCloseStdin {
        super::tree_kill::terminate(child);
    }
    close_stdin();
    let deadline = Instant::now() + grace;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(EXIT_POLL),
            Ok(None) => break,
            Err(error) => {
                tracing::warn!(pid = child.id(), %error, "polling a stopping child failed");
                break;
            }
        }
    }
    super::tree_kill::kill(child);
}

/// [`stop_tree`] with [`ExitSequence::CloseStdinThenWait`], for a provider that
/// can exit cleanly and leave a process of its own running: Codex does so with
/// the `git clone` of its plugin catalog, which writes on in the provider's
/// home and holds its stdout. That process is ended too. Two get away: on
/// Windows one whose parent came and went between two looks, some 40 ms apart,
/// and on Unix one that left the child's process group. The child is left for
/// the caller to reap. Blocks as `stop_tree` does, and on Windows for one more
/// `taskkill` when something was left.
pub(crate) fn stop_tree_and_leftovers(
    child: &mut Child,
    close_stdin: impl FnOnce(),
    grace: Duration,
) {
    let mut tree = super::tree_kill::Tree::of(child);
    if grace.is_zero() {
        tree.end(child);
        close_stdin();
        return;
    }
    close_stdin();
    let deadline = Instant::now() + grace;
    while !tree.has_exited(child) && Instant::now() < deadline {
        std::thread::sleep(EXIT_POLL);
    }
    tree.end(child);
}

impl PipedHandle {
    /// Stops the child and its process tree with `sequence` and `grace`
    /// (see [`stop_tree`]; closing stdin here drops [`Self::stdin`]), then
    /// reaps it. Blocking: call it on the blocking pool.
    ///
    /// # Errors
    ///
    /// Fails only if the child cannot be reaped.
    pub fn stop(&mut self, sequence: ExitSequence, grace: Duration) -> io::Result<ExitStatus> {
        let stdin = &mut self.stdin;
        stop_tree(
            &mut self.child,
            || drop(std::mem::replace(stdin, Box::new(io::sink()))),
            sequence,
            grace,
        );
        self.child.wait()
    }
}

/// Spawns `program` with piped stdio and frames its stdout as NDJSON.
///
/// ```text
/// ┌──────────┐ blocking read ┌─────────────────┐ mpsc(String) ┌────────┐
/// │  child   │──────────────▶│ piped-out-<pid> │─────────────▶│ caller │
/// │ (stdout) │  4 KiB chunks │ thread          │   `lines`    │        │
/// └──────────┘               │ NdjsonFramer    │              └────────┘
///                            └─────────────────┘
/// ```
///
/// The `piped-out-<pid>` thread frames each read as it arrives and sends
/// the lines with a blocking send, so a full `lines` channel stops it
/// reading and the child's stdout pipe fills up; a framer error goes to
/// [`PipedHandle::framer_errors`] only after every line framed before it
/// is queued on `lines`. Nothing here needs a Tokio runtime.
///
/// stderr is drained by a `piped-err-<pid>` thread, so a child writing
/// diagnostics can never block on a full pipe, and its last bytes are
/// kept in [`PipedHandle::stderr_tail`]. Both reader threads are plain
/// named threads, not the runtime's blocking pool (they live at least as
/// long as the pipes they read), and each ends at end of stream, which
/// comes once the child and every process that inherited that pipe have
/// exited or closed it, possibly after the child's own exit.
///
/// `args` is an argument vector, never a shell string. The child
/// inherits the process environment plus `env`, and starts in `cwd`
/// (the current directory when empty). On Windows it gets no console
/// window; on Unix it leads its own process group, so
/// [`PipedHandle::stop`] reaches everything it starts.
///
/// Only the program, the working directory and the argument and
/// environment counts are recorded in the tracing span: arguments and
/// environment values can carry credentials.
///
/// # Errors
///
/// Fails if the child cannot be spawned, its stdio cannot be captured,
/// or a reader thread cannot be created (the child is then killed and
/// reaped first).
#[tracing::instrument(
    skip_all,
    fields(%program, %cwd, arg_count = args.len(), env_key_count = env.len())
)]
pub fn spawn_piped(
    program: &str,
    args: &[String],
    cwd: &str,
    env: &HashMap<String, String>,
) -> anyhow::Result<PipedHandle> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .envs(env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if !cwd.is_empty() {
        cmd.current_dir(cwd);
    }
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, CREATE_NO_WINDOW);
    super::tree_kill::lead_own_group(&mut cmd);

    let mut child = cmd.spawn().context("failed to spawn piped child process")?;
    let pid = child.id();

    let Readers {
        stdin,
        lines,
        framer_errors,
        stderr_tail,
    } = match start_readers(&mut child, pid) {
        Ok(readers) => readers,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(e);
        }
    };

    Ok(PipedHandle {
        stdin: Box::new(stdin),
        child,
        lines,
        framer_errors,
        stderr_tail,
    })
}

/// A child's stdin plus what its running reader threads feed.
struct Readers {
    stdin: ChildStdin,
    /// NDJSON lines framed by the `piped-out-<pid>` thread.
    lines: mpsc::Receiver<String>,
    /// The framer's errors, from the same thread.
    framer_errors: mpsc::UnboundedReceiver<AppError>,
    /// Kept up to date by the `piped-err-<pid>` thread.
    stderr_tail: Arc<StderrTail>,
}

/// Takes the child's stdio and starts both reader threads.
fn start_readers(child: &mut Child, pid: u32) -> anyhow::Result<Readers> {
    let stdin = child
        .stdin
        .take()
        .context("failed to capture child stdin")?;
    let stdout = child
        .stdout
        .take()
        .context("failed to capture child stdout")?;
    let stderr = child
        .stderr
        .take()
        .context("failed to capture child stderr")?;
    let stderr_tail = Arc::new(StderrTail {
        bytes: Mutex::new(VecDeque::with_capacity(STDERR_TAIL_CAP)),
        ended: tokio::sync::watch::Sender::new(false),
    });
    drain_stderr(pid, stderr, Arc::clone(&stderr_tail))
        .context("failed to start the stderr reader thread")?;
    let (lines, framer_errors) =
        read_stdout(pid, stdout).context("failed to start the stdout reader thread")?;
    Ok(Readers {
        stdin,
        lines,
        framer_errors,
        stderr_tail,
    })
}

/// Starts the `piped-err-<pid>` thread: reads stderr to its end, keeping
/// the last [`STDERR_TAIL_CAP`] bytes in `tail`, and marks `tail` ended
/// however the thread stops.
fn drain_stderr(pid: u32, mut stderr: ChildStderr, tail: Arc<StderrTail>) -> io::Result<()> {
    std::thread::Builder::new()
        .name(format!("piped-err-{pid}"))
        .spawn(move || {
            let tail = std::mem::DropGuard::new(tail, |tail| tail.end());
            let mut buf = [0u8; READ_CHUNK];
            loop {
                match stderr.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        tracing::debug!(pid, bytes = n, "piped child stderr chunk");
                        tail.push(&buf[..n]);
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                    Err(e) => {
                        tracing::debug!(pid, error = %e, "piped child stderr read failed");
                        break;
                    }
                }
            }
        })
        .map(drop)
}

/// Starts the `piped-out-<pid>` thread: frames stdout into NDJSON lines
/// and returns them with the framer's errors (see [`PipedHandle`]).
/// The thread ends at end of stream, on a read error, or once the lines
/// receiver is gone.
fn read_stdout(
    pid: u32,
    mut stdout: ChildStdout,
) -> io::Result<(mpsc::Receiver<String>, mpsc::UnboundedReceiver<AppError>)> {
    let (line_tx, line_rx) = mpsc::channel(CHANNEL_CAPACITY);
    let (err_tx, err_rx) = mpsc::unbounded_channel();
    std::thread::Builder::new()
        .name(format!("piped-out-{pid}"))
        .spawn(move || {
            let mut framer = NdjsonFramer::new();
            let mut buf = [0u8; READ_CHUNK];
            loop {
                match stdout.read(&mut buf) {
                    Ok(0) => return,
                    Ok(n) => match framer.push(&buf[..n]) {
                        Ok(lines) => {
                            for line in lines {
                                if line_tx.blocking_send(line).is_err() {
                                    return;
                                }
                            }
                        }
                        Err(e) => {
                            tracing::error!(pid, error = %e, "NDJSON framer error; the session has lost a message");
                            // Unbounded, so never a stall; dropped if
                            // nobody listens.
                            let _ = err_tx.send(e);
                        }
                    },
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                    Err(e) => {
                        tracing::error!(pid, error = %e, "piped child stdout read failed");
                        return;
                    }
                }
            }
        })?;
    Ok((line_rx, err_rx))
}

/// Writes `data` to a piped child's stdin and flushes it.
///
/// Blocks while the pipe is full (the child is not reading); call it off
/// the async runtime's worker threads.
///
/// # Errors
///
/// Fails if the write or the flush fails, for example once the child
/// has exited.
pub fn write_to_piped(writer: &mut dyn Write, data: &[u8]) -> anyhow::Result<()> {
    writer
        .write_all(data)
        .context("failed to write to piped child stdin")?;
    writer.flush().context("failed to flush piped stdin writer")
}

#[cfg(test)]
mod tests {
    use std::assert_matches;

    use super::*;

    // ── NdjsonFramer ──────────────────────────────────────────────────

    #[test]
    fn test_framer_handles_line_split_across_two_pushes() {
        let mut framer = NdjsonFramer::new();
        let first = framer.push(b"{\"type\":\"sys").unwrap();
        assert!(first.is_empty(), "no complete line yet");
        let second = framer.push(b"tem_init\"}\n").unwrap();
        assert_eq!(second, [r#"{"type":"system_init"}"#]);
        assert_eq!(framer.buffered_len(), 0);
    }

    #[test]
    fn test_framer_handles_multiple_complete_lines_in_one_push() {
        let mut framer = NdjsonFramer::new();
        let lines = framer.push(b"{\"a\":1}\n{\"a\":2}\n{\"a\":3}\n").unwrap();
        assert_eq!(lines, [r#"{"a":1}"#, r#"{"a":2}"#, r#"{"a":3}"#]);
    }

    #[test]
    fn test_framer_skips_empty_lines() {
        let mut framer = NdjsonFramer::new();
        let lines = framer.push(b"\n\n{\"a\":1}\n\n").unwrap();
        assert_eq!(lines, [r#"{"a":1}"#]);
    }

    /// A provider writing text-mode output on Windows can end lines with
    /// `\r\n`; the `\r` is trimmed.
    #[test]
    fn test_framer_trims_trailing_carriage_return() {
        let mut framer = NdjsonFramer::new();
        let lines = framer.push(b"{\"a\":1}\r\n").unwrap();
        assert_eq!(lines, [r#"{"a":1}"#]);
    }

    #[test]
    fn test_framer_handles_a_giant_line_across_many_pushes() {
        let mut framer = NdjsonFramer::new();
        let big_value = "x".repeat(200_000);
        let chunk1 = format!("{{\"big\":\"{}", &big_value[..100_000]);
        let chunk2 = format!("{}\"}}\n", &big_value[100_000..]);

        assert_eq!(framer.push(chunk1.as_bytes()).unwrap(), [] as [&str; 0]);
        assert_eq!(framer.buffered_len(), chunk1.len());

        let lines = framer.push(chunk2.as_bytes()).unwrap();
        assert_eq!(lines, [format!("{{\"big\":\"{big_value}\"}}")]);
        assert_eq!(framer.buffered_len(), 0, "buffer fully compacted");
    }

    #[test]
    fn test_framer_no_trailing_newline_keeps_partial_line_buffered() {
        let mut framer = NdjsonFramer::new();
        let lines = framer.push(b"{\"incomplete\":true}").unwrap();
        assert_eq!(lines, [] as [&str; 0]);
        assert!(framer.buffered_len() > 0);
    }

    /// A 2 MiB line fed in `spawn_piped`'s 4 KiB read chunks (512
    /// pushes) costs linear `\n`-search work. A framer that rescanned the
    /// retained partial line on every push would examine about
    /// 4096 × 512² / 2 ≈ 537M bytes here, far past the bound of four
    /// times the input.
    #[test]
    fn test_framer_scans_a_giant_line_fed_in_many_small_chunks_linearly() {
        let mut framer = NdjsonFramer::new();
        let line = format!("{{\"big\":\"{}\"}}\n", "y".repeat(2 * 1024 * 1024));
        let bytes = line.as_bytes();

        let mut fed = 0;
        for chunk in bytes.chunks(READ_CHUNK) {
            let lines = framer.push(chunk).unwrap();
            fed += chunk.len();
            // Only the last chunk, carrying the `\n`, completes a line.
            assert_eq!(lines.len(), usize::from(fed == bytes.len()));
        }

        let scanned = framer.scan_bytes();
        assert!(
            scanned <= fed as u64 * 4,
            "expected about {fed} bytes of scanning, got {scanned}"
        );
    }

    /// An unterminated line past `MAX_LINE_BYTES` is a typed error, not
    /// an ever-growing buffer.
    #[test]
    fn test_framer_errors_on_line_exceeding_max_line_bytes() {
        let mut framer = NdjsonFramer::new();
        let result = framer.push(&vec![b'z'; MAX_LINE_BYTES + 1]);
        assert_matches!(
            result,
            Err(AppError::LineTooLong { bytes, max: MAX_LINE_BYTES }) if bytes == MAX_LINE_BYTES + 1
        );
        assert_eq!(framer.buffered_len(), 0, "buffer cleared on overrun");
    }

    /// The rest of an oversized line, still streaming in after the
    /// overrun, is dropped up to and including its `\n`, so no JSON
    /// fragment is ever framed as a line; framing resumes with the next
    /// line.
    #[test]
    fn test_framer_discards_the_rest_of_an_overrun_line() {
        let mut framer = NdjsonFramer::new();
        assert!(framer.push(&vec![b'z'; MAX_LINE_BYTES + 1]).is_err());

        assert_eq!(
            framer.push(b"zzzz still the same line").unwrap(),
            [] as [&str; 0]
        );
        assert_eq!(framer.push(b"zz\"}").unwrap(), [] as [&str; 0]);
        assert_eq!(
            framer.push(b"\n{\"a\":1}\n{\"b\"").unwrap(),
            [r#"{"a":1}"#],
            "the oversized line's tail is dropped, the next line is kept"
        );
        assert_eq!(framer.push(b":2}\n").unwrap(), [r#"{"b":2}"#]);
    }

    /// An overrun whose `\n` arrives in the very next byte: nothing is
    /// emitted for it and the following line frames normally.
    #[test]
    fn test_framer_resumes_right_after_an_overrun_lines_newline() {
        let mut framer = NdjsonFramer::new();
        assert!(framer.push(&vec![b'z'; MAX_LINE_BYTES + 1]).is_err());
        assert_eq!(framer.push(b"\n{\"a\":1}\n").unwrap(), [r#"{"a":1}"#]);
    }

    // ── spawn_piped ───────────────────────────────────────────────────

    /// A command that copies its stdin to its stdout, byte for byte.
    fn platform_echo() -> (&'static str, Vec<String>) {
        if cfg!(windows) {
            (
                "powershell.exe",
                ["-NoProfile", "-NonInteractive", "-Command", "$input"]
                    .map(String::from)
                    .into(),
            )
        } else {
            ("/bin/sh", ["-c", "cat"].map(String::from).into())
        }
    }

    /// A command that writes `bytes` `x`s and then `END` to stderr.
    fn platform_stderr_flood(bytes: usize) -> (&'static str, Vec<String>) {
        if cfg!(windows) {
            (
                "powershell.exe",
                vec![
                    "-NoProfile".to_owned(),
                    "-NonInteractive".to_owned(),
                    "-Command".to_owned(),
                    format!("[Console]::Error.Write('x' * {bytes} + 'END')"),
                ],
            )
        } else {
            (
                "/bin/sh",
                vec![
                    "-c".to_owned(),
                    format!("head -c {bytes} /dev/zero | tr '\\0' x 1>&2; printf END 1>&2"),
                ],
            )
        }
    }

    /// Reaps `child`, then waits (up to 10 s) for the `piped-err-<pid>`
    /// thread to reach end of stream, which it reaches at its own pace
    /// after the child exits, and returns the final tail.
    async fn final_stderr_tail(mut child: Child, tail: &StderrTail) -> Vec<u8> {
        tokio::task::spawn_blocking(move || child.wait())
            .await
            .expect("the reap task ends")
            .expect("the child is reaped");
        assert!(
            tail.ended_within(Duration::from_secs(10)).await,
            "the stderr reader reaches end of stream"
        );
        tail.bytes().lock().iter().copied().collect()
    }

    /// Lines written to a real child's stdin come back, framed, on
    /// `lines`.
    #[tokio::test]
    async fn test_spawn_piped_round_trips_ndjson_lines_with_a_real_child() {
        let (program, args) = platform_echo();
        let mut handle = spawn_piped(program, &args, "", &HashMap::new()).expect("spawns");

        write_to_piped(
            handle.stdin.as_mut(),
            b"{\"type\":\"one\"}\n{\"type\":\"two\"}\n",
        )
        .expect("write to child stdin should succeed");
        // EOF on stdin lets the echo command finish.
        drop(handle.stdin);

        // 60 s, not 10: on Windows the echo child is powershell.exe, whose cold
        // start on a fresh CI runner has exceeded 10 s (PR #40, run 38554129656);
        // the deadline guards against a hang, not against a slow start.
        let mut received = Vec::new();
        while received.len() < 2 {
            match tokio::time::timeout(Duration::from_mins(1), handle.lines.recv()).await {
                Ok(Some(line)) => received.push(line),
                Ok(None) => break,
                Err(_) => panic!("timed out waiting for echoed NDJSON lines, got: {received:?}"),
            }
        }
        assert_eq!(received, [r#"{"type":"one"}"#, r#"{"type":"two"}"#]);

        let _ = tokio::task::spawn_blocking(move || handle.child.wait()).await;
    }

    /// Runs a blocking test body on its own thread and fails the test if
    /// it has not finished within a minute, so a `lines` channel that
    /// never closes fails with a message instead of hanging the run. A
    /// minute, as in the async round trip above: on Windows the echo
    /// child is a cold-starting powershell.exe.
    fn within_a_minute(body: impl FnOnce() + Send + 'static) {
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let runner = std::thread::spawn(move || {
            body();
            let _ = done_tx.send(());
        });
        match done_rx.recv_timeout(Duration::from_mins(1)) {
            Ok(()) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                panic!("spawn_piped test body did not finish within a minute")
            }
            // The body panicked before sending: re-raise its panic here.
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                if let Err(panic) = runner.join() {
                    std::panic::resume_unwind(panic);
                }
            }
        }
    }

    /// Framing runs on the `piped-out-<pid>` thread, so a plain thread
    /// with no Tokio runtime can spawn the child and read its lines.
    #[test]
    fn test_spawn_piped_needs_no_tokio_runtime() {
        within_a_minute(|| {
            let (program, args) = platform_echo();
            let mut handle =
                spawn_piped(program, &args, "", &HashMap::new()).expect("spawns outside a runtime");

            write_to_piped(handle.stdin.as_mut(), b"{\"type\":\"one\"}\n")
                .expect("write to child stdin should succeed");
            // EOF on stdin lets the echo command finish, which closes `lines`.
            drop(handle.stdin);

            assert_eq!(
                handle.lines.blocking_recv().as_deref(),
                Some(r#"{"type":"one"}"#)
            );
            assert_eq!(handle.lines.blocking_recv(), None);
            let _ = handle.child.wait();
        });
    }

    /// A framer error is sent only after every line framed before it is
    /// already queued on `lines`, which both provider readers rely on when
    /// they drain `lines` with `try_recv` on an error; framing then
    /// resumes with the next line.
    #[cfg(unix)]
    #[test]
    fn test_spawn_piped_queues_earlier_lines_before_a_framer_error() {
        within_a_minute(|| {
            // Two read chunks past the cap: some push ends with more than
            // `MAX_LINE_BYTES` buffered and no `\n`, whatever the pipe's
            // read sizes, so the overrun is always reported.
            let overrun = MAX_LINE_BYTES + 2 * READ_CHUNK;
            let script = format!(
                "printf '{{\"before\":1}}\\n'; head -c {overrun} /dev/zero | tr '\\0' z; printf '\\n{{\"after\":2}}\\n'"
            );
            let mut handle =
                spawn_piped("/bin/sh", &["-c".to_owned(), script], "", &HashMap::new())
                    .expect("spawns");

            let error = handle
                .framer_errors
                .blocking_recv()
                .expect("the overrun is reported");
            assert_matches!(
                error,
                AppError::LineTooLong {
                    max: MAX_LINE_BYTES,
                    ..
                }
            );
            assert_eq!(
                handle.lines.try_recv().ok().as_deref(),
                Some(r#"{"before":1}"#),
                "the line before the overrun is queued by the time the error arrives"
            );
            assert_eq!(
                handle.lines.blocking_recv().as_deref(),
                Some(r#"{"after":2}"#)
            );
            assert_eq!(handle.lines.blocking_recv(), None);
            let _ = handle.child.wait();
        });
    }

    /// A program that does not exist is a spawn error, not a panic or a
    /// half-built handle.
    #[tokio::test]
    async fn test_spawn_piped_reports_a_missing_program() {
        let result = spawn_piped("swarm-no-such-program", &[], "", &HashMap::new());
        let err = result.err().expect("spawning a missing program fails");
        assert!(format!("{err:#}").contains("failed to spawn"), "{err:#}");
    }

    /// A provider's fatal stderr message can be read from `stderr_tail`.
    #[tokio::test]
    async fn test_stderr_tail_retains_diagnostic_output() {
        const EXPECTED: &str = "fatal: not authenticated";
        let (program, args) = if cfg!(windows) {
            (
                "powershell.exe",
                vec![
                    "-NoProfile".to_owned(),
                    "-NonInteractive".to_owned(),
                    "-Command".to_owned(),
                    format!("[Console]::Error.WriteLine('{EXPECTED}')"),
                ],
            )
        } else {
            (
                "/bin/sh",
                vec!["-c".to_owned(), format!("echo '{EXPECTED}' 1>&2")],
            )
        };

        let handle = spawn_piped(program, &args, "", &HashMap::new()).expect("spawns");
        let tail = final_stderr_tail(handle.child, &handle.stderr_tail).await;
        let tail = String::from_utf8_lossy(&tail);
        assert!(tail.contains(EXPECTED), "stderr_tail: {tail:?}");
    }

    /// Past its cap the tail keeps exactly the most recent
    /// `STDERR_TAIL_CAP` bytes.
    #[tokio::test]
    async fn test_stderr_tail_keeps_only_the_last_bytes() {
        let (program, args) = platform_stderr_flood(3 * STDERR_TAIL_CAP);
        let handle = spawn_piped(program, &args, "", &HashMap::new()).expect("spawns");
        let tail = final_stderr_tail(handle.child, &handle.stderr_tail).await;
        assert_eq!(tail.len(), STDERR_TAIL_CAP);
        assert!(
            tail.ends_with(b"END"),
            "the tail ends with the last bytes written"
        );
        assert!(tail.iter().rev().skip(3).all(|&b| b == b'x'));
    }
}
