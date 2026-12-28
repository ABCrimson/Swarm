//! Each Codex worker's private `CODEX_HOME`.
//!
//! Codex loads its configuration, MCP servers, plugins and login from
//! `CODEX_HOME` (default `~/.codex`). A worker that inherits the
//! operator's home can call every MCP server that home exposes, including
//! servers that Codex plugins add and that are not keys of `mcp_servers`. A `-c
//! 'mcp_servers={}'` override merges an empty table into the loaded one and
//! removes nothing. So every worker runs with its own home under
//! `<data dir>/codex-home/<worker id>`, holding a Swarm-written
//! `config.toml` (no `[mcp_servers]`, no plugins, eight of Codex's
//! built-in features turned off: apps, remote plugins, computer use, the
//! four browser features and skill MCP-dependency installs, and the question
//! about text for a command outside the sandbox turned on, see
//! [`SWARM_CONFIG`]; where Codex asks about every command also the terminals of
//! commands off, see [`NO_TERMINAL`]) and, when the operator is signed in through a
//! file, a copy of the operator's `auth.json`.
//!
//! Two limits were measured on codex-cli 0.168.0-alpha.1 (2026-11-04).
//! User skills under `~/.agents/skills` are outside `CODEX_HOME` and still
//! load: with a fresh home, `skills/list` returned the operator's user
//! skills. And the empty `mcpServerStatus/list` of a private home was
//! measured without an `auth.json` in it (that one again on 0.172.0 and
//! 0.174.0-alpha.15, 2026-12-01, and on 0.180.0 and 0.181.0-alpha.18,
//! 2026-12-25).
//!
//! The home outlives the session: Codex keeps the worker's threads there,
//! and `thread/resume` finds them only in the home that started them.
//! [`PrivateHomes::remove`] deletes it, the `auth.json` copy included, once
//! the worker is gone. Every child started in a home holds a lease on
//! [`PrivateHomes::children`] until it is reaped, and the removal waits for
//! them, so a home is not deleted under a child still running in it (a
//! spawn abandoned mid-handshake is reaped in the background). Codex exits at
//! stdin EOF without ending the `git clone` of its plugin catalog, which
//! writes into the home for its first ten seconds or so (0.181.0-alpha.18,
//! 2026-12-26); a kill ends that too
//! ([`crate::worker::proc::stop_tree_and_leftovers`]). A home that could not be
//! deleted, or whose worker ended with Swarm itself, goes at the next start
//! ([`super::CodexAdapter::sweep_homes`]). A removal takes what Swarm wrote, the
//! login among it, before the rest, so a home that is still held keeps no login.

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use uuid::Uuid;

use super::protocol::AskForApproval;
use crate::agent::child_leases::ChildLeases;

/// The variable Codex reads its home directory from.
pub(super) const CODEX_HOME_ENV: &str = "CODEX_HOME";

/// How long the removal of a home keeps trying after a person's kill, which
/// answers only after it, after a question for the version, and in the sweep at a
/// start.
pub(crate) const REMOVE_LIMIT: Duration = Duration::from_secs(5);
/// The same when the daemon stops: long enough for a virus scanner to let go of
/// a file, and little of the 5 s or so that Windows gives a process whose
/// console closes. What still holds the home then, as the clone of Codex's
/// plugin catalog on Windows does, holds it for longer than a stop may wait, and
/// the next start deletes it.
pub(crate) const STOP_REMOVE_LIMIT: Duration = Duration::from_millis(200);
/// The pause between two tries of a removal.
const REMOVE_PAUSE: Duration = Duration::from_millis(100);

/// The directory under the data directory that holds every worker's home.
pub(crate) const HOMES_DIR: &str = "codex-home";
/// Codex's configuration file in a home.
const CONFIG_FILE: &str = "config.toml";
/// Codex's file-based login in a home.
const AUTH_FILE: &str = "auth.json";
/// Where a fresh `auth.json` copy is written before it replaces the old one.
const AUTH_STAGING_FILE: &str = "auth.json.swarm-staging";

