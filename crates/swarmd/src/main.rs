//! `swarmd`, the headless SWARM Orchestrator daemon.
//!
//! Runs the same [`swarm_core::runtime::Runtime`] as the desktop app
//! (worker registry, sessions, ordered event log, agent scheduler) with no
//! webview and no Tauri dependency, and serves its command surface and
//! event stream over an authenticated WebSocket (see [`swarmd::ws`]).
//! `swarmd --help` lists the options; [`swarmd::cli`] parses them.
//!
//! Startup order matters. On Unix the soft open-file limit is raised first
//! (see `ensure_open_file_limit`), the shutdown signal handlers are
//! installed before the rest, and steps 1-4 (argument checks and blocking
//! file work) run on the main thread before the async runtime serves
//! anything:
//!
//! 1. The exposure gate: a concrete `--bind` address that no connection
//!    could be served on (a private-LAN address without
//!    `--allow-plaintext-lan`, or any public one) is refused before any
//!    file is touched (see [`swarmd::exposure`]). A wildcard bind is judged
//!    per connection.
//! 2. The data directory is created (or tightened) to mode `0700` on Unix:
//!    it holds the Anthropic API key, the event log and the token. On
//!    Windows it keeps the ACL it inherits (see `restrict_dir`).
//! 3. The non-loopback gate: `--bind` to a non-loopback address is refused
//!    unless a valid token file already exists, and this check runs BEFORE
//!    anything could mint one (see [`swarmd::auth`]).
//! 4. The token is loaded or minted; failing to make its file private is
//!    fatal for a non-loopback bind and a warning on loopback.
//! 5. The listener is bound BEFORE the runtime starts, so a port conflict
//!    exits before the lock, the event log or any startup work, and the
//!    real address (port `0` resolved) is what the lock file records.
//! 6. The runtime starts; another instance holding the data directory
//!    exits with status 75 (`EX_TEMPFAIL`), which the systemd unit does
//!    not restart in a tight loop.
//!
//! The connect URL carries the token in its fragment. It is printed only
//! when stdout is a terminal; under a service manager the log gets the
//! address and a `swarmd connect-url` command instead. A status line after
//! it names the networks plaintext clients are served on.
//!
//! SIGINT/SIGTERM (Ctrl-C on Windows) start a graceful shutdown: clients
//! get `1001 Going Away`, every worker is stopped as `kill_worker` would
//! stop it (but what an idle agent's command detached runs on), the event
//! writer drains, and the lock is released. Closing the console on Windows
//! starts the same shutdown, but Windows ends the process after about 5 s.
//! Signing out or shutting down normally ends it with no signal: Windows
//! delivers those events only to services.

use std::fmt::Write as _;
use std::fs::{File, OpenOptions};
use std::io::{self, IsTerminal};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use swarm_core::Paths;
use swarm_core::commands::worker::stop_worker;
use swarm_core::events::{SwarmEvent, SystemLogPayload};
use swarm_core::lock::LockError;
use swarm_core::runtime::{Runtime, RuntimeConfig, RuntimeStartError};
use swarmd::auth::{DaemonToken, HostPolicy};
use swarmd::cli::{self, Command, ConnectUrlArgs, ServeArgs};
use swarmd::exposure::{Exposure, ExposurePolicy, classify};
use swarmd::{AppState, Limits};
use tokio::net::TcpListener;
use tracing_appender::non_blocking::WorkerGuard;

/// Exit status for a command line that does not parse.
const EXIT_USAGE: u8 = 2;
/// Exit status when another instance holds the data directory
/// (`EX_TEMPFAIL`); `swarmd.service` does not restart on it.
const EXIT_LOCKED: u8 = 75;

/// Log filter when `RUST_LOG` is unset or invalid.
const DEFAULT_LOG_FILTER: &str = "swarm_core=info,swarmd=info,warn";

/// A `--log-file` larger than this is moved to `<path>.1` (replacing
/// the previous one) when the daemon starts, so the two files together stay
/// bounded across restarts. A run that never restarts keeps appending.
/// Rotation runs before the data-directory lock, so a second instance
/// started with the same `--log-file` can rotate a running daemon's log.
const LOG_ROTATE_BYTES: u64 = 8 * 1024 * 1024;

