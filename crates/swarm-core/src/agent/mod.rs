//! Multi-provider agent execution.
//!
//! One Rust trait pair ([`adapter::AgentAdapter`] / [`adapter::AgentSession`])
//! every provider CLI implements, so every provider's turns land as
//! normalized `agent_*` events (`crate::events::emitter`) on the
//! ordered spine (`crate::orchestration`). `docs/architecture.md`'s
//! Adapter Layer section has the full design.
//!
//! ## Module Layout
//!
//! - [`adapter`] — the trait pair, [`adapter::Capabilities`], and every
//!   supporting type (`ProviderId`, `AgentSpawnSpec`, `TurnInput`, ...)
//! - [`claude_code`] — `ClaudeCodeAdapter`/`ClaudeCodeSession`: the
//!   `claude` CLI's `stream-json` protocol and its control requests
//!   (handshake, interrupt, interactive permissions) over
//!   [`crate::worker::proc::spawn_piped`]
//! - [`codex`] — `CodexAdapter`/`CodexSession`: `codex app-server`'s
//!   JSON-RPC 2.0 protocol over the same [`crate::worker::proc::spawn_piped`]
//!   substrate
//! - `child_leases` — per-worker counts of provider children not yet
//!   reaped, which a kill waits on before it removes the worktree
//! - `work_folder` — the folder a session works in, compared with the home
//!   folder, in which no agent writes without a question
//! - `delivery` — how far one line to a provider's stdin got, so an answer
//!   counts as sent for every reader of it or for none
//! - [`scheduler`] — priority + concurrency gating for agent turns
//! - [`registry`] — live `Arc<dyn AgentSession>` handles keyed by
//!   worker id, the counterpart to
//!   [`crate::worker::registry::WorkerRegistry`] for provider sessions
//! - `snapshot` — what a session keeps to answer
//!   [`adapter::AgentSession::snapshot`]: the facts it announced and its
//!   open questions
//! - `unfinished` — the words of a block that still streams, which the log
//!   gets if its turn ends before the block is complete
//!
//! ## Wiring
//!
//! [`crate::runtime::Runtime::start`] builds one adapter per implemented
//! provider, one [`registry::AgentSessionRegistry`] and one
//! [`scheduler::AgentScheduler`], which both shells (the desktop app and
//! `swarmd`) share. `agent_spawn`/`agent_probe` pick the adapter by
//! [`adapter::ProviderId`]; the commands that act on a live session reach
//! it through the registry by worker id.

use std::borrow::Cow;
use std::collections::VecDeque;
use std::sync::LazyLock;
use std::time::Duration;

use parking_lot::Mutex;
use regex::Regex;

use crate::worker::proc::{STDERR_TAIL_CAP, StderrTail};

pub mod adapter;
pub(crate) mod child_leases;
pub mod claude_code;
pub mod codex;
mod delivery;
#[cfg(test)]
mod honesty;
pub mod registry;
pub mod scheduler;
mod snapshot;
mod unfinished;
mod work_folder;

pub use adapter::{
    AgentAdapter, AgentSession, AgentSessionSnapshot, AgentSpawnSpec, AgentTurnStatus, BoxFuture,
    CancelGranularity, Capabilities, ExitSummary, OpenPermission, OpenTurn, PermissionDecision,
    PermissionId, ProbeReport, ProviderId, SessionKey, TrustTier, TurnId, TurnInput,
};
pub use claude_code::{ClaudeCodeAdapter, ClaudeCodeSession};
pub use codex::{CodexAdapter, CodexSession};
pub use registry::AgentSessionRegistry;
pub use scheduler::{
    AgentScheduler, AgentSchedulerConfig, AgentTurnRequest, MAX_AGENT_CONCURRENCY,
    MIN_AGENT_CONCURRENCY, Reservation, TurnPriority, TurnSlots,
};
#[cfg(test)]
pub(crate) use snapshot::listed_session;
pub use work_folder::WorkFolder;

/// Prefix of the synthesized settlement error for every ungraceful exit of
/// a provider child (killed, crashed, or an NDJSON framer failure) —
/// Condition B. In parentheses it is followed by the cause SWARM knows (a
/// framer error), else [`stderr_snippet`] of the child's stderr tail
/// (`Stderr: …` or `No Stderr Output`). Both adapters settle with it.
pub(crate) const PROCESS_EXITED_WITHOUT_RECEIPT: &str = "Process Exited Without A Receipt";

/// The settlement error of a turn whose provider child was not yet seen dead
/// when the app closed its log
/// ([`adapter::AgentSession::end_in_log`]).
pub(crate) const APP_CLOSED_BEFORE_THE_TURN_ENDED: &str = "The App Closed Before This Turn Ended";