/// The `config.toml` of a private home, rewritten at every spawn; [`NO_TERMINAL`]
/// follows where the approval policy of the session gives no terminals.
/// It has no `[mcp_servers]` table and no plugins, and its `[features]`
/// table turns off eight features that codex-cli 0.168.0-alpha.1, 0.172.0,
/// 0.174.0-alpha.15, 0.180.0 and 0.181.0-alpha.18 all list as `stable`:
/// `apps` (the built-in `codex_apps` connectors), `remote_plugin`,
/// `computer_use` (`cua_repl`),
/// `browser_use`, `browser_use_external`, `browser_use_full_cdp_access`,
/// `in_app_browser` and `skill_mcp_dependency_install`. With `CODEX_HOME`
/// at an empty directory, `codex features list` reads all eight `true` on
/// all five builds. At a home holding only this file it reads all eight
/// `false` on 0.172.0, 0.174.0-alpha.15, 0.180.0 and 0.181.0-alpha.18; on
/// 0.168.0-alpha.1 the same reading was taken with only the first five keys,
/// which left the three browser keys `true` (0.180.0 and 0.181.0-alpha.18 on
/// 2026-12-25, the others on 2026-12-01). Which tools each of the eight
/// grants a worker is not measured.
///
/// `write_stdin_approval` is turned on. With it Codex asks about text for a command
/// that runs with more than the session's permissions. Codex reads the key in every
/// version that `super::floor` lets in, and has it on by itself only from 0.158.0
/// (`features/src/lib.rs` of every stable release from 0.154.0 to 0.180.0 and of
/// 0.181.0-alpha.32, read 2026-12-27). Every other key keeps Codex's default.
const SWARM_CONFIG: &str = "\
# Written by Swarm at every spawn of this Codex worker; edits are overwritten.
# No MCP server table and no plugins, and the features below off, so this worker gets
# none of the operator's MCP servers and none of Codex's built-in app, remote-plugin,
# computer-use, browser or skill-dependency features (docs/adr/0038-agent-provider-trust-model.md).
# write_stdin_approval is on, so you are asked about what is typed into a command that was let out
# of the sandbox: Codex before 0.158.0 does not ask by itself.
[features]
apps = false
remote_plugin = false
computer_use = false
browser_use = false
browser_use_external = false
browser_use_full_cdp_access = false
in_app_browser = false
skill_mcp_dependency_install = false
write_stdin_approval = true
";

/// What follows [`SWARM_CONFIG`], in its `[features]` table, for a session in which
/// Codex asks about every command ([`AskForApproval::gives_terminals`]).
/// `super::tier::policy` says what Codex does with it.
const NO_TERMINAL: &str = "\
# You are asked about every command of this worker. None of them gets a terminal, so nothing can be
# typed into one that you allowed before.
unified_exec_tty = false
";

/// Where the private homes live and where their `auth.json` comes from.
#[derive(Debug, Clone)]
pub(super) struct PrivateHomes {
    /// `<data dir>/codex-home`.
    root: PathBuf,
    /// The operator's Codex home, the source of `auth.json`; `None` copies
    /// no login.
    operator: Option<PathBuf>,
    /// The children each worker's home has running, shared by every clone:
    /// a child holds its lease until it has been reaped.
    pub(super) children: ChildLeases,
}

impl PrivateHomes {
    pub(super) fn new(data_dir: &Path, operator: Option<PathBuf>) -> Self {
        Self {
            root: data_dir.join(HOMES_DIR),
            operator,
            children: ChildLeases::default(),
        }
    }

    /// The same homes with no operator login to copy.
    pub(super) fn without_login(self) -> Self {
        Self {
            operator: None,
            ..self
        }
    }