/// How long shutdown waits for workers to stop. A kill abandons an agent
/// attach's handshake at once and waits only for session teardowns and
/// reaps. Its worst case, all kills running at once (ADR-0040), is about 26 s:
/// up to two idle-session stdin-EOF graces of at most 3 s each
/// (`SHUTDOWN_GRACE` in `claude_code.rs`; `graceful_exit` in `codex.rs` is
/// 1 s), one for an attach
/// whose handshake finished as the close began (`begin_close` waits for
/// its shutdown) and one for the session registered before it
/// (`take_session` then `shutdown`), each plus the process-tree kill; then
/// up to 10 s for an abandoned attach's CLI to be reaped (`CHILD_REAP_WAIT`
/// in `commands/worker.rs`) and, for a Codex worker, up to 10 s more for
/// its private home's children (`HOME_RELEASE_WAIT` in `codex.rs`) and 200 ms
/// for deleting the home (`STOP_REMOVE_LIMIT` in `codex/home.rs`). The
/// budget leaves a margin over that, and
/// `swarmd.service` and the launchd plist size their stop timeouts from it
/// and the event drain's `DRAIN_CEILING`.
const STOP_WORKERS_TIMEOUT: Duration = Duration::from_secs(40);
/// Budget for the agent sessions [`Runtime::shutdown`] still finds
/// registered. Its event-writer drain has no budget of its own, because a
/// timer there would drop accepted events whenever the disk's flushes are
/// slow: it waits for the writer's backlog, up to the engine's
/// `DRAIN_CEILING`.
const SESSION_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(2500);

