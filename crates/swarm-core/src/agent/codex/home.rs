//! Each Codex worker's private `CODEX_HOME`.
//!
//! Codex loads its configuration, MCP servers, plugins and login from
//! `CODEX_HOME` (default `~/.codex`). A worker that inherits the
//! operator's home can call every MCP server that home exposes, including
//! servers that Codex plugins add and that are not keys of `mcp_servers`. A `-c
//! 'mcp_servers={}'` override merges an empty table into the loaded one and
//! removes nothing. So every worker runs with its own home under
//! `<data dir>/codex-home/<worker id>`, holding a Swarm-written
//! `config.toml` (no `[mcp_servers]`, no plugins, and eight of Codex's
//! built-in features turned off: apps, remote plugins, computer use, the
//! four browser features and skill MCP-dependency installs; see
//! [`SWARM_CONFIG`]) and, when the operator is signed in through a file, a
//! copy of the operator's `auth.json`.
//!
//! Two limits were measured on codex-cli 0.168.0-alpha.1 (2026-11-04).
//! User skills under `~/.agents/skills` are outside `CODEX_HOME` and still
//! load: with a fresh home, `skills/list` returned the operator's user
//! skills. And the empty `mcpServerStatus/list` of a private home was
//! measured without an `auth.json` in it (that one again on 0.172.0 and
//! 0.174.0-alpha.15, 2026-12-01).
//!
//! The home outlives the session: Codex keeps the worker's threads there,
//! and `thread/resume` finds them only in the home that started them.
//! [`PrivateHomes::remove`] deletes it, the `auth.json` copy included, once
//! the worker is gone. Every child started in a home holds a [`HomeLease`]
//! until it is reaped, and [`PrivateHomes::wait_released`] waits for them,
//! so a home is not deleted under a child still running in it (a spawn
//! abandoned mid-handshake is reaped in the background).

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use dashmap::DashMap;
use tokio::sync::watch;
use uuid::Uuid;

/// The variable Codex reads its home directory from.
pub(super) const CODEX_HOME_ENV: &str = "CODEX_HOME";

/// The directory under the data directory that holds every worker's home.
pub(crate) const HOMES_DIR: &str = "codex-home";
/// Codex's configuration file in a home.
const CONFIG_FILE: &str = "config.toml";
/// Codex's file-based login in a home.
const AUTH_FILE: &str = "auth.json";
/// Where a fresh `auth.json` copy is written before it replaces the old one.
const AUTH_STAGING_FILE: &str = "auth.json.swarm-staging";

/// The whole `config.toml` of a private home, rewritten at every spawn.
/// It has no `[mcp_servers]` table and no plugins, and its `[features]`
/// table turns off eight features that codex-cli 0.168.0-alpha.1, 0.172.0
/// and 0.174.0-alpha.15 all list as `stable`: `apps` (the built-in
/// `codex_apps` connectors), `remote_plugin`, `computer_use` (`cua_repl`),
/// `browser_use`, `browser_use_external`, `browser_use_full_cdp_access`,
/// `in_app_browser` and `skill_mcp_dependency_install`. With `CODEX_HOME`
/// at an empty directory, `codex features list` reads all eight `true` on
/// all three builds. At a home holding only this file it reads all eight
/// `false` on 0.172.0 and 0.174.0-alpha.15; on 0.168.0-alpha.1 the same
/// reading was taken with only the first five keys, which left the three
/// browser keys `true` (all 2026-12-01). Which tools each of the eight
/// grants a worker is not measured. Every other key keeps Codex's default.
const SWARM_CONFIG: &str = "\
# Written by Swarm Orchestrator at every spawn of this Codex worker; edits are overwritten.
# No MCP server table and no plugins, and the features below off, so this worker gets
# none of the operator's MCP servers and none of Codex's built-in app, remote-plugin,
# computer-use, browser or skill-dependency features (docs/adr/0038-agent-provider-trust-model.md).
[features]
apps = false
remote_plugin = false
computer_use = false
browser_use = false
browser_use_external = false
browser_use_full_cdp_access = false
in_app_browser = false
skill_mcp_dependency_install = false
";

