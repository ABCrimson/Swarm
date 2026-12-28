//! SQLite-backed append-only event log.
//!
//! One `events` row per persisted [`crate::events::SwarmEvent`] (see
//! [`super::is_persistent`] for which ones), keyed by the seq the
//! [`super::OrchestrationEngine`]'s writer thread assigned it, plus a
//! small `meta` table holding the writer's seq reservation (see
//! [`EventLog::resume_seq`]). The writer owns the only read-write
//! connection; readers open their own through
//! [`EventLog::open_readonly`].

use std::ops::Range;
use std::path::Path;
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags, OptionalExtension, Row};
use serde::Serialize;
use uuid::Uuid;

use crate::error::AppError;
use crate::events::Provenance;

/// Current schema revision, tracked in SQLite's own `PRAGMA
/// user_version` header field. See [`EventLog::migrate`].
const SCHEMA_VERSION: i64 = 2;

/// `PRAGMA auto_vacuum` value for incremental mode (0 none, 1 full, 2
/// incremental). See [`EventLog::init`].
const AUTO_VACUUM_INCREMENTAL: i64 = 2;

/// How long a connection waits on another connection's lock (e.g. a WAL
/// checkpoint) before failing with `SQLITE_BUSY`.
const BUSY_TIMEOUT: Duration = Duration::from_secs(2);

/// Upper bound, in bytes, the `-wal` file is truncated back to after a
/// checkpoint, so one large burst does not leave a large file behind.
const WAL_SIZE_LIMIT_BYTES: i64 = 4 * 1024 * 1024;

/// `PRAGMA synchronous` value SQLite reports for EXTRA (0 OFF, 1 NORMAL,
/// 2 FULL, 3 EXTRA).
const SYNCHRONOUS_EXTRA: i64 = 3;

/// `meta` key holding the highest seq the writer may have handed out.
const SEQ_RESERVED_KEY: &str = "seq_reserved";

/// The columns every range reader selects, in [`StoredEvent`]'s field
/// order (which is also the live envelope's JSON key order).
const EVENT_COLUMNS: &str = "seq, ts, origin_worker, cause_seq, type, payload";

/// Whose event a row is: the worker its payload names. `agent_*` events carry
/// no envelope origin, so the payload is the one place that says it.
const SUBJECT: &str = "json_extract(payload, '$.workerId')";

/// Payload bytes a page of one worker's events holds, unless a single event is
/// larger. A client on a slow link has 40 s to take a frame
/// (`crates/swarmd/src/ws.rs`), so a page stays small enough for one.
pub const PAGE_BYTES: usize = 1024 * 1024;

/// Seqs of a page's first step. A row can hold megabytes, and SQLite reads all
/// of a payload to find its worker, so a page begins small; each later step is
/// twice as long, and so takes about as long as all before it together.
const FIRST_STEP: u64 = 500;

/// The most seqs a page looks through between two looks at the clock.
const SCAN_STEP: u64 = 20_000;

/// Time after which a page ends with what it has. No index names the worker,
/// so a thread that is far down a long log is reached in several pages.
const PAGE_TIME: Duration = Duration::from_secs(1);

/// Bytes of text one tool result keeps on its way to a client.
pub const TOOL_RESULT_CAP: usize = 32 * 1024;

/// The fields of a Codex item that name what was done. The page finds the call
/// that a result is of by them (`mayBeResultOf` in `src/lib/agent-events.ts`),
/// so they are never cut.
const NAMES_ITS_CALL: [&str; 2] = ["command", "changes"];

/// How far a page looks at first, and when it stops looking.
#[derive(Clone, Copy)]
struct Pace<'a> {
    /// Seqs of the first step.
    step: u64,
    out_of_time: &'a dyn Fn() -> bool,
}

/// A page while it fills, newest event first.
struct Filling {
    events: Vec<StoredEvent>,
    bytes: usize,
    limit: usize,
    max_bytes: usize,
}

/// One page of one worker's events: `worker_events`' result.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerEventsPage {
    /// Oldest first inside the page; pages run newest first. Empty when the
    /// time was up before one was found.
    pub events: Vec<StoredEvent>,
    /// The end of the seqs for the next page down; `None` once the worker's
    /// first event, the first of the seqs that were asked for, or the log's first
    /// row was read.
    pub next_before: Option<u64>,
    /// The newest seq in the log when the page was read.
    pub as_of_seq: u64,
}

/// Cuts an `agent_tool_result`'s `content` to [`TOOL_RESULT_CAP`] bytes of text
/// at a character boundary and marks the payload `"truncated": true`. Returns
/// whether it did. Text over several blocks shares one budget, and a list ends
/// where it is spent; keys and short values stay, so what is left keeps its
/// shape. What names the call that it is of stays whole. The whole result is
/// the row itself: `events_since{afterSeq: seq - 1, limit: 1}`.
pub fn cap_tool_result(event_type: &str, payload: &mut serde_json::Value) -> bool {
    if event_type != "agent_tool_result" {
        return false;
    }
    let Some(content) = payload.get_mut("content") else {
        return false;
    };
    let mut left = TOOL_RESULT_CAP;
    let cut = match content {
        serde_json::Value::Object(item) => item
            .iter_mut()
            .filter(|(name, _)| !NAMES_ITS_CALL.contains(&name.as_str()))
            .fold(false, |cut, (_, part)| cut_text(part, &mut left) | cut),
        text => cut_text(text, &mut left),
    };
    if !cut {
        return false;
    }
    payload["truncated"] = serde_json::Value::Bool(true);
    true
}

/// Spends `left` on the text in `value`; whether anything was cut.
fn cut_text(value: &mut serde_json::Value, left: &mut usize) -> bool {
    /// A string this short is a tag or a name (`"type": "text"`), not text.
    const SHORT: usize = 64;
    match value {
        serde_json::Value::String(text) if text.len() > SHORT => {
            let cut = text.len() > *left;
            text.truncate(text.floor_char_boundary(*left));
            *left -= text.len();
            cut
        }
        serde_json::Value::Array(items) => {
            let (mut cut, mut kept) = (false, 0);
            for item in items.iter_mut() {
                if *left == 0 {
                    break;
                }
                cut |= cut_text(item, left);
                kept += 1;
            }
            cut |= kept < items.len();
            items.truncate(kept);
            cut
        }
        serde_json::Value::Object(fields) => {
            let mut cut = false;
            for field in fields.values_mut() {
                cut |= cut_text(field, left);
            }
            cut
        }
        _ => false,
    }
}

/// One persisted event row.
///
/// Serializes to the same JSON a live [`super::DomainEvent`] does —
/// same keys in the same order, `originWorker`/`causeSeq` omitted rather
/// than `null` when absent — so a client cannot tell a replayed event
/// from the live one. Only the key order INSIDE `payload` can differ:
/// the payload is read back as a [`serde_json::Value`], whose object
/// keys are sorted.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredEvent {
    /// Unique, monotonic sequence number. Persisted seqs have gaps:
    /// ephemeral events consume seqs too, and a restart skips any seqs
    /// the previous run reserved but never used.
    pub seq: u64,
    /// Unix timestamp in milliseconds.
    pub ts: i64,
    /// UUID of the worker whose action caused this event, if known —
    /// `NULL` for rows persisted before provenance existed (honestly
    /// unattributed, not a guess).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_worker: Option<Uuid>,
    /// Seq of the event this one is causally reacting to, if known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_seq: Option<u64>,
    /// Event type tag, matching [`crate::events::SwarmEvent::type_tag`]
    /// (e.g. `"worker_spawned"`).
    #[serde(rename = "type")]
    pub event_type: String,
    /// The event payload as JSON.
    pub payload: serde_json::Value,
}

impl StoredEvent {
    /// Maps one row selected as [`EVENT_COLUMNS`].
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        let (seq, ts, origin_worker, cause_seq, event_type, payload): (
            i64,
            i64,
            Option<String>,
            Option<i64>,
            String,
            String,
        ) = row.try_into()?;
        Ok(Self {
            seq: seq.cast_unsigned(),
            ts,
            origin_worker: origin_worker
                .as_deref()
                .map(Uuid::parse_str)
                .transpose()
                .map_err(|e| conversion_error(2, e))?,
            cause_seq: cause_seq.map(i64::cast_unsigned),
            event_type,
            payload: serde_json::from_str(&payload).map_err(|e| conversion_error(5, e))?,
        })
    }
}

/// Creates `path` if missing and limits it, and its `-wal`/`-shm`
/// siblings when present, to the owner. Done before SQLite opens the file
/// so no window exists in which a fresh log is world-readable.
#[cfg(unix)]
fn restrict_to_owner(path: &Path) -> std::io::Result<()> {
    use std::fs::{self, OpenOptions, Permissions};
    use std::io::ErrorKind;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(path)?;
    fs::set_permissions(path, Permissions::from_mode(0o600))?;
    for suffix in ["-wal", "-shm"] {
        let mut sibling = path.as_os_str().to_owned();
        sibling.push(suffix);
        match fs::set_permissions(&sibling, Permissions::from_mode(0o600)) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    Ok(())
}

/// A stored TEXT column that does not parse as the type it must hold.
fn conversion_error(
    column: usize,
    error: impl std::error::Error + Send + Sync + 'static,
) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(column, rusqlite::types::Type::Text, Box::new(error))
}

/// Append-only SQLite event log (WAL mode).
#[derive(Debug)]
pub struct EventLog {
    conn: Connection,
}