fn main() -> ExitCode {
    let command = match cli::parse(std::env::args_os().skip(1)) {
        Ok(command) => command,
        Err(error) => {
            eprintln!("{error}\nRun `swarmd --help` For Usage.");
            return ExitCode::from(EXIT_USAGE);
        }
    };
    match command {
        Command::Help => {
            print!("{}", cli::USAGE);
            ExitCode::SUCCESS
        }
        Command::Version => {
            println!("swarmd {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Command::ConnectUrl(args) => print_connect_url(&args),
        Command::Serve(args) => {
            // Under a service manager stderr may go nowhere (the Windows
            // task has no visible console), so a fatal error is logged too.
            // The guard outlives `run` and the fatal line below: dropping
            // it writes out every queued log line.
            let _log_guard = match init_tracing(args.log_file.as_deref()) {
                Ok(guard) => guard,
                Err(error) => {
                    eprintln!(
                        "Failed To Open The Log File {}: {error}",
                        args.log_file.as_deref().unwrap_or(Path::new("")).display()
                    );
                    return ExitCode::FAILURE;
                }
            };
            let log_to_file = args.log_file.is_some();
            match run(args) {
                Ok(()) => ExitCode::SUCCESS,
                Err(fatal) => {
                    if log_to_file {
                        tracing::error!(status = fatal.status, "{}", fatal.message);
                    }
                    eprintln!("{}", fatal.message);
                    ExitCode::from(fatal.status)
                }
            }
        }
    }
}

/// Runs the daemon: the synchronous startup steps on the main thread, then
/// [`serve`] on a multi-threaded async runtime, so no blocking file or
/// process work (`icacls.exe` on Windows) runs on a runtime worker.
fn run(args: ServeArgs) -> Result<(), Fatal> {
    #[cfg(unix)]
    ensure_open_file_limit(&Limits::default());
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| fatal(format!("Failed To Start The Async Runtime: {error}")))?;
    // Installed before any startup work: a SIGTERM that arrives during
    // startup, or right after the "Listening On" line, is then held for
    // `serve` instead of killing the process with the signal's default
    // action. The handlers need the runtime's signal driver.
    let signals = {
        let _context = runtime.enter();
        shutdown_signal()
    };
    let startup = prepare(&args)?;
    runtime.block_on(serve(args, startup, signals))
}

/// The soft open-file limit `swarmd` raises itself to on Unix: macOS gives
/// a shell 256, below the client sockets `limits` allow, and the launchd
/// agent's `SoftResourceLimits` covers only a daemon it starts. It is
/// `FD_SETSIZE`, which covers those sockets plus [`OPEN_FILE_HEADROOM`]
/// (816 at the defaults), because every child (agent CLIs, git, hooks, the
/// shells in terminal panes) inherits it: a child that uses `select()` then
/// never sees a descriptor past 1023. That holds only when `swarmd` set the
/// limit: a soft limit already higher is kept, and the children inherit it
/// as it is. On Linux, whose default soft limit is already 1024, the raise
/// does nothing.
#[cfg(unix)]
const OPEN_FILE_TARGET: u64 = 1024;

/// Descriptors kept for worker pipes, git, the event log and replay
/// readers beyond the client sockets `limits` allow. A fixed allowance: it
/// does not grow with the worker cap, which the runtime reads from the
/// config only after this check and which can be raised to 256 while the
/// daemon runs, and each worker holds about three descriptors (a piped
/// agent CLI's stdin, stdout and stderr). A daemon running many workers
/// under full connection load needs a higher `ulimit -n`, which it keeps.
#[cfg(unix)]
const OPEN_FILE_HEADROOM: usize = 256;

/// Raises the soft open-file limit to [`OPEN_FILE_TARGET`] (as far as the
/// hard limit allows) and warns when it is still below the client sockets
/// `limits` allow plus [`OPEN_FILE_HEADROOM`]: past it, `accept` and every
/// worker, git and log open fail with "Too many open files".
#[cfg(unix)]
fn ensure_open_file_limit(limits: &Limits) {
    let needed = limits.max_open_connections
        + limits.max_connections
        + limits.max_pending_handshakes
        + OPEN_FILE_HEADROOM;
    let needed = u64::try_from(needed).unwrap_or(u64::MAX);
    match swarm_core::runtime::raise_open_file_limit(OPEN_FILE_TARGET) {
        Ok(Some(soft)) if soft < needed => tracing::warn!(
            soft,
            needed,
            "the soft open-file limit is below what the connection limits need; raise it (ulimit -n)"
        ),
        Ok(_) => {}
        Err(error) => tracing::warn!(%error, needed, "failed to raise the soft open-file limit"),
    }
}

/// A startup or runtime failure: the message printed to stderr and the
/// exit status.
struct Fatal {
    message: String,
    status: u8,
}

fn fatal(message: impl Into<String>) -> Fatal {
    Fatal {
        message: message.into(),
        status: 1,
    }
}

fn resolve_data_dir(data_dir: Option<PathBuf>) -> Result<PathBuf, Fatal> {
    match data_dir {
        Some(dir) => Ok(dir),
        None => cli::default_data_dir().map_err(|error| {
            fatal(format!(
                "Failed To Resolve The SWARM Data Directory: {error}"
            ))
        }),
    }
}

fn print_connect_url(args: &ConnectUrlArgs) -> ExitCode {
    let data_dir = match resolve_data_dir(args.data_dir.clone()) {
        Ok(dir) => dir,
        Err(fatal) => {
            eprintln!("{}", fatal.message);
            return ExitCode::FAILURE;
        }
    };
    match DaemonToken::load(&data_dir) {
        Ok(Some(token)) => {
            println!("{}", cli::connect_url(args.bind, &token));
            ExitCode::SUCCESS
        }
        Ok(None) => {
            eprintln!(
                "No Daemon Token In {} Yet. Start swarmd Once To Mint One.",
                data_dir.display()
            );
            ExitCode::FAILURE
        }
        Err(error) => {
            eprintln!("Failed To Read The Daemon Token: {error}");
            ExitCode::FAILURE
        }
    }
}

/// What the synchronous startup steps established.
struct Startup {
    data_dir: PathBuf,
    token: DaemonToken,
}

/// Startup steps 1-4 (see the crate doc), plus the `--serve-ui` bundle
/// check: blocking file work, run before the async runtime starts serving.
fn prepare(args: &ServeArgs) -> Result<Startup, Fatal> {
    ExposurePolicy::new(args.allow_plaintext_lan)
        .check_bind(args.bind.ip())
        .map_err(|refusal| fatal(format!("Refusing To Bind {}: {refusal}", args.bind)))?;
    let data_dir = resolve_data_dir(args.data_dir.clone())?;
    let loopback = args.bind.ip().to_canonical().is_loopback();

    create_private_dir(&data_dir).map_err(|error| {
        fatal(format!(
            "Failed To Create The SWARM Data Directory ({}): {error}",
            data_dir.display()
        ))
    })?;
    if let Err(error) = restrict_dir(&data_dir) {
        let message = format!(
            "Could Not Restrict The SWARM Data Directory ({}) To Its Owner: {error}",
            data_dir.display()
        );
        if !loopback {
            return Err(fatal(format!(
                "Refusing To Bind A Non-Loopback Address: {message}"
            )));
        }
        tracing::warn!("{message}");
    }

    // The gate runs BEFORE `load_or_create` can mint a token (see the crate
    // doc): a refused run must not create the file a second run would pass on.
    if !loopback {
        match DaemonToken::load(&data_dir) {
            Ok(Some(_)) => {}
            Ok(None) => {
                return Err(fatal(format!(
                    "Refusing To Bind A Non-Loopback Address Without A Valid Daemon Token. Run `swarmd` Once \
                    With The Default Loopback Bind First (It Mints The Token), Then Retry With --bind {}.",
                    args.bind
                )));
            }
            Err(error) => {
                return Err(fatal(format!(
                    "Refusing To Bind A Non-Loopback Address: Cannot Read The Daemon Token In {}: {error}",
                    data_dir.display()
                )));
            }
        }
    }
    let loaded = DaemonToken::load_or_create(&data_dir)
        .map_err(|error| fatal(format!("Failed To Establish The Daemon Token: {error}")))?;
    if let Err(error) = loaded.permissions {
        let message = format!(
            "Could Not Restrict The Daemon Token File To Its Owner: {error}. Fix Its \
             Permissions Or Delete It (A New Token Is Minted) Before Binding Non-Loopback."
        );
        if !loopback {
            return Err(fatal(format!(
                "Refusing To Bind A Non-Loopback Address: {message}"
            )));
        }
        tracing::warn!("{message}");
    }
    if loaded.minted {
        tracing::info!(data_dir = %data_dir.display(), "minted a new daemon token");
    }

    if let Some(dir) = &args.serve_ui {
        swarmd::serve_ui::check_bundle(dir).map_err(|error| {
            fatal(format!(
                "--serve-ui {}: No Web Bundle There ({error}). Build One With `pnpm build:web`.",
                dir.display()
            ))
        })?;
    }
    Ok(Startup {
        data_dir,
        token: loaded.token,
    })
}

/// Startup steps 5-6 (see the crate doc), then serves until a shutdown
/// signal and stops the runtime.
async fn serve(
    args: ServeArgs,
    Startup { data_dir, token }: Startup,
    signals: io::Result<impl Future<Output = &'static str> + Send + 'static>,
) -> Result<(), Fatal> {
    let listener = TcpListener::bind(args.bind).await.map_err(|error| {
        let hint = if error.kind() == io::ErrorKind::AddrInUse {
            " (Is Another swarmd Already Listening There?)"
        } else {
            ""
        };
        fatal(format!("Failed To Bind {}: {error}{hint}", args.bind))
    })?;
    let local_addr = listener
        .local_addr()
        .map_err(|error| fatal(format!("Failed To Read The Bound Address: {error}")))?;

    let config = RuntimeConfig {
        paths: Paths {
            data_dir: data_dir.clone(),
        },
        shell_name: "swarmd",
        bind: Some(local_addr.to_string()),
    };
    // No primary event consumer: there is no webview. Every client reads
    // the engine's broadcast fanout instead (see `swarmd::ws`).
    let runtime = tokio::task::spawn_blocking(move || Runtime::start(config, |_| {}))
        .await
        .map_err(|error| fatal(format!("Failed To Start The SWARM Runtime: {error}")))?
        .map_err(|error| match error {
            RuntimeStartError::Lock(error @ LockError::AlreadyRunning(_)) => Fatal {
                message: error.to_string(),
                status: EXIT_LOCKED,
            },
            RuntimeStartError::Lock(error) => fatal(error.to_string()),
            error => fatal(format!("Failed To Start The SWARM Runtime: {error}")),
        })?;

    let exposure = ExposurePolicy::new(args.allow_plaintext_lan);
    let state = AppState::new(
        &runtime,
        token.clone(),
        HostPolicy::new(args.allow_hosts),
        exposure,
        Limits::default(),
    );
    announce(local_addr, &token, args.data_dir.as_deref(), exposure);
    tracing::info!(
        bind = %local_addr,
        data_dir = %data_dir.display(),
        serves = %exposure,
        "swarmd started"
    );

    match signals {
        Ok(signal) => {
            let shutdown = state.shutdown_token();
            tokio::spawn(async move {
                let signal = signal.await;
                tracing::info!(signal, "shutting down");
                shutdown.cancel();
            });
        }
        // Without signal handling the daemon still runs; a service
        // manager's stop then kills it without a graceful shutdown.
        Err(error) => tracing::error!(%error, "cannot listen for shutdown signals"),
    }

    let served = swarmd::serve(listener, state.clone(), args.serve_ui.as_deref()).await;
    stop_runtime(&state, runtime).await;
    served.map_err(|error| fatal(format!("Server Error: {error}")))?;
    tracing::info!("swarmd stopped");
    Ok(())
}

/// The log filter for `rust_log`, else [`DEFAULT_LOG_FILTER`]. Whatever it asks
/// for, the WebSocket library stays at `debug`: at `trace` it prints every frame
/// whole, with the daemon token and the messages people send in it.
fn log_filter(rust_log: Option<&str>) -> tracing_subscriber::EnvFilter {
    use tracing_subscriber::EnvFilter;
    // A directive for one of its modules would win over the one added here.
    let asked = rust_log.map(|rust_log| {
        let others: Vec<_> = rust_log
            .split(',')
            .filter(|directive| !directive.trim_start().starts_with("tungstenite"))
            .collect();
        others.join(",")
    });
    asked
        .filter(|directives| !directives.is_empty())
        .and_then(|directives| EnvFilter::try_new(directives).ok())
        .unwrap_or_else(|| EnvFilter::new(DEFAULT_LOG_FILTER))
        .add_directive("tungstenite=debug".parse().expect("a valid directive"))
}

/// Logs to `log_file` (appended, never with color) or to stderr (colored
/// only on a terminal). `RUST_LOG` overrides [`DEFAULT_LOG_FILTER`]
/// ([`log_filter`]).
///
/// Lines are written by a dedicated thread, so logging from a Tokio worker
/// never waits on the disk. The returned guard owns that thread: dropping it
/// writes out every queued line. A panic is logged too, ahead of the default
/// hook's stderr report, because under the Windows task stderr goes nowhere.
fn init_tracing(log_file: Option<&Path>) -> io::Result<WorkerGuard> {
    use tracing_appender::non_blocking::NonBlockingBuilder;
    let filter = log_filter(std::env::var("RUST_LOG").ok().as_deref());
    let builder = || {
        NonBlockingBuilder::default()
            // Past 128,000 queued lines a logging thread waits for the
            // writer instead of dropping lines.
            .lossy(false)
            .thread_name("swarmd-log")
    };
    let subscriber = tracing_subscriber::fmt().with_env_filter(filter);
    let guard = match log_file {
        Some(path) => {
            let (writer, guard) = builder().finish(open_log_file(path)?);
            subscriber.with_ansi(false).with_writer(writer).init();
            guard
        }
        None => {
            let ansi = io::stderr().is_terminal();
            let (writer, guard) = builder().finish(io::stderr());
            subscriber.with_ansi(ansi).with_writer(writer).init();
            guard
        }
    };
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        tracing::error!("{info}");
        default_hook(info);
    }));
    Ok(guard)
}

