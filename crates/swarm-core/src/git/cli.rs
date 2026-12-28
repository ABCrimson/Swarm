//! The `git` runner every git invocation in SWARM goes through, the shared
//! `-C`-scoped argv prefix (`args_in`), and the startup capability probe.
//!
//! [`run`], [`run_with_stdin`] and `run_bounded` are the single choke point
//! that:
//!
//! - Spawns `git` with an argument **vector**, never a shell string, so
//!   no argument can be reinterpreted as shell syntax (the argv
//!   builders in [`super::worktree`] and [`super::ship`] are
//!   unit-tested directly).
//! - Applies an environment-hygiene block: `GIT_TERMINAL_PROMPT=0` (no
//!   terminal credential prompt), `GCM_INTERACTIVE=never` (Git
//!   Credential Manager's own prompt, a second path on Windows that
//!   `GIT_TERMINAL_PROMPT` alone does not cover), `GIT_OPTIONAL_LOCKS=0`
//!   (read-side commands such as `status` skip the optional index
//!   refresh lock, so they cannot contend with a concurrent mutation),
//!   and `LC_ALL=C` (unlocalized stderr: [`super::ship`]'s error
//!   classification matches English phrases such as `non-fast-forward`).
//!   It also **removes** every inherited repository-location variable
//!   (`REPO_LOCAL_ENV_VARS`, the list `git rev-parse --local-env-vars`
//!   prints): when SWARM itself runs inside a git hook, `GIT_DIR`,
//!   `GIT_INDEX_FILE` and friends would otherwise silently redirect every
//!   `git -C <dir> …` call to the hook's repository. Honest scope: an
//!   `ssh` passphrase or host-key prompt is not suppressed — `ssh` reads
//!   those from the controlling terminal, so on Unix, under a SWARM
//!   launched from a terminal, such a prompt stops `git` (its process
//!   group is not the terminal's foreground group) until the call's
//!   budget expires.
//! - Feeds stdin from the null device, or — for `--pathspec-from-file=-`
//!   and `commit --file=-` — from a caller-supplied payload written on
//!   its own thread, so a large payload can never deadlock against a
//!   full stdout pipe.
//! - On Windows, sets `CREATE_NO_WINDOW` so the GUI never flashes a
//!   console window. On Unix, starts `git` in its own process group
//!   (`tree_kill::lead_own_group`) so a timeout can signal `git` *and*
//!   every hook or helper it started.
//! - Enforces a wall-clock budget. On expiry it terminates the whole
//!   process tree through `crate::worker::tree_kill`: on Unix a
//!   `SIGTERM` to the group first — `git`'s signal handlers delete the
//!   `index.lock`/ref locks it holds — then `SIGKILL` after
//!   `TERM_GRACE`; on Windows `taskkill /T /F`, which cannot let `git`
//!   clean up, so a killed mutation there can leave a stale `index.lock`
//!   behind. The budgets below are sized so that only a genuinely hung
//!   call ever reaches that path.
//! - Returns stdout **raw** — porcelain records, NUL-separated paths,
//!   numstat rows and shas are data, and redacting or truncating them
//!   corrupts what callers parse. stderr is only ever used for messages
//!   and classification, so [`GitOutput::stderr`] is the redacted and
//!   size-capped copy (see [`crate::redact`]) every error message, log
//!   line and event payload is built from; [`GitOutput::raw_stderr`]
//!   keeps the full text for pattern classification only.
//! - Bounds the post-exit pipe drain to `DRAIN_GRACE`: a grandchild
//!   that inherited the pipes (an `ssh` `ControlPersist` master, a
//!   daemon a hook forked) keeps them open after `git` exits, and must
//!   not hang the caller.
//! - Reads what git writes as it comes: at most `WAITING_CHUNKS` pieces wait
//!   between a fast git and the reader. A bounded run (`run_bounded`, for
//!   output nobody trusts to end) stops git once it wrote more than its cap,
//!   and says so. A streamed one (`run_streamed`) keeps nothing of the output
//!   and gives each piece to its caller, who can stop git too.
//! - Bounds the memory of a bounded or streamed run (`MAX_GIT_MEMORY`): on
//!   Linux by the system (`limit_memory`), elsewhere by a look at what git has
//!   while it runs (`Watch`), which stops a git that has more.
//!
//! Every function here blocks the calling thread; async callers run
//! them inside `tokio::task::spawn_blocking`.

#[cfg(not(target_os = "linux"))]
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::time::{Duration, Instant};

#[cfg(not(target_os = "linux"))]
use sysinfo::{Pid, Process, ProcessRefreshKind, ProcessesToUpdate, System};

use crate::error::AppError;
use crate::redact;
use crate::worker::tree_kill;

/// Minimum supported `git` version. Each floor below is a feature SWARM
/// actually uses:
///
/// | Version | Feature                                                  |
/// |---------|----------------------------------------------------------|
/// | 2.17    | `git worktree remove`                                    |
/// | 2.23    | `git restore --staged`                                   |
/// | 2.25    | `git add --pathspec-from-file`                           |
/// | 2.26    | `git restore --pathspec-from-file`                       |
/// | 2.30    | `git rev-parse --end-of-options`                         |
/// | 2.31    | `git rev-parse --path-format=absolute`                   |
/// | 2.32    | `git commit --trailer`                                   |
pub const MIN_GIT_VERSION: (u32, u32, u32) = (2, 32, 0);

/// Budget for cheap metadata queries: `rev-parse`, `symbolic-ref`,
/// `config`, `remote get-url`, `worktree lock`/`unlock`/`prune`,
/// `branch -d`, `--version`.
pub const READ_TIMEOUT: Duration = Duration::from_secs(15);

/// Budget for queries that walk the whole working tree or history:
/// `status --untracked-files=all`, `diff --numstat`, `show --numstat`,
/// `rev-list --count`. A cold file cache on a large checkout makes
/// these legitimately slow.
pub const SCAN_TIMEOUT: Duration = Duration::from_mins(1);

/// Budget for `git worktree add`, which performs a full checkout
/// (including any smudge filters such as Git LFS).
pub const CREATE_TIMEOUT: Duration = Duration::from_mins(2);

/// Budget for the ship chain's index mutations — `add`, `restore
/// --staged`, `commit`. `commit` runs the user's `pre-commit` and
/// `commit-msg` hooks (lint-staged, `tsc`, `cargo clippy` …), which
/// routinely take minutes; `add` runs clean filters.
pub const MUTATE_TIMEOUT: Duration = Duration::from_mins(10);

/// Budget for `git push`: network transfer plus the `pre-push` hook.
pub const PUSH_TIMEOUT: Duration = Duration::from_mins(10);

/// Budget for `git worktree remove`, which recursively deletes the
/// worktree — including ignored build output (`node_modules`,
/// `target`) an agent produced inside it.
pub const REMOVE_TIMEOUT: Duration = Duration::from_mins(10);

/// Upper bound between exit checks while waiting on a child. The wait
/// loop wakes as soon as output arrives, so a fast command returns
/// without paying this interval.
const POLL_INTERVAL: Duration = Duration::from_millis(20);

/// How long the output drain may keep reading after `git` has exited.
/// Pipes still open at that point belong to a grandchild that inherited
/// them; its output is abandoned rather than waited for.
const DRAIN_GRACE: Duration = Duration::from_millis(500);

/// How long a timed-out process group gets to exit on `SIGTERM` before
/// it is `SIGKILL`ed (Unix only).
#[cfg(unix)]
const TERM_GRACE: Duration = Duration::from_secs(3);

/// Read size for the stdout/stderr reader threads.
const READ_CHUNK: usize = 64 * 1024;

/// How many chunks of at most [`READ_CHUNK`] wait for the reader before
/// git has to.
const WAITING_CHUNKS: usize = 64;

/// How much of its standard error a bounded run keeps: the end of it.
const MAX_STDERR: usize = 1024 * 1024;