impl EventLog {
    /// Opens (or creates) the log at `path` and brings its schema up to
    /// date. Used by the writer; readers should prefer
    /// [`Self::open_readonly`].
    ///
    /// On Unix the file and any existing `-wal`/`-shm` siblings are
    /// restricted to the owner (`0600`) first: the log stores agent tool
    /// inputs and results verbatim, and SQLite would otherwise create it
    /// `0644`, readable by any local account that can reach the data dir.
    /// A new `-wal`/`-shm` inherits the main file's mode.
    ///
    /// # Errors
    ///
    /// [`AppError::EventLog`] if the file cannot be opened or restricted,
    /// a migration fails, or the file was written by a newer build (a
    /// schema version this build does not know).
    pub fn open(path: &Path) -> Result<Self, AppError> {
        #[cfg(unix)]
        restrict_to_owner(path).map_err(|e| AppError::EventLog(e.to_string()))?;
        Self::init(Connection::open(path)?)
    }

    /// Opens an EXISTING log at `path` for reads: no schema work, and
    /// `PRAGMA query_only` makes SQLite reject any write through it.
    ///
    /// The connection is opened `SQLITE_OPEN_READ_WRITE` (never
    /// `SQLITE_OPEN_CREATE`), not `SQLITE_OPEN_READ_ONLY`: a WAL
    /// reader must be able to write the `-shm` index to coordinate with
    /// the writer, and a strictly read-only connection can fail to see
    /// committed-but-not-yet-checkpointed frames. `query_only` keeps
    /// the read-only guarantee at the SQL level instead.
    ///
    /// # Errors
    ///
    /// [`AppError::EventLog`] if `path` does not exist or cannot be
    /// opened.
    pub fn open_readonly(path: &Path) -> Result<Self, AppError> {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.busy_timeout(BUSY_TIMEOUT)?;
        conn.pragma_update(None, "query_only", true)?;
        // A reader never commits, but whichever connection closes last runs
        // the final checkpoint and deletes the WAL, so it must flush like
        // the writer (`fullfsync` is a connection flag `query_only` allows).
        conn.pragma_update(None, "fullfsync", true)?;
        Ok(Self { conn })
    }

    /// In-memory log, for tests.
    ///
    /// # Errors
    ///
    /// [`AppError::EventLog`] if SQLite cannot allocate the database.
    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self, AppError> {
        Self::init(Connection::open_in_memory()?)
    }