/// Opens `path` for appending, creating it (private to the owner on Unix)
/// and its parent directories. A file past [`LOG_ROTATE_BYTES`] is moved to
/// `<path>.1` (`.1` appended to the whole file name) first.
fn open_log_file(path: &Path) -> io::Result<File> {
    if let Some(parent) = path.parent().filter(|parent| !parent.is_empty()) {
        std::fs::create_dir_all(parent)?;
    }
    if std::fs::metadata(path).is_ok_and(|meta| meta.len() > LOG_ROTATE_BYTES) {
        // Rotation runs before the data-directory lock, so a second instance
        // started with the same --log-file can rotate a running daemon's log;
        // a rename can also fail while another process holds the file open
        // without delete sharing, and appending to the oversized log is then
        // harmless.
        let _ = std::fs::rename(path, path.with_added_extension("1"));
    }
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

/// Creates the data directory (and missing parents): mode `0700` on Unix,
/// the inherited ACL on Windows.
fn create_private_dir(dir: &Path) -> io::Result<()> {
    cfg_select! {
        unix => {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)
        }
        _ => std::fs::create_dir_all(dir),
    }
}

/// Tightens an existing data directory to mode `0700` on Unix. On Windows it
/// does nothing and never fails: the directory keeps the ACL it inherits.
/// The default under `%APPDATA%` is private to the user; a `--data-dir`
/// elsewhere is neither restricted nor checked. Only the token file gets an
/// owner-only ACL there.
fn restrict_dir(
    #[cfg_attr(
        not(unix),
        expect(
            unused_variables,
            reason = "Windows leaves the data directory's inherited ACL as it is: private for the default under %APPDATA%, unchecked for a custom --data-dir"
        )
    )]
    dir: &Path,
) -> io::Result<()> {
    cfg_select! {
        unix => {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
        }
        _ => Ok(()),
    }
}

