//! The shared application error type.
//!
//! [`AppError`] is `thiserror`-derived for `Display`/`From`, and
//! serializes as its `Display` string — the error shape both transports
//! carry to the frontend: a Tauri IPC command's rejection and a
//! `swarmd` `rpcResult` frame's `error` field.

use serde::Serialize;

/// Application-wide error type for the SWARM Orchestrator backend.
///
/// Every variant is serializable (see the [`Serialize`] impl below), so
/// an error propagates from a registry handler to the React frontend
/// unchanged over either transport.
///
/// # Variants
///
/// | Variant            | Trigger                                                   |
/// |--------------------|-----------------------------------------------------------|
/// | `WorkerNotFound`   | Worker ID does not exist in the registry                  |
/// | `WorkerClosing`    | An attach or turn reached a worker that is being killed   |
/// | `PtySpawn`         | PTY process creation failed                               |
/// | `Ipc`              | Process I/O plumbing failed (write, flush, parse)         |
/// | `Ai`               | A provider-agent CLI failed to start or rejected a request |
/// | `Io`               | Underlying `std::io::Error`                               |
/// | `PermissionDenied` | Resource access denied (e.g. an unknown permission mode)  |
/// | `RegistryFull`     | Worker registry has reached `max_workers` capacity        |
/// | `Serialization`    | JSON serialization/deserialization failure                |
/// | `SessionNotFound`  | Session ID does not exist in the manager                  |
/// | `ChannelClosed`    | A Tokio mpsc or broadcast channel was dropped             |
/// | `EventLog`         | SQLite event-log operation failed, or the engine is down  |
/// | `QueueFull`        | The agent-turn scheduler's queue is full (backpressure)   |
/// | `Config`           | Settings or secret store I/O failed, or a value was refused |
/// | `Git`              | A `git` invocation failed, or `git` is missing or too old |
/// | `GitTimeout`       | A `git` invocation exceeded its wall-clock budget         |
/// | `ThreadRead`       | A thread's files cannot be compared, or its folder serves no new one; the text is for the person |
/// | `AgentSessionBusy` | A turn was sent while another was in flight               |
/// | `AgentSessionStopped` | A person closed the session before it took the turn    |
/// | `LineTooLong`      | A provider's NDJSON line exceeded the framer's cap        |
///
/// # Examples
///
/// ```
/// use swarm_core::error::AppError;
///
/// let err = AppError::WorkerNotFound { id: "abc-123".to_string() };
/// assert_eq!(err.to_string(), "Worker `abc-123` Not Found");
///
/// // Serializes as a plain string on the wire:
/// let json = serde_json::to_string(&err).unwrap();
/// assert_eq!(json, r#""Worker `abc-123` Not Found""#);
/// ```
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    /// The requested worker ID does not exist in the registry.
    #[error("Worker `{id}` Not Found")]
    WorkerNotFound {
        /// The UUID string of the missing worker.
        id: String,
    },

    /// The worker is being killed: its provider session is being torn
    /// down, so a new session attach or turn for it is refused. Its own
    /// variant rather than [`AppError::WorkerNotFound`] because the
    /// worker still exists until the kill finishes — a caller can tell
    /// "being killed" from "never existed" without sniffing message text.
    #[error("Worker `{id}` Is Closing")]
    WorkerClosing {
        /// The UUID string of the closing worker.
        id: String,
    },

    /// A PTY process failed to spawn.
    #[error("PTY Spawn Failed: {0}")]
    PtySpawn(String),

    /// A child-process I/O operation failed (write, flush, or parse).
    #[error("IPC Error: {0}")]
    Ipc(String),

    /// A provider-agent operation failed: the provider CLI could not be
    /// started, or it rejected a session or turn request.
    #[error("AI Error: {0}")]
    Ai(String),

    /// An underlying I/O operation failed.
    #[error("IO Error: {0}")]
    Io(#[from] std::io::Error),

    /// Access to a resource was denied.
    #[error("Permission Denied: {0}")]
    PermissionDenied(String),

    /// The worker registry has reached its maximum capacity.
    #[error("Registry At Capacity ({max})")]
    RegistryFull {
        /// The configured maximum number of workers.
        max: usize,
    },

    /// JSON serialization or deserialization failed.
    #[error("Serialization Error: {0}")]
    Serialization(#[from] serde_json::Error),

    /// The requested session ID does not exist in the manager.
    #[error("Session `{id}` Not Found")]
    SessionNotFound {
        /// The UUID string of the missing session.
        id: String,
    },

    /// A Tokio channel (mpsc or broadcast) was closed unexpectedly.
    #[error("Channel Closed: {0}")]
    ChannelClosed(String),

    /// An event-log operation failed: a SQLite error, or the
    /// orchestration engine's writer thread is shut down or gone.
    #[error("Event Log: {0}")]
    EventLog(String),

    /// The agent-turn scheduler's bounded queue is full (backpressure).
    #[error("AI Queue Full ({capacity} Capacity)")]
    QueueFull {
        /// The configured capacity of the bounded channel.
        capacity: usize,
    },

    /// `swarm-config.json` or the secret store (the OS keychain or
    /// `swarm-secrets.json`) could not be read or written, or a setting's
    /// value was refused (an API key that is not a string, a worker cap
    /// out of range). A malformed file is not an error: it reads as unset
    /// and is moved aside before the next write.
    ///
    /// Never carries secret values (e.g. API keys) in its message, only
    /// a path, a key name, the store's own error or a rejected worker
    /// cap, so it is safe to log and display.
    #[error("Config Error: {0}")]
    Config(String),

    /// A `git` CLI invocation (worktree/repo discovery) failed, or the
    /// installed `git` binary is missing/too old. A wall-clock timeout
    /// is [`AppError::GitTimeout`] instead. Carries only command/stderr
    /// context — never repo file contents — so it is safe to log.
    #[error("Git Error: {0}")]
    Git(String),

    /// A `git` invocation exceeded its wall-clock budget and was
    /// terminated. A typed variant (not an [`AppError::Git`] string) so
    /// callers classify timeouts by variant, never by sniffing message
    /// text. `command` is the git subcommand only (e.g. `"commit"`),
    /// never the full argv, which can carry a commit message.
    #[error("Git Error: `git {command}` Timed Out After {}s", timeout.as_secs())]
    GitTimeout {
        /// The git subcommand that timed out.
        command: String,
        /// The budget it exceeded.
        timeout: std::time::Duration,
    },

    /// A sentence for the person who asked to see a thread, or to begin one in
    /// its folder: why that cannot be.
    #[error("{0}")]
    ThreadRead(String),

    /// A [`crate::agent::adapter::AgentSession::send_turn`] call arrived
    /// while a turn was already in flight on that session. Its own
    /// variant because the trait's concurrency contract makes it an
    /// expected outcome: a session never queues a second turn
    /// internally — turn-level queueing is
    /// [`crate::agent::scheduler::AgentScheduler`]'s job.
    #[error("Agent Session Busy: A Turn Is Already In Flight")]
    AgentSessionBusy,

    /// A session refused a turn after a person had closed it (Stop, Kill or
    /// closing the app). It says what the refusal it holds says; the variant
    /// tells the scheduler, which ends the message, that it did not fail by
    /// itself.
    #[error("{0}")]
    AgentSessionStopped(Box<Self>),

    /// A piped provider process's NDJSON framer buffered a single line
    /// past [`crate::worker::proc::MAX_LINE_BYTES`] without a
    /// terminating `\n` — a provider bug (or a non-NDJSON stream) that
    /// must fail loudly rather than grow the buffer unboundedly or
    /// silently truncate the line.
    #[error("NDJSON Line Exceeded {max} Bytes Without A Terminator (Buffered {bytes})")]
    LineTooLong {
        /// Bytes buffered when the cap was hit.
        bytes: usize,
        /// The configured cap.
        max: usize,
    },
}

impl AppError {
    /// This refusal of a turn, as the one of a session that a person had closed
    /// first when `stopped` says so.
    pub(crate) fn of_a_session_stopped(self, stopped: bool) -> Self {
        if stopped {
            Self::AgentSessionStopped(Box::new(self))
        } else {
            self
        }
    }
}

/// Every SQLite failure is an event-log failure: the event log is the
/// crate's only SQLite database. Lets [`crate::orchestration::EventLog`]
/// use `?` on `rusqlite` calls.
impl From<rusqlite::Error> for AppError {
    fn from(e: rusqlite::Error) -> Self {
        Self::EventLog(e.to_string())
    }
}

/// Serializes [`AppError`] as its Title Case `Display` string, the wire shape
/// every IPC and WS error carries. The frontend shows it as written and
/// never matches on its text.
impl Serialize for AppError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

#[cfg(test)]
mod tests {
    use std::assert_matches;

    use super::*;

    #[test]
    fn test_worker_not_found_display() {
        let err = AppError::WorkerNotFound {
            id: "abc-123".to_string(),
        };
        assert_eq!(err.to_string(), "Worker `abc-123` Not Found");
    }

    #[test]
    fn test_pty_spawn_display() {
        let err = AppError::PtySpawn("no such file".to_string());
        assert_eq!(err.to_string(), "PTY Spawn Failed: no such file");
    }

    #[test]
    fn test_worker_closing_display_and_serialize() {
        let err = AppError::WorkerClosing {
            id: "abc".to_string(),
        };
        assert_eq!(err.to_string(), "Worker `abc` Is Closing");
        assert_eq!(
            serde_json::to_string(&err).expect("serialize"),
            r#""Worker `abc` Is Closing""#
        );
    }

    #[test]
    fn test_ipc_display() {
        let err = AppError::Ipc("timeout".to_string());
        assert_eq!(err.to_string(), "IPC Error: timeout");
    }

    #[test]
    fn test_ai_display() {
        let err = AppError::Ai("rate limited".to_string());
        assert_eq!(err.to_string(), "AI Error: rate limited");
    }

    #[test]
    fn test_permission_denied_display() {
        let err = AppError::PermissionDenied("read /etc/shadow".to_string());
        assert_eq!(err.to_string(), "Permission Denied: read /etc/shadow");
    }

    #[test]
    fn test_registry_full_display() {
        let err = AppError::RegistryFull { max: 64 };
        assert_eq!(err.to_string(), "Registry At Capacity (64)");
    }

    #[test]
    fn test_session_not_found_display() {
        let err = AppError::SessionNotFound {
            id: "sess-456".to_string(),
        };
        assert_eq!(err.to_string(), "Session `sess-456` Not Found");
    }

    #[test]
    fn test_channel_closed_display() {
        let err = AppError::ChannelClosed("queue dropped".to_string());
        assert_eq!(err.to_string(), "Channel Closed: queue dropped");
    }

    #[test]
    fn test_queue_full_display_and_serialize() {
        let err = AppError::QueueFull { capacity: 256 };
        assert_eq!(err.to_string(), "AI Queue Full (256 Capacity)");
        assert_eq!(
            serde_json::to_string(&err).expect("serialize"),
            r#""AI Queue Full (256 Capacity)""#
        );
    }

    #[test]
    fn test_git_display() {
        let err = AppError::Git("worktree add refused: index.lock exists".to_string());
        assert_eq!(
            err.to_string(),
            "Git Error: worktree add refused: index.lock exists"
        );
    }

    #[test]
    fn test_git_timeout_display_names_only_the_subcommand() {
        let err = AppError::GitTimeout {
            command: "commit".to_string(),
            timeout: std::time::Duration::from_mins(15),
        };
        assert_eq!(
            err.to_string(),
            "Git Error: `git commit` Timed Out After 900s"
        );
    }

    #[test]
    fn test_config_display() {
        let err = AppError::Config("failed to resolve app data dir".to_string());
        assert_eq!(
            err.to_string(),
            "Config Error: failed to resolve app data dir"
        );
    }

    #[test]
    fn test_rusqlite_error_maps_to_event_log() {
        let err = AppError::from(rusqlite::Error::InvalidQuery);
        assert_matches!(&err, AppError::EventLog(msg) if !msg.is_empty());
        assert!(err.to_string().starts_with("Event Log: "));
    }

    #[test]
    fn test_serialize_as_string() {
        let err = AppError::WorkerNotFound {
            id: "xyz".to_string(),
        };
        let json = serde_json::to_string(&err).expect("serialize");
        assert_eq!(json, r#""Worker `xyz` Not Found""#);
    }
}