/// The most memory that git gets in a bounded run, and each program that it
/// starts by itself. Git 2.55 takes 0.8 GB at most to find a million
/// files gone, and 2.4 GB for four million, which make the largest index that is
/// compared.
const MAX_GIT_MEMORY: u64 = 4 * 1024 * 1024 * 1024;

/// How often a [`Watch`] looks. Most runs end before the first time, and git
/// takes some 300 MB in this time when it takes all that it can get.
#[cfg(not(target_os = "linux"))]
const WATCH_INTERVAL: Duration = Duration::from_millis(250);

/// Windows `CREATE_NO_WINDOW` process-creation flag: a console
/// subprocess spawned by the GUI must not flash a console window.
/// (`CommandExt::show_window` only sets `wShowWindow`, which does not
/// stop a console being allocated, so it is not a substitute.)
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Repository-location variables `git rev-parse --local-env-vars`
/// lists. Each one would override the `-C <dir>` scoping of every call
/// if SWARM inherited it (it does whenever it is started from a git
/// hook), so [`run`] removes them all from the child environment.
const REPO_LOCAL_ENV_VARS: &[&str] = &[
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_OBJECT_DIRECTORY",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_GRAFT_FILE",
    "GIT_INDEX_FILE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_REPLACE_REF_BASE",
    "GIT_PREFIX",
    "GIT_SHALLOW_FILE",
    "GIT_COMMON_DIR",
];

/// Shared argv prefix for every `-C`-scoped invocation: `-C <dir> -c
/// core.longpaths=true`. `-C` scopes the invocation to the target
/// directory without ever touching the calling process's working
/// directory, and `core.longpaths=true` is set per invocation (never
/// written to the user's global or repo config) so long checkout paths
/// under `~/.swarm/worktrees/**` survive Windows' legacy `MAX_PATH`
/// limit. Kept as its own function so tests can assert every builder's
/// output starts with it.
pub(crate) fn base_args(dir: &Path) -> Vec<String> {
    vec![
        "-C".to_owned(),
        dir.display().to_string(),
        "-c".to_owned(),
        "core.longpaths=true".to_owned(),
    ]
}

/// User git configuration that changes what a read-only subcommand
/// prints, each pinned to git's documented default (`git help config`)
/// for the reads in [`READ_SUBCOMMANDS`] only.
///
/// * `log.showSignature` — `true` makes `git show` print the signature
///   check ahead of the `--numstat -z` records `ship::status::numstat`
///   parses, so a signed commit's diff stat would not parse.
///
/// Other knobs that look relevant were checked against the installed git
/// and change nothing these reads parse: every read that prints paths
/// uses `-z` (`core.quotepath`), runs from a worktree root
/// (`diff.relative`), and prints counts or records rather than patches
/// (`diff.suppressBlankEmpty`, `diff.submodule`, `color.ui`);
/// `core.safecrlf` only acts on writes.
const READ_PINS: [(&str, &str); 1] = [("log.showSignature", "false")];

/// The subcommands that receive [`READ_PINS`]: the purely read-only
/// ones whose output the git layer parses and a pinned knob can reach.
/// (`rev-parse` prints object names and paths no knob touches, and its
/// builders' argv is asserted in full.) Subcommands that can also write (`config`,
/// `remote`, `symbolic-ref`, `branch`, `worktree`, and every index or
/// history mutation) are deliberately absent, so a write's argv is the
/// caller's own.
const READ_SUBCOMMANDS: [&str; 6] = ["cat-file", "diff", "ls-files", "rev-list", "show", "status"];

/// `base_args(dir)`, then [`READ_PINS`] when `args` names a read-only
/// subcommand, then `args`.
pub(crate) fn args_in(dir: &Path, args: &[&str]) -> Vec<String> {
    let mut full = base_args(dir);
    if READ_SUBCOMMANDS.contains(&subcommand(args).as_str()) {
        for (key, value) in READ_PINS {
            full.extend(["-c".to_owned(), format!("{key}={value}")]);
        }
    }
    full.extend(args.iter().map(|&arg| arg.to_owned()));
    full
}

/// The result of a `git` invocation that ran to completion (any exit
/// code; a timeout is an [`AppError::GitTimeout`] instead).
#[derive(Debug, Clone)]
pub struct GitOutput {
    /// The child's exit status.
    pub status: ExitStatus,
    /// Raw stdout, byte for byte. This is **data** (porcelain records,
    /// NUL-separated paths, shas): never truncated or redacted, and
    /// never to be placed in a message without [`redact::sanitize`].
    pub stdout: Vec<u8>,
    /// stderr redacted and size-capped by [`redact::sanitize`] — the
    /// only form of stderr that may reach an error message, a log line
    /// or an event payload.
    pub stderr: String,
    /// The full, unredacted stderr, kept for pattern classification
    /// (a truncated copy could lose the one line that names the
    /// failure). Never surfaced.
    ///
    /// [`run`] and [`run_with_stdin`] keep all of it, because ship finds
    /// the reason of a failed push or commit behind whatever a hook wrote.
    /// A [`run_bounded`] keeps the whole lines of its last [`MAX_STDERR`]
    /// bytes, because git's `fatal:` line comes after its warnings.
    raw_stderr: String,
}

impl GitOutput {
    fn new(status: ExitStatus, stdout: Vec<u8>, stderr: Vec<u8>) -> Self {
        let raw_stderr = String::from_utf8_lossy_owned(stderr);
        Self {
            status,
            stdout,
            stderr: redact::sanitize(&raw_stderr),
            raw_stderr,
        }
    }

    /// Whether `git` exited with status 0.
    #[must_use = "the exit status is the only signal that git succeeded"]
    pub fn success(&self) -> bool {
        self.status.success()
    }

    /// stdout decoded as UTF-8 (lossily) and trimmed — for commands
    /// whose whole output is one value that cannot end in whitespace: a
    /// sha, a branch name, a URL, a count. Never a path, whose name may
    /// end in a space.
    #[must_use = "the decoded output is the only result of this call"]
    pub fn stdout_trimmed(&self) -> String {
        String::from_utf8_lossy(&self.stdout).trim().to_owned()
    }

    /// The full, unredacted stderr. For matching failure phrases only —
    /// build every surfaced string from [`Self::stderr`] instead.
    #[must_use = "the raw stderr exists only to be matched against failure phrases"]
    pub fn raw_stderr(&self) -> &str {
        &self.raw_stderr
    }
}

/// Runs `git args…` with stdin connected to the null device.
///
/// # Errors
///
/// * [`AppError::Git`] — `git` could not be spawned or waited on, or a
///   thread to feed or drain its pipes could not start (the started
///   `git` tree is then killed and reaped).
/// * [`AppError::GitTimeout`] — `timeout` elapsed; the process tree was
///   terminated (see the module doc).
pub fn run(args: &[impl AsRef<OsStr>], timeout: Duration) -> Result<GitOutput, AppError> {
    execute(args, None, timeout, Env::Also(&[]), Collected::default()).map(|ran| ran.output)
}

/// Runs `git args…`, writing `stdin` to the child's standard input and
/// then closing it — the transport for `--pathspec-from-file=-` and
/// `commit --file=-`, which keep arbitrarily long path lists and commit
/// messages off the command line.
///
/// # Errors
///
/// Same as [`run`].
pub fn run_with_stdin(
    args: &[impl AsRef<OsStr>],
    stdin: &[u8],
    timeout: Duration,
) -> Result<GitOutput, AppError> {
    execute(
        args,
        Some(stdin.to_vec()),
        timeout,
        Env::Also(&[]),
        Collected::default(),
    )
    .map(|ran| ran.output)
}

