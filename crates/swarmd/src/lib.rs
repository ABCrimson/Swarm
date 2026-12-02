//! The `swarmd` library: everything the `swarmd` binary (`src/main.rs`)
//! wires together, exposed as a library so the suites under `tests/` run a
//! real server against real WebSocket and TCP clients.
//!
//! - [`auth`]: the daemon token and the `Host`/`Origin` allow-list.
//! - [`cli`]: command-line parsing and the default data directory.
//! - [`exposure`]: the plaintext exposure gate, which judges a connection
//!   by both of its ends.
//! - [`ws`]: the `/ws` WebSocket transport (handshake, replay, live events,
//!   RPC).
//! - [`serve_ui`]: the optional `--serve-ui` static bundle.
//!
//! [`serve`] runs the HTTP server on a bound listener until the
//! [`AppState::shutdown_token`] is cancelled. It serves at most
//! [`Limits::max_open_connections`] HTTP connections at once, closes any
//! that sends no request head within [`Limits::header_read_timeout`], and
//! drops any whose socket has accepted no write for
//! [`Limits::write_stall_timeout`], whether or not the exposure gate would
//! serve that peer. After shutdown it waits (bounded by
//! [`Limits::drain_timeout`]) for every WebSocket connection to send its
//! `1001 Going Away` close and for in-flight RPCs to finish.

pub mod auth;
pub mod cli;
pub mod exposure;
pub mod serve_ui;
mod stall;
pub mod ws;