/// Prints the listening line (the tokenized connect URL on a terminal, and
/// otherwise the address plus the command that prints the URL), then the
/// status line naming the networks plaintext clients are served on.
fn announce(
    local_addr: SocketAddr,
    token: &DaemonToken,
    data_dir: Option<&Path>,
    exposure: ExposurePolicy,
) {
    if io::stdout().is_terminal() {
        println!(
            "SWARM Daemon Listening On {}",
            cli::connect_url(local_addr, token)
        );
    } else {
        let mut command = String::from("swarmd connect-url");
        // Writing to a String cannot fail.
        if local_addr != cli::DEFAULT_BIND {
            let _ = write!(command, " --bind {local_addr}");
        }
        if let Some(dir) = data_dir {
            let _ = write!(command, " --data-dir \"{}\"", dir.display());
        }
        println!(
            "SWARM Daemon Listening On {} (Run `{command}` For The Connect URL)",
            cli::base_url(local_addr)
        );
    }
    println!("{}", status_line(local_addr, exposure));
}

/// The startup status line: which networks plaintext clients can be served
/// on through this bind, naming the override when a wildcard bind leaves LAN
/// clients out. A loopback bind serves loopback only whatever the policy
/// allows, since no LAN peer can reach a loopback socket.
fn status_line(local_addr: SocketAddr, exposure: ExposurePolicy) -> String {
    let ip = local_addr.ip();
    let served = if classify(ip, Some(ip)) == Exposure::Loopback {
        ExposurePolicy::default()
    } else {
        exposure
    };
    let hint = if served.widest() == Exposure::Loopback && ip.is_unspecified() {
        " (LAN Clients Are Refused Without --allow-plaintext-lan)"
    } else {
        ""
    };
    format!("Serving Plaintext Clients On: {served}{hint}")
}