/// [`run`], or with a `stdin` [`run_with_stdin`], where git sees these
/// variables too.
///
/// # Errors
///
/// Same as [`run`].
pub(super) fn run_with_env(
    args: &[impl AsRef<OsStr>],
    env: &[(&'static str, OsString)],
    stdin: Option<&[u8]>,
    timeout: Duration,
) -> Result<GitOutput, AppError> {
    let stdin = stdin.map(<[u8]>::to_vec);
    execute(args, stdin, timeout, Env::Also(env), Collected::default()).map(|ran| ran.output)
}

/// What a run sees of the environment.
#[derive(Clone, Copy)]
pub(super) enum Env<'a> {
    /// What [`run`] sees, and these variables.
    Also(&'a [(&'static str, OsString)]),
    /// These variables, set after every inherited `GIT_*` one was taken away.
    Own(&'a [(&'static str, OsString)]),
}

/// Takes a piece of git's output, and says whether to go on.
pub(super) type Each<'a> = &'a mut dyn FnMut(&[u8]) -> bool;

/// Limits of a run whose output nobody trusts to end.
pub(super) struct Bounds<'a> {
    pub(super) env: Env<'a>,
    /// What git reads from its standard input, if anything.
    pub(super) stdin: Option<&'a [u8]>,
    /// Git is stopped once it wrote more than this.
    pub(super) max_stdout: usize,
    /// The wall-clock budget, as in [`run`].
    pub(super) timeout: Duration,
}

/// What a [`run_bounded`] gave. `cut`: git was stopped at `max_stdout`, and
/// its exit status says nothing. Of standard error the whole lines of the last
/// [`MAX_STDERR`] bytes are kept.
#[derive(Debug)]
pub(super) struct Bounded {
    pub(super) output: GitOutput,
    pub(super) cut: bool,
}

/// Runs `git args…` within `bounds`.
///
/// # Errors
///
/// Same as [`run`]. Too much output is no error: it is [`Bounded::cut`].
pub(super) fn run_bounded(
    args: &[impl AsRef<OsStr>],
    bounds: &Bounds<'_>,
) -> Result<Bounded, AppError> {
    execute_bounded(args, bounds, None)
}

/// [`run_bounded`], with every piece of standard output given to `each` as it
/// comes, and none of it kept. Git is stopped when `each` answers `false`, which
/// is [`Bounded::cut`] too, and so is an output whose end did not come.
///
/// # Errors
///
/// Same as [`run_bounded`].
pub(super) fn run_streamed(
    args: &[impl AsRef<OsStr>],
    bounds: &Bounds<'_>,
    each: Each<'_>,
) -> Result<Bounded, AppError> {
    execute_bounded(args, bounds, Some(each))
}

fn execute_bounded(
    args: &[impl AsRef<OsStr>],
    bounds: &Bounds<'_>,
    each: Option<Each<'_>>,
) -> Result<Bounded, AppError> {
    let collected = Collected {
        max_stdout: Some(bounds.max_stdout),
        max_stderr: Some(MAX_STDERR),
        max_memory: Some(MAX_GIT_MEMORY),
        each,
        ..Collected::default()
    };
    let stdin = bounds.stdin.map(<[u8]>::to_vec);
    execute(args, stdin, bounds.timeout, bounds.env, collected)
}

/// Whether `name` is one of git's own variables, which a run with an
/// environment of its own must not inherit. `GIT_EXEC_PATH` says where git's
/// programs are, so it stays.
fn is_foreign_git_var(name: &OsStr) -> bool {
    let mut name = name.to_string_lossy().into_owned();
    if cfg!(windows) {
        name.make_ascii_uppercase();
    }
    name.starts_with("GIT_") && name != "GIT_EXEC_PATH"
}

/// Gives `command` an environment of its own: of the names in `inherited`
/// every [`is_foreign_git_var`] goes, unless [`command`] has set it, and then
/// `env` is set.
fn set_own_env(
    command: &mut Command,
    env: &[(&'static str, OsString)],
    inherited: impl IntoIterator<Item = OsString>,
) {
    let set: Vec<OsString> = command
        .get_envs()
        .filter(|(_, value)| value.is_some())
        .map(|(name, _)| name.to_owned())
        .collect();
    for name in inherited {
        if is_foreign_git_var(&name) && !set.iter().any(|set| set.eq_ignore_ascii_case(&name)) {
            command.env_remove(&name);
        }
    }
    command.envs(env.iter().map(|(name, value)| (name, value)));
}

/// Builds the hygienic `git` command (see the module doc) without
/// spawning it. Split out so the environment block is unit-testable
/// through [`Command::get_envs`].
fn command(args: &[impl AsRef<OsStr>]) -> Command {
    let mut command = Command::new("git");
    command
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for var in REPO_LOCAL_ENV_VARS {
        command.env_remove(var);
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    tree_kill::lead_own_group(&mut command);
    command
}

/// The git subcommand in `args` (the first argument after the global
/// `-C <dir>`/`-c <key=value>` pairs), for error messages that must
/// never echo the full argv — a commit's argv carries its message.
pub(super) fn subcommand(args: &[impl AsRef<OsStr>]) -> String {
    let mut iter = args.iter().map(AsRef::as_ref);
    while let Some(arg) = iter.next() {
        if arg == "-C" || arg == "-c" {
            iter.next();
            continue;
        }
        return arg.to_string_lossy().into_owned();
    }
    String::new()
}

/// Which pipe a [`Chunk`] came from.
#[derive(Clone, Copy)]
enum Stream {
    Stdout,
    Stderr,
}

/// One message from a pipe-reader thread.
enum Chunk {
    Data(Stream, Vec<u8>),
    Eof,
}

/// Output collected so far from both pipes.
#[derive(Default)]
struct Collected<'each> {
    stdout: Vec<u8>,
    /// Takes standard output instead of `stdout`, and says whether to go on.
    each: Option<Each<'each>>,
    /// How much of standard output was kept or given on.
    taken: usize,
    stderr: Vec<u8>,
    open_pipes: u8,
    /// The most of standard output that is kept; `None` keeps all of it.
    max_stdout: Option<usize>,
    /// The most of standard error that is kept, its end; `None` keeps all of it.
    max_stderr: Option<usize>,
    /// The most memory that git gets, and each program that it starts.
    max_memory: Option<u64>,
    /// Git wrote more than `max_stdout`, or `each` wants no more.
    cut: bool,
    /// The start of standard error went.
    stderr_cut: bool,
}

impl Collected<'_> {
    fn accept(&mut self, chunk: Chunk) {
        match chunk {
            Chunk::Data(Stream::Stdout, bytes) => {
                let room = self
                    .max_stdout
                    .map_or(bytes.len(), |max| max.saturating_sub(self.taken));
                self.cut |= bytes.len() > room;
                let bytes = &bytes[..bytes.len().min(room)];
                self.taken += bytes.len();
                match &mut self.each {
                    Some(each) => self.cut |= !each(bytes),
                    None => self.stdout.extend_from_slice(bytes),
                }
            }
            Chunk::Data(Stream::Stderr, bytes) => {
                self.stderr.extend_from_slice(&bytes);
                let over = self
                    .max_stderr
                    .map_or(0, |max| self.stderr.len().saturating_sub(max));
                if over > 0 {
                    self.stderr.drain(..over);
                    self.stderr_cut = true;
                }
            }
            Chunk::Eof => self.open_pipes = self.open_pipes.saturating_sub(1),
        }
    }

    /// Standard error without the line that the cut went through: what is
    /// left of that one could be the end of a secret, which [`redact`] knows
    /// only whole.
    fn whole_lines_of_stderr(&self) -> &[u8] {
        if !self.stderr_cut {
            return &self.stderr;
        }
        let line_end = self.stderr.iter().position(|&byte| byte == b'\n');
        line_end.map_or(&[], |end| &self.stderr[end + 1..])
    }
}

/// Runs git and collects what it writes into `collected`, which brings the
/// limits.
fn execute(
    args: &[impl AsRef<OsStr>],
    stdin: Option<Vec<u8>>,
    timeout: Duration,
    env: Env<'_>,
    mut collected: Collected<'_>,
) -> Result<Bounded, AppError> {
    let name = subcommand(args);
    let mut command = command(args);
    match env {
        Env::Also(env) => {
            command.envs(env.iter().map(|(name, value)| (name, value)));
        }
        Env::Own(env) => {
            set_own_env(&mut command, env, std::env::vars_os().map(|(name, _)| name));
        }
    }
    command.stdin(if stdin.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    let mut child = command
        .spawn()
        .map_err(|e| AppError::Git(format!("failed to spawn `git {name}`: {e}")))?;
    #[cfg(target_os = "linux")]
    if let Some(most) = collected.max_memory {
        limit_memory(&child, most);
    }
    #[cfg(not(target_os = "linux"))]
    let mut watch = collected.max_memory.map(|most| Watch::of(&child, most));

    let (tx, rx) = mpsc::sync_channel(WAITING_CHUNKS);
    if let Err(e) = start_pipe_threads(&mut child, stdin, tx, &mut collected) {
        // `git` is already running: kill its tree and reap it rather than
        // leave it unreaped with nothing draining its output.
        tree_kill::kill(&mut child);
        child
            .wait()
            .inspect_err(|error| tracing::warn!(command = %name, %error, "reaping git failed"))
            .ok();
        return Err(AppError::Git(format!(
            "failed to start an I/O thread for `git {name}`: {e}"
        )));
    }

    let deadline = Instant::now() + timeout;
    let mut idle_backoff = Duration::from_millis(1);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(e) => {
                terminate(&mut child);
                return Err(AppError::Git(format!(
                    "failed to wait on `git {name}`: {e}"
                )));
            }
        }
        if collected.cut {
            terminate(&mut child);
            // Reaped by now: this is the status that was kept.
            break child
                .wait()
                .map_err(|e| AppError::Git(format!("failed to wait on `git {name}`: {e}")))?;
        }
        #[cfg(not(target_os = "linux"))]
        if let Some(watch) = &mut watch
            && watch.sees_too_much()
        {
            // Without the grace of a timeout, in which it would take more.
            tree_kill::kill(&mut child);
            child
                .wait()
                .inspect_err(|error| tracing::warn!(command = %name, %error, "reaping git failed"))
                .ok();
            return Err(AppError::Git(format!(
                "`git {name}` needed more than {} MiB of memory",
                watch.most / (1024 * 1024)
            )));
        }
        let now = Instant::now();
        if now >= deadline {
            terminate(&mut child);
            return Err(AppError::GitTimeout {
                command: name,
                timeout,
            });
        }
        let slice = (deadline - now).min(POLL_INTERVAL);
        if collected.open_pipes > 0 {
            match rx.recv_timeout(slice) {
                Ok(chunk) => collected.accept(chunk),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => collected.open_pipes = 0,
            }
        } else {
            // Both pipes are closed, so exit is imminent: back off from
            // 1 ms instead of sleeping a full poll interval.
            std::thread::sleep(idle_backoff.min(slice));
            idle_backoff = (idle_backoff * 2).min(POLL_INTERVAL);
        }
    };

    let mut drain_deadline = Instant::now() + DRAIN_GRACE;
    while collected.open_pipes > 0 && !collected.cut {
        let remaining = drain_deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(remaining) {
            Ok(chunk) => {
                collected.accept(chunk);
                if collected.each.is_some() {
                    // Who takes the pieces may be slow, and these are git's own.
                    drain_deadline = deadline.min(Instant::now() + DRAIN_GRACE);
                }
            }
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {
                // What was given on is of no use without its end.
                collected.cut |= collected.each.is_some();
                tracing::debug!(
                    command = %name,
                    "git exited but a descendant still holds its output pipes; abandoning the rest of the output"
                );
                break;
            }
        }
    }

    let stderr = collected.whole_lines_of_stderr().to_vec();
    Ok(Bounded {
        output: GitOutput::new(status, collected.stdout, stderr),
        cut: collected.cut,
    })
}