/// Each worker's count of unreaped Codex children; an entry exists only
/// while the count is above zero.
type LiveChildren = Arc<DashMap<Uuid, watch::Sender<usize>>>;

/// One Codex child's claim on its worker's home, from
/// [`PrivateHomes::lease`]: taken before the child is started and dropped
/// once it has been reaped (or was never started).
#[must_use = "a home lease keeps the home from deletion only while it is held"]
pub(super) struct HomeLease {
    children: LiveChildren,
    worker_id: Uuid,
}

impl Drop for HomeLease {
    fn drop(&mut self) {
        if let Some(count) = self.children.get(&self.worker_id) {
            count.send_modify(|live| *live -= 1);
        }
        self.children
            .remove_if(&self.worker_id, |_, count| *count.borrow() == 0);
    }
}

/// Where the private homes live and where their `auth.json` comes from.
#[derive(Debug, Clone)]
pub(super) struct PrivateHomes {
    /// `<data dir>/codex-home`.
    root: PathBuf,
    /// The operator's Codex home, the source of `auth.json`; `None` copies
    /// no login.
    operator: Option<PathBuf>,
    /// The children each worker's home has running, shared by every clone.
    children: LiveChildren,
}

impl PrivateHomes {
    pub(super) fn new(data_dir: &Path, operator: Option<PathBuf>) -> Self {
        Self {
            root: data_dir.join(HOMES_DIR),
            operator,
            children: LiveChildren::default(),
        }
    }

    /// Counts one more child in `worker_id`'s home until the lease drops.
    pub(super) fn lease(&self, worker_id: Uuid) -> HomeLease {
        self.children
            .entry(worker_id)
            .or_default()
            .send_modify(|live| *live += 1);
        HomeLease {
            children: Arc::clone(&self.children),
            worker_id,
        }
    }

    /// How many leases `worker_id`'s home has out.
    #[cfg(test)]
    pub(super) fn leases(&self, worker_id: Uuid) -> usize {
        self.children
            .get(&worker_id)
            .map_or(0, |count| *count.borrow())
    }

    /// Waits until every [`HomeLease`] on `worker_id`'s home has dropped,
    /// that is until every Codex child started in it has been reaped.
    pub(super) async fn wait_released(&self, worker_id: Uuid) {
        let Some(mut live) = self.children.get(&worker_id).map(|count| count.subscribe()) else {
            return;
        };
        // A closed channel means the last lease removed the entry.
        let _released = live.wait_for(|live| *live == 0).await.is_ok();
    }

    /// The same homes with no operator login to copy.
    #[cfg(test)]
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

    /// Creates (or reuses) `worker_id`'s home, rewrites its `config.toml`
    /// and brings its `auth.json` in line with the operator's: copied when
    /// missing or older than the source, kept when newer (Codex refreshed
    /// the token inside the private home), removed when the operator has
    /// none. Everything Codex wrote there itself is left alone. Blocking
    /// file I/O: call it off the async worker threads.
    pub(super) fn prepare(&self, worker_id: Uuid) -> io::Result<PathBuf> {
        let home = self.home(worker_id);
        let mut dir = fs::DirBuilder::new();
        dir.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut dir, 0o700);
        dir.create(&home)?;
        fs::write(home.join(CONFIG_FILE), SWARM_CONFIG)?;
        self.sync_auth(&home)?;
        Ok(home)
    }

    /// Deletes `worker_id`'s home with everything in it, the `auth.json`
    /// copy and Codex's threads included; a home that does not exist counts
    /// as removed. Call it once the worker's session has ended (a running
    /// child holds files there) and off the async worker threads: it is
    /// blocking file I/O.
    pub(crate) fn remove(&self, worker_id: Uuid) -> io::Result<()> {
        match fs::remove_dir_all(self.home(worker_id)) {
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }

    fn home(&self, worker_id: Uuid) -> PathBuf {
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