/// Installs the shutdown signal handlers. The returned future resolves on
/// the first shutdown request, including one delivered between installation
/// and the first poll, and names it.
fn shutdown_signal() -> io::Result<impl Future<Output = &'static str>> {
    cfg_select! {
        unix => {
            use tokio::signal::unix::{SignalKind, signal};
            let mut terminate = signal(SignalKind::terminate())?;
            let mut interrupt = signal(SignalKind::interrupt())?;
            Ok(async move {
                tokio::select! {
                    _ = terminate.recv() => "SIGTERM",
                    _ = interrupt.recv() => "SIGINT",
                }
            })
        }
        windows => {
            use tokio::signal::windows;
            let mut ctrl_c = windows::ctrl_c()?;
            let mut close = windows::ctrl_close()?;
            let mut logoff = windows::ctrl_logoff()?;
            let mut shutdown = windows::ctrl_shutdown()?;
            Ok(async move {
                tokio::select! {
                    _ = ctrl_c.recv() => "CTRL_C",
                    _ = close.recv() => "CTRL_CLOSE",
                    _ = logoff.recv() => "CTRL_LOGOFF",
                    _ = shutdown.recv() => "CTRL_SHUTDOWN",
                }
            })
        }
    }
}

/// Stops what the runtime started, after the server has stopped: every
/// worker first (through [`stop_worker`], so each agent session shuts down
/// and each worktree gets its usual disposition), then
/// [`Runtime::shutdown`], which stops the metrics loop, shuts down any
/// agent session still registered, drains the event writer and records
/// the exact head seq, so the next start continues without a seq gap.
/// Dropping the runtime at the end releases the single-instance lock.
async fn stop_runtime(state: &AppState, runtime: Runtime) {
    runtime.metrics_cancel.cancel();

    let ctx = state.ctx();
    let workers = ctx.registry.list_workers();
    if !workers.is_empty() {
        tracing::info!(count = workers.len(), "stopping workers");
        let kills = workers.into_iter().map(|worker| async move {
            if let Err(error) = stop_worker(ctx.clone(), worker.id).await {
                tracing::warn!(worker_id = %worker.id, %error, "failed to stop a worker during shutdown");
            }
        });
        if tokio::time::timeout(STOP_WORKERS_TIMEOUT, futures_util::future::join_all(kills))
            .await
            .is_err()
        {
            tracing::warn!("workers still stopping after the shutdown timeout");
        }
    }

    ctx.sink.emit(SwarmEvent::SystemLog(SystemLogPayload {
        level: "info".to_owned(),
        message: "SWARM Daemon Stopped.".to_owned(),
        target: "swarmd".to_owned(),
        timestamp: swarm_core::clock::unix_millis(),
    }));
    // Every persistent event recorded before this call is committed when
    // it returns, and everything else (the ephemeral log line above
    // included) is delivered: the drain waits for the writer's backlog.
    match runtime.shutdown(SESSION_SHUTDOWN_TIMEOUT).await {
        Ok(head_seq) => tracing::info!(head_seq, "the event log is final"),
        Err(error) => tracing::error!(%error, "the runtime did not shut down cleanly"),
    }
    drop(runtime);
}