/// Bounds the memory that `git` can take, for a repository that nobody trusts.
///
/// This is a second lock: what makes git large is counted before git is asked.
/// Linux lets another process set it, and std starts none with a limit without
/// `unsafe`. So git runs for a moment without it, in which it has not come to the
/// repository. `RLIMIT_DATA` counts what git allocates, and not the packs that it
/// maps, which may be many times larger.
#[cfg(target_os = "linux")]
fn limit_memory(git: &Child, most: u64) {
    use rustix::process::{Pid, Resource, Rlimit, getrlimit, prlimit};
    // Git has ours, and a lower one stays.
    let ours = getrlimit(Resource::Data);
    let lower = |limit: Option<u64>| Some(limit.map_or(most, |limit| limit.min(most)));
    let limit = Rlimit {
        current: lower(ours.current),
        maximum: lower(ours.maximum),
    };
    let set = prlimit(Some(Pid::from_child(git)), Resource::Data, limit);
    if let Err(error) = set {
        tracing::debug!(%error, "the memory of a git was not limited");
    }
}

/// Bounds the memory that a git can take where the system does not do it for
/// another process: see `limit_memory` on Linux. Windows would by a job object,
/// which needs `unsafe`.
///
/// It looks at git and at whatever that started, because the `git` on Windows'
/// `PATH` can be a small program that starts the real one.
#[cfg(not(target_os = "linux"))]
struct Watch {
    git: Pid,
    most: u64,
    /// `None` when the system does not say what runs.
    system: Option<System>,
    next: Instant,
}

#[cfg(not(target_os = "linux"))]
impl Watch {
    fn of(git: &Child, most: u64) -> Self {
        Self {
            git: Pid::from_u32(git.id()),
            most,
            system: None,
            next: Instant::now() + WATCH_INTERVAL,
        }
    }

    /// Whether one of them has more than it may, if it is time to look.
    fn sees_too_much(&mut self) -> bool {
        if Instant::now() < self.next {
            return false;
        }
        if self.system.is_none() {
            self.system = System::new()
                .inspect_err(|error| tracing::debug!(%error, "the memory of a git is not watched"))
                .ok();
        }
        let sees_too_much = self.system.as_mut().is_some_and(|system| {
            system.refresh_processes_specifics(
                ProcessesToUpdate::All,
                true,
                ProcessRefreshKind::nothing().with_memory(),
            );
            let running = system.processes().iter();
            let running = running.map(|(pid, process)| Running {
                pid: *pid,
                parent: process.parent(),
                started: process.start_time(),
            });
            let looked_at = started_by(self.git, &running.collect::<Vec<_>>());
            let mut looked_at = looked_at.keys().filter_map(|pid| system.process(*pid));
            looked_at.any(|process| allocated(process) > self.most)
        });
        // The look takes its time too.
        self.next = Instant::now() + WATCH_INTERVAL;
        sees_too_much
    }
}

/// A process, as far as it bears on what started it.
#[cfg(not(target_os = "linux"))]
struct Running {
    pid: Pid,
    parent: Option<Pid>,
    /// In whole seconds since 1970, and 0 where the system does not say it.
    started: u64,
}

/// `git` and what it started, and what that started, each with its start; empty
/// when `git` does not run any more.
///
/// The number of a parent is not enough: Windows gives that of a process that
/// ended to a new one, and does not change it in what the old one started. So
/// nothing counts that is older than what has its parent's number now.
#[cfg(not(target_os = "linux"))]
fn started_by(git: Pid, running: &[Running]) -> HashMap<Pid, u64> {
    let own = running.iter().find(|process| process.pid == git);
    let mut found: HashMap<Pid, u64> = own.map(|git| (git.pid, git.started)).into_iter().collect();
    let mut is_new = true;
    while is_new {
        is_new = false;
        for process in running {
            let parent = process.parent.and_then(|parent| found.get(&parent));
            if parent.is_some_and(|started| *started <= process.started) {
                is_new |= found.insert(process.pid, process.started).is_none();
            }
        }
    }
    found
}

/// What `process` allocated: not the packs that it maps, where the system tells
/// the two apart.
#[cfg(not(target_os = "linux"))]
fn allocated(process: &Process) -> u64 {
    if cfg!(windows) {
        // Its private bytes, whether or not they are in memory.
        process.virtual_memory()
    } else {
        process.memory()
    }
}