cfg_select! {
    unix => {
        /// The terminating signal's name for a Unix exit status (`SIGKILL` for
        /// signal 9), `signal <n>` for one outside the table, and `None` for a
        /// normal exit. Shared by both adapters so an [`ExitSummary`]'s `signal`
        /// reads the same whichever provider produced it.
        pub(crate) fn signal_name(status: &std::process::ExitStatus) -> Option<String> {
            use std::os::unix::process::ExitStatusExt;
            /// Signals whose numbers agree across Linux and macOS.
            const NAMES: [(i32, &str); 9] = [
                (1, "SIGHUP"),
                (2, "SIGINT"),
                (3, "SIGQUIT"),
                (6, "SIGABRT"),
                (9, "SIGKILL"),
                (11, "SIGSEGV"),
                (13, "SIGPIPE"),
                (14, "SIGALRM"),
                (15, "SIGTERM"),
            ];
            status.signal().map(|signal| {
                NAMES
                    .iter()
                    .find(|(number, _)| *number == signal)
                    .map_or_else(
                        || format!("signal {signal}"),
                        |(_, name)| (*name).to_owned(),
                    )
            })
        }
    }
    _ => {
        /// Windows has no signals: a killed process has only an exit code.
        pub(crate) fn signal_name(_status: &std::process::ExitStatus) -> Option<String> {
            None
        }
    }
}

/// Runs `step`, a blocking teardown step such as
/// [`crate::worker::proc::stop_tree`], and catches its panic, so the
/// caller still holds the child to reap; the error reads like a
/// [`tokio::task::JoinError`] for a panic. Shared by both adapters'
/// teardowns.
pub(crate) fn catch_step_panic(step: impl FnOnce()) -> Result<(), String> {
    // Unwind safety: what `step` borrows (the child) is only reaped
    // afterwards, which polls, kills and waits whatever state it is in.
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(step)).map_err(|payload| {
        match payload
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
        {
            Some(message) => format!("panicked with message {message:?}"),
            None => "panicked".to_owned(),
        }
    })
}

/// ANSI escape sequences: CSI (SGR colours and the like) and OSC (e.g.
/// hyperlinks). A provider CLI can colour its stderr even into a pipe, and a
/// code glued to a token (`\x1b[0mhttps://u:p@h`, `\x1b[0msk-…`) defeats the
/// word boundary the redaction patterns anchor on.
static ANSI_ESCAPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?)").expect("valid regex")
});

/// Removes ANSI escape sequences (CSI and OSC) from `text`, borrowing it when
/// it holds none. An OSC without a terminator ends at the next ESC or at the
/// end of the text.
pub(crate) fn strip_ansi(text: &str) -> Cow<'_, str> {
    ANSI_ESCAPE.replace_all(text, "")
}

/// The tail of a child's stderr as one line for a failure message:
/// `Stderr: <text>`, `Stderr: [Control Sequences Only]` when everything it
/// wrote but whitespace was inside escape sequences, or `No Stderr Output`
/// when it wrote nothing but whitespace (a tail cut at either end reads
/// `Stderr: [Truncated]` instead of either).
/// Shared by both provider adapters, which keep the same bounded byte
/// tail of their CLI's stderr.
///
/// Recognized credentials are redacted ([`crate::redact::redact`])
/// because the snippet lands in persisted settlement errors. A full tail
/// (`STDERR_TAIL_CAP` bytes) may have lost its front to the ring, possibly
/// inside a token, and a token's tail alone matches no redaction pattern
/// (`ant-api03-…`, `//u:tok@h`). Every pattern but `Bearer <token>` and
/// `Authorization: Basic <credentials>` excludes whitespace, so the leading
/// run of non-whitespace bytes is dropped before redacting (a ring cut
/// inside either header, before its credential, leaves that credential
/// shown); a full tail with nothing but whitespace left after that run
/// yields `Stderr: [Truncated]`. An unterminated trailing run is dropped
/// too (the drain thread can sit between two reads of one write, so it may
/// be the front half of a token), and the rest is cleaned by
/// [`stderr_snippet_text`].
pub(crate) fn stderr_snippet(tail: &Mutex<VecDeque<u8>>) -> String {
    let mut tail = tail.lock();
    let full = tail.len() >= STDERR_TAIL_CAP;
    let mut bytes: &[u8] = tail.make_contiguous();
    if full {
        let partial = bytes
            .iter()
            .position(u8::is_ascii_whitespace)
            .unwrap_or(bytes.len());
        bytes = &bytes[partial..];
    }
    // The drain thread can sit between two reads of one write, so an
    // unterminated last run may be the front half of a token: drop it too.
    let cut_end = bytes.last().is_some_and(|byte| !byte.is_ascii_whitespace());
    if cut_end {
        let end = bytes
            .iter()
            .rposition(u8::is_ascii_whitespace)
            .map_or(0, |index| index + 1);
        bytes = &bytes[..end];
    }
    let raw = String::from_utf8_lossy(bytes);
    let text = stderr_snippet_text(&raw);
    match text.trim() {
        "" if full || cut_end => "Stderr: [Truncated]".to_owned(),
        "" if raw.trim().is_empty() => "No Stderr Output".to_owned(),
        "" => "Stderr: [Control Sequences Only]".to_owned(),
        text => format!("Stderr: {text}"),
    }
}

/// The snippet's text: [`strip_ansi`], then [`crate::redact::redact`] over
/// all of it, then [`strip_leftover_escapes`] over that redacted text, then
/// [`crate::redact::redact`] once more.
fn stderr_snippet_text(text: &str) -> String {
    let first = crate::redact::redact(&strip_ansi(text));
    let cleaned = strip_leftover_escapes(&first);
    crate::redact::redact(&cleaned)
}