use std::io;
use std::net::SocketAddr;
use std::ops::Deref;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::serve::Listener;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::{Service as _, service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;
use tokio::time::{Instant, MissedTickBehavior};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

use swarm_core::commands::{Ctx, Registry};
use swarm_core::protocol::ServerCaps;
use swarm_core::runtime::Runtime;

use crate::auth::{DaemonToken, HostPolicy, Rejection};
use crate::exposure::{ExposurePolicy, Refusals};
use crate::stall::StallWatch;

/// How often a served HTTP connection checks whether its writes have been
/// blocked for longer than [`Limits::write_stall_timeout`].
const WRITE_STALL_CHECK: Duration = Duration::from_secs(1);

/// hyper's per-connection buffer cap: an incomplete request head that has
/// reached it is answered `431` and its connection closed (hyper checks it
/// between reads, so one read can carry a head past it and still be
/// served). hyper's default is about 400 KiB (`8192 + 4096 * 100`), so 512
/// connections each holding a partial head could pin some 200 MiB. At
/// 64 KiB, far above any head a browser or the CLI sends, a held head stays
/// under 64 KiB in a buffer of at most about 128 KiB (hyper reserves each
/// read's chunk, and the buffer grows by doubling), so they pin at most
/// about 64 MiB. It also caps hyper's write buffer, which only makes a large
/// response wait for the socket sooner.
const MAX_HTTP_BUFFER: usize = 64 * 1024;

/// Connection and message limits. [`Limits::default`] is what the daemon
/// runs with; tests shrink the timeouts.
#[derive(Clone, Debug)]
pub struct Limits {
    /// Authenticated WebSocket connections served at once. Advertised to
    /// clients in `ready`.
    pub max_connections: usize,
    /// WebSocket upgrades allowed to sit in the handshake (before a valid
    /// token) at once. Separate from [`Self::max_connections`], so
    /// unauthenticated sockets can never occupy an authenticated client's
    /// slot.
    pub max_pending_handshakes: usize,
    /// How many of those handshakes one remote client may hold, so a single
    /// remote host cannot keep the whole pool busy with idle sockets. An
    /// IPv4 client counts by its address, an IPv6 client by its `/64`.
    /// Loopback peers (every `ssh -L` tunnel and local reverse proxy client
    /// among them) have no per-address share: only the pool bounds them, so
    /// a local process can keep it full (see the [`ws`] module doc).
    pub max_pending_handshakes_per_peer: usize,
    /// Largest message, and largest single frame, a client may send.
    /// Advertised to clients in `ready`.
    pub max_message_bytes: usize,
    /// How long a client has, after the upgrade, to send `hello`.
    pub handshake_deadline: Duration,
    /// How long [`serve`] waits, after shutdown starts, for HTTP requests,
    /// WebSocket connections and in-flight RPCs to finish.
    pub drain_timeout: Duration,
    /// TCP connections served over HTTP at once: sockets that have not sent
    /// a request head yet, idle keep-alive connections, requests in flight
    /// and WebSocket upgrades not yet handed off. Counted from accept, so it
    /// bounds peers the exposure gate would refuse too; while it is full the
    /// accept loop waits for a slot and new clients queue in the kernel's
    /// listen backlog. Every peer address shares the one pool; nothing
    /// bounds one address's share. [`Self::header_read_timeout`] frees a
    /// slot held by a silent socket, [`Self::write_stall_timeout`] one whose
    /// socket has accepted no write for that long, and a request the
    /// exposure gate or the `Host`/`Origin` allow-list refuses is answered
    /// once with `Connection: close`, so its connection ends after that 403.
    /// A served peer keeps its slot for as long as it sends a request head
    /// within each header-read timeout and reads the answers, so one local process (or, with
    /// `--allow-plaintext-lan`, one LAN host) can hold every slot without
    /// the token, and Bearer clients and upgrades then wait in the backlog
    /// with everyone else. An upgraded WebSocket leaves this count once
    /// hyper hands its socket off; those are bounded by
    /// [`Self::max_connections`] plus [`Self::max_pending_handshakes`]
    /// instead. It must exceed that sum, so a full set of WebSocket
    /// sessions still leaves HTTP slots, and together with it stay well
    /// under Linux's default soft `RLIMIT_NOFILE` of 1024 (512 + 32 + 16 =
    /// 560 client sockets at the defaults), which leaves descriptors for
    /// worker pipes, git subprocesses, the event log and replay readers.
    /// macOS gives a shell a soft limit of 256, so on Unix the `swarmd`
    /// binary raises its own to 1024 at startup (`FD_SETSIZE`, which its
    /// children inherit; a soft limit already higher is kept), as far as
    /// the hard limit allows, and warns when the result is below those
    /// sockets plus a fixed 256, which does not grow with the worker count
    /// (about three descriptors per worker); the launchd agent
    /// (`service/dev.crimson.swarmd.plist`) also sets it to 1024. A program
    /// that calls [`serve`] itself raises its own.
    pub max_open_connections: usize,
    /// How long a connection may take to send a complete request head. The
    /// clock starts whenever hyper waits for a head: on a new socket and on
    /// an idle keep-alive connection, so each is closed (with no response)
    /// once this passes. It bounds the whole head, not the gaps between its
    /// bytes, and stops once the head is complete. It never runs while a
    /// request is in flight, while a response is still being written, or
    /// after a WebSocket upgrade.
    pub header_read_timeout: Duration,
    /// How long a connection's socket may accept no write before the
    /// connection is dropped, checked once a second (`WRITE_STALL_CHECK`):
    /// hyper has no write timeout, and while a response waits to be flushed
    /// it reads no new request head, so [`Self::header_read_timeout`] does
    /// not run. The clock starts when a write or flush finds the socket's
    /// send buffer full and stops when the next one goes through. The OS
    /// reports a socket writable again only once the peer has taken a share
    /// of that buffer, which the kernel may have grown to megabytes, so a
    /// peer reading slowly through a small receive window can be dropped
    /// too, not only one that stopped reading. 60 s by default, the same as
    /// nginx's `send_timeout`, which measures the same thing. It does not
    /// apply after a WebSocket upgrade; the WebSocket's own deadlines do.
    pub write_stall_timeout: Duration,
    /// How often an authenticated WebSocket is sent a WebSocket `Ping`, so
    /// a client that is still there answers with a `Pong` (browsers and
    /// tungstenite do so by themselves) even while it has nothing to say. A
    /// tick sends no ping while the previous one is unanswered or not yet
    /// reported flushed. Must be shorter than [`Self::liveness_timeout`].
    pub ping_interval: Duration,
    /// How long one batch of frames to an authenticated WebSocket may take
    /// to write, and, added to [`Self::ping_interval`], how long it may hold
    /// its slot without sending a frame (a `Pong` counts, from no earlier
    /// than when its ping was written): with the writer idle, its next ping
    /// goes out at most one interval after its last pong. An unanswered ping
    /// gets this long for its pong from when it was written, if that is
    /// later. Past either, the connection is dropped without a close frame,
    /// so a peer that vanished without a FIN, or that stopped reading (a
    /// suspended mobile browser, a client advertising a zero TCP window),
    /// gives its slot back, and RPC tasks waiting to queue a reply for it
    /// stop waiting. See "Liveness" in the [`ws`] module doc.
    pub liveness_timeout: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_connections: 32,
            max_pending_handshakes: 16,
            max_pending_handshakes_per_peer: 4,
            max_message_bytes: 2 * 1024 * 1024,
            handshake_deadline: Duration::from_secs(5),
            drain_timeout: Duration::from_secs(5),
            max_open_connections: 512,
            header_read_timeout: Duration::from_secs(10),
            write_stall_timeout: Duration::from_mins(1),
            ping_interval: Duration::from_secs(20),
            liveness_timeout: Duration::from_secs(40),
        }
    }
}