#[cfg(test)]
mod tests {
    use swarm_core::agent::{
        AgentSession, AgentSessionSnapshot, BoxFuture, ExitSummary, PermissionDecision,
        PermissionId, SessionKey, TurnId, TurnInput,
    };
    use swarm_core::error::AppError;

    use super::*;

    /// A session that says how it was ended.
    struct Ended(tokio::sync::mpsc::UnboundedSender<&'static str>);

    impl Ended {
        fn end(&self, how: &'static str) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
            self.0.send(how).unwrap();
            Box::pin(async {
                Ok(ExitSummary {
                    exit_code: Some(0),
                    signal: None,
                })
            })
        }
    }

    impl AgentSession for Ended {
        fn session_key(&self) -> &SessionKey {
            unreachable!("nobody asks for its key")
        }
        fn snapshot(&self) -> Option<AgentSessionSnapshot> {
            None
        }
        fn send_turn(&self, _: TurnInput) -> BoxFuture<'_, Result<TurnId, AppError>> {
            unreachable!("nobody sends it a turn")
        }
        fn await_turn_completion(&self, _: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
            unreachable!("it has no turn")
        }
        fn cancel(&self, _: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
            unreachable!("it has no turn")
        }
        fn respond_permission(
            &self,
            _: PermissionId,
            _: PermissionDecision,
            _: Option<String>,
        ) -> BoxFuture<'_, Result<bool, AppError>> {
            unreachable!("it asks nothing")
        }
        fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
            self.end("shutdown")
        }
        fn kill(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
            self.end("kill")
        }
    }

    /// A daemon that stops ends its workers, but no editor or server that an
    /// agent's command detached: each session is shut down, not killed.
    #[tokio::test]
    async fn test_a_stopping_daemon_shuts_the_sessions_down_and_kills_none() {
        let dir = tempfile::tempdir().unwrap();
        let config = RuntimeConfig {
            paths: Paths {
                data_dir: dir.path().to_path_buf(),
            },
            shell_name: "swarmd",
            bind: None,
        };
        let token = DaemonToken::load_or_create(&config.paths.data_dir)
            .unwrap()
            .token;
        let runtime = tokio::task::spawn_blocking(move || Runtime::start(config, |_| {}))
            .await
            .unwrap()
            .unwrap();
        let state = AppState::new(
            &runtime,
            token,
            HostPolicy::new(std::iter::empty()),
            ExposurePolicy::default(),
            Limits::default(),
        );
        let ctx = state.ctx();
        let config = serde_json::json!({ "config": { "name": "w", "cwd": dir.path() } });
        let spawned = state
            .registry()
            .dispatch("spawn_worker", ctx.clone(), config);
        spawned.await.unwrap();
        let worker = ctx.registry.list_workers()[0].id;
        let (sent, mut ended) = tokio::sync::mpsc::unbounded_channel();
        let permit = ctx.agent_session_registry.begin_attach(worker).unwrap();
        permit.insert(std::sync::Arc::new(Ended(sent))).unwrap();
        drop(permit);

        stop_runtime(&state, runtime).await;

        assert_eq!(ended.try_recv(), Ok("shutdown"));
        assert!(ended.try_recv().is_err(), "it was ended once");
        assert_eq!(ctx.registry.list_workers().len(), 0);
    }

    /// The WebSocket library prints whole frames at `trace`: the daemon token
    /// in a `hello`, and every message a person sends.
    #[test]
    fn test_no_rust_log_puts_websocket_frames_in_the_log() {
        #[derive(Clone, Default)]
        struct Buf(std::sync::Arc<parking_lot::Mutex<Vec<u8>>>);
        impl io::Write for Buf {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                self.0.lock().extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        for rust_log in ["trace", "tungstenite=trace", "tungstenite::protocol=trace"] {
            let buf = Buf::default();
            let writer = buf.clone();
            let subscriber = tracing_subscriber::fmt()
                .with_env_filter(log_filter(Some(rust_log)))
                .with_writer(move || writer.clone())
                .finish();
            tracing::subscriber::with_default(subscriber, || {
                tracing::trace!(target: "tungstenite::protocol", "Received message secret");
                tracing::trace!(target: "tungstenite::protocol::frame", "writing frame secret");
                tracing::warn!(target: "tungstenite::protocol", "a warning");
            });
            let text = String::from_utf8(buf.0.lock().clone()).unwrap();
            assert!(!text.contains("secret"), "{rust_log}: {text}");
            assert!(text.contains("a warning"), "{rust_log}: {text}");
        }
    }

    /// A log past the rotation size moves to `<path>.1` on open and a fresh
    /// file starts; a small one is appended to in place.
    #[test]
    fn test_open_log_file_rotates_an_oversized_log() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("swarmd.log");
        File::create(&path)
            .unwrap()
            .set_len(LOG_ROTATE_BYTES + 1)
            .unwrap();
        drop(open_log_file(&path).unwrap());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
        let rotated = dir.path().join("swarmd.log.1");
        assert_eq!(
            std::fs::metadata(&rotated).unwrap().len(),
            LOG_ROTATE_BYTES + 1
        );

        std::fs::write(&path, b"line\n").unwrap();
        drop(open_log_file(&path).unwrap());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 5);
    }

    /// The startup status line names the policy, and the override hint
    /// appears only on a wildcard bind without --allow-plaintext-lan. A
    /// loopback bind names loopback only whatever the flag: no LAN peer can
    /// reach a loopback socket.
    #[test]
    fn test_status_line_names_what_is_served() {
        let addr = |raw: &str| raw.parse::<SocketAddr>().unwrap();
        let strict = ExposurePolicy::default();
        let lan = ExposurePolicy::new(true);
        assert_eq!(
            status_line(addr("127.0.0.1:8787"), strict),
            "Serving Plaintext Clients On: Loopback Only"
        );
        assert_eq!(
            status_line(addr("127.0.0.1:8787"), lan),
            "Serving Plaintext Clients On: Loopback Only"
        );
        assert_eq!(
            status_line(addr("0.0.0.0:8787"), strict),
            "Serving Plaintext Clients On: Loopback Only \
             (LAN Clients Are Refused Without --allow-plaintext-lan)"
        );
        for bind in ["0.0.0.0:8787", "[::]:8787", "192.168.1.5:8787"] {
            assert_eq!(
                status_line(addr(bind), lan),
                format!("Serving Plaintext Clients On: {lan}"),
                "{bind}"
            );
        }
    }

    /// A kill waits for session teardowns, never for a handshake (ADR-0040):
    /// up to two of an adapter's stdin-EOF graces, at most 3 s each
    /// (`SHUTDOWN_GRACE` in `claude_code.rs`, `graceful_exit` in `codex.rs`,
    /// neither public),
    /// one for an attach whose handshake finished as the close began
    /// (`AgentSessionRegistry::begin_close` waits for it) and one for the
    /// session registered before (`kill_worker`'s `take_session` and
    /// `shutdown`), up to 10 s for an abandoned attach's CLI to be reaped
    /// (`CHILD_REAP_WAIT` in `commands/worker.rs`, not public) and, for a
    /// Codex worker, up to 10 s for its home's children to be reaped
    /// (`HOME_RELEASE_WAIT` in `codex.rs`) and 200 ms to delete the home
    /// (`STOP_REMOVE_LIMIT` in `codex/home.rs`). A budget at or under that sum
    /// would abandon a kill mid-teardown and leave the worker's worktree
    /// unreconciled.
    #[test]
    fn test_stop_workers_timeout_covers_a_session_teardown_and_the_reap_waits() {
        const SESSION_TEARDOWN_GRACE: Duration = Duration::from_secs(3);
        const CHILD_REAP_WAIT: Duration = Duration::from_secs(10);
        const CODEX_HOME_RELEASE_WAIT: Duration = Duration::from_secs(10);
        const CODEX_HOME_REMOVE_LIMIT: Duration = Duration::from_millis(200);
        assert!(
            STOP_WORKERS_TIMEOUT
                > SESSION_TEARDOWN_GRACE
                    + SESSION_TEARDOWN_GRACE
                    + CHILD_REAP_WAIT
                    + CODEX_HOME_RELEASE_WAIT
                    + CODEX_HOME_REMOVE_LIMIT,
            "{STOP_WORKERS_TIMEOUT:?} leaves no room to tear a session down and wait for its reaps"
        );
    }
}