/// The escape sequences [`ANSI_ESCAPE`] leaves in the text, read as
/// `src/lib/ansi.ts` reads them (its `SOS_PM`, `DCS`, `APC`, `NF` and
/// `SHORT_ESCAPE`, in their ESC forms), matched in linear time as every
/// `regex` is. The C0 controls between an ESC and its opener and inside an
/// nF escape, which the frontend keeps in place, are deleted with the
/// sequence. An nF escape cut short by a character from U+00A0 up loses
/// its intermediates here, where the frontend removes the ESC alone and
/// shows them. An ESC before `[` or `]` that [`ANSI_ESCAPE`] did not take
/// goes alone.
static LEFTOVER_ESCAPE: LazyLock<Regex> = LazyLock::new(|| {
    // The C0 controls xterm.js runs inside a sequence: all but CAN, SUB and ESC.
    let executed = r"\x00-\x17\x19\x1c-\x1f";
    // An ESC and the run of those controls and DELs before its opener.
    let esc = format!(r"\x1b[{executed}\x7f]*");
    // A string ends at ST, or at a CAN or SUB that goes with it; at an ESC,
    // a C1 control or the end of the text it ends and leaves that character.
    let string_end = r"(?:\x1b\\|[\x18\x1a\x9c])?";
    // SOS (`ESC X`) and PM (`ESC ^`): a character from U+00A0 up ends one
    // and goes with it.
    let sos_pm =
        format!(r"{esc}[X^][\x00-\x17\x19\x1c-\x7f]*(?:\x1b\\|[\x18\x1a\x9c]|[^\x00-\x9f])?");
    // DCS (`ESC P`): header bytes, a final byte, then data to ST.
    let dcs = format!(
        r"{esc}P[{executed} -?\x7f]*(?:[@-~][^\x18\x1a\x1b\x80-\x9f]*{string_end}|[^\x00-\x9f]|[\x18\x1a])?"
    );
    // APC (`ESC _`): intermediate bytes, a first data byte, then data to ST.
    let apc = format!(
        r"{esc}_[{executed} -/\x7f]*(?:[0-~][^\x18\x1a\x1b\x80-\x9f]*{string_end}|[^\x00-\x9f]|[\x18\x1a])?"
    );
    // nF escapes (`ESC ( B`, `ESC # 8`): intermediates, then a final byte.
    let nf = format!(r"{esc}[ -/][{executed} -/\x7f]*[0-~\x18\x1a]?");
    // Fp, Fe and Fs escapes (`ESC 7`, `ESC =`), or the ESC alone.
    let short = format!(r"{esc}[0-OQ-WYZ\\`-~]?");
    Regex::new(&[sos_pm, dcs, apc, nf, short].join("|")).expect("valid regex")
});

/// Deletes the escape sequences [`strip_ansi`] leaves behind
/// ([`LEFTOVER_ESCAPE`]) from the redacted `text`, between its
/// `[REDACTED]` marks, so no sequence takes part of a mark: SOS, PM, DCS
/// and APC strings, an unterminated one to the next mark, the end of the
/// text or the next ESC, C1 control, CAN or SUB, and an SOS or PM, or a
/// DCS or APC header, also to a character from U+00A0 up, which goes with
/// it; nF escapes such as the `ESC ( B` that `tput sgr0` writes, one cut
/// short by a mark ending there; and short escapes, a lone ESC included.
///
/// It only deletes characters, and [`stderr_snippet_text`] redacts its
/// output again. So every character a snippet shows was visible after the
/// first redaction or is a `[REDACTED]` mark, and a secret whose pieces a
/// deletion joins meets the second redaction whole.
fn strip_leftover_escapes(text: &str) -> String {
    text.split("[REDACTED]")
        .map(|part| LEFTOVER_ESCAPE.replace_all(part, ""))
        .collect::<Vec<_>>()
        .join("[REDACTED]")
}

/// How long [`drained_stderr_snippet`] waits for the end of stderr.
const STDERR_DRAIN_DEADLINE: Duration = Duration::from_millis(200);

/// The child's last stderr bytes as [`stderr_snippet`], once the piped
/// stderr drain thread has read to end of stream or after
/// [`STDERR_DRAIN_DEADLINE`], whichever comes first. The thread can trail
/// the child's exit, so without the wait a crash that wrote a panic
/// message could settle as "No Stderr Output"; and a fatal message is
/// often the last of several writes, so a snapshot taken at the first
/// byte could keep an early warning and miss the line that explains the
/// failure. The deadline bounds the wait when a descendant outside the
/// child's tree keeps the pipe open; the tail's ring bounds its size.
/// Shared by both provider adapters.
pub(crate) async fn drained_stderr_snippet(tail: &StderrTail) -> String {
    drained_stderr_snippet_within(tail, STDERR_DRAIN_DEADLINE).await
}

/// [`drained_stderr_snippet`] with its deadline as `limit`.
async fn drained_stderr_snippet_within(tail: &StderrTail, limit: Duration) -> String {
    if !tail.ended_within(limit).await {
        tracing::debug!(
            ?limit,
            "the stderr reader has not reached end of stream; taking the tail as it is"
        );
    }
    stderr_snippet(tail.bytes())
}