impl Limits {
    /// The caps advertised to clients in `ready`.
    pub fn caps(&self) -> ServerCaps {
        ServerCaps {
            max_frame_bytes: self.max_message_bytes,
            max_connections: self.max_connections,
            replay_page_size: ws::REPLAY_PAGE_SIZE,
        }
    }
}

/// Shared application state handed to every handler. Cloning is one
/// reference-count bump.
#[derive(Clone)]
pub struct AppState(Arc<Shared>);

/// The contents of [`AppState`].
pub struct Shared {
    pub(crate) ctx: Ctx,
    pub(crate) registry: Registry,
    pub(crate) token: DaemonToken,
    pub(crate) hosts: HostPolicy,
    /// Which networks a plaintext connection may cross.
    pub(crate) exposure: ExposurePolicy,
    pub(crate) limits: Limits,
    /// Permits for WebSocket upgrades still inside their handshake.
    pub(crate) handshakes: Arc<Semaphore>,
    /// The per-address share of those handshakes.
    pub(crate) peer_handshakes: Arc<ws::PeerHandshakes>,
    /// Permits for authenticated WebSocket connections.
    pub(crate) connections: Arc<Semaphore>,
    /// Cancelled once to stop the server and close every connection.
    pub(crate) shutdown: CancellationToken,
    /// Every WebSocket connection and in-flight RPC, so [`serve`] can wait
    /// for them after shutdown starts.
    pub(crate) tasks: TaskTracker,
    /// Throttles the warning lines for refusals a peer can trigger before it
    /// authenticates, one limiter per kind.
    pub(crate) refusals: Refusals,
}

impl Deref for AppState {
    type Target = Shared;

    fn deref(&self) -> &Shared {
        &self.0
    }
}

impl AppState {
    /// Builds the state for a live [`Runtime`].
    pub fn new(
        runtime: &Runtime,
        token: DaemonToken,
        hosts: HostPolicy,
        exposure: ExposurePolicy,
        limits: Limits,
    ) -> Self {
        Self(Arc::new(Shared {
            ctx: Ctx::from_runtime(runtime),
            registry: Registry::new(),
            token,
            hosts,
            exposure,
            handshakes: Arc::new(Semaphore::new(limits.max_pending_handshakes)),
            peer_handshakes: ws::PeerHandshakes::new(limits.max_pending_handshakes_per_peer),
            connections: Arc::new(Semaphore::new(limits.max_connections)),
            limits,
            shutdown: CancellationToken::new(),
            tasks: TaskTracker::new(),
            refusals: Refusals::default(),
        }))
    }

    /// The token that stops [`serve`]: cancelling it stops accepting
    /// connections and closes every WebSocket with `1001 Going Away`.
    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown.clone()
    }

    /// The command context every RPC runs against.
    pub fn ctx(&self) -> &Ctx {
        &self.ctx
    }

    /// The command registry RPCs are dispatched through.
    pub fn registry(&self) -> &Registry {
        &self.registry
    }
}

/// The addresses of one accepted TCP connection, attached to every request
/// as [`ConnectInfo`].
#[derive(Clone, Copy, Debug)]
pub struct ConnectionAddrs {
    /// The client's address.
    pub remote: SocketAddr,
    /// The local address the connection arrived on: the concrete interface
    /// address, even when the daemon is bound to a wildcard address. `None`
    /// if the OS could not report it.
    pub local: Option<SocketAddr>,
}