    /// The operator's Codex home as Codex itself resolves it: a non-empty
    /// `CODEX_HOME`, else `~/.codex`.
    pub(super) fn operator_home() -> Option<PathBuf> {
        std::env::var_os(CODEX_HOME_ENV)
            .filter(|home| !home.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                crate::paths::home_dir()
                    .ok()
                    .map(|home| home.join(".codex"))
            })
    }

    /// Creates (or reuses) `worker_id`'s home, rewrites its `config.toml` for
    /// a session under `approval` and brings its `auth.json` in line with the
    /// operator's: copied when missing or older than the source, kept when
    /// newer (Codex refreshed the token inside the private home), removed when
    /// the operator has none. Everything Codex wrote there itself is left
    /// alone. Blocking file I/O: call it off the async worker threads.
    pub(super) fn prepare(&self, worker_id: Uuid, approval: AskForApproval) -> io::Result<PathBuf> {
        let home = self.home(worker_id);
        let mut dir = fs::DirBuilder::new();
        dir.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut dir, 0o700);
        dir.create(&home)?;
        let terminals = if approval.gives_terminals() {
            ""
        } else {
            NO_TERMINAL
        };
        fs::write(home.join(CONFIG_FILE), [SWARM_CONFIG, terminals].concat())?;
        self.sync_auth(&home)?;
        Ok(home)
    }

    /// Deletes `worker_id`'s home with everything in it, the `auth.json`
    /// copy and Codex's threads included; a home that does not exist counts
    /// as removed. Call it once the worker's session has ended (a running
    /// child holds files there) and off the async worker threads: it is
    /// blocking file I/O.
    ///
    /// Whatever still holds or writes a file there (a process Codex started
    /// that got away, a virus scanner) usually ends within moments, so a
    /// removal that fails is tried again for up to [`REMOVE_LIMIT`].
    pub(super) fn remove(&self, worker_id: Uuid) -> io::Result<()> {
        self.remove_within(worker_id, REMOVE_LIMIT)
    }

    /// [`Self::remove`], which gives up after `limit` with the last error. The
    /// first try comes whatever the limit. What is left then has no login in it
    /// ([`Self::remove_login`]), unless that very file is held.
    pub(super) fn remove_within(&self, worker_id: Uuid, limit: Duration) -> io::Result<()> {
        let home = self.home(worker_id);
        let deadline = Instant::now() + limit;
        loop {
            // The removal of the whole stops at the first thing that is held,
            // and reports a file that this could not delete.
            let _ = self.remove_login(worker_id);
            match fs::remove_dir_all(&home) {
                Ok(()) => return Ok(()),
                // Something else may have deleted a file inside just before.
                Err(error) if error.kind() == ErrorKind::NotFound && !home.exists() => {
                    return Ok(());
                }
                Err(error) if Instant::now() >= deadline => return Err(error),
                Err(_) => std::thread::sleep(REMOVE_PAUSE),
            }
        }
    }

    /// Deletes what [`Self::prepare`] wrote into `worker_id`'s home, the copies
    /// of the operator's login and the configuration, and leaves the rest. Tries
    /// every file, and fails with the last error. Blocking file I/O.
    pub(super) fn remove_login(&self, worker_id: Uuid) -> io::Result<()> {
        let home = self.home(worker_id);
        let mut removed = Ok(());
        for file in [AUTH_FILE, AUTH_STAGING_FILE, CONFIG_FILE] {
            match fs::remove_file(home.join(file)) {
                Err(error) if error.kind() != ErrorKind::NotFound => removed = Err(error),
                _ => {}
            }
        }
        removed
    }

    /// The workers that have a home here. An entry that is not named like a
    /// home is not one.
    pub(super) fn owners(&self) -> Vec<Uuid> {
        fs::read_dir(&self.root)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let owner = Uuid::parse_str(&name).ok()?;
                (owner.to_string() == name).then_some(owner)
            })
            .collect()
    }

    pub(super) fn home(&self, worker_id: Uuid) -> PathBuf {
        self.root.join(worker_id.to_string())
    }

    fn sync_auth(&self, home: &Path) -> io::Result<()> {
        let copy = home.join(AUTH_FILE);
        let source = self.operator.as_deref().map(|dir| dir.join(AUTH_FILE));
        let source_modified = match &source {
            Some(source) => modified(source)?,
            None => None,
        };
        let (Some(source), Some(source_modified)) = (source, source_modified) else {
            return match fs::remove_file(&copy) {
                Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
                _ => Ok(()),
            };
        };
        if modified(&copy)?.is_some_and(|at| at >= source_modified) {
            return Ok(());
        }
        // Copy beside the target, then rename over it, so Codex never
        // reads a half-written login. The copy keeps the source's
        // permission bits.
        let staging = home.join(AUTH_STAGING_FILE);
        fs::copy(&source, &staging)?;
        fs::rename(&staging, &copy)
    }
}

/// `path`'s modification time, or `None` when it does not exist.
fn modified(path: &Path) -> io::Result<Option<SystemTime>> {
    match fs::metadata(path) {
        Ok(meta) => meta.modified().map(Some),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}