/// Starts the threads that feed `child`'s stdin (when `stdin` carries a
/// payload) and drain its stdout and stderr, counting each drained pipe
/// in `collected`. A thread that cannot start is an error; a pipe whose
/// thread never started is dropped (closed) with it.
fn start_pipe_threads(
    child: &mut Child,
    stdin: Option<Vec<u8>>,
    tx: SyncSender<Chunk>,
    collected: &mut Collected,
) -> std::io::Result<()> {
    if let (Some(bytes), Some(mut pipe)) = (stdin, child.stdin.take()) {
        // A write error means git exited without reading everything
        // (e.g. it rejected an option first); its exit status and
        // stderr carry the real failure, so the error is dropped.
        std::thread::Builder::new()
            .name("git-stdin".to_owned())
            .spawn(move || {
                let _ = pipe.write_all(&bytes);
            })?;
    }
    if let Some(pipe) = child.stdout.take() {
        spawn_reader(pipe, Stream::Stdout, tx.clone())?;
        collected.open_pipes += 1;
    }
    if let Some(pipe) = child.stderr.take() {
        spawn_reader(pipe, Stream::Stderr, tx)?;
        collected.open_pipes += 1;
    }
    Ok(())
}

/// Drains `pipe` on a background thread, forwarding each chunk as it
/// arrives. Draining concurrently with the wait loop keeps a chatty
/// child from blocking on a full pipe buffer; forwarding chunks (rather
/// than one buffer at EOF) lets the caller keep partial output when a
/// grandchild holds the pipe open past `git`'s exit.
fn spawn_reader<R: Read + Send + 'static>(
    mut pipe: R,
    stream: Stream,
    tx: SyncSender<Chunk>,
) -> std::io::Result<()> {
    let name = match stream {
        Stream::Stdout => "git-stdout",
        Stream::Stderr => "git-stderr",
    };
    std::thread::Builder::new()
        .name(name.to_owned())
        .spawn(move || {
            let mut buf = vec![0; READ_CHUNK];
            loop {
                match pipe.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if tx.send(Chunk::Data(stream, buf[..n].to_vec())).is_err() {
                            return;
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
            // The receiver may already be gone (drain grace elapsed).
            let _ = tx.send(Chunk::Eof);
        })?;
    Ok(())
}

/// Terminates a timed-out `git` and everything it started — see the
/// module doc for the per-platform semantics — through
/// [`tree_kill`], which signals the tree only while `try_wait` still
/// reports `git` running (an unreaped child keeps its pid and group id
/// reserved). On Unix the `SIGTERM` gets [`TERM_GRACE`] to work before the
/// `SIGKILL`; on Windows there is no graceful step. Reaps `git`.
fn terminate(child: &mut Child) {
    tree_kill::terminate(child);
    #[cfg(unix)]
    {
        let grace_deadline = Instant::now() + TERM_GRACE;
        while Instant::now() < grace_deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(POLL_INTERVAL);
        }
    }
    tree_kill::kill(child);
    let _ = child.wait();
}

/// Capability outcome of the startup `git --version` probe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitCapability {
    /// A `git` binary was found, ran, and meets [`MIN_GIT_VERSION`].
    Available {
        /// The parsed `(major, minor, patch)` version.
        version: (u32, u32, u32),
    },
    /// `git` is missing, unrunnable, or below [`MIN_GIT_VERSION`].
    Unavailable {
        /// A human-readable, log-safe explanation.
        reason: String,
    },
}

/// Runs `git --version` and checks it against [`MIN_GIT_VERSION`].
///
/// The startup capability probe: it never panics and never hides an
/// unavailable or too-old `git` — the caller surfaces
/// [`GitCapability::Unavailable`] to the user (a `system_log` event)
/// rather than letting worktree isolation fail mysteriously on the
/// first spawn.
#[must_use = "an unavailable git must be surfaced to the user, not ignored"]
pub fn probe_capability() -> GitCapability {
    let output = match run(&["--version"], READ_TIMEOUT) {
        Ok(output) => output,
        Err(e) => {
            return GitCapability::Unavailable {
                reason: format!("git not found or unrunnable: {e}"),
            };
        }
    };

    if !output.success() {
        return GitCapability::Unavailable {
            reason: format!("`git --version` exited non-zero: {}", output.stderr.trim()),
        };
    }

    classify_version(&String::from_utf8_lossy(&output.stdout))
}

/// Classifies `git --version` output against [`MIN_GIT_VERSION`].
fn classify_version(text: &str) -> GitCapability {
    match parse_version(text) {
        Some(version) if version >= MIN_GIT_VERSION => GitCapability::Available { version },
        Some((major, minor, patch)) => {
            let (min_major, min_minor, min_patch) = MIN_GIT_VERSION;
            GitCapability::Unavailable {
                reason: format!(
                    "git {major}.{minor}.{patch} is older than the required {min_major}.{min_minor}.{min_patch}"
                ),
            }
        }
        None => GitCapability::Unavailable {
            reason: format!(
                "could not parse `git --version` output: {:?}",
                redact::sanitize(text)
            ),
        },
    }
}

/// Parses `git --version` output into `(major, minor, patch)`. Each
/// component is its leading ASCII digits, so vendor suffixes parse:
/// `2.43.0.windows.1`, `2.39.5 (Apple Git-154)`, `2.47.0.rc1`. A
/// missing patch component reads as `0`.
fn parse_version(text: &str) -> Option<(u32, u32, u32)> {
    let rest = text.trim().strip_prefix("git version ")?;
    let mut components = rest.split('.').map(|segment| {
        let digits = segment
            .find(|c: char| !c.is_ascii_digit())
            .map_or(segment, |end| &segment[..end]);
        digits.parse::<u32>().ok()
    });
    let major = components.next()??;
    let minor = components.next()??;
    let patch = components.next().flatten().unwrap_or(0);
    Some((major, minor, patch))
}

#[cfg(test)]
mod tests {
    use std::assert_matches;

    use super::*;
    use crate::git::test_support::TempRepo;

    #[test]
    fn test_base_args_shape() {
        let args = base_args(Path::new("/tmp/repo"));
        assert_eq!(args[0], "-C");
        assert!(args[1].contains("repo"));
        assert_eq!(args[2], "-c");
        assert_eq!(args[3], "core.longpaths=true");
    }

    #[test]
    fn test_parse_version_plain() {
        assert_eq!(parse_version("git version 2.43.0\n"), Some((2, 43, 0)));
    }

    #[test]
    fn test_parse_version_windows_suffix() {
        assert_eq!(
            parse_version("git version 2.43.0.windows.1\n"),
            Some((2, 43, 0))
        );
    }

    #[test]
    fn test_parse_version_apple_git_suffix() {
        assert_eq!(
            parse_version("git version 2.39.5 (Apple Git-154)\n"),
            Some((2, 39, 5))
        );
    }

    #[test]
    fn test_parse_version_release_candidate_and_missing_patch() {
        assert_eq!(parse_version("git version 2.47.0.rc1"), Some((2, 47, 0)));
        assert_eq!(parse_version("git version 2.47"), Some((2, 47, 0)));
    }

    #[test]
    fn test_parse_version_rejects_garbage() {
        assert_eq!(parse_version("not git at all"), None);
        assert_eq!(parse_version(""), None);
        assert_eq!(parse_version("git version x.y"), None);
    }

    #[test]
    fn test_subcommand_skips_global_dash_c_pairs() {
        let args = [
            "-C",
            "/repo",
            "-c",
            "core.longpaths=true",
            "commit",
            "-m",
            "a secret message",
        ];
        assert_eq!(subcommand(&args), "commit");
        assert_eq!(subcommand(&["--version"]), "--version");
    }