cfg_select! {
    unix => {
        /// Whether a `PATH` search may start `path`: on Unix a regular file with an
        /// execute bit, elsewhere any file. Shared by both adapters' lookups.
        pub(crate) fn is_executable_file(path: &std::path::Path) -> bool {
            use std::os::unix::fs::PermissionsExt;
            std::fs::metadata(path)
                .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        }
    }
    _ => {
        /// Windows has no execute bit: any file matches.
        pub(crate) fn is_executable_file(path: &std::path::Path) -> bool {
            path.is_file()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_strip_ansi_removes_every_csi_and_osc_form() {
        // Plain SGR and a BEL-terminated OSC 8 hyperlink.
        assert_eq!(
            strip_ansi("\u{1b}[1mBold\u{1b}[0m \u{1b}]8;;https://x\u{7}link\u{1b}]8;;\u{7}"),
            "Bold link"
        );
        // An ST-terminated OSC.
        assert_eq!(strip_ansi("a\u{1b}]0;title\u{1b}\\b"), "ab");
        // Colon-form truecolor SGR and a private-mode CSI use parameter
        // bytes outside `[0-9;?]`.
        assert_eq!(strip_ansi("\u{1b}[38:2::255:0:0mX"), "X");
        assert_eq!(strip_ansi("\u{1b}[>4;2mX"), "X");
        // An unterminated OSC ends at the next ESC or the end of the text.
        assert_eq!(strip_ansi("a\u{1b}]8;;u"), "a");
        assert_eq!(strip_ansi("a\u{1b}]8;;u\u{1b}[0mb"), "ab");
        // Text without an escape is borrowed, not copied.
        assert!(matches!(strip_ansi("plain"), Cow::Borrowed("plain")));
    }

    #[test]
    fn test_stderr_snippet_redacts_credentials() {
        let tail = Mutex::new(VecDeque::from(
            b"proxy http://u:p@h failed sk-ant-abcdefghijk".to_vec(),
        ));
        let snippet = stderr_snippet(&tail);
        assert!(snippet.contains("[REDACTED]"), "{snippet}");
        assert!(!snippet.contains("u:p"), "{snippet}");
        assert!(!snippet.contains("sk-ant-"), "{snippet}");
    }

    #[test]
    fn test_stderr_snippet_redacts_url_userinfo_tokens_and_api_keys() {
        let tail = Mutex::new(VecDeque::from(
            b"clone https://u:ghp_aaaaaaaaaaaaaaaaaaaaaaaa@h failed; key sk-ant-api03-SECRETSECRET"
                .to_vec(),
        ));
        let snippet = stderr_snippet(&tail);
        assert!(!snippet.contains("ghp_"), "{snippet}");
        assert!(!snippet.contains("SECRET"), "{snippet}");
    }

    #[test]
    fn test_stderr_snippet_redacts_a_bare_github_token_outside_any_url() {
        let token = format!("ghp_{}", "a".repeat(36));
        let tail = Mutex::new(VecDeque::from(
            format!("push rejected, token {token} expired").into_bytes(),
        ));
        let snippet = stderr_snippet(&tail);
        assert!(snippet.contains("[REDACTED]"), "{snippet}");
        assert!(!snippet.contains(&token), "{snippet}");
    }

    /// A tail as the stderr ring leaves it when full: exactly the cap,
    /// starting with `head` and padded with whitespace-separated filler.
    fn full_tail(head: &str) -> Mutex<VecDeque<u8>> {
        let mut bytes = head.as_bytes().to_vec();
        while bytes.len() < STDERR_TAIL_CAP {
            bytes.extend_from_slice(b"x ");
        }
        bytes.truncate(STDERR_TAIL_CAP);
        Mutex::new(VecDeque::from(bytes))
    }

    #[test]
    fn test_stderr_snippet_drops_a_partial_api_key_at_the_front_of_a_full_tail() {
        let snippet = stderr_snippet(&full_tail("ant-api03-SECRETSECRETSECRET rest"));
        assert!(!snippet.contains("SECRET"), "{snippet}");
        assert!(snippet.contains("rest"), "{snippet}");
    }

    #[test]
    fn test_stderr_snippet_drops_a_partial_url_userinfo_at_the_front_of_a_full_tail() {
        let snippet = stderr_snippet(&full_tail("//u:tok3n@host/x rest"));
        assert!(!snippet.contains("tok3n"), "{snippet}");
        assert!(snippet.contains("rest"), "{snippet}");
    }

    #[test]
    fn test_stderr_snippet_keeps_a_short_tail_whole() {
        let tail = Mutex::new(VecDeque::from(
            b"fatal: boom
"
            .to_vec(),
        ));
        assert_eq!(stderr_snippet(&tail), "Stderr: fatal: boom");
    }

    #[test]
    fn test_stderr_snippet_of_a_full_tail_without_whitespace_is_not_empty() {
        let tail = Mutex::new(VecDeque::from(vec![b'a'; STDERR_TAIL_CAP]));
        let snippet = stderr_snippet(&tail);
        assert_ne!(snippet, "No Stderr Output");
        assert!(!snippet.contains("aaaa"), "{snippet}");
    }

    #[test]
    fn test_stderr_snippet_of_a_full_tail_with_only_trailing_whitespace_is_truncated() {
        let mut bytes = vec![b'a'; STDERR_TAIL_CAP - 1];
        bytes.push(b'\n');
        let tail = Mutex::new(VecDeque::from(bytes));
        assert_eq!(stderr_snippet(&tail), "Stderr: [Truncated]");
    }

    #[test]
    fn test_stderr_snippet_redacts_a_token_glued_to_an_ansi_code() {
        let key = format!("sk-proj-{}", "d".repeat(40));
        let tail = Mutex::new(VecDeque::from(
            format!(
                "key [2m=[0m{key} rejected
"
            )
            .into_bytes(),
        ));
        let snippet = stderr_snippet(&tail);
        assert!(!snippet.contains(&key), "{snippet}");
        assert!(snippet.contains("[REDACTED]"), "{snippet}");

        let tail = Mutex::new(VecDeque::from(
            b"[2m=[0mhttps://alice:hunter2@h/x failed
"
            .to_vec(),
        ));
        let snippet = stderr_snippet(&tail);
        assert!(!snippet.contains("hunter2"), "{snippet}");

        let tail = Mutex::new(VecDeque::from(
            concat!("id \x1b[0mAKIA", "IOSFODNN7EXAMPLE rejected\n")
                .as_bytes()
                .to_vec(),
        ));
        let snippet = stderr_snippet(&tail);
        assert!(
            !snippet.contains(concat!("AKIA", "IOSFODNN7EXAMPLE")),
            "{snippet}"
        );
    }

    #[test]
    fn test_stderr_snippet_drops_an_unterminated_trailing_run() {
        let tail = Mutex::new(VecDeque::from(
            b"fatal: proxy https://alice:hunter2".to_vec(),
        ));
        let snippet = stderr_snippet(&tail);
        assert!(!snippet.contains("hunter2"), "{snippet}");
        assert!(!snippet.contains("alice"), "{snippet}");

        let tail = Mutex::new(VecDeque::from(
            format!("fatal: token ghp_{}", "a".repeat(19)).into_bytes(),
        ));
        let snippet = stderr_snippet(&tail);
        assert!(!snippet.contains("ghp_"), "{snippet}");
        assert_eq!(snippet, "Stderr: fatal: token");

        let tail = Mutex::new(VecDeque::from(b"onlyonerun".to_vec()));
        assert_eq!(stderr_snippet(&tail), "Stderr: [Truncated]");
    }

    #[test]
    fn test_strip_leftover_escapes_leaves_no_residue_of_any_class() {
        let cases = [
            // nF escapes: the charset reset `tput sgr0` writes, and two more.
            ("a\x1b(Bb", "ab"),
            ("a\x1b#8b", "ab"),
            ("a\x1b%Gb", "ab"),
            // DCS, SOS, PM and APC ended by ST.
            ("a\x1bP1$r0m\x1b\\b", "ab"),
            ("a\x1bXsos\x1b\\b", "ab"),
            ("a\x1b^pm\x1b\\b", "ab"),
            ("a\x1b_Gf=100;AAAA\x1b\\b", "ab"),
            // Unterminated: to the end of the text, or to the next ESC.
            ("a\x1bPq#0;2;0;0;0", "a"),
            ("a\x1bXsos", "a"),
            ("a\x1b^pm", "a"),
            ("a\x1b_Gf=100", "a"),
            ("a\x1bXsos\x1b(Bb", "ab"),
            // Or to a character from U+00A0 up, which goes with it.
            ("\x1bXab \u{e9} rest", " rest"),
            // CAN or SUB cancels a sequence and goes with it.
            ("a\x1bPq\x18b", "ab"),
            ("a\x1b_G\x1ab", "ab"),
            // Short escapes, and a lone ESC at the end.
            ("a\x1b7b\x1b8c", "abc"),
            ("a\x1b=b\x1b>c", "abc"),
            ("a\x1bMb", "ab"),
            ("a\x1b", "a"),
            // A control between the ESC and its sequence goes with it.
            ("a\x1b\x07(Bb", "ab"),
            // A sequence cut short before a mark ends there; the mark stays.
            ("a\x1b([REDACTED] b", "a[REDACTED] b"),
            ("a\x1bX [REDACTED] b\nc", "a[REDACTED] b\nc"),
            ("a\x1bP[REDACTED]\x1b_[REDACTED]b", "a[REDACTED][REDACTED]b"),
        ];
        for (input, expected) in cases {
            assert_eq!(strip_leftover_escapes(input), expected, "{input:?}");
        }
        assert_eq!(strip_leftover_escapes("plain"), "plain");
    }

    /// A stderr whose every character was inside an escape sequence wrote
    /// something, so it is not reported as no output.
    #[test]
    fn test_stderr_snippet_of_escape_sequences_only_says_so() {
        for bytes in [&b"\x1bXerror: boom\n"[..], b"\x1b[0m\n", b"\x1b(B\x1b[m\n"] {
            let tail = Mutex::new(VecDeque::from(bytes.to_vec()));
            assert_eq!(
                stderr_snippet(&tail),
                "Stderr: [Control Sequences Only]",
                "{bytes:?}"
            );
        }
        // Whitespace beyond ASCII's (VT, NBSP, the ideographic space, NEL,
        // the line separator) is still whitespace.
        for text in [
            " \n\t\n",
            "\x0b\n",
            "\u{a0}\n",
            "\u{3000}\n",
            "\u{85}\n",
            "\u{2028}\n",
        ] {
            let tail = Mutex::new(VecDeque::from(text.as_bytes().to_vec()));
            assert_eq!(stderr_snippet(&tail), "No Stderr Output", "{text:?}");
        }
        let tail = Mutex::new(VecDeque::new());
        assert_eq!(stderr_snippet(&tail), "No Stderr Output");
    }

    /// An escape cut short before a secret takes neither the `[REDACTED]`
    /// mark the first redaction put there nor the text after it.
    #[test]
    fn test_stderr_snippet_keeps_a_mark_after_a_sequence_cut_short() {
        let token = format!("ghp_{}", "A".repeat(24));
        let tail = Mutex::new(VecDeque::from(
            format!("fatal: \x1b({token} is invalid\n").into_bytes(),
        ));
        assert_eq!(
            stderr_snippet(&tail),
            "Stderr: fatal: [REDACTED] is invalid"
        );

        let tail = Mutex::new(VecDeque::from(
            format!("fatal: \x1bX {token} is invalid\nthe real error line\n").into_bytes(),
        ));
        assert_eq!(
            stderr_snippet(&tail),
            "Stderr: fatal: [REDACTED] is invalid\nthe real error line"
        );
    }

    #[test]
    fn test_stderr_snippet_drops_the_charset_reset_tput_sgr0_writes() {
        let tail = Mutex::new(VecDeque::from(
            b"fatal:\x1b(B\x1b[m boom\x1bP1$r0m\x1b\\\n".to_vec(),
        ));
        assert_eq!(stderr_snippet(&tail), "Stderr: fatal: boom");
    }

    /// Known limit: a key an escape glues to the word before it has no
    /// word boundary once the escape is gone, so `\bsk-` does not match,
    /// and the snippet shows it as the first redaction does.
    #[test]
    fn test_stderr_snippet_text_of_a_key_glued_to_a_word_is_the_first_redaction() {
        let input = format!("KEY\x1b[31msk-proj-{} rejected\n", "d".repeat(40));
        assert_eq!(
            stderr_snippet_text(&input),
            crate::redact::redact(&strip_ansi(&input))
        );
    }

    /// splitmix64, the seeded generator behind the property below.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            z ^ (z >> 31)
        }

        fn below(&mut self, n: usize) -> usize {
            usize::try_from(self.next() % u64::try_from(n).expect("fits")).expect("fits")
        }

        fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
            &items[self.below(items.len())]
        }

        fn chars(&mut self, alphabet: &[u8], len: usize) -> String {
            (0..len).map(|_| char::from(*self.pick(alphabet))).collect()
        }
    }

    const ALNUM: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const UPPER_DIGITS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

    /// A secret of one of `redact.rs`'s patterns, and its random part, the
    /// text whose 6-character windows the property looks for.
    fn planted_secret(rng: &mut Rng) -> (String, String) {
        let body = rng.chars(ALNUM, 24);
        match rng.below(12) {
            0 => (format!("https://alice:{body}@example.com/r.git"), body),
            1 => {
                let prefix = rng.pick(&["ghp_", "gho_", "ghu_", "ghs_", "ghr_"]);
                (format!("{prefix}{body}"), body)
            }
            2 => (format!("github_pat_{body}"), body),
            3 => (format!("glpat-{body}"), body),
            4 => {
                let prefix = rng.pick(&["sk-ant-api03-", "sk-", "sk-proj-", "sk-svcacct-"]);
                (format!("{prefix}{body}"), body)
            }
            5 | 6 => {
                let body = rng.chars(UPPER_DIGITS, 16);
                let prefix = if rng.below(2) == 0 { "AKIA" } else { "ASIA" };
                (format!("{prefix}{body}"), body)
            }
            7 => {
                let body = rng.chars(ALNUM, 35);
                (format!("AIza{body}"), body)
            }
            8 => (format!("ya29.{body}"), body),
            9 => {
                let body = format!(
                    "{}.{}.{}",
                    rng.chars(ALNUM, 12),
                    rng.chars(ALNUM, 12),
                    rng.chars(ALNUM, 12)
                );
                (format!("eyJ{body}"), body)
            }
            _ => (format!("Bearer {body}"), body),
        }
    }

    /// CSI and OSC sequences, which [`strip_ansi`] takes.
    const CSI_OSC_ESCAPES: &[&str] = &[
        "\x1b[31m",
        "\x1b[0m",
        "\x1b]8;;https://x\x07",
        "\x1b]0;t\x1b\\",
    ];

    /// A sequence of every class [`strip_leftover_escapes`] takes, each
    /// complete, so it ends where it is written whatever follows it.
    const LEFTOVER_ESCAPES: &[&str] = &[
        "\x1b(B",
        "\x1b#8",
        "\x1b%G",
        "\x1b\x07(B",
        "\x1bP1$r0m\x1b\\",
        "\x1bP1$r\x18",
        "\x1bXsos\x1b\\",
        "\x1b^pm\x1b\\",
        "\x1b_Ga=q\x1b\\",
        "\x1b7",
        "\x1b=",
    ];

    /// Sequences that run on into what follows them: they end an input, or
    /// sit anywhere in one for [`planted_input`] with `cut_anywhere`.
    const ENDING_ESCAPES: &[&str] = &[
        "\x1bPq#0;2",
        "\x1bP",
        "\x1bXsos",
        "\x1bX",
        "\x1b^pm",
        "\x1b_Gf=1",
        "\x1b_",
        "\x1b]8;;u",
        "\x1b(",
        "\x1b#",
        "\x1b",
    ];

    const WORDS: &[&str] = &[
        "fatal:", "error", "retry", "the", "request", "failed", "key", "(B", "[x]", "--", "=",
        "café", "日本",
    ];

    const SEPARATORS: &[&str] = &[" ", "", "\n", "\t"];

    /// One input of words, secrets and escapes, and the random part of each
    /// secret planted in it. A split secret is cut into pieces of at most
    /// five characters by [`LEFTOVER_ESCAPES`] and has whitespace on both
    /// sides, so the first redaction matches none of its pieces and the
    /// pieces joined are the whole secret with its word boundaries. A CSI
    /// or OSC between pieces, an escape that eats into them or a word glued
    /// to them can let the first redaction hide a part and show the other
    /// pieces apart, which the second stage then joins into a run no
    /// pattern matches; every character of that run was visible, which the
    /// subsequence half of the property checks. With `cut_anywhere`, an
    /// [`ENDING_ESCAPES`] sequence may also follow any separator, so one
    /// can run on into a secret the first redaction hides.
    fn planted_input(rng: &mut Rng, cut_anywhere: bool) -> (String, Vec<String>) {
        let mut input = String::new();
        let mut secrets = Vec::new();
        for _ in 0..=rng.below(12) {
            match rng.below(20) {
                0..8 => input.push_str(rng.pick(WORDS)),
                8..10 => input.push_str(rng.pick(CSI_OSC_ESCAPES)),
                10..13 => input.push_str(rng.pick(LEFTOVER_ESCAPES)),
                13..17 => {
                    let (secret, body) = planted_secret(rng);
                    input.push_str(&secret);
                    secrets.push(body);
                }
                _ => {
                    let (secret, body) = planted_secret(rng);
                    input.push(' ');
                    let mut rest = secret.as_str();
                    while !rest.is_empty() {
                        let (piece, after) = rest.split_at((1 + rng.below(5)).min(rest.len()));
                        input.push_str(piece);
                        if !after.is_empty() {
                            input.push_str(rng.pick(LEFTOVER_ESCAPES));
                        }
                        rest = after;
                    }
                    input.push(' ');
                    secrets.push(body);
                }
            }
            input.push_str(rng.pick(SEPARATORS));
            if cut_anywhere && rng.below(3) == 0 {
                input.push_str(rng.pick(ENDING_ESCAPES));
            }
        }
        if rng.below(3) == 0 {
            input.push_str(rng.pick(ENDING_ESCAPES));
        }
        (input, secrets)
    }

    /// Whether `needle`'s characters appear in `haystack` in order.
    fn is_subsequence(needle: &str, haystack: &str) -> bool {
        let mut haystack = haystack.chars();
        needle
            .chars()
            .all(|wanted| haystack.any(|found| found == wanted))
    }

    /// The seed of a property below: `SWARM_SNIPPET_SEED`, which replays
    /// the seed a failure prints, or a random one.
    fn property_seed() -> u64 {
        std::env::var("SWARM_SNIPPET_SEED").map_or_else(
            |_| std::hash::BuildHasher::hash_one(&std::hash::RandomState::new(), 0_u8),
            |seed| seed.parse().expect("SWARM_SNIPPET_SEED is a u64"),
        )
    }

    /// The safety argument of [`strip_leftover_escapes`], checked over
    /// 20,000 generated inputs: with `[REDACTED]` marks removed, the
    /// snippet text is a subsequence of the first redaction's text with
    /// its marks removed, and no 6-character window of a planted secret
    /// the first redaction hides appears in it.
    #[test]
    fn test_stderr_snippet_text_only_deletes_and_hides_what_the_first_redaction_hides() {
        let seed = property_seed();
        let mut rng = Rng(seed);
        for case in 0..20_000 {
            let (input, secrets) = planted_input(&mut rng, false);
            let first = crate::redact::redact(&strip_ansi(&input));
            let snippet = stderr_snippet_text(&input);
            let context = format!(
                "seed {seed} (SWARM_SNIPPET_SEED={seed} replays it), case {case}\n\
                 input   {input:?}\nfirst   {first:?}\nsnippet {snippet:?}"
            );
            assert!(
                is_subsequence(
                    &snippet.replace("[REDACTED]", ""),
                    &first.replace("[REDACTED]", "")
                ),
                "the snippet shows a character the first redaction does not\n{context}"
            );
            for body in &secrets {
                let windows = || {
                    body.as_bytes()
                        .windows(6)
                        .map(|w| std::str::from_utf8(w).expect("ASCII"))
                };
                if windows().all(|window| !first.contains(window)) {
                    for window in windows() {
                        assert!(
                            !snippet.contains(window),
                            "the snippet shows {window:?} of a secret the first redaction hides\n{context}"
                        );
                    }
                }
            }
        }
    }

    /// The deletion half of the property above over 20,000 inputs whose
    /// sequences may be cut short anywhere, before a secret included:
    /// [`strip_leftover_escapes`] keeps every `[REDACTED]` mark of the
    /// first redaction whole, and with marks removed the snippet text is a
    /// subsequence of the first redaction's text with its marks removed.
    #[test]
    fn test_stderr_snippet_text_keeps_every_mark_when_a_sequence_is_cut_short() {
        let seed = property_seed();
        let mut rng = Rng(seed);
        for case in 0..20_000 {
            let (input, _) = planted_input(&mut rng, true);
            let first = crate::redact::redact(&strip_ansi(&input));
            let cleaned = strip_leftover_escapes(&first);
            let snippet = stderr_snippet_text(&input);
            let context = format!(
                "seed {seed} (SWARM_SNIPPET_SEED={seed} replays it), case {case}\n\
                 input   {input:?}\nfirst   {first:?}\ncleaned {cleaned:?}\nsnippet {snippet:?}"
            );
            assert!(
                cleaned.matches("[REDACTED]").count() >= first.matches("[REDACTED]").count(),
                "the deletion took part of a mark\n{context}"
            );
            assert!(
                is_subsequence(
                    &snippet.replace("[REDACTED]", ""),
                    &first.replace("[REDACTED]", "")
                ),
                "the snippet shows a character the first redaction does not\n{context}"
            );
        }
    }

    /// A child that writes its stderr in two parts 300 ms apart: the
    /// snippet taken once the first part is in the tail still waits for
    /// the second, which here is the line that explains the failure, and
    /// it waited for the end of stream, not merely for the second part.
    /// The gap is wide enough that a test thread slowed by load still takes
    /// the snippet while only the first part is in.
    #[tokio::test]
    async fn test_drained_stderr_snippet_waits_for_the_end_of_stderr() {
        let (program, args) = if cfg!(windows) {
            (
                "powershell.exe",
                vec![
                    "-NoProfile".to_owned(),
                    "-NonInteractive".to_owned(),
                    "-Command".to_owned(),
                    "[Console]::Error.WriteLine('fatal: request failed'); \
                     Start-Sleep -Milliseconds 300; \
                     [Console]::Error.WriteLine('caused by: token expired')"
                        .to_owned(),
                ],
            )
        } else {
            (
                "/bin/sh",
                vec![
                    "-c".to_owned(),
                    "echo 'fatal: request failed' 1>&2; sleep 0.3; \
                     echo 'caused by: token expired' 1>&2"
                        .to_owned(),
                ],
            )
        };
        let handle =
            crate::worker::proc::spawn_piped(program, &args, "", &std::collections::HashMap::new())
                .expect("spawns");
        let tail = &handle.stderr_tail;
        // A minute, not the production deadline: on Windows the child is a
        // cold-starting powershell.exe.
        tokio::time::timeout(Duration::from_mins(1), async {
            while tail.bytes().lock().is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the first stderr part arrives");

        let snippet = drained_stderr_snippet_within(tail, Duration::from_mins(1)).await;
        assert!(
            snippet.starts_with("Stderr: fatal: request failed")
                && snippet.ends_with("caused by: token expired"),
            "{snippet:?}"
        );
        // `timeout` polls the wait once before its deadline, so a reader
        // that already ended passes a zero limit.
        assert!(
            tail.ended_within(Duration::ZERO).await,
            "the snippet was taken before the stderr reader reached end of stream"
        );
        let mut child = handle.child;
        tokio::task::spawn_blocking(move || child.wait())
            .await
            .expect("the reap task ends")
            .expect("the child is reaped");
    }

    /// A reader that never reaches end of stream (a descendant holding the
    /// pipe) costs the deadline, then the snippet is what arrived.
    #[tokio::test(start_paused = true)]
    async fn test_drained_stderr_snippet_is_bounded_by_its_deadline() {
        let tail = crate::worker::proc::StderrTail::default();
        tail.bytes().lock().extend(b"fatal: boom\n");
        let started = tokio::time::Instant::now();
        assert_eq!(drained_stderr_snippet(&tail).await, "Stderr: fatal: boom");
        assert_eq!(started.elapsed(), STDERR_DRAIN_DEADLINE);
    }

    #[cfg(unix)]
    #[test]
    fn test_signal_name_maps_signals_and_ignores_normal_exits() {
        use std::os::unix::process::ExitStatusExt;
        let name = |raw| signal_name(&std::process::ExitStatus::from_raw(raw));
        assert_eq!(name(9).as_deref(), Some("SIGKILL"));
        assert_eq!(name(14).as_deref(), Some("SIGALRM"));
        assert_eq!(name(10).as_deref(), Some("signal 10"));
        // Raw status 0 is a normal exit; an exit code lives in bits 8..16.
        assert_eq!(name(0), None);
        assert_eq!(name(1 << 8), None);
    }
}