/// The daemon's listener: a [`TcpListener`] whose accepted connections have
/// Nagle's algorithm disabled (keystroke echoes and RPC results are small
/// frames it would hold back) and report both of their addresses.
struct DaemonListener(TcpListener);

impl Listener for DaemonListener {
    type Io = TcpStream;
    type Addr = ConnectionAddrs;

    async fn accept(&mut self) -> (TcpStream, ConnectionAddrs) {
        // axum's own accept loop, which backs off on errors like EMFILE.
        let (tcp, remote) = Listener::accept(&mut self.0).await;
        if let Err(error) = tcp.set_nodelay(true) {
            tracing::debug!(%error, "failed to set TCP_NODELAY on an accepted connection");
        }
        let local = tcp.local_addr().ok();
        (tcp, ConnectionAddrs { remote, local })
    }

    /// The bound address, as both halves (a listener has no peer).
    fn local_addr(&self) -> io::Result<ConnectionAddrs> {
        let local = self.0.local_addr()?;
        Ok(ConnectionAddrs {
            remote: local,
            local: Some(local),
        })
    }
}

/// Builds the router: `/ws`, plus the static bundle at `/` when
/// `serve_ui_dir` is given. Every route sits behind the exposure gate and
/// the `Host`/`Origin` allow-list.
pub fn router(state: AppState, serve_ui_dir: Option<&Path>) -> Router {
    let mut router = Router::new().route("/ws", get(ws::upgrade));
    if let Some(dir) = serve_ui_dir {
        router = router.merge(serve_ui::router(dir));
    }
    router
        .layer(middleware::from_fn_with_state(state.clone(), guard_host))
        .with_state(state)
}

/// Rejects, with 403, any request whose connection crosses a network the
/// [`ExposurePolicy`] does not serve, then any whose `Host` or `Origin` does
/// not name this daemon (see [`HostPolicy`]). Each refusal carries
/// `Connection: close` (see [`closing`]).
async fn guard_host(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let addrs = request
        .extensions()
        .get::<ConnectInfo<ConnectionAddrs>>()
        .map(|ConnectInfo(addrs)| *addrs);
    if let Some(refused) = exposure::refusal(state.exposure, addrs, &state.refusals.exposure) {
        return closing(refused);
    }
    let headers = request.headers();
    // A `Host` or `Origin` that is present but not visible ASCII is malformed, not missing.
    let host_unreadable = headers
        .get(header::HOST)
        .is_some_and(|value| value.to_str().is_err());
    let origin_unreadable = headers
        .get(header::ORIGIN)
        .is_some_and(|value| value.to_str().is_err());
    // An HTTP/1.1 request target in absolute form (`GET http://host/ HTTP/1.1`)
    // carries the authority in the URI instead of `Host`.
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .or_else(|| {
            request
                .uri()
                .authority()
                .map(|authority| authority.as_str())
        });
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    let checked = if host_unreadable {
        Err(Rejection::MalformedHost)
    } else if origin_unreadable {
        Err(Rejection::OriginNotAllowed)
    } else {
        state
            .hosts
            .check(addrs.and_then(|addrs| addrs.local), host, origin)
    };
    if let Err(rejection) = checked {
        if let Some(suppressed) = state.refusals.host_origin.next_line() {
            tracing::warn!(
                peer = ?addrs.map(|addrs| addrs.remote),
                host,
                origin,
                path = request.uri().path(),
                %rejection,
                suppressed,
                "request rejected by the Host/Origin allow-list"
            );
        }
        return closing((StatusCode::FORBIDDEN, rejection.to_string()).into_response());
    }
    next.run(request).await
}

/// `response` with `Connection: close`, so hyper turns keep-alive off and
/// ends the connection once it is written. A refused peer then holds its
/// connection slot for one small response, not until the write-stall check
/// in [`serve_router`] drops a connection whose answers it never reads.
fn closing(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("close"));
    response
}