    /// A user's `log.showSignature=true` makes `git show` print the
    /// signature check into stdout, ahead of the `--numstat -z` records
    /// the ship chain parses. `gpg.program=git` makes the check's output
    /// deterministic (git rejects gpg's argv with a usage message on its
    /// stderr, which `show` forwards) without a real gpg or key. The
    /// unpinned argv proves the knob bites; `args_in` must neutralize it.
    #[test]
    fn test_read_pins_keep_show_signature_out_of_numstat_output() {
        let repo = TempRepo::new("cli-read-pins-signature");
        repo.git(&["config", "log.showSignature", "true"]);
        repo.git(&["config", "gpg.program", "git"]);

        let empty_tree = run_with_stdin(&args_in(repo.root(), &["mktree"]), b"", READ_TIMEOUT)
            .unwrap()
            .stdout_trimmed();
        let parent = repo.git(&["rev-parse", "HEAD"]).stdout_trimmed();
        let signed = [
            format!("tree {empty_tree}"),
            format!("parent {parent}"),
            "author A <a@example.com> 1 +0000".to_owned(),
            "committer A <a@example.com> 1 +0000".to_owned(),
            "gpgsig -----BEGIN PGP SIGNATURE-----".to_owned(),
            " ".to_owned(),
            " abc".to_owned(),
            " -----END PGP SIGNATURE-----".to_owned(),
            String::new(),
            "signed".to_owned(),
            String::new(),
        ]
        .join("\n");
        let sha = run_with_stdin(
            &args_in(
                repo.root(),
                &["hash-object", "-t", "commit", "-w", "--stdin"],
            ),
            signed.as_bytes(),
            READ_TIMEOUT,
        )
        .unwrap()
        .stdout_trimmed();

        let show = ["show", "--format=", "--numstat", "-z", sha.as_str()];
        let mut unpinned = base_args(repo.root());
        unpinned.extend(show.map(str::to_owned));
        let polluted = run(&unpinned, READ_TIMEOUT).unwrap();
        assert!(
            !polluted.stdout.starts_with(b"0\t1\t"),
            "the knob no longer bites, so the pin is dead weight: {:?}",
            String::from_utf8_lossy(&polluted.stdout)
        );

        let clean = run(&args_in(repo.root(), &show), READ_TIMEOUT).unwrap();
        assert!(clean.success(), "{}", clean.stderr);
        assert_eq!(clean.stdout, b"0\t1\tREADME.md\0");
    }

    #[test]
    fn test_args_in_pins_read_subcommands_after_the_base_args() {
        let dir = Path::new("/tmp/repo");
        for read in READ_SUBCOMMANDS {
            let args = args_in(dir, &[read, "--flag"]);
            let (base, rest) = args.split_at(4);
            assert_eq!(base, base_args(dir), "{read}");
            let pins: Vec<String> = READ_PINS
                .iter()
                .flat_map(|(key, value)| ["-c".to_owned(), format!("{key}={value}")])
                .collect();
            assert_eq!(rest[..pins.len()], pins[..], "{read}");
            assert_eq!(subcommand(&args), *read);
            assert_eq!(
                rest[pins.len()..],
                [(*read).to_owned(), "--flag".to_owned()]
            );
        }
    }

    /// The pins belong to reads only: a write subcommand's argv is the
    /// base args plus the caller's, byte for byte.
    #[test]
    fn test_args_in_leaves_write_subcommands_unpinned() {
        let dir = Path::new("/tmp/repo");
        for write in [
            &["commit", "--file=-"][..],
            &["push", "origin", "main"],
            &["branch", "-d", "topic"],
            &["worktree", "add", "-b", "topic", "/tmp/wt", "HEAD"],
            &["worktree", "remove", "/tmp/wt"],
            &["add", "--pathspec-from-file=-"],
            &["restore", "--staged", "a.txt"],
            &["config", "--get", "init.defaultBranch"],
            &["remote", "get-url", "origin"],
            &["symbolic-ref", "-q", "HEAD"],
        ] {
            let mut expected = base_args(dir);
            expected.extend(write.iter().map(|&arg| arg.to_owned()));
            assert_eq!(args_in(dir, write), expected, "{write:?}");
        }
    }