    /// Configures the connection, then migrates the schema.
    ///
    /// A database with no tables yet is switched to
    /// `auto_vacuum = INCREMENTAL` before anything else: SQLite fixes the
    /// mode when the file's first table is created, and only a full
    /// `VACUUM` changes it afterwards. The pragma must therefore come
    /// before `journal_mode = WAL`, after which it is a silent no-op on a
    /// fresh file. Incremental mode lets retention (W2.J) free pages
    /// later; until then it frees nothing, and an existing log keeps mode 0
    /// (no `VACUUM` runs here). SQLite reads the mode from the file
    /// header, so an older build opens a new log unchanged.
    fn init(mut conn: Connection) -> Result<Self, AppError> {
        let tables: i64 =
            conn.query_row("SELECT count(*) FROM sqlite_schema", [], |row| row.get(0))?;
        let is_new = tables == 0;
        if is_new {
            conn.pragma_update(None, "auto_vacuum", AUTO_VACUUM_INCREMENTAL)?;
        }
        let mode: String =
            conn.pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get(0))?;
        // An in-memory database reports "memory"; anything else that is
        // not WAL means the filesystem refused it, and readers will
        // contend with the writer instead of reading a snapshot.
        if !mode.eq_ignore_ascii_case("wal") && !mode.eq_ignore_ascii_case("memory") {
            tracing::warn!(journal_mode = %mode, "event log could not switch to WAL mode");
        }
        // Flush on every commit (ADR-0039), so a committed append (already
        // emitted: persist before emit) and a committed seq reservation
        // survive an OS crash or power loss, not just a process crash:
        // - EXTRA, not NORMAL or FULL: in WAL mode EXTRA is FULL (the WAL
        //   is synced after every commit), and if the filesystem refuses
        //   WAL above, EXTRA is the level SQLite documents as durable in
        //   rollback mode, where FULL is not necessarily.
        // - fullfsync: on macOS SQLite calls a plain fsync(), which leaves
        //   the data in the drive cache, unless this is on (F_FULLFSYNC);
        //   it is a no-op elsewhere.
        // Both are per connection; `open_readonly` sets `fullfsync` too, for
        // the final checkpoint it may run when it closes last.
        conn.pragma_update(None, "synchronous", "EXTRA")?;
        conn.pragma_update(None, "fullfsync", true)?;
        // These pragmas do not echo their value, so read them back:
        // running weaker than documented must fail the open.
        let synchronous: i64 = conn.pragma_query_value(None, "synchronous", |row| row.get(0))?;
        let fullfsync: i64 = conn.pragma_query_value(None, "fullfsync", |row| row.get(0))?;
        if synchronous != SYNCHRONOUS_EXTRA || fullfsync != 1 {
            return Err(AppError::EventLog(format!(
                "SQLite reports synchronous={synchronous} (need EXTRA, {SYNCHRONOUS_EXTRA}) and \
                 fullfsync={fullfsync} (need 1); the event log refuses to run with weaker durability."
            )));
        }
        conn.pragma_update(None, "journal_size_limit", WAL_SIZE_LIMIT_BYTES)?;
        conn.busy_timeout(BUSY_TIMEOUT)?;
        Self::migrate(&mut conn)?;
        if is_new {
            let auto_vacuum: i64 =
                conn.pragma_query_value(None, "auto_vacuum", |row| row.get(0))?;
            if auto_vacuum != AUTO_VACUUM_INCREMENTAL {
                // A first open that crashed after switching to WAL but before
                // creating the first table: the pragma no longer applies.
                tracing::warn!(
                    auto_vacuum,
                    "new event log is not in incremental auto_vacuum mode"
                );
            }
        }
        Ok(Self { conn })
    }

    /// Runs `sql` (one or more statements) inside one transaction, so a
    /// schema change and the `PRAGMA user_version` bump that records it
    /// (itself transactional) commit atomically: a crash mid-rung rolls
    /// the whole rung back instead of leaving, say, a column added but
    /// the version unchanged — which would fail every later launch with
    /// "duplicate column name". A rung that errors partway rolls back on
    /// `Drop` without reaching `commit`.
    fn run_rung(conn: &mut Connection, sql: &str) -> Result<(), AppError> {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.commit()?;
        Ok(())
    }

    /// Walks the `PRAGMA user_version` migration ladder. Each rung runs
    /// atomically (see [`Self::run_rung`]) and only when `user_version`
    /// is below it, so opening an up-to-date database performs no write
    /// at all, and a crash always leaves a well-defined version to
    /// retry from.
    ///
    /// - v0 (fresh file, or a pre-provenance log): the base `events`
    ///   table and its `(type, seq)` index.
    /// - v0 → v1: nullable `origin_worker TEXT` / `cause_seq INTEGER`
    ///   columns; existing rows read back `NULL`, the truthful value.
    /// - v1 → v2: the `meta` table (seq reservation), and the unused
    ///   `idx_events_origin_seq` partial index is dropped (no query
    ///   filters on `origin_worker`; worker-scoped reads match the
    ///   payload's `workerId`).
    fn migrate(conn: &mut Connection) -> Result<(), AppError> {
        const _: () = assert!(SCHEMA_VERSION == 2, "extend the ladder below");

        let version: i64 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version > SCHEMA_VERSION {
            return Err(AppError::EventLog(format!(
                "Event Log Schema v{version} Is Newer Than This Build Supports \
                 (v{SCHEMA_VERSION}); Update Swarm."
            )));
        }
        if version < 1 {
            Self::run_rung(
                conn,
                "CREATE TABLE IF NOT EXISTS events (
                     seq     INTEGER PRIMARY KEY,
                     ts      INTEGER NOT NULL,
                     type    TEXT NOT NULL,
                     payload TEXT NOT NULL
                 ) STRICT;
                 CREATE INDEX IF NOT EXISTS idx_events_type_seq ON events(type, seq);",
            )?;
            Self::run_rung(
                conn,
                "ALTER TABLE events ADD COLUMN origin_worker TEXT;
                 ALTER TABLE events ADD COLUMN cause_seq INTEGER;
                 PRAGMA user_version = 1;",
            )?;
        }
        if version < 2 {
            Self::run_rung(
                conn,
                "DROP INDEX IF EXISTS idx_events_origin_seq;
                 CREATE TABLE IF NOT EXISTS meta (
                     key   TEXT PRIMARY KEY,
                     value INTEGER NOT NULL
                 ) STRICT, WITHOUT ROWID;
                 PRAGMA user_version = 2;",
            )?;
        }
        Ok(())
    }

    /// Highest persisted sequence number, or 0 when empty.
    ///
    /// # Errors
    ///
    /// [`AppError::EventLog`] on a SQLite failure.
    pub fn max_seq(&self) -> Result<u64, AppError> {
        let max: i64 =
            self.conn
                .query_row("SELECT COALESCE(MAX(seq), 0) FROM events", [], |row| {
                    row.get(0)
                })?;
        Ok(max.cast_unsigned())
    }

    /// The seq a new writer must continue after: the highest seq any
    /// previous writer on this file may have issued. That is the larger
    /// of the highest persisted seq and the writer's last reservation
    /// (`reserve_seqs`), because ephemeral events consume seqs
    /// without leaving a row — resuming from [`Self::max_seq`] alone
    /// would hand out seqs that clients already saw before a restart.
    ///
    /// # Errors
    ///
    /// [`AppError::EventLog`] on a SQLite failure.
    pub fn resume_seq(&self) -> Result<u64, AppError> {
        let reserved: Option<i64> = self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE key = ?1",
                [SEQ_RESERVED_KEY],
                |row| row.get(0),
            )
            .optional()?;
        Ok(self.max_seq()?.max(reserved.map_or(0, i64::cast_unsigned)))
    }

    /// Records that seqs up to and including `through` may be handed
    /// out. The writer calls this BEFORE issuing a seq past its previous
    /// reservation (so a crash can never lose a seq it issued), and
    /// again at a clean shutdown with its exact head (so a clean restart
    /// continues without a gap).
    pub(super) fn reserve_seqs(&self, through: u64) -> Result<(), AppError> {
        self.conn
            .prepare_cached(
                "INSERT INTO meta (key, value) VALUES (?1, ?2) \
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            )?
            .execute((SEQ_RESERVED_KEY, through.cast_signed()))?;
        Ok(())
    }

    /// Test hook: renames `table` away so the next write to it fails,
    /// to exercise the writer's fail-closed paths. Undo with
    /// [`Self::repair_table`].
    #[cfg(test)]
    pub(super) fn break_table(&self, table: &str) {
        self.conn
            .execute_batch(&format!("ALTER TABLE {table} RENAME TO {table}_broken"))
            .unwrap();
    }

    /// Test hook: undoes [`Self::break_table`].
    #[cfg(test)]
    pub(super) fn repair_table(&self, table: &str) {
        self.conn
            .execute_batch(&format!("ALTER TABLE {table}_broken RENAME TO {table}"))
            .unwrap();
    }

    /// Lets SQLite refresh its planner statistics on a connection that
    /// will live for the whole process (`PRAGMA optimize=0x10002`, the
    /// at-open form SQLite recommends for long-lived connections).
    pub(super) fn optimize_on_open(&self) -> Result<(), AppError> {
        self.conn.execute_batch("PRAGMA optimize = 0x10002;")?;
        Ok(())
    }

    /// Clean-shutdown bookkeeping for the writer: records `head` as the
    /// exact seq reservation, refreshes planner statistics, and
    /// checkpoints the WAL back into the main file. A checkpoint a reader
    /// blocks (`busy != 0`) is logged, not an error: the WAL stays and the
    /// next open recovers it, and the head is already recorded.
    pub(super) fn finalize(&self, head: u64) -> Result<(), AppError> {
        self.reserve_seqs(head)?;
        self.conn.execute_batch("PRAGMA optimize;")?;
        let (busy, wal_frames, checkpointed): (i64, i64, i64) =
            self.conn
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.try_into())?;
        if busy != 0 {
            tracing::warn!(
                wal_frames,
                checkpointed,
                "event log checkpoint was blocked; the WAL stays until the next open"
            );
        }
        Ok(())
    }

    /// Appends one event, along with its causal attribution.
    ///
    /// # Errors
    ///
    /// [`AppError::EventLog`] on a SQLite failure, including a duplicate
    /// `seq` (the PRIMARY KEY) or a connection opened with
    /// [`Self::open_readonly`].
    pub fn append(
        &mut self,
        seq: u64,
        ts: i64,
        event_type: &str,
        payload_json: &str,
        provenance: &Provenance,
    ) -> Result<(), AppError> {
        self.conn
            .prepare_cached(
                "INSERT INTO events (seq, ts, type, payload, origin_worker, cause_seq) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?
            .execute((
                seq.cast_signed(),
                ts,
                event_type,
                payload_json,
                provenance.origin_worker.map(|u| u.to_string()),
                provenance.cause_seq.map(u64::cast_signed),
            ))?;
        Ok(())
    }

    /// Returns up to `limit` persisted events with `seq > after_seq`,
    /// ascending.
    ///
    /// # Errors
    ///
    /// [`AppError::EventLog`] on a SQLite failure or a corrupt row.
    pub fn events_since(&self, after_seq: u64, limit: u32) -> Result<Vec<StoredEvent>, AppError> {
        // Clamp rather than cast-wrap: a wrapped (negative) cursor would
        // turn "everything past the end" into "everything".
        let after_seq = i64::try_from(after_seq).unwrap_or(i64::MAX);
        let events = self
            .conn
            .prepare_cached(&format!(
                "SELECT {EVENT_COLUMNS} FROM events WHERE seq > ?1 ORDER BY seq ASC LIMIT ?2"
            ))?
            .query_map((after_seq, limit), StoredEvent::from_row)?
            .collect::<rusqlite::Result<_>>()?;
        Ok(events)
    }

    /// Returns up to `limit` of one worker's events of the given
    /// `event_types` within `(from_seq, to_seq]`, ascending by seq, plus
    /// whether matching rows beyond `limit` were cut off. Built for
    /// `commands::git::ship_context`.
    ///
    /// Both filters run in SQL, so `limit` is spent entirely on rows the
    /// caller can use (a range-wide cap applied before filtering to one
    /// worker would let other workers' rows crowd this worker's out).
    /// When more than `limit` rows match, the NEWEST `limit` are kept:
    /// the query reads newest-first with one extra sentinel row that
    /// proves truncation, then reverses to ascending order.
    ///
    /// `worker_id` matches the payload's `workerId`: `agent_*` events
    /// stamp no envelope `originWorker`, so the payload is the only
    /// reliable subject field. Returns `(vec![], false)` without
    /// touching the database when `event_types` is empty or `limit` is
    /// `0`.
    ///
    /// # Errors
    ///
    /// [`AppError::EventLog`] on a SQLite failure or a corrupt row.
    pub fn events_for_worker_between(
        &self,
        event_types: &[&str],
        worker_id: &str,
        from_seq: u64,
        to_seq: u64,
        limit: u32,
    ) -> Result<(Vec<StoredEvent>, bool), AppError> {
        if event_types.is_empty() || limit == 0 {
            return Ok((Vec::new(), false));
        }

        let from_seq = i64::try_from(from_seq).unwrap_or(i64::MAX);
        let to_seq = i64::try_from(to_seq).unwrap_or(i64::MAX);
        let fetch_limit = i64::from(limit) + 1;
        let placeholders = std::iter::repeat_n("?", event_types.len())
            .collect::<Vec<_>>()
            .join(", ");

        let mut params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(event_types.len() + 4);
        params.extend([&from_seq as &dyn rusqlite::ToSql, &to_seq]);
        params.extend(event_types.iter().map(|t| t as &dyn rusqlite::ToSql));
        params.extend([&worker_id as &dyn rusqlite::ToSql, &fetch_limit]);

        let mut events: Vec<StoredEvent> = self
            .conn
            .prepare_cached(&format!(
                "SELECT {EVENT_COLUMNS} FROM events \
                 WHERE seq > ? AND seq <= ? AND type IN ({placeholders}) \
                 AND {SUBJECT} = ? \
                 ORDER BY seq DESC LIMIT ?"
            ))?
            .query_map(params.as_slice(), StoredEvent::from_row)?
            .collect::<rusqlite::Result<_>>()?;

        let truncated = events.len() > limit as usize;
        events.truncate(limit as usize);
        events.reverse();
        Ok((events, truncated))
    }

    /// Returns the `seq` of the first persisted event of `event_type`
    /// whose payload's `workerId` equals `worker_id`, or `None` if there
    /// is none. The ship chain uses it to find a never-shipped worker's
    /// `worktree_created` seq; the `(type, seq)` index narrows the scan
    /// to `event_type`'s rows in ascending order.
    ///
    /// # Errors
    ///
    /// [`AppError::EventLog`] on a SQLite failure.
    pub fn find_first_for_worker(
        &self,
        event_type: &str,
        worker_id: &str,
    ) -> Result<Option<u64>, AppError> {
        let seq: Option<i64> = self
            .conn
            .prepare_cached(&format!(
                "SELECT seq FROM events WHERE type = ?1 \
                 AND {SUBJECT} = ?2 ORDER BY seq ASC LIMIT 1"
            ))?
            .query_row((event_type, worker_id), |row| row.get(0))
            .optional()?;
        Ok(seq.map(i64::cast_unsigned))
    }

    /// The payload of every event of the type `event_type`, the oldest first: for a
    /// type that has one row for a worker, not for one that grows with its work.
    ///
    /// # Errors
    ///
    /// [`AppError::EventLog`] on a SQLite failure. A payload that is no JSON is
    /// left out.
    pub fn payloads_of(&self, event_type: &str) -> Result<Vec<serde_json::Value>, AppError> {
        let payloads: Vec<String> = self
            .conn
            .prepare_cached("SELECT payload FROM events WHERE type = ?1 ORDER BY seq ASC")?
            .query_map([event_type], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let payloads = payloads.iter();
        Ok(payloads
            .filter_map(|payload| serde_json::from_str(payload).ok())
            .collect())
    }

    /// The newest page of `worker`'s events among `seqs`, bounded in rows,
    /// payload bytes and time; `types` narrows it to those event types.
    /// Events of a tool result that is over [`TOOL_RESULT_CAP`] come cut
    /// ([`cap_tool_result`]).
    ///
    /// Without an index on the worker this looks at every row of the stretch it
    /// reads, so it is a read for one opened thread, never for a list of them.
    ///
    /// # Errors
    ///
    /// [`AppError::EventLog`] on a SQLite failure.
    pub fn worker_events_page(
        &self,
        worker: Uuid,
        seqs: Range<u64>,
        types: Option<&[String]>,
        limit: u32,
        max_bytes: usize,
    ) -> Result<WorkerEventsPage, AppError> {
        let started = Instant::now();
        let out_of_time = || started.elapsed() >= PAGE_TIME;
        let pace = Pace {
            step: FIRST_STEP,
            out_of_time: &out_of_time,
        };
        self.page_until(worker, seqs, types, limit, max_bytes, pace)
    }

    fn page_until(
        &self,
        worker: Uuid,
        seqs: Range<u64>,
        types: Option<&[String]>,
        limit: u32,
        max_bytes: usize,
        pace: Pace<'_>,
    ) -> Result<WorkerEventsPage, AppError> {
        // One snapshot for the head, the first event and every step.
        let snapshot = self.conn.unchecked_transaction()?;
        let as_of_seq = self.max_seq()?;
        let worker = worker.to_string();
        let first = self
            .find_first_for_worker("worker_spawned", &worker)?
            .unwrap_or(0)
            .max(seqs.start);
        let limit = usize::try_from(limit.max(1)).unwrap_or(usize::MAX);
        let mut page = Filling {
            events: Vec::new(),
            bytes: 0,
            limit,
            max_bytes,
        };
        // Everything from here up is read; the seq itself is not.
        let mut above = seqs.end.min(as_of_seq.saturating_add(1));
        if types.is_some_and(<[String]>::is_empty) {
            above = first;
        }
        let mut step = pace.step;
        while above > first {
            let from = above.saturating_sub(step).max(first);
            if let Some(stopped) = self.take_step(&worker, from..above, types, &mut page)? {
                above = stopped;
                break;
            }
            above = from;
            if (pace.out_of_time)() {
                break;
            }
            step = step.saturating_mul(2).min(SCAN_STEP);
        }
        snapshot.finish()?;
        page.events.reverse();
        Ok(WorkerEventsPage {
            events: page.events,
            next_before: (above > first).then_some(above),
            as_of_seq,
        })
    }

    /// Puts `worker`'s events of `seqs` on `page`, newest first. Returns the
    /// seq of the last one taken when the next one found no room, and `None`
    /// when all of `seqs` was read.
    fn take_step(
        &self,
        worker: &str,
        seqs: Range<u64>,
        types: Option<&[String]>,
        page: &mut Filling,
    ) -> Result<Option<u64>, AppError> {
        let from = i64::try_from(seqs.start).unwrap_or(i64::MAX);
        let above = i64::try_from(seqs.end).unwrap_or(i64::MAX);
        let mut params: Vec<&dyn rusqlite::ToSql> = vec![&from, &above, &worker];
        let of_types = types.map_or_else(String::new, |types| {
            params.extend(types.iter().map(|t| t as &dyn rusqlite::ToSql));
            format!("AND type IN ({})", vec!["?"; types.len()].join(", "))
        });
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT {EVENT_COLUMNS} FROM events \
             WHERE seq >= ? AND seq < ? AND {SUBJECT} = ? {of_types} \
             ORDER BY seq DESC"
        ))?;
        let mut rows = statement.query(params.as_slice())?;
        while let Some(row) = rows.next()? {
            let full = page.events.len() >= page.limit;
            if let Some(last) = page.events.last().filter(|_| full) {
                return Ok(Some(last.seq));
            }
            let mut size = row.get_ref(5)?.as_bytes().map_or(0, <[u8]>::len);
            let mut event = StoredEvent::from_row(row)?;
            if cap_tool_result(&event.event_type, &mut event.payload) {
                size = event.payload.to_string().len();
            }
            let bytes = page.bytes.saturating_add(size);
            if let Some(last) = page.events.last().filter(|_| bytes > page.max_bytes) {
                return Ok(Some(last.seq));
            }
            page.bytes = bytes;
            page.events.push(event);
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use std::assert_matches;
    use std::cell::Cell;

    use super::*;
    use crate::orchestration::engine::SEQ_RESERVATION_BLOCK;
    use crate::test_support::temp_db;

    fn append(log: &mut EventLog, seq: u64, event_type: &str, payload: &str) {
        log.append(
            seq,
            seq.cast_signed(),
            event_type,
            payload,
            &Provenance::default(),
        )
        .unwrap();
    }

    fn user_version(conn: &Connection) -> i64 {
        conn.pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn test_append_and_read_roundtrip() {
        let mut log = EventLog::open_in_memory().unwrap();
        append(&mut log, 1, "worker_spawned", r#"{"workerId":"a"}"#);
        append(&mut log, 2, "worker_killed", r#"{"workerId":"a"}"#);

        let events = log.events_since(0, 100).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].seq, 1);
        assert_eq!(events[0].event_type, "worker_spawned");
        assert_eq!(events[0].payload["workerId"], "a");
        assert_eq!(events[1].seq, 2);
        // Unattributed provenance round-trips as None, not an error.
        assert_eq!(events[0].origin_worker, None);
        assert_eq!(events[0].cause_seq, None);
    }

    /// Every seq.
    const ALL: Range<u64> = 0..u64::MAX;
    const ME: Uuid = Uuid::from_u128(1);
    const OTHER: Uuid = Uuid::from_u128(2);

    /// `worker_spawned` of [`ME`] at seq 1, then `agent_block`s: every third is mine.
    fn log_of_two(last: u64) -> (EventLog, Vec<u64>) {
        let mut log = EventLog::open_in_memory().unwrap();
        append(
            &mut log,
            1,
            "worker_spawned",
            &serde_json::json!({ "workerId": ME }).to_string(),
        );
        let mut mine = vec![1];
        for seq in 2..=last {
            let worker = if seq % 3 == 0 { ME } else { OTHER };
            if worker == ME {
                mine.push(seq);
            }
            append(
                &mut log,
                seq,
                "agent_block",
                &serde_json::json!({ "workerId": worker }).to_string(),
            );
        }
        (log, mine)
    }

    /// Every page from the newest down, and the seqs of all of them in order.
    fn read_down(
        log: &EventLog,
        limit: u32,
        max_bytes: usize,
    ) -> (Vec<WorkerEventsPage>, Vec<u64>) {
        let (mut pages, mut before) = (Vec::new(), None);
        loop {
            let page = log
                .worker_events_page(ME, 0..before.unwrap_or(u64::MAX), None, limit, max_bytes)
                .unwrap();
            before = page.next_before;
            pages.push(page);
            if before.is_none() {
                break;
            }
        }
        let seqs = pages
            .iter()
            .rev()
            .flat_map(|page| page.events.iter().map(|e| e.seq))
            .collect();
        (pages, seqs)
    }

    #[test]
    fn test_worker_pages_run_newest_first_without_a_gap_or_a_repeat() {
        let (log, mine) = log_of_two(31);
        for limit in 1..=12 {
            let (pages, seqs) = read_down(&log, limit, PAGE_BYTES);
            assert_eq!(seqs, mine, "limit {limit}");
            assert!(pages.iter().all(|page| page.as_of_seq == 31));
            assert_eq!(
                pages[0].events.last().map(|e| e.seq),
                Some(30),
                "the newest page is first"
            );
        }
        let (pages, _) = read_down(&log, 11, PAGE_BYTES);
        assert_eq!(
            pages.len(),
            1,
            "a page that ends at the first event is the last one"
        );
    }

    #[test]
    fn test_a_worker_page_starts_below_before_and_takes_any_edge() {
        let (log, _) = log_of_two(31);
        let seqs = |before: Option<u64>| {
            let page = log
                .worker_events_page(ME, 0..before.unwrap_or(u64::MAX), None, 2, PAGE_BYTES)
                .unwrap();
            (
                page.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
                page.next_before,
            )
        };
        assert_eq!(
            seqs(Some(27)),
            (vec![21, 24], Some(21)),
            "before is not in its own page"
        );
        assert_eq!(seqs(Some(u64::MAX)), (vec![27, 30], Some(27)));
        assert_eq!(seqs(Some(1)), (vec![], None));
        assert_eq!(seqs(Some(0)), (vec![], None));
    }

    #[test]
    fn test_an_event_larger_than_the_budget_still_arrives_and_alone() {
        let mut log = EventLog::open_in_memory().unwrap();
        for (seq, letters) in [(1, 10), (2, 5000), (3, 10), (4, 10)] {
            let payload = serde_json::json!({ "workerId": ME, "text": "x".repeat(letters) });
            append(
                &mut log,
                seq,
                if seq == 1 {
                    "worker_spawned"
                } else {
                    "agent_block"
                },
                &payload.to_string(),
            );
        }
        let (pages, seqs) = read_down(&log, 100, 1000);
        assert_eq!(seqs, [1, 2, 3, 4]);
        let sizes: Vec<usize> = pages.iter().map(|page| page.events.len()).collect();
        assert_eq!(
            sizes,
            [2, 1, 1],
            "3 and 4 fit; 2 does not and comes alone; then 1"
        );
    }

    #[test]
    fn test_an_unknown_worker_has_an_empty_last_page() {
        let (log, _) = log_of_two(31);
        let page = log
            .worker_events_page(Uuid::from_u128(9), ALL, None, 10, PAGE_BYTES)
            .unwrap();
        assert!(page.events.is_empty());
        assert_eq!((page.next_before, page.as_of_seq), (None, 31));
    }

    /// Its first event is gone (retention): what is left is read to the log's
    /// first row, and no `worker_spawned` says that the beginning is missing.
    #[test]
    fn test_a_worker_whose_first_event_is_gone_is_read_to_the_first_row() {
        let (log, mine) = log_of_two(31);
        log.conn
            .execute("DELETE FROM events WHERE seq < 10", [])
            .unwrap();
        let (pages, seqs) = read_down(&log, 3, PAGE_BYTES);
        assert_eq!(
            seqs,
            mine.iter()
                .copied()
                .filter(|seq| *seq >= 10)
                .collect::<Vec<_>>()
        );
        assert!(
            pages
                .iter()
                .flat_map(|page| &page.events)
                .all(|e| e.event_type != "worker_spawned")
        );
    }

    #[test]
    fn test_a_page_that_runs_out_of_time_says_where_to_go_on() {
        let (mut log, _) = log_of_two(2);
        for seq in 3..=30 {
            append(
                &mut log,
                seq,
                "agent_block",
                &serde_json::json!({ "workerId": OTHER }).to_string(),
            );
        }
        let slow = Pace {
            step: 8,
            out_of_time: &|| true,
        };
        let page = log.page_until(ME, ALL, None, 10, PAGE_BYTES, slow).unwrap();
        assert!(page.events.is_empty());
        assert_eq!(page.next_before, Some(23), "one step of 8 seqs below 31");
        let (mut before, mut found) = (page.next_before, Vec::new());
        while let Some(at) = before {
            let page = log
                .page_until(ME, 0..at, None, 10, PAGE_BYTES, slow)
                .unwrap();
            assert!(
                page.next_before.is_none_or(|next| next < at),
                "every call gets further"
            );
            found.extend(page.events.iter().map(|e| e.seq));
            before = page.next_before;
        }
        assert_eq!(found, [1]);
    }

    /// What happens to the log while a page fills is not in the page.
    #[test]
    fn test_a_page_is_of_one_moment() {
        let (path, _cleanup) = temp_db();
        let mut log = EventLog::open(&path).unwrap();
        let mine = serde_json::json!({ "workerId": ME }).to_string();
        for seq in 1..=4 {
            append(&mut log, seq, "agent_block", &mine);
        }
        let reader = EventLog::open_readonly(&path).unwrap();
        let looks = Cell::new(0);
        let log = std::cell::RefCell::new(log);
        let meanwhile = || {
            looks.set(looks.get() + 1);
            if looks.get() == 1 {
                let mut log = log.borrow_mut();
                log.conn
                    .execute("DELETE FROM events WHERE seq < 3", [])
                    .unwrap();
                append(&mut log, 5, "agent_block", &mine);
            }
            false
        };
        let pace = Pace {
            step: 1,
            out_of_time: &meanwhile,
        };
        let page = reader
            .page_until(ME, ALL, None, 10, PAGE_BYTES, pace)
            .unwrap();
        let seqs: Vec<u64> = page.events.iter().map(|e| e.seq).collect();
        assert_eq!((seqs, page.as_of_seq), (vec![1, 2, 3, 4], 4));
        assert!(looks.get() > 1, "the page took several steps");
    }

    /// The rows below the seqs that are asked for are not even looked at.
    #[test]
    fn test_a_page_ends_at_the_first_seq_that_is_asked_for() {
        let (log, mine) = log_of_two(31);
        let looks = Cell::new(0);
        let count = || {
            looks.set(looks.get() + 1);
            false
        };
        let pace = Pace {
            step: 1,
            out_of_time: &count,
        };
        let page = log
            .page_until(ME, 27..u64::MAX, None, 10, PAGE_BYTES, pace)
            .unwrap();
        let seqs: Vec<u64> = page.events.iter().map(|e| e.seq).collect();
        let newest: Vec<u64> = mine.into_iter().filter(|&seq| seq >= 27).collect();
        assert_eq!(newest.len(), 2);
        assert_eq!((seqs, page.next_before), (newest, None));
        assert_eq!(looks.get(), 3, "31, 29 and 30, then 27 and 28");
        let one = log
            .worker_events_page(ME, 27..u64::MAX, None, 1, PAGE_BYTES)
            .unwrap();
        assert!(one.next_before.is_some_and(|before| before > 27), "{one:?}");
        let none = log
            .worker_events_page(ME, 90..u64::MAX, None, 10, PAGE_BYTES)
            .unwrap();
        assert!(
            none.events.is_empty() && none.next_before.is_none(),
            "{none:?}"
        );
    }

    #[test]
    fn test_a_page_looks_at_twice_as_much_after_each_look_at_the_clock() {
        let (log, _) = log_of_two(31);
        let looks = Cell::new(0);
        let count = || {
            looks.set(looks.get() + 1);
            false
        };
        let pace = Pace {
            step: 1,
            out_of_time: &count,
        };
        let page = log
            .page_until(Uuid::from_u128(9), ALL, None, 10, PAGE_BYTES, pace)
            .unwrap();
        assert_eq!(page.next_before, None);
        assert_eq!(looks.get(), 6, "1, 2, 4, 8 and 16 seqs, then what is left");
    }

    #[test]
    fn test_a_worker_page_holds_only_the_types_asked_for() {
        let (log, mine) = log_of_two(31);
        let ask = |types: &[&str]| {
            let types: Vec<String> = types.iter().map(|&t| t.to_owned()).collect();
            let page = log
                .worker_events_page(ME, ALL, Some(&types), 100, PAGE_BYTES)
                .unwrap();
            page.events.iter().map(|e| e.seq).collect::<Vec<_>>()
        };
        assert_eq!(ask(&["agent_block"]), mine[1..]);
        assert_eq!(ask(&["worker_spawned", "agent_block"]), mine);
        assert_eq!(
            ask(&["x' OR '1'='1"]),
            Vec::<u64>::new(),
            "a type is bound, never spelled into SQL"
        );
        assert_eq!(ask(&[]), Vec::<u64>::new(), "no type is no event");
    }

    #[test]
    fn test_a_long_tool_result_is_cut_and_marked_and_the_whole_one_is_a_read_away() {
        let mut log = EventLog::open_in_memory().unwrap();
        // One byte, then three-byte letters: the cap falls inside a letter.
        let long = format!("x{}", "€".repeat(TOOL_RESULT_CAP));
        let payload = serde_json::json!({ "workerId": ME, "toolUseId": "u", "isError": false, "content": long });
        append(
            &mut log,
            1,
            "worker_spawned",
            &serde_json::json!({ "workerId": ME }).to_string(),
        );
        append(&mut log, 2, "agent_tool_result", &payload.to_string());
        let page = log
            .worker_events_page(ME, ALL, None, 10, PAGE_BYTES)
            .unwrap();
        let cut = &page.events[1].payload;
        let text = cut["content"].as_str().unwrap();
        assert_eq!(
            text.len(),
            TOOL_RESULT_CAP - 1,
            "cut before the letter it falls in"
        );
        assert!(long.starts_with(text));
        assert_eq!(cut["truncated"], true);
        assert_eq!(
            (&cut["toolUseId"], &cut["isError"]),
            (&payload["toolUseId"], &payload["isError"])
        );
        assert_eq!(log.events_since(1, 1).unwrap()[0].payload["content"], long);
    }

    #[test]
    fn test_only_a_tool_result_over_the_cap_is_cut() {
        let at_cap = serde_json::json!({ "content": "x".repeat(TOOL_RESULT_CAP) });
        let mut same = at_cap.clone();
        assert!(!cap_tool_result("agent_tool_result", &mut same));
        assert_eq!(same, at_cap, "not marked either");
        let long = serde_json::json!({ "content": "x".repeat(TOOL_RESULT_CAP + 1) });
        let mut call = long.clone();
        assert!(!cap_tool_result("agent_tool_call", &mut call));
        assert_eq!(call, long);

        let mut blocks = serde_json::json!({ "content": [
            { "type": "text", "text": "a".repeat(TOOL_RESULT_CAP - 10) },
            { "type": "text", "text": "b".repeat(100) },
            { "type": "text", "text": "c".repeat(100) },
        ] });
        assert!(cap_tool_result("agent_tool_result", &mut blocks));
        assert_eq!(
            blocks["content"][1],
            serde_json::json!({ "type": "text", "text": "b".repeat(10) })
        );
        assert_eq!(
            blocks["content"].as_array().unwrap().len(),
            2,
            "nothing is left for the third"
        );
        assert_eq!(blocks["truncated"], true);
        let mut nothing = serde_json::json!({});
        assert!(!cap_tool_result("agent_tool_result", &mut nothing));
    }

    /// The page ties a result to its call by the command or the files that it names.
    #[test]
    fn test_a_cut_result_still_names_the_call_it_is_of() {
        let command = format!("pwsh.exe -Command '{}'", "echo a; ".repeat(20));
        let mut ran = serde_json::json!({ "content": {
            "type": "commandExecution", "id": "c", "status": "failed", "command": command,
            "aggregatedOutput": "x".repeat(TOOL_RESULT_CAP + 1), "exitCode": 1,
        } });
        assert!(cap_tool_result("agent_tool_result", &mut ran));
        let item = &ran["content"];
        assert_eq!(
            item["aggregatedOutput"].as_str().unwrap().len(),
            TOOL_RESULT_CAP
        );
        assert_eq!(item["command"], command);
        assert_eq!(
            (&item["status"], &item["exitCode"]),
            (&"failed".into(), &1.into())
        );

        let path = format!("/work/{}a.ts", "deep/".repeat(20));
        let whole = serde_json::json!({ "content": {
            "type": "fileChange", "id": "p", "status": "completed",
            "changes": [{ "path": path, "kind": { "type": "update" }, "diff": "+x ".repeat(20_000) }],
        } });
        let mut patch = whole.clone();
        assert!(!cap_tool_result("agent_tool_result", &mut patch));
        assert_eq!(patch, whole);
    }

    #[test]
    fn test_append_and_read_roundtrip_with_provenance() {
        let mut log = EventLog::open_in_memory().unwrap();
        let origin = Uuid::new_v4();
        log.append(
            1,
            1000,
            "worker_killed",
            r#"{"workerId":"a"}"#,
            &Provenance {
                origin_worker: Some(origin),
                cause_seq: Some(41),
            },
        )
        .unwrap();

        let events = log.events_since(0, 100).unwrap();
        assert_eq!(events[0].origin_worker, Some(origin));
        assert_eq!(events[0].cause_seq, Some(41));
    }

    #[test]
    fn test_events_since_filters_and_limits() {
        let mut log = EventLog::open_in_memory().unwrap();
        for seq in 1..=10 {
            append(&mut log, seq, "worker_output", "{}");
        }
        let events = log.events_since(7, 100).unwrap();
        assert_eq!(
            events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![8, 9, 10]
        );

        let limited = log.events_since(0, 3).unwrap();
        assert_eq!(limited.len(), 3);
        assert_eq!(limited[0].seq, 1);

        // A cursor past i64::MAX clamps instead of wrapping negative
        // (which would replay the whole log).
        assert!(log.events_since(u64::MAX, 100).unwrap().is_empty());
    }

    #[test]
    fn test_corrupt_stored_payload_is_an_event_log_error() {
        let mut log = EventLog::open_in_memory().unwrap();
        append(&mut log, 1, "worker_spawned", "{not json");
        assert_matches!(log.events_since(0, 10), Err(AppError::EventLog(_)));
    }

    // ── events_for_worker_between ────────────────────────────────────

    fn append_agent_tool_call(log: &mut EventLog, seq: u64, worker_id: &str) {
        append(
            log,
            seq,
            "agent_tool_call",
            &format!(
                r#"{{"workerId":"{worker_id}","turnId":"t{seq}","toolUseId":"u{seq}","name":"Read","input":{{}}}}"#
            ),
        );
    }

    #[test]
    fn test_events_for_worker_between_filters_by_worker_in_sql() {
        let mut log = EventLog::open_in_memory().unwrap();
        // Interleave two workers' rows across the range.
        append_agent_tool_call(&mut log, 1, "a");
        append_agent_tool_call(&mut log, 2, "b");
        append_agent_tool_call(&mut log, 3, "a");
        append_agent_tool_call(&mut log, 4, "b");

        let (events, truncated) = log
            .events_for_worker_between(&["agent_tool_call"], "a", 0, 10, 100)
            .unwrap();
        assert!(!truncated);
        assert_eq!(events.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![1, 3]);
    }

    #[test]
    fn test_events_for_worker_between_filters_by_type() {
        let mut log = EventLog::open_in_memory().unwrap();
        append_agent_tool_call(&mut log, 1, "a");
        append(
            &mut log,
            2,
            "worker_output",
            r#"{"workerId":"a","data":"hi"}"#,
        );

        let (events, _) = log
            .events_for_worker_between(&["agent_tool_call"], "a", 0, 10, 100)
            .unwrap();
        assert_eq!(events.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![1]);
    }

    /// A range with more matching rows than `limit` keeps the NEWEST
    /// rows (never the oldest) and reports the truncation.
    #[test]
    fn test_events_for_worker_between_truncation_keeps_newest_and_reports_it() {
        let mut log = EventLog::open_in_memory().unwrap();
        for seq in 1..=5 {
            append_agent_tool_call(&mut log, seq, "a");
        }

        let (events, truncated) = log
            .events_for_worker_between(&["agent_tool_call"], "a", 0, 10, 3)
            .unwrap();
        assert!(truncated, "5 matching rows against a limit of 3");
        assert_eq!(
            events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![3, 4, 5]
        );
    }

    #[test]
    fn test_events_for_worker_between_exact_limit_is_not_reported_as_truncated() {
        let mut log = EventLog::open_in_memory().unwrap();
        for seq in 1..=3 {
            append_agent_tool_call(&mut log, seq, "a");
        }
        let (events, truncated) = log
            .events_for_worker_between(&["agent_tool_call"], "a", 0, 10, 3)
            .unwrap();
        assert!(!truncated);
        assert_eq!(events.len(), 3);
    }

    #[test]
    fn test_events_for_worker_between_empty_event_types_or_zero_limit_short_circuits() {
        let mut log = EventLog::open_in_memory().unwrap();
        append_agent_tool_call(&mut log, 1, "a");
        // With the table gone every query errors, so only a call that
        // never touches the database can still return `Ok`.
        log.break_table("events");

        let (events, truncated) = log.events_for_worker_between(&[], "a", 0, 10, 100).unwrap();
        assert!(events.is_empty());
        assert!(!truncated);
        let (events, truncated) = log
            .events_for_worker_between(&["agent_tool_call"], "a", 0, 10, 0)
            .unwrap();
        assert!(events.is_empty());
        assert!(!truncated);
        assert!(
            log.events_for_worker_between(&["agent_tool_call"], "a", 0, 10, 100)
                .is_err()
        );
    }

    #[test]
    fn test_events_for_worker_between_respects_the_seq_range_bounds() {
        let mut log = EventLog::open_in_memory().unwrap();
        for seq in 1..=10 {
            append_agent_tool_call(&mut log, seq, "a");
        }
        let (events, _) = log
            .events_for_worker_between(&["agent_tool_call"], "a", 3, 7, 100)
            .unwrap();
        assert_eq!(
            events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![4, 5, 6, 7]
        );
    }

    // ── max_seq / resume_seq / reservation ───────────────────────────

    #[test]
    fn test_max_seq_empty_and_populated() {
        let mut log = EventLog::open_in_memory().unwrap();
        assert_eq!(log.max_seq().unwrap(), 0);
        append(&mut log, 41, "session_created", "{}");
        append(&mut log, 42, "session_deleted", "{}");
        assert_eq!(log.max_seq().unwrap(), 42);
    }

    #[test]
    fn test_resume_seq_is_the_larger_of_persisted_and_reserved() {
        let mut log = EventLog::open_in_memory().unwrap();
        assert_eq!(log.resume_seq().unwrap(), 0);

        append(&mut log, 5, "session_created", "{}");
        assert_eq!(log.resume_seq().unwrap(), 5, "no reservation yet");

        log.reserve_seqs(1024).unwrap();
        assert_eq!(
            log.resume_seq().unwrap(),
            1024,
            "an ephemeral tail up to the reservation may have been issued"
        );

        // A later reservation replaces (not accumulates) the old one.
        log.reserve_seqs(7).unwrap();
        assert_eq!(log.resume_seq().unwrap(), 7);

        // A persisted row past the reservation still wins.
        append(&mut log, 9, "session_deleted", "{}");
        assert_eq!(log.resume_seq().unwrap(), 9);
    }

    #[test]
    fn test_finalize_records_the_exact_head() {
        let log = EventLog::open_in_memory().unwrap();
        log.reserve_seqs(2048).unwrap();
        log.finalize(1500).unwrap();
        assert_eq!(log.resume_seq().unwrap(), 1500);
    }

    #[test]
    fn test_duplicate_seq_rejected() {
        let mut log = EventLog::open_in_memory().unwrap();
        append(&mut log, 1, "session_created", "{}");
        assert!(
            log.append(1, 2, "session_deleted", "{}", &Provenance::default())
                .is_err()
        );
    }

    #[test]
    fn test_find_first_for_worker_returns_earliest_matching_seq() {
        let mut log = EventLog::open_in_memory().unwrap();
        append(&mut log, 1, "worktree_created", r#"{"workerId":"other"}"#);
        append(&mut log, 2, "worker_state", r#"{"workerId":"a"}"#);
        append(&mut log, 3, "worktree_created", r#"{"workerId":"a"}"#);
        append(&mut log, 4, "worktree_created", r#"{"workerId":"a"}"#);

        assert_eq!(
            log.find_first_for_worker("worktree_created", "a").unwrap(),
            Some(3)
        );
    }

    #[test]
    fn test_find_first_for_worker_none_when_absent() {
        let mut log = EventLog::open_in_memory().unwrap();
        append(&mut log, 1, "worktree_created", r#"{"workerId":"other"}"#);
        assert_eq!(
            log.find_first_for_worker("worktree_created", "missing")
                .unwrap(),
            None
        );
        assert_eq!(
            log.find_first_for_worker("nonexistent_type", "other")
                .unwrap(),
            None
        );
    }

    // ── File-backed readers ──────────────────────────────────────────

    /// An integer pragma as SQLite reports it.
    fn pragma(log: &EventLog, name: &str) -> i64 {
        log.conn
            .pragma_query_value(None, name, |r| r.get(0))
            .unwrap()
    }

    /// The log must flush on every commit (ADR-0039): WAL mode, so a
    /// commit syncs the WAL; `synchronous=EXTRA`, which equals FULL in WAL
    /// mode and is the level SQLite documents as durable if WAL is ever
    /// refused; and `fullfsync=1`, so macOS issues F_FULLFSYNC instead of
    /// a plain fsync that leaves the data in the drive cache.
    #[test]
    fn test_open_flushes_every_commit_to_stable_storage() {
        let (path, _cleanup) = temp_db();
        let log = EventLog::open(&path).unwrap();
        let mode: String = log
            .conn
            .pragma_query_value(None, "journal_mode", |r| r.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
        assert_eq!(pragma(&log, "fullfsync"), 1, "fullfsync must be on");
        assert_eq!(pragma(&log, "synchronous"), 3, "synchronous must be EXTRA");
    }

    /// `PRAGMA auto_vacuum` as SQLite stores it in the file header.
    fn auto_vacuum(log: &EventLog) -> i64 {
        pragma(log, "auto_vacuum")
    }

    /// A file written by a build that never set the pragma: the v2 schema
    /// created through a raw connection, mode 0.
    fn create_v2_log_without_the_pragma(path: &Path) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE events (
                 seq           INTEGER PRIMARY KEY,
                 ts            INTEGER NOT NULL,
                 type          TEXT NOT NULL,
                 payload       TEXT NOT NULL,
                 origin_worker TEXT,
                 cause_seq     INTEGER
             ) STRICT;
             CREATE INDEX idx_events_type_seq ON events(type, seq);
             CREATE TABLE meta (
                 key   TEXT PRIMARY KEY,
                 value INTEGER NOT NULL
             ) STRICT, WITHOUT ROWID;
             INSERT INTO events (seq, ts, type, payload) VALUES (1, 1000, 'worker_spawned', '{}');
             PRAGMA user_version = 2;",
        )
        .unwrap();
    }

    /// A new log is created in incremental mode (2), and a reader reports
    /// the mode stored in the file.
    #[test]
    fn test_a_new_log_is_created_with_incremental_auto_vacuum() {
        let (path, _cleanup) = temp_db();
        let mut log = EventLog::open(&path).unwrap();
        assert_eq!(auto_vacuum(&log), AUTO_VACUUM_INCREMENTAL);
        append(&mut log, 1, "worker_spawned", "{}");
        drop(log);

        let reopened = EventLog::open(&path).unwrap();
        assert_eq!(auto_vacuum(&reopened), AUTO_VACUUM_INCREMENTAL);
        let reader = EventLog::open_readonly(&path).unwrap();
        assert_eq!(auto_vacuum(&reader), AUTO_VACUUM_INCREMENTAL);
        assert_eq!(reader.events_since(0, 10).unwrap().len(), 1);
    }

    /// An existing log keeps mode 0: the pragma is only set on a file with
    /// no tables, and no VACUUM runs. It still migrates, appends and replays.
    #[test]
    fn test_an_existing_log_keeps_its_auto_vacuum_mode() {
        let (path, _cleanup) = temp_db();
        create_v2_log_without_the_pragma(&path);

        let mut log = EventLog::open(&path).unwrap();
        assert_eq!(auto_vacuum(&log), 0);
        assert_eq!(user_version(&log.conn), SCHEMA_VERSION);
        append(&mut log, 2, "worker_killed", "{}");
        let seqs: Vec<u64> = log
            .events_since(0, 10)
            .unwrap()
            .iter()
            .map(|e| e.seq)
            .collect();
        assert_eq!(seqs, [1, 2]);
        drop(log);

        let reader = EventLog::open_readonly(&path).unwrap();
        assert_eq!(auto_vacuum(&reader), 0);
        assert_eq!(reader.events_since(0, 10).unwrap().len(), 2);
    }

    /// `open_readonly` reports the stored mode and writes nothing.
    #[test]
    fn test_open_readonly_does_not_touch_auto_vacuum() {
        let (path, _cleanup) = temp_db();
        create_v2_log_without_the_pragma(&path);
        let before = std::fs::read(&path).unwrap();
        let reader = EventLog::open_readonly(&path).unwrap();
        assert_eq!(auto_vacuum(&reader), 0);
        drop(reader);
        // The mode lives in two header fields: the largest root b-tree page
        // (bytes 52..56, non-zero in either auto-vacuum mode) and the
        // incremental flag (bytes 64..68).
        let after = std::fs::read(&path).unwrap();
        assert_eq!(after[52..56], before[52..56]);
        assert_eq!(after[64..68], before[64..68]);
    }

    #[test]
    fn test_open_in_memory_still_initializes() {
        let log = EventLog::open_in_memory().unwrap();
        assert_eq!(log.max_seq().unwrap(), 0);
    }

    /// Whichever connection closes last runs the final checkpoint, so a
    /// reader must flush exactly like the writer (ADR-0039): `fullfsync`
    /// is a connection flag that `query_only` does not forbid.
    #[test]
    fn test_open_readonly_flushes_like_the_writer() {
        let (path, _cleanup) = temp_db();
        let _writer = EventLog::open(&path).unwrap();
        let reader = EventLog::open_readonly(&path).unwrap();
        assert_eq!(pragma(&reader, "fullfsync"), 1, "fullfsync must be on");
    }

    #[test]
    fn test_open_readonly_reads_but_rejects_writes() {
        let (path, _cleanup) = temp_db();
        let mut writer = EventLog::open(&path).unwrap();
        append(&mut writer, 1, "worker_spawned", r#"{"workerId":"a"}"#);

        let mut reader = EventLog::open_readonly(&path).unwrap();
        assert_eq!(reader.events_since(0, 10).unwrap().len(), 1);
        assert_matches!(
            reader.append(2, 2, "worker_killed", "{}", &Provenance::default()),
            Err(AppError::EventLog(_))
        );
        assert_eq!(
            writer.max_seq().unwrap(),
            1,
            "the rejected write left no row"
        );
    }

    #[cfg(unix)]
    fn mode_of(path: &std::path::Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[cfg(unix)]
    fn sibling(path: &std::path::Path, suffix: &str) -> std::path::PathBuf {
        let mut sibling = path.as_os_str().to_owned();
        sibling.push(suffix);
        sibling.into()
    }

    /// A fresh log is created owner-only, and so is its WAL.
    #[cfg(unix)]
    #[test]
    fn test_open_creates_the_log_owner_only() {
        let (path, _cleanup) = temp_db();
        let mut log = EventLog::open(&path).unwrap();
        append(&mut log, 1, "worker_spawned", "{}");
        assert_eq!(mode_of(&path), 0o600);
        assert_eq!(mode_of(&sibling(&path, "-wal")), 0o600);
    }

    /// A log an older build left at `0644` (with its WAL) is tightened on
    /// the next open.
    #[cfg(unix)]
    #[test]
    fn test_open_tightens_an_existing_world_readable_log() {
        use std::os::unix::fs::PermissionsExt;

        let (path, _cleanup) = temp_db();
        // Held open so its WAL still exists when the second open runs.
        let mut first = EventLog::open(&path).unwrap();
        append(&mut first, 1, "worker_spawned", "{}");
        for suffix in ["", "-wal"] {
            let file = sibling(&path, suffix);
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        }

        let mut log = EventLog::open(&path).unwrap();
        append(&mut log, 2, "worker_spawned", "{}");
        assert_eq!(mode_of(&path), 0o600);
        assert_eq!(mode_of(&sibling(&path, "-wal")), 0o600);
    }

    #[test]
    fn test_open_readonly_never_creates_a_missing_file() {
        let (path, _cleanup) = temp_db();
        assert!(EventLog::open_readonly(&path).is_err());
        assert!(!path.exists());
    }

    // ── Migration ladder ─────────────────────────────────────────────

    const LEGACY_SCHEMA: &str = "CREATE TABLE events (
            seq     INTEGER PRIMARY KEY,
            ts      INTEGER NOT NULL,
            type    TEXT NOT NULL,
            payload TEXT NOT NULL
        ) STRICT;
        CREATE INDEX idx_events_type_seq ON events(type, seq);";

    /// A database with only the pre-provenance 4-column schema (a real
    /// user's old `swarm-events.db`) ends up at the current version with
    /// its old row's provenance columns `NULL` (never fabricated), and a
    /// second `migrate` is a no-op.
    #[test]
    fn test_migration_upgrades_a_legacy_database() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(LEGACY_SCHEMA).unwrap();
        conn.execute(
            "INSERT INTO events (seq, ts, type, payload) VALUES (1, 1000, 'worker_spawned', '{}')",
            [],
        )
        .unwrap();
        assert_eq!(user_version(&conn), 0);

        let mut log = EventLog::init(conn).unwrap();
        assert_eq!(user_version(&log.conn), SCHEMA_VERSION);

        let events = log.events_since(0, 100).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].origin_worker, None);
        assert_eq!(events[0].cause_seq, None);

        // New rows work normally post-migration.
        let origin = Uuid::new_v4();
        log.append(
            2,
            2000,
            "worker_killed",
            "{}",
            &Provenance {
                origin_worker: Some(origin),
                cause_seq: Some(1),
            },
        )
        .unwrap();
        assert_eq!(
            log.events_since(1, 10).unwrap()[0].origin_worker,
            Some(origin)
        );

        // `query_only` fails any write with SQLITE_READONLY, so an `Ok`
        // proves the up-to-date path performs no write at all.
        log.conn.pragma_update(None, "query_only", true).unwrap();
        EventLog::migrate(&mut log.conn).expect("a second migrate performs no write");
        log.conn.pragma_update(None, "query_only", false).unwrap();
        assert_eq!(user_version(&log.conn), SCHEMA_VERSION);
    }

    /// A v1 database (provenance columns plus the since-dropped
    /// `idx_events_origin_seq` partial index) gains the `meta` table and
    /// loses the unused index.
    #[test]
    fn test_migration_from_v1_adds_meta_and_drops_the_origin_index() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(LEGACY_SCHEMA).unwrap();
        conn.execute_batch(
            "ALTER TABLE events ADD COLUMN origin_worker TEXT;
             ALTER TABLE events ADD COLUMN cause_seq INTEGER;
             CREATE INDEX idx_events_origin_seq
                 ON events(origin_worker, seq) WHERE origin_worker IS NOT NULL;
             PRAGMA user_version = 1;",
        )
        .unwrap();

        let log = EventLog::init(conn).unwrap();
        assert_eq!(user_version(&log.conn), 2);
        assert!(
            !index_list(&log.conn)
                .iter()
                .any(|i| i == "idx_events_origin_seq")
        );
        log.reserve_seqs(10).unwrap();
        assert_eq!(log.resume_seq().unwrap(), 10);
    }

    /// A file written by a NEWER build is refused rather than silently
    /// appended to under assumptions that may no longer hold.
    #[test]
    fn test_migration_refuses_a_newer_schema() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(&format!("PRAGMA user_version = {};", SCHEMA_VERSION + 1))
            .unwrap();
        assert_matches!(
            EventLog::init(conn),
            Err(AppError::EventLog(msg)) if msg.contains("Newer Than This Build")
        );
    }

    fn table_info(conn: &Connection, table: &str) -> Vec<(String, String, i64)> {
        conn.prepare(&format!("PRAGMA table_info({table})"))
            .unwrap()
            .query_map([], |row| Ok((row.get(1)?, row.get(2)?, row.get(3)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    fn index_list(conn: &Connection) -> Vec<String> {
        let mut names: Vec<String> = conn
            .prepare("PRAGMA index_list(events)")
            .unwrap()
            .query_map([], |row| row.get(1))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        names.sort();
        names
    }

    /// A fresh database and one migrated from the legacy shape land on
    /// an IDENTICAL schema — same columns, same indexes, same `meta`.
    #[test]
    fn test_fresh_and_migrated_schemas_converge() {
        let fresh = EventLog::open_in_memory().unwrap();

        let legacy = Connection::open_in_memory().unwrap();
        legacy.execute_batch(LEGACY_SCHEMA).unwrap();
        let migrated = EventLog::init(legacy).unwrap();

        for table in ["events", "meta"] {
            assert_eq!(
                table_info(&fresh.conn, table),
                table_info(&migrated.conn, table),
                "fresh vs. migrated {table} columns diverged"
            );
        }
        assert_eq!(index_list(&fresh.conn), index_list(&migrated.conn));
        assert_eq!(user_version(&fresh.conn), SCHEMA_VERSION);
    }

    /// A rung that fails partway leaves the database exactly as it was
    /// (rolled back) — never with its first statement applied and the
    /// version unchanged, which would fail every later launch.
    #[test]
    fn test_run_rung_rolls_back_atomically_on_partial_failure() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(LEGACY_SCHEMA).unwrap();

        let result = EventLog::run_rung(
            &mut conn,
            "ALTER TABLE events ADD COLUMN probe_column TEXT;
             THIS IS NOT VALID SQL;",
        );
        assert!(result.is_err(), "a partially-invalid rung must fail");

        let columns = table_info(&conn, "events");
        assert!(
            !columns.iter().any(|(name, ..)| name == "probe_column"),
            "a failed rung must roll back its earlier statements too, got columns: {columns:?}"
        );
    }

    /// Throughput of the engine's real write shape under each
    /// `synchronous` level: one autocommit `INSERT` per persistent event
    /// (`Writer::persist` in `engine.rs`) plus one seq-block reservation
    /// per `SEQ_RESERVATION_BLOCK` seqs. Prints, never asserts.
    /// Set `TMPDIR` to pick the filesystem under test, and see
    /// `docs/performance.md` for the recorded numbers.
    #[test]
    #[ignore = "throughput measurement; run explicitly"]
    fn measure_append_throughput_by_synchronous_level() {
        const APPENDS: u64 = 3000;

        for (level, name) in [("NORMAL", "NORMAL"), ("FULL", "FULL"), ("EXTRA", "EXTRA")] {
            let (path, _cleanup) = temp_db();
            let mut log = EventLog::open(&path).unwrap();
            log.conn.pragma_update(None, "synchronous", level).unwrap();
            let payload = serde_json::json!({
                "workerId": Uuid::new_v4(),
                "toolName": "Bash",
                "input": { "command": "x".repeat(300) },
            })
            .to_string();
            let mut latencies = Vec::with_capacity(usize::try_from(APPENDS).unwrap());
            let mut reserved = 0;
            let started = std::time::Instant::now();
            for seq in 1..=APPENDS {
                let t = std::time::Instant::now();
                if seq > reserved {
                    reserved = seq + SEQ_RESERVATION_BLOCK - 1;
                    log.reserve_seqs(reserved).unwrap();
                }
                log.append(
                    seq,
                    seq.cast_signed(),
                    "agent_tool_call",
                    &payload,
                    &Provenance::default(),
                )
                .unwrap();
                latencies.push(t.elapsed());
            }
            let total = started.elapsed();
            latencies.sort_unstable();
            let pct = |p: usize| latencies[(latencies.len() * p / 100).min(latencies.len() - 1)];
            #[expect(clippy::cast_precision_loss, reason = "a printed rate")]
            let rate = APPENDS as f64 / total.as_secs_f64();
            println!(
                "synchronous={name} dir={} appends={APPENDS} payload_bytes={} \
                 events_per_s={rate:.0} p50={:?} p99={:?} max={:?}",
                path.parent().unwrap().display(),
                payload.len(),
                pct(50),
                pct(99),
                latencies[latencies.len() - 1],
            );
        }
    }

    /// What one page of a thread costs on a long log: the newest page of a
    /// thread that speaks all the time, the way down to one that ended long
    /// ago, and an id that the log does not know. Prints, never asserts.
    #[test]
    #[ignore = "latency measurement; run explicitly"]
    fn measure_worker_events_page_on_a_long_log() {
        const ROWS: u64 = 300_000;
        const OLD: Uuid = Uuid::from_u128(100);
        const BUSY: Uuid = Uuid::from_u128(101);
        const RUNS: usize = 5;

        let (path, _cleanup) = temp_db();
        let log = EventLog::open(&path).unwrap();
        log.conn.execute_batch("BEGIN").unwrap();
        {
            let mut insert = log
                .conn
                .prepare("INSERT INTO events (seq, ts, type, payload) VALUES (?1, ?1, ?2, ?3)")
                .unwrap();
            let (text, output) = ("x".repeat(640), "x".repeat(100 * 1024));
            for seq in 1..=ROWS {
                let worker = match seq {
                    1..=201 => OLD,
                    _ if seq % 3 == 0 => BUSY,
                    // 28 others, so that the log holds 30 workers.
                    _ => Uuid::from_u128(u128::from(seq % 28)),
                };
                let (event_type, payload) = if seq == 1 || seq == 204 {
                    ("worker_spawned", serde_json::json!({ "workerId": worker }))
                } else if seq % 500 == 0 {
                    (
                        "agent_tool_result",
                        serde_json::json!({ "workerId": worker, "content": output }),
                    )
                } else {
                    (
                        "agent_block",
                        serde_json::json!({ "workerId": worker, "text": text }),
                    )
                };
                insert
                    .execute((seq.cast_signed(), event_type, payload.to_string()))
                    .unwrap();
            }
        }
        log.conn.execute_batch("COMMIT").unwrap();
        drop(log);

        let log = EventLog::open_readonly(&path).unwrap();
        let page = |worker, before: Option<u64>| {
            log.worker_events_page(
                worker,
                0..before.unwrap_or(u64::MAX),
                None,
                5000,
                PAGE_BYTES,
            )
            .unwrap()
        };
        let print = |name: &str, run: &dyn Fn() -> String| {
            let mut said = String::new();
            let mut times: Vec<Duration> = (0..RUNS)
                .map(|_| {
                    let started = Instant::now();
                    said = run();
                    started.elapsed()
                })
                .collect();
            times.sort_unstable();
            println!(
                "{name}: {said}, min={:?} max={:?}",
                times[0],
                times[RUNS - 1]
            );
        };
        print("newest page of a busy thread", &|| {
            format!("events={}", page(BUSY, None).events.len())
        });
        print("down to an old thread's first event", &|| {
            let (mut calls, mut before) = (0, None);
            loop {
                calls += 1;
                let page = page(OLD, before);
                before = page.next_before;
                if before.is_none() {
                    let first = page.events.first().map(|e| e.seq);
                    return format!("calls={calls} first={first:?}");
                }
            }
        });
        print("the spawn alone of an old thread", &|| {
            let types = ["worker_spawned".to_owned()];
            let page = log
                .worker_events_page(OLD, 0..ROWS, Some(&types), 5000, PAGE_BYTES)
                .unwrap();
            let first = page.events.first().map(|e| e.seq);
            format!("first={first:?} next_before={:?}", page.next_before)
        });
        print("one call for an unknown id", &|| {
            format!(
                "next_before={:?}",
                page(Uuid::from_u128(9999), None).next_before
            )
        });
    }
}