/// Serves `state` on `listener` until [`AppState::shutdown_token`] is
/// cancelled, then drains: waits up to [`Limits::drain_timeout`] for HTTP
/// connections (see [`serve_router`]), and again for WebSocket connections
/// and in-flight RPCs.
///
/// # Errors
///
/// None in practice: accept errors are logged and retried (backing off for
/// a second when descriptors run out), and a failed connection ends only
/// that connection. The `io::Result` is the signature `main` matches on.
pub async fn serve(
    listener: TcpListener,
    state: AppState,
    serve_ui_dir: Option<&Path>,
) -> io::Result<()> {
    let app = router(state.clone(), serve_ui_dir);
    let limits = &state.limits;
    serve_router(listener, app, limits, &state.shutdown).await;

    // An upgraded WebSocket left the HTTP connection count when hyper handed
    // its socket off; each one saw the same token and is sending its close
    // frame.
    state.tasks.close();
    if tokio::time::timeout(limits.drain_timeout, state.tasks.wait())
        .await
        .is_err()
    {
        tracing::warn!(
            remaining = state.tasks.len(),
            "WebSocket connections or RPCs still running after the drain timeout"
        );
    }
    Ok(())
}

/// Serves `app` over HTTP/1.1 on `listener` until `shutdown` is cancelled,
/// then waits up to [`Limits::drain_timeout`] for the open HTTP connections
/// to finish. [`serve`] runs it with [`router`].
///
/// Each accepted connection is served by hyper's own HTTP/1 connection
/// builder ([`http1::Builder`]) with a [`TokioTimer`], so
/// [`Limits::header_read_timeout`] closes a socket that sends no complete
/// request head, and with upgrades, so `/ws` can take its socket over.
/// hyper has no write timeout and reads no new head while a response waits
/// to be flushed, so the socket is wrapped in a [`StallWatch`], and the
/// connection is dropped once its socket has accepted no write for
/// [`Limits::write_stall_timeout`] (checked every [`WRITE_STALL_CHECK`]),
/// while it is served and while it drains; after an upgrade the
/// WebSocket's own deadlines apply instead. At
/// most [`Limits::max_open_connections`] are served at once: the loop takes
/// a slot before it accepts, so while every slot is held it waits instead of
/// accepting and dropping. Every request carries its connection's
/// [`ConnectionAddrs`] as [`ConnectInfo`].
///
/// On shutdown the listener closes at once, so new connections are refused;
/// an idle keep-alive connection, or one that has sent nothing yet, closes;
/// a request in flight finishes and then its connection closes. A connection
/// still open when the drain timeout passes (a partial request head, until
/// its header-read timeout; a response its peer is not reading, until its
/// write-stall timeout; or a request still being handled) is left to end on
/// its own.
pub async fn serve_router(
    listener: TcpListener,
    app: Router,
    limits: &Limits,
    shutdown: &CancellationToken,
) {
    let mut http = http1::Builder::new();
    http.timer(TokioTimer::new())
        .header_read_timeout(limits.header_read_timeout)
        .max_buf_size(MAX_HTTP_BUFFER);
    let slots = Arc::new(Semaphore::new(limits.max_open_connections));
    let connections = TaskTracker::new();
    let mut listener = DaemonListener(listener);
    loop {
        let slot = tokio::select! {
            biased;
            () = shutdown.cancelled() => break,
            slot = Arc::clone(&slots).acquire_owned() => slot,
        };
        // `slots` is never closed, so this never breaks.
        let Ok(slot) = slot else { break };
        let (tcp, addrs) = tokio::select! {
            biased;
            () = shutdown.cancelled() => break,
            accepted = listener.accept() => accepted,
        };
        let routed = TowerToHyperService::new(app.clone());
        let service = service_fn(move |mut request: axum::http::Request<Incoming>| {
            request.extensions_mut().insert(ConnectInfo(addrs));
            routed.call(request)
        });
        let (tcp, stall) = StallWatch::new(tcp);
        let connection = http
            .serve_connection(TokioIo::new(tcp), service)
            .with_upgrades();
        let shutdown = shutdown.clone();
        let write_stall_limit = limits.write_stall_timeout;
        connections.spawn(async move {
            // Held until the connection ends or hyper hands an upgraded
            // socket off, whichever comes first.
            let _slot = slot;
            let mut connection = std::pin::pin!(connection);
            let mut stall_check =
                tokio::time::interval_at(Instant::now() + WRITE_STALL_CHECK, WRITE_STALL_CHECK);
            stall_check.set_missed_tick_behavior(MissedTickBehavior::Delay);
            let mut draining = false;
            let served = loop {
                tokio::select! {
                    served = connection.as_mut() => break served,
                    () = shutdown.cancelled(), if !draining => {
                        draining = true;
                        connection.as_mut().graceful_shutdown();
                    }
                    _ = stall_check.tick() => {
                        let blocked = stall.blocked_for(Instant::now());
                        if blocked.is_some_and(|blocked| blocked >= write_stall_limit) {
                            // Dropping the connection closes the socket.
                            tracing::debug!(
                                peer = %addrs.remote,
                                ?blocked,
                                "HTTP connection dropped: no write completed within the write-stall limit"
                            );
                            return;
                        }
                    }
                }
            };
            if let Err(error) = served {
                tracing::debug!(peer = %addrs.remote, %error, "HTTP connection ended with an error");
            }
        });
    }
    drop(listener);
    connections.close();
    if tokio::time::timeout(limits.drain_timeout, connections.wait())
        .await
        .is_err()
    {
        tracing::warn!(
            remaining = connections.len(),
            "HTTP connections still open after the drain timeout; stopping anyway"
        );
    }
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, Ipv4Addr};

    use swarm_core::Paths;
    use swarm_core::runtime::RuntimeConfig;
    use tokio_tungstenite::tungstenite;

    use super::*;
    use crate::exposure::{Exposure, classify};

    /// This machine's address on its default route, when that is private
    /// IPv4 (a CI runner's or WSL's interface). A UDP `connect` sends
    /// nothing; it only picks the route and the source address.
    fn private_interface_ip() -> Option<IpAddr> {
        let probe = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
        probe.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
        let ip = probe.local_addr().ok()?.ip();
        (classify(ip, Some(ip)) == Exposure::PrivateLan).then_some(ip)
    }

    /// The `/ws` upgrade runs the exposure gate itself: mounted without the
    /// router-wide [`guard_host`] layer, a private-LAN peer still gets the
    /// 403 and never takes a handshake permit.
    #[tokio::test]
    async fn test_ws_upgrade_refuses_unserved_peers_without_the_router_layer() {
        let Some(lan) = private_interface_ip() else {
            eprintln!("skipped: the default route has no private IPv4 source address");
            assert!(
                std::env::var_os("CI").is_none(),
                "CI runner has no private IPv4 source address; the LAN gate tests did not run"
            );
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let token = DaemonToken::load_or_create(dir.path()).unwrap().token;
        let listener = TcpListener::bind((lan, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let config = RuntimeConfig {
            paths: Paths {
                data_dir: dir.path().to_path_buf(),
            },
            shell_name: "swarmd",
            bind: Some(addr.to_string()),
        };
        let runtime = tokio::task::spawn_blocking(move || Runtime::start(config, |_| {}))
            .await
            .unwrap()
            .unwrap();
        let limits = Limits::default();
        let pool = limits.max_pending_handshakes;
        let state = AppState::new(
            &runtime,
            token,
            HostPolicy::new(std::iter::empty()),
            ExposurePolicy::default(),
            limits,
        );
        let app = Router::new()
            .route("/ws", get(ws::upgrade))
            .with_state(state.clone());
        let server = tokio::spawn({
            let state = state.clone();
            async move { serve_router(listener, app, &state.limits, &state.shutdown).await }
        });

        match tokio_tungstenite::connect_async(format!("ws://{addr}/ws")).await {
            Err(tungstenite::Error::Http(response)) => {
                assert_eq!(response.status().as_u16(), 403);
                assert_eq!(
                    String::from_utf8_lossy(response.body().as_deref().unwrap_or_default()),
                    "Plaintext Connections Over A Private LAN Need --allow-plaintext-lan."
                );
            }
            other => panic!("expected an HTTP rejection, got: {other:?}"),
        }
        assert_eq!(state.handshakes.available_permits(), pool);

        state.shutdown_token().cancel();
        server.await.unwrap();
        runtime.metrics_cancel.cancel();
    }
}