    #[test]
    fn test_command_sets_env_hygiene_and_removes_repo_location_vars() {
        let command = command(&["status"]);
        let envs: Vec<_> = command.get_envs().collect();
        for var in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
        ] {
            assert!(
                envs.contains(&(OsStr::new(var), None)),
                "{var} must be removed from the child environment: {envs:?}"
            );
        }
        for (key, value) in [
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GCM_INTERACTIVE", "never"),
            ("GIT_OPTIONAL_LOCKS", "0"),
            ("LC_ALL", "C"),
        ] {
            assert!(
                envs.contains(&(OsStr::new(key), Some(OsStr::new(value)))),
                "{key}={value} must be set on the child: {envs:?}"
            );
        }
    }

    /// The hard-coded list must match what the installed git reports, so
    /// a git release that adds a repo-location variable fails this test
    /// instead of silently escaping the hygiene block.
    #[test]
    fn test_repo_local_env_vars_cover_what_git_reports() {
        let out = run(&["rev-parse", "--local-env-vars"], READ_TIMEOUT).unwrap();
        assert!(out.success(), "{}", out.stderr);
        let text = String::from_utf8_lossy_owned(out.stdout);
        assert!(
            text.lines().any(|l| l == "GIT_DIR"),
            "git reported no local env vars: {text:?}"
        );
        for var in text.lines().filter(|l| !l.is_empty()) {
            assert!(
                REPO_LOCAL_ENV_VARS.contains(&var),
                "git reports {var} but REPO_LOCAL_ENV_VARS does not remove it"
            );
        }
    }

    /// Requires a real `git` binary on PATH, as every CI runner image
    /// provides.
    #[test]
    fn test_probe_capability_against_real_git() {
        match probe_capability() {
            GitCapability::Available { .. } => {}
            GitCapability::Unavailable { reason } => {
                panic!("expected git to be available in the test environment: {reason}")
            }
        }
    }

    #[test]
    fn test_classify_version_enforces_the_minimum() {
        assert_eq!(
            classify_version("git version 2.32.0\n"),
            GitCapability::Available {
                version: (2, 32, 0)
            }
        );
        assert_matches!(
            classify_version("git version 2.31.9\n"),
            GitCapability::Unavailable { reason } if reason.contains("older than the required 2.32.0")
        );
        assert_matches!(
            classify_version("not git"),
            GitCapability::Unavailable { reason } if reason.contains("could not parse")
        );
    }

    #[test]
    fn test_run_passes_shell_metacharacters_as_literal_args() {
        // A string that would be dangerous on a shell command line is
        // an inert argument to git, which rejects it as an unknown
        // revision instead of executing anything.
        let repo = TempRepo::new("cli-metacharacters");
        let out = run(
            &args_in(repo.root(), &["rev-parse", "; rm -rf / #"]),
            READ_TIMEOUT,
        )
        .expect("git should run (and fail) without spawning a shell");
        assert!(!out.success());
        assert!(
            out.raw_stderr().contains("unknown revision"),
            "{}",
            out.stderr
        );
    }

    /// stdout is data: nothing may truncate or rewrite it. A 20 KB,
    /// token-shaped payload piped through `git stripspace` (which echoes
    /// its stdin plus a final newline) must come back byte-for-byte.
    #[test]
    fn test_run_returns_stdout_raw_untruncated_and_unredacted() {
        let token = format!("ghp_{}", "a".repeat(36));
        let payload = format!("{token} {}", "x".repeat(20_000));
        let out = run_with_stdin(&["stripspace"], payload.as_bytes(), READ_TIMEOUT).unwrap();
        assert!(out.success(), "{}", out.stderr);
        assert_eq!(
            String::from_utf8(out.stdout).unwrap(),
            format!("{payload}\n")
        );
    }

    /// The redaction choke point, exercised with output git does not
    /// anonymize itself: `git config --get` echoes a credentialed URL
    /// verbatim. On stdout (data) it stays raw; once it becomes an
    /// error message through stderr it must be redacted.
    #[test]
    fn test_run_redacts_credentials_on_stderr_but_not_stdout() {
        let repo = TempRepo::new("cli-redaction");
        let url = "https://alice:hunter2@example.invalid/repo.git";
        let config = format!("remote.origin.url={url}");
        let out = run(
            &args_in(
                repo.root(),
                &["-c", &config, "config", "--get", "remote.origin.url"],
            ),
            READ_TIMEOUT,
        )
        .unwrap();
        assert!(out.success(), "{}", out.stderr);
        assert_eq!(out.stdout_trimmed(), url, "stdout is data and stays raw");

        // `git check-ref-format` echoes its argument on stderr when it
        // rejects it ("fatal: '<arg>' is not a valid branch name").
        let bad = "https://alice:hunter2@example.invalid/x..y";
        let out = run(
            &args_in(repo.root(), &["check-ref-format", "--branch", bad]),
            READ_TIMEOUT,
        )
        .unwrap();
        assert!(!out.success());
        assert!(out.raw_stderr().contains("hunter2"), "{}", out.raw_stderr());
        assert!(
            !out.stderr.contains("hunter2"),
            "credentials must be redacted from surfaced stderr: {}",
            out.stderr
        );
    }

    /// A git that outlives its budget fails with a typed error naming only
    /// the subcommand, without waiting out the process it started.
    #[test]
    fn test_run_timeout_terminates_and_reports_a_typed_error() {
        let repo = TempRepo::new("cli-timeout");
        let started = Instant::now();
        let result = run(
            &args_in(repo.root(), &["-c", "alias.hang=!sleep 60", "hang"]),
            Duration::from_millis(300),
        );
        let elapsed = started.elapsed();
        match result {
            Err(AppError::GitTimeout { command, timeout }) => {
                assert_eq!(command, "hang");
                assert_eq!(timeout, Duration::from_millis(300));
            }
            other => panic!("expected GitTimeout, got {other:?}"),
        }
        assert!(
            elapsed < Duration::from_secs(20),
            "termination must not wait for the 60 s sleep: {elapsed:?}"
        );
    }

    #[test]
    fn test_run_bounded_stops_git_at_the_cap_and_says_so() {
        let repo = TempRepo::new("bounded");
        repo.write("big.txt", &"0123456789\n".repeat(400_000));
        repo.git(&["add", "big.txt"]);
        let run = |max_stdout| {
            let args = args_in(repo.root(), &["cat-file", "blob", ":big.txt"]);
            let bounds = Bounds {
                env: Env::Also(&[]),
                stdin: None,
                max_stdout,
                timeout: SCAN_TIMEOUT,
            };
            run_bounded(&args, &bounds).unwrap()
        };
        let whole = run(4_400_000);
        assert!(!whole.cut && whole.output.success());
        assert_eq!(
            whole.output.stdout.len(),
            4_400_000,
            "as much as the cap is not over it"
        );
        for max in [0, 1, 1000, 4_399_999] {
            let part = run(max);
            assert!(part.cut, "{max}");
            assert_eq!(part.output.stdout, whole.output.stdout[..max]);
        }
    }

    /// A streamed output may be of any length: none of it is kept, and its reader
    /// says when it has enough.
    #[test]
    fn test_a_streamed_output_goes_to_its_reader_and_is_not_kept() {
        let repo = TempRepo::new("streamed");
        repo.write("big.txt", &"0123456789\n".repeat(400_000));
        repo.git(&["add", "big.txt"]);
        let args = args_in(repo.root(), &["cat-file", "blob", ":big.txt"]);
        let bounds = Bounds {
            env: Env::Also(&[]),
            stdin: None,
            max_stdout: usize::MAX,
            timeout: SCAN_TIMEOUT,
        };
        for (enough, is_cut) in [(usize::MAX, false), (1_000_000, true)] {
            let mut seen = 0;
            let ran = run_streamed(&args, &bounds, &mut |piece| {
                assert!(seen < enough, "nothing more comes after that");
                seen += piece.len();
                seen < enough
            });
            let ran = ran.unwrap();
            assert_eq!(ran.cut, is_cut);
            assert_eq!(ran.output.stdout, b"");
            assert_eq!(seen == 4_400_000, !is_cut, "{seen}");
        }
    }

    /// It holds for git and for what git starts.
    #[cfg(target_os = "linux")]
    #[test]
    fn test_a_bounded_git_gets_no_more_memory_than_that() {
        let repo = TempRepo::new("memory");
        let print = "alias.limits=!sleep 0.5; cat /proc/$PPID/limits";
        let args = args_in(repo.root(), &["-c", print, "limits"]);
        let bounds = Bounds {
            env: Env::Also(&[]),
            stdin: None,
            max_stdout: 100_000,
            timeout: READ_TIMEOUT,
        };
        let limits = run_bounded(&args, &bounds).unwrap().output;
        let limits = String::from_utf8(limits.stdout).unwrap();
        let data = limits.lines().find(|line| line.starts_with("Max data"));
        let words: Vec<&str> = data.unwrap().split_whitespace().collect();
        let most = MAX_GIT_MEMORY.to_string();
        assert_eq!(words, ["Max", "data", "size", &most, &most, "bytes"]);
        let plain = run(&args, READ_TIMEOUT).unwrap().stdout;
        assert_ne!(plain, limits.as_bytes(), "only a bounded one");
    }

    /// The program that takes it is one that git started, as the real git is one
    /// that Windows' small one starts.
    #[cfg(not(target_os = "linux"))]
    #[test]
    fn test_a_bounded_git_that_takes_more_memory_than_that_is_stopped() {
        let repo = TempRepo::new("memory");
        // 40 MB in the shell, and a few in git.
        let hold = r"alias.hold=!x=$(head -c 40000000 /dev/zero | tr '\0' a); sleep 5; echo ${#x}";
        let args = args_in(repo.root(), &["-c", hold, "hold"]);
        let run_with = |max_memory| {
            let collected = Collected {
                max_memory: Some(max_memory),
                ..Collected::default()
            };
            execute(&args, None, READ_TIMEOUT, Env::Also(&[]), collected)
        };
        let whole = run_with(MAX_GIT_MEMORY).unwrap().output;
        assert_eq!(whole.stdout_trimmed(), "40000000", "the control");
        let at = Instant::now();
        let why = run_with(30_000_000).unwrap_err().to_string();
        assert!(why.contains("of memory"), "{why}");
        assert!(at.elapsed() < Duration::from_secs(5), "{:?}", at.elapsed());
    }

    /// Windows gives the number of a process that ended to another one, and goes on
    /// to name it as the parent of what the first one started.
    #[cfg(not(target_os = "linux"))]
    #[test]
    fn test_what_a_former_owner_of_gits_number_started_is_not_gits() {
        let running = |list: &[(u32, u32, u64)]| {
            let list = list.iter().map(|&(pid, parent, started)| Running {
                pid: Pid::from_u32(pid),
                parent: Some(Pid::from_u32(parent)),
                started,
            });
            let found = started_by(Pid::from_u32(10), &list.collect::<Vec<_>>());
            let mut found: Vec<u32> = found.into_keys().map(Pid::as_u32).collect();
            found.sort_unstable();
            found
        };
        // In no order, as the system lists them.
        let of_git = [(12, 11, 101), (11, 10, 100), (10, 1, 100), (13, 12, 101)];
        assert_eq!(running(&of_git), [10, 11, 12, 13]);
        let others = [
            // Of the one that had git's number before, and what that one started.
            (20, 10, 99),
            (21, 20, 200),
            // Of the one that had the number of git's child before.
            (22, 11, 99),
            // One whose start is not known.
            (23, 10, 0),
            // One that names itself.
            (40, 40, 200),
        ];
        assert_eq!(running(&[&of_git[..], &others].concat()), [10, 11, 12, 13]);
        assert_eq!(running(&others), [0; 0], "git has ended");
    }

    /// What stopped git comes after its warnings, however many there are.
    #[test]
    fn test_a_bounded_run_keeps_the_end_of_standard_error_and_ships_runs_all_of_it() {
        let warnings = b"warning\n".repeat(256 * 1024);
        let fatal: &[u8] = b"fatal: unable to read x\n";
        let kept = |max_stderr| {
            let mut collected = Collected {
                max_stderr,
                ..Collected::default()
            };
            for bytes in warnings.chunks(READ_CHUNK).chain([fatal]) {
                collected.accept(Chunk::Data(Stream::Stderr, bytes.to_vec()));
            }
            collected
        };
        let end = kept(Some(MAX_STDERR));
        assert_eq!(end.stderr.len(), MAX_STDERR);
        assert!(end.stderr.ends_with(fatal));
        // Half a line could be half a secret, which no pattern would know.
        let lines = end.whole_lines_of_stderr();
        assert!(lines.starts_with(b"warning\n") && lines.ends_with(fatal));
        let all = [warnings.as_slice(), fatal].concat();
        assert_eq!(kept(None).stderr, all);
        assert_eq!(kept(None).whole_lines_of_stderr(), all);
    }

    #[test]
    fn test_an_inherited_git_variable_does_not_reach_a_bounded_run() {
        for name in [
            "GIT_EXTERNAL_DIFF",
            "GIT_DIR",
            "GIT_TRACE",
            "GIT_ATTR_SOURCE",
            "GIT_ICASE_PATHSPECS",
        ] {
            assert!(is_foreign_git_var(OsStr::new(name)), "{name}");
        }
        for name in ["GIT_EXEC_PATH", "PATH", "GITHUB_TOKEN", "HOME"] {
            assert!(!is_foreign_git_var(OsStr::new(name)), "{name}");
        }
        #[cfg(windows)]
        assert!(
            is_foreign_git_var(OsStr::new("git_dir")),
            "one variable, whatever its case"
        );

        // What is inherited goes, what the runner and the caller set stays.
        let inherited = ["GIT_EXTERNAL_DIFF", "GIT_OPTIONAL_LOCKS", "GIT_DIR", "PATH"];
        let mut command = command(&["status"]);
        set_own_env(
            &mut command,
            &[("GIT_DIR", "private".into())],
            inherited.map(OsString::from),
        );
        let set = |name: &str| {
            command
                .get_envs()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.map(|value| value.to_string_lossy().into_owned()))
        };
        assert_eq!(set("GIT_EXTERNAL_DIFF"), Some(None), "taken away");
        assert_eq!(set("GIT_OPTIONAL_LOCKS"), Some(Some("0".to_owned())));
        assert_eq!(set("GIT_DIR"), Some(Some("private".to_owned())));
        assert_eq!(set("PATH"), None, "left as it is");
    }

    /// The environment of the process that `execute` runs in is what counts, so
    /// this test starts itself once more with a variable that git answers with.
    #[test]
    fn test_no_inherited_git_variable_is_in_an_environment_of_its_own() {
        const INHERITED: &str = "swarm-test-inherited";
        if std::env::var_os("GIT_EDITOR").is_none_or(|editor| editor != INHERITED) {
            let name =
                "git::cli::tests::test_no_inherited_git_variable_is_in_an_environment_of_its_own";
            let again = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", name])
                .env("GIT_EDITOR", INHERITED)
                .output()
                .unwrap();
            let said = String::from_utf8_lossy(&again.stdout);
            assert!(again.status.success(), "{said}");
            assert!(said.contains("1 passed"), "it ran: {said}");
            return;
        }
        let editor = |env| {
            let args = args_in(&std::env::temp_dir(), &["var", "GIT_EDITOR"]);
            let ran = execute(&args, None, READ_TIMEOUT, env, Collected::default());
            ran.unwrap().output.stdout_trimmed()
        };
        let own = ("GIT_CONFIG_NOSYSTEM", "1".into());
        assert_eq!(editor(Env::Also(std::slice::from_ref(&own))), INHERITED);
        assert_ne!(editor(Env::Own(std::slice::from_ref(&own))), INHERITED);
    }

    /// A timeout signals the group with `SIGTERM` first, so git's own
    /// handler deletes the locks it holds instead of leaving `index.lock`
    /// behind to wedge the checkout. `commit -a` holds `index.lock` for as
    /// long as its `pre-commit` hook runs (a `SIGKILL` at that point
    /// leaves the lock on disk), which makes it a deterministic lock
    /// holder to time out.
    #[cfg(unix)]
    #[test]
    fn test_timeout_mid_commit_leaves_no_index_lock() {
        let repo = TempRepo::new("cli-timeout-lock");
        let hooks = repo.base().join("hooks");
        std::fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join("pre-commit");
        std::fs::write(&hook, "#!/bin/sh\nsleep 60\n").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        repo.write("README.md", "changed\n");

        let hooks_path = format!("core.hooksPath={}", hooks.display());
        let result = run(
            &args_in(
                repo.root(),
                &["-c", &hooks_path, "commit", "-a", "-m", "never lands"],
            ),
            Duration::from_secs(2),
        );

        assert_matches!(result, Err(AppError::GitTimeout { .. }), "{result:?}");
        let index_lock = repo.root().join(".git").join("index.lock");
        assert!(
            !index_lock.exists(),
            "a terminated commit must not leave {} behind",
            index_lock.display()
        );
    }

    /// A timeout signals git's whole process group, so a process an
    /// alias backgrounded dies with git.
    #[cfg(unix)]
    #[test]
    fn test_timeout_terminates_backgrounded_descendants() {
        let repo = TempRepo::new("cli-timeout-descendant");
        let pid_file = repo.root().join("sleep.pid");
        let alias = format!(
            "alias.hang=!sleep 60 & echo $! > '{}'; wait",
            pid_file.display()
        );
        let result = run(
            &args_in(repo.root(), &["-c", &alias, "hang"]),
            Duration::from_secs(2),
        );
        assert_matches!(result, Err(AppError::GitTimeout { .. }), "{result:?}");
        let pid = std::fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .to_owned();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Command::new("kill")
            .args(["-0", &pid])
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success()
        {
            assert!(Instant::now() < deadline, "sleep {pid} outlived git");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// A descendant that inherits git's pipes and outlives it (an ssh
    /// ControlPersist master, a daemonizing hook) must not hold the
    /// caller hostage: output is collected up to the drain grace.
    #[test]
    fn test_run_does_not_wait_for_a_grandchild_holding_the_pipes() {
        let repo = TempRepo::new("cli-grandchild");
        let started = Instant::now();
        let out = run(
            &args_in(
                repo.root(),
                &["-c", "alias.bg=!sleep 10 & echo started", "bg"],
            ),
            READ_TIMEOUT,
        )
        .unwrap();
        let elapsed = started.elapsed();
        assert!(out.success(), "{}", out.stderr);
        assert!(
            String::from_utf8_lossy(&out.stdout).contains("started"),
            "output written before exit must be kept"
        );
        assert!(
            elapsed < Duration::from_secs(5),
            "the drain must be bounded, not wait for the 10 s sleep: {elapsed:?}"
        );
    }

    /// Nobody knows whether all of a streamed output came when its end did not.
    #[test]
    fn test_a_streamed_output_without_its_end_is_cut() {
        let repo = TempRepo::new("cli-stream-end");
        let started = Instant::now();
        let print = "alias.bg=!sleep 10 & echo started";
        let mut seen = Vec::new();
        let ran = run_streamed(
            &args_in(repo.root(), &["-c", print, "bg"]),
            &Bounds {
                env: Env::Also(&[]),
                stdin: None,
                max_stdout: usize::MAX,
                timeout: READ_TIMEOUT,
            },
            &mut |piece| {
                seen.extend_from_slice(piece);
                true
            },
        );
        assert!(ran.unwrap().cut);
        assert_eq!(seen, b"started\n");
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
