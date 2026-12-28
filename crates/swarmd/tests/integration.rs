//! Integration tests: a real `swarmd` server driven by real clients.
//!
//! The first group runs the `swarmd` library in-process ([`swarmd::serve`]
//! on an ephemeral loopback port, exactly as `main` runs it) against
//! `tokio-tungstenite` WebSocket clients and a minimal HTTP/1.1 client. The
//! second group spawns the compiled binary, for what only `main` does:
//! argument handling, the exposure and non-loopback gates, the bound
//! address, the lock's exit status and signal-driven shutdown.

use std::assert_matches;
use std::io::{BufRead, BufReader, Read};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc as std_mpsc};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::SetOnce;
use tokio::task::JoinHandle;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::client::Request;
use tokio_tungstenite::tungstenite::protocol::frame::Frame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::{Data, OpCode};
use tokio_tungstenite::tungstenite::{self, Message as WsMessage};
use tokio_util::sync::DropGuard;

use swarm_core::Paths;
use swarm_core::agent::{
    AgentSession, AgentSessionSnapshot, AgentTurnStatus, BoxFuture, CancelGranularity,
    Capabilities, ExitSummary, OpenPermission, OpenTurn, PermissionDecision, PermissionId,
    ProviderId, SessionKey, TrustTier, TurnId, TurnInput,
};
use swarm_core::commands::{Ctx, Registry};
use swarm_core::error::AppError;
use swarm_core::events::{
    AgentPermissionRequestPayload, AgentPermissionResolvedPayload, AgentToolResultPayload,
    AgentTurnDispatchedPayload, AgentTurnSettledPayload, EventSink, Provenance, ResolvedBy,
    SwarmEvent, SystemLogPayload, WorkerKilledPayload,
};
use swarm_core::lock::LockError;
use swarm_core::protocol::{ClientFrame, PROTOCOL_VERSION, ServerFrame};
use swarm_core::runtime::{Runtime, RuntimeConfig, RuntimeStartError};
use swarm_core::worker::handle::{WorkerHandle, WorkerState};
use swarmd::auth::{AllowedHost, DaemonToken, HostPolicy};
use swarmd::exposure::{Exposure, ExposurePolicy};
use swarmd::{AppState, Limits};

type WsStream = tokio_tungstenite::WebSocketStream<MaybeTlsStream<TcpStream>>;

const WAIT: Duration = Duration::from_secs(10);

// ── In-process server ───────────────────────────────────────────────────

/// A server over its own data directory. Dropping it cancels the server;
/// [`TestServer::stop`] shuts it down completely and releases the lock.
struct TestServer {
    addr: SocketAddr,
    token: String,
    state: AppState,
    runtime: Runtime,
    server: JoinHandle<std::io::Result<()>>,
    data_dir: PathBuf,
    _cancel_on_drop: DropGuard,
    /// Declared last so it is removed after the runtime closes its files.
    temp_dir: Option<tempfile::TempDir>,
}

#[derive(Default)]
struct Options {
    limits: Limits,
    allow_hosts: Vec<&'static str>,
    serve_ui: Option<PathBuf>,
    /// The address to listen on (port `0`); loopback when `None`.
    bind: Option<IpAddr>,
    allow_plaintext_lan: bool,
}

impl TestServer {
    async fn start() -> Self {
        Self::start_with(Options::default()).await
    }

    async fn start_with(options: Options) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_path_buf();
        Self::start_in(data_dir, Some(dir), options).await
    }

    async fn start_in(data_dir: PathBuf, dir: Option<tempfile::TempDir>, options: Options) -> Self {
        let token = DaemonToken::load_or_create(&data_dir).unwrap().token;
        let bind = options.bind.unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let listener = TcpListener::bind((bind, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let runtime = start_runtime(&data_dir, addr).await;
        let hosts = HostPolicy::new(
            options
                .allow_hosts
                .iter()
                .map(|host| host.parse::<AllowedHost>().unwrap()),
        );
        let exposure = ExposurePolicy::new(options.allow_plaintext_lan);
        let state = AppState::new(&runtime, token.clone(), hosts, exposure, options.limits);
        let server = tokio::spawn({
            let state = state.clone();
            async move { swarmd::serve(listener, state, options.serve_ui.as_deref()).await }
        });
        Self {
            addr,
            token: token.as_str().to_owned(),
            _cancel_on_drop: state.shutdown_token().drop_guard(),
            state,
            runtime,
            server,
            data_dir,
            temp_dir: dir,
        }
    }

    fn ws_url(&self) -> String {
        format!("ws://{}/ws", self.addr)
    }

    /// Stops the server and drops the runtime, releasing the lock. Unlike
    /// `main` it neither stops workers nor waits for the event writer to
    /// flush, which these tests do not need.
    async fn stop(self) -> Option<tempfile::TempDir> {
        let Self {
            state,
            runtime,
            server,
            mut temp_dir,
            ..
        } = self;
        state.shutdown_token().cancel();
        server.await.unwrap().unwrap();
        runtime.metrics_cancel.cancel();
        drop(runtime);
        temp_dir.take()
    }
}

/// How long [`start_runtime`] keeps retrying a lock that is still held.
const LOCK_RETRY_DEADLINE: Duration = Duration::from_secs(5);

/// Starts the runtime on `data_dir`, retrying briefly while the
/// single-instance lock is still held.
///
/// A restart ([`TestServer::stop`], then [`TestServer::start_in`] on the same
/// directory) should always find `daemon.lock` free: dropping the runtime
/// unlocks it explicitly (`SingleInstanceLock`'s `Drop`), even while a
/// process that another test in this binary is spawning still shares its
/// open file description between fork and exec. The bounded retry is only a
/// safety net and hides no real leak: a lock held for the whole deadline
/// still fails the test.
async fn start_runtime(data_dir: &Path, addr: SocketAddr) -> Runtime {
    let deadline = Instant::now() + LOCK_RETRY_DEADLINE;
    loop {
        let config = RuntimeConfig {
            paths: Paths {
                data_dir: data_dir.to_path_buf(),
            },
            shell_name: "swarmd",
            bind: Some(addr.to_string()),
        };
        match Runtime::start(config, |_| {}) {
            Ok(runtime) => return runtime,
            Err(RuntimeStartError::Lock(LockError::AlreadyRunning(_)))
                if Instant::now() < deadline =>
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(error) => panic!("runtime should start on a free data dir: {error}"),
        }
    }
}

async fn connect(server: &TestServer) -> WsStream {
    connect_request(server.ws_url().into_client_request().unwrap()).await
}

async fn connect_request(request: Request) -> WsStream {
    tokio_tungstenite::connect_async(request)
        .await
        .expect("WS connect should succeed")
        .0
}

async fn send_frame(ws: &mut WsStream, frame: &ClientFrame) {
    ws.send(WsMessage::Text(
        serde_json::to_string(frame).unwrap().into(),
    ))
    .await
    .unwrap();
}

async fn hello(ws: &mut WsStream, last_seq: Option<u64>, token: Option<&str>) {
    send_frame(
        ws,
        &ClientFrame::Hello {
            last_seq,
            token: token.map(str::to_owned),
        },
    )
    .await;
}

/// Connects, authenticates cold, and consumes `ready` and `replayEnd`.
async fn attach(server: &TestServer) -> WsStream {
    let mut ws = connect(server).await;
    hello(&mut ws, None, Some(&server.token)).await;
    assert_matches!(
        next_frame(&mut ws).await,
        Inbound::Control(ServerFrame::Ready { .. })
    );
    assert_matches!(
        next_frame(&mut ws).await,
        Inbound::Control(ServerFrame::ReplayEnd { .. })
    );
    ws
}

/// The next text message, skipping ping/pong.
async fn recv_text(ws: &mut WsStream) -> String {
    loop {
        match tokio::time::timeout(WAIT, ws.next())
            .await
            .expect("timed out waiting for a WS message")
            .expect("stream ended unexpectedly")
            .expect("WS transport error")
        {
            WsMessage::Text(text) => return text.to_string(),
            WsMessage::Ping(_) | WsMessage::Pong(_) => {}
            other => panic!("unexpected non-text message: {other:?}"),
        }
    }
}

/// The close code the server ends the connection with, skipping any text
/// frames before it. `None` if the connection ended without a close frame.
async fn close_code(ws: &mut WsStream) -> Option<u16> {
    loop {
        match tokio::time::timeout(WAIT, ws.next())
            .await
            .expect("timed out waiting for the server to close")
        {
            Some(Ok(WsMessage::Close(frame))) => return frame.map(|frame| u16::from(frame.code)),
            Some(Ok(_)) => {}
            Some(Err(_)) | None => return None,
        }
    }
}

/// A server frame: control frames carry a `"frame"` tag; `event` frames are
/// the bare `DomainEvent` JSON (the same demux `wsTransport` performs).
#[derive(Debug)]
enum Inbound {
    Control(ServerFrame),
    Event(Value),
}

fn classify(raw: &str) -> Inbound {
    let value: Value = serde_json::from_str(raw).unwrap();
    if value.get("frame").is_some() {
        Inbound::Control(serde_json::from_value(value).unwrap())
    } else {
        Inbound::Event(value)
    }
}

async fn next_frame(ws: &mut WsStream) -> Inbound {
    classify(&recv_text(ws).await)
}

/// Sends one `rpc` and returns its `(ok, result, error)`, skipping events.
async fn rpc(
    ws: &mut WsStream,
    id: &str,
    cmd: &str,
    args: Value,
) -> (bool, Option<Value>, Option<Value>) {
    send_frame(
        ws,
        &ClientFrame::Rpc {
            id: id.to_owned(),
            cmd: cmd.to_owned(),
            args,
        },
    )
    .await;
    rpc_reply(ws, id).await
}

async fn rpc_reply(ws: &mut WsStream, id: &str) -> (bool, Option<Value>, Option<Value>) {
    loop {
        if let Inbound::Control(ServerFrame::RpcResult {
            id: reply,
            ok,
            result,
            error,
        }) = next_frame(ws).await
            && reply == id
        {
            return (ok, result, error);
        }
    }
}

/// The next event of type `wanted`, skipping every other frame.
async fn next_event(ws: &mut WsStream, wanted: &str) -> Value {
    loop {
        if let Inbound::Event(event) = next_frame(ws).await
            && event_type(&event) == Some(wanted)
        {
            return event;
        }
    }
}

fn event_type(event: &Value) -> Option<&str> {
    event["type"].as_str()
}

/// Minimal HTTP/1.1 GET: `(status, lowercase headers, body)`.
async fn http_get(
    addr: SocketAddr,
    path: &str,
    host: &str,
) -> (u16, Vec<(String, String)>, String) {
    http_get_with(addr, path, host, "").await
}

/// [`http_get`] with extra request header lines, each ending in `\r\n`.
async fn http_get_with(
    addr: SocketAddr,
    path: &str,
    host: &str,
    extra_headers: &str,
) -> (u16, Vec<(String, String)>, String) {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let request =
        format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n{extra_headers}Connection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    tokio::time::timeout(WAIT, stream.read_to_end(&mut raw))
        .await
        .unwrap()
        .unwrap();
    let raw = String::from_utf8_lossy_owned(raw);
    let (head, body) = raw.split_once("\r\n\r\n").unwrap();
    let mut lines = head.lines();
    let status = lines
        .next()
        .unwrap()
        .split(' ')
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let headers = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    (status, headers, body.to_owned())
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

// ── Handshake and authentication ───────────────────────────────────────

/// Cold attach: `ready` at the log head, then `replayEnd` at that same head
/// with no events between them. `serverSeq` is the head, which counts
/// ephemeral events too (the metrics loop may already have emitted a
/// `system_metrics`), so a fresh data directory is shown empty by its
/// persisted log, not by `serverSeq == 0`.
#[tokio::test]
async fn test_cold_attach_yields_ready_then_replay_end() {
    let server = TestServer::start().await;
    let mut ws = connect(&server).await;
    hello(&mut ws, None, Some(&server.token)).await;

    let head = match next_frame(&mut ws).await {
        Inbound::Control(ServerFrame::Ready {
            server_seq,
            version,
            caps,
        }) => {
            assert_eq!(version, PROTOCOL_VERSION);
            assert_eq!(caps.max_frame_bytes, Limits::default().max_message_bytes);
            assert_eq!(caps.max_connections, Limits::default().max_connections);
            server_seq
        }
        _ => panic!("expected ready first"),
    };
    match next_frame(&mut ws).await {
        Inbound::Control(ServerFrame::ReplayEnd { seq }) => {
            assert_eq!(seq, head, "a cold attach starts at the head");
        }
        _ => panic!("expected replayEnd second"),
    }

    let (ok, result, error) =
        rpc(&mut ws, "persisted", "events_since", json!({"afterSeq": 0})).await;
    assert!(ok, "events_since failed: {error:?}");
    assert_eq!(
        result,
        Some(json!([])),
        "a fresh data directory has no persisted events"
    );
}

/// A valid `Authorization: Bearer` header authenticates the connection;
/// `hello` then needs no token.
#[tokio::test]
async fn test_bearer_header_authenticates_without_a_hello_token() {
    let server = TestServer::start().await;
    let mut request = server.ws_url().into_client_request().unwrap();
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {}", server.token).parse().unwrap(),
    );
    let mut ws = connect_request(request).await;
    hello(&mut ws, None, None).await;
    assert_matches!(
        next_frame(&mut ws).await,
        Inbound::Control(ServerFrame::Ready { .. })
    );
}

/// A wrong token is refused with close code 4401 and no `ready`.
#[tokio::test]
async fn test_wrong_token_is_closed_with_4401() {
    let server = TestServer::start().await;
    let mut ws = connect(&server).await;
    hello(&mut ws, None, Some("definitely-not-the-real-token")).await;
    assert_eq!(
        close_code(&mut ws).await,
        Some(swarmd::ws::CLOSE_UNAUTHORIZED)
    );

    // A wrong Bearer header is no better.
    let mut request = server.ws_url().into_client_request().unwrap();
    request
        .headers_mut()
        .insert("Authorization", "Bearer wrong".parse().unwrap());
    let mut ws = connect_request(request).await;
    hello(&mut ws, None, None).await;
    assert_eq!(
        close_code(&mut ws).await,
        Some(swarmd::ws::CLOSE_UNAUTHORIZED)
    );
}

/// A connection that never sends `hello` is closed with 1008 once the
/// handshake deadline passes, Bearer-authenticated or not.
#[tokio::test]
async fn test_missing_hello_is_closed_with_1008() {
    let server = TestServer::start_with(Options {
        limits: Limits {
            handshake_deadline: Duration::from_millis(200),
            ..Limits::default()
        },
        ..Options::default()
    })
    .await;
    let mut ws = connect(&server).await;
    assert_eq!(close_code(&mut ws).await, Some(1008));

    let mut request = server.ws_url().into_client_request().unwrap();
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {}", server.token).parse().unwrap(),
    );
    let mut ws = connect_request(request).await;
    assert_eq!(close_code(&mut ws).await, Some(1008));
}

/// A first message that is not a valid `hello` is closed with 1008 at once,
/// without waiting for the handshake deadline.
#[tokio::test]
async fn test_invalid_first_message_is_closed_with_1008() {
    let server = TestServer::start_with(Options {
        limits: Limits {
            handshake_deadline: Duration::from_mins(1),
            ..Limits::default()
        },
        ..Options::default()
    })
    .await;
    let first_messages = [
        WsMessage::Text("not json".into()),
        WsMessage::Text(r#"{"frame":"rpc","id":"1","cmd":"list_workers","args":{}}"#.into()),
        WsMessage::Binary(vec![1, 2, 3].into()),
    ];
    for message in first_messages {
        let mut ws = connect(&server).await;
        ws.send(message.clone()).await.unwrap();
        assert_eq!(close_code(&mut ws).await, Some(1008), "{message:?}");
    }
}

// ── Host / Origin ───────────────────────────────────────────────────────

fn upgrade_status(result: Result<impl std::fmt::Debug, tungstenite::Error>) -> u16 {
    match result {
        Err(tungstenite::Error::Http(response)) => response.status().as_u16(),
        other => panic!("expected an HTTP rejection, got: {other:?}"),
    }
}

/// A cross-origin browser page is refused before the upgrade.
#[tokio::test]
async fn test_cross_origin_upgrade_is_refused_with_403() {
    let server = TestServer::start().await;
    let mut request = server.ws_url().into_client_request().unwrap();
    request
        .headers_mut()
        .insert("Origin", "https://attacker.example.com".parse().unwrap());
    assert_eq!(
        upgrade_status(tokio_tungstenite::connect_async(request).await),
        403
    );
}

/// An `Origin` that is not visible ASCII is refused, not treated as absent.
#[tokio::test]
async fn test_unreadable_origin_is_refused_with_403() {
    let server = TestServer::start().await;
    let mut request = server.ws_url().into_client_request().unwrap();
    request.headers_mut().insert(
        "Origin",
        tungstenite::http::HeaderValue::from_bytes(b"http://\xff").unwrap(),
    );
    assert_eq!(
        upgrade_status(tokio_tungstenite::connect_async(request).await),
        403
    );
}

/// DNS rebinding: a foreign `Host` is refused even on a loopback socket.
#[tokio::test]
async fn test_foreign_host_header_is_refused_with_403() {
    let server = TestServer::start().await;
    let mut request = server.ws_url().into_client_request().unwrap();
    request.headers_mut().insert(
        "Host",
        format!("evil.example.com:{}", server.addr.port())
            .parse()
            .unwrap(),
    );
    assert_eq!(
        upgrade_status(tokio_tungstenite::connect_async(request).await),
        403
    );
}

/// A `Host` that is not visible ASCII is malformed: the guard must not fall
/// back to the absolute-form request target, which names this daemon.
#[tokio::test]
async fn test_non_ascii_host_header_is_refused_as_malformed() {
    let server = TestServer::start().await;
    let mut request = format!("GET http://{}/ws HTTP/1.1\r\nHost: ", server.addr).into_bytes();
    request.push(0xff);
    request.extend_from_slice(b"\r\nConnection: close\r\n\r\n");
    let mut stream = TcpStream::connect(server.addr).await.unwrap();
    stream.write_all(&request).await.unwrap();
    let mut raw = Vec::new();
    tokio::time::timeout(WAIT, stream.read_to_end(&mut raw))
        .await
        .unwrap()
        .unwrap();
    let raw = String::from_utf8_lossy(&raw);
    let (head, body) = raw.split_once("\r\n\r\n").unwrap();
    assert!(head.starts_with("HTTP/1.1 403 "), "{head}");
    assert_eq!(body, "Malformed Host Header.");
}

// ── Exposure gate ───────────────────────────────────────────────────────

/// This machine's address on its default route, when that is private IPv4
/// (a CI runner's or WSL's interface). A UDP `connect` sends nothing; it
/// only picks the route and the source address.
fn private_interface_ip() -> Option<IpAddr> {
    let probe = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    probe.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    let ip = probe.local_addr().ok()?.ip();
    (swarmd::exposure::classify(ip, Some(ip)) == Exposure::PrivateLan).then_some(ip)
}

/// A peer reaching the daemon over a private LAN, both ends on this
/// machine's private interface, is refused with 403 on `/ws` (a valid
/// Bearer header included) and on `--serve-ui` routes until the daemon
/// runs with `--allow-plaintext-lan`, and is then served.
#[tokio::test]
async fn test_plaintext_lan_peers_need_the_override() {
    let Some(lan) = private_interface_ip() else {
        eprintln!("skipped: the default route has no private IPv4 source address");
        assert!(
            std::env::var_os("CI").is_none(),
            "CI runner has no private IPv4 source address; the LAN gate tests did not run"
        );
        return;
    };
    let bundle = web_bundle();
    let strict = TestServer::start_with(Options {
        bind: Some(lan),
        serve_ui: Some(bundle.path().to_path_buf()),
        ..Options::default()
    })
    .await;
    let lan_refusal = "Plaintext Connections Over A Private LAN Need --allow-plaintext-lan.";
    assert_eq!(
        refusal(tokio_tungstenite::connect_async(strict.ws_url()).await),
        (403, lan_refusal.to_owned())
    );
    let mut bearer = strict.ws_url().into_client_request().unwrap();
    bearer.headers_mut().insert(
        "Authorization",
        format!("Bearer {}", strict.token).parse().unwrap(),
    );
    assert_eq!(
        refusal(tokio_tungstenite::connect_async(bearer).await),
        (403, lan_refusal.to_owned())
    );
    let (status, _, body) = http_get(strict.addr, "/", &strict.addr.to_string()).await;
    assert_eq!((status, body.as_str()), (403, lan_refusal));
    strict.stop().await;

    let served = TestServer::start_with(Options {
        bind: Some(lan),
        allow_plaintext_lan: true,
        ..Options::default()
    })
    .await;
    let _ws = attach(&served).await;
}

/// Loopback aliases of the bound address and `--allow-host` names (a
/// reverse proxy's public origin) are accepted.
#[tokio::test]
async fn test_loopback_aliases_and_allowed_hosts_are_accepted() {
    let server = TestServer::start_with(Options {
        allow_hosts: vec!["swarm.example.com"],
        ..Options::default()
    })
    .await;
    for (host, origin) in [
        (format!("localhost:{}", server.addr.port()), None),
        (
            server.addr.to_string(),
            Some(format!("http://localhost:{}", server.addr.port())),
        ),
        (
            "swarm.example.com".to_owned(),
            Some("https://swarm.example.com".to_owned()),
        ),
    ] {
        let mut request = server.ws_url().into_client_request().unwrap();
        request.headers_mut().insert("Host", host.parse().unwrap());
        if let Some(origin) = &origin {
            request
                .headers_mut()
                .insert("Origin", origin.parse().unwrap());
        }
        let mut ws = connect_request(request).await;
        hello(&mut ws, None, Some(&server.token)).await;
        assert_matches!(
            next_frame(&mut ws).await,
            Inbound::Control(ServerFrame::Ready { .. }),
            "{host} / {origin:?}"
        );
    }
}

// ── Limits ──────────────────────────────────────────────────────────────

/// Authenticated connections beyond the cap get 503; sockets that never
/// authenticate do not use up a slot.
#[tokio::test]
async fn test_connection_limit_counts_only_authenticated_clients() {
    let server = TestServer::start_with(Options {
        limits: Limits {
            max_connections: 1,
            ..Limits::default()
        },
        ..Options::default()
    })
    .await;

    // Unauthenticated sockets idling in their handshake.
    let mut idle = Vec::new();
    for _ in 0..3 {
        idle.push(connect(&server).await);
    }
    let _first = attach(&server).await;

    let refused = tokio_tungstenite::connect_async(server.ws_url()).await;
    assert_eq!(upgrade_status(refused), 503);
}

/// Pending handshakes have their own, smaller pool.
#[tokio::test]
async fn test_pending_handshakes_are_capped() {
    let server = TestServer::start_with(Options {
        limits: Limits {
            max_pending_handshakes: 2,
            ..Limits::default()
        },
        ..Options::default()
    })
    .await;
    let _a = connect(&server).await;
    let _b = connect(&server).await;
    let refused = tokio_tungstenite::connect_async(server.ws_url()).await;
    assert_eq!(upgrade_status(refused), 503);
}

/// The status and body of a refused upgrade.
fn refusal(result: Result<impl std::fmt::Debug, tungstenite::Error>) -> (u16, String) {
    match result {
        Err(tungstenite::Error::Http(response)) => (
            response.status().as_u16(),
            String::from_utf8_lossy(response.body().as_deref().unwrap_or_default()).into_owned(),
        ),
        other => panic!("expected an HTTP rejection, got: {other:?}"),
    }
}

/// Loopback clients (every client of a local TLS proxy or `ssh -L` tunnel)
/// are bounded by the handshake pool only, never by the per-address share,
/// which would otherwise lump all of them into one small bucket. The
/// per-address share for remote peers is unit-tested in `ws/admission.rs`.
#[tokio::test]
async fn test_loopback_handshakes_are_not_capped_per_address() {
    let server = TestServer::start_with(Options {
        limits: Limits {
            max_pending_handshakes: 4,
            max_pending_handshakes_per_peer: 1,
            ..Limits::default()
        },
        ..Options::default()
    })
    .await;
    let mut idle = Vec::new();
    for _ in 0..3 {
        idle.push(connect(&server).await);
    }
    let mut ws = connect(&server).await;
    hello(&mut ws, None, Some(&server.token)).await;
    assert_matches!(
        next_frame(&mut ws).await,
        Inbound::Control(ServerFrame::Ready { .. })
    );

    // The pool still applies.
    idle.push(connect(&server).await);
    let (status, body) = refusal(tokio_tungstenite::connect_async(server.ws_url()).await);
    assert_eq!(status, 503);
    assert_eq!(body, "Too Many Pending Connections.");
}

/// A valid Bearer header needs no handshake permit, so idle unauthenticated
/// sockets filling the pool cannot lock a real client out.
#[tokio::test]
async fn test_bearer_client_skips_a_full_handshake_pool() {
    let server = TestServer::start_with(Options {
        limits: Limits {
            max_pending_handshakes: 1,
            ..Limits::default()
        },
        ..Options::default()
    })
    .await;
    let _idle = connect(&server).await;
    let (status, body) = refusal(tokio_tungstenite::connect_async(server.ws_url()).await);
    assert_eq!(status, 503);
    assert_eq!(body, "Too Many Pending Connections.");

    let mut request = server.ws_url().into_client_request().unwrap();
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {}", server.token).parse().unwrap(),
    );
    let mut ws = connect_request(request).await;
    hello(&mut ws, None, None).await;
    assert_matches!(
        next_frame(&mut ws).await,
        Inbound::Control(ServerFrame::Ready { .. })
    );
}

/// Asserts the server ends the connection without sending any frame (no
/// `ready`).
async fn assert_closed_without_ready(ws: &mut WsStream) {
    loop {
        match tokio::time::timeout(WAIT, ws.next())
            .await
            .expect("timed out waiting for the server to close")
        {
            Some(Ok(WsMessage::Text(text))) => panic!("expected no frame, got {text}"),
            Some(Ok(WsMessage::Close(_)) | Err(_)) | None => return,
            Some(Ok(_)) => {}
        }
    }
}

/// A message over the cap is refused before authentication, whether it
/// arrives as one frame or fragmented into frames that are each under the
/// cap. The payload is a VALID `hello` padded past the cap: accepting it
/// would authenticate the connection and answer `ready`.
#[tokio::test]
async fn test_oversized_messages_are_refused_before_authentication() {
    let server = TestServer::start_with(Options {
        limits: Limits {
            max_message_bytes: 64 * 1024,
            ..Limits::default()
        },
        ..Options::default()
    })
    .await;
    let padded_hello = json!({
        "frame": "hello",
        "lastSeq": null,
        "token": server.token,
        "padding": "x".repeat(80 * 1024),
    })
    .to_string();

    let mut ws = connect(&server).await;
    let _ = ws.send(WsMessage::Text(padded_hello.clone().into())).await;
    assert_closed_without_ready(&mut ws).await;

    let (head, tail) = padded_hello.split_at(padded_hello.len() / 2);
    let mut ws = connect(&server).await;
    for (part, opcode, last) in [(head, Data::Text, false), (tail, Data::Continue, true)] {
        let frame = Frame::message(part.as_bytes().to_vec(), OpCode::Data(opcode), last);
        let _ = ws.send(WsMessage::Frame(frame)).await;
    }
    assert_closed_without_ready(&mut ws).await;
}

// ── Replay and ordering ─────────────────────────────────────────────────

/// Replay exact: a client that disconnects mid-stream and reconnects with
/// `lastSeq` ends up with exactly the sequence an always-connected client
/// saw, no duplicates and no gaps.
///
/// Both collectors count only `session_created`, the one event type this
/// test produces: the metrics loop's ephemeral `system_metrics` ticks
/// interleave at timing-dependent points and are never replayed, so
/// counting every event would make the comparison depend on the runner's
/// speed.
#[tokio::test]
async fn test_reconnect_with_last_seq_replays_exactly_the_missed_events() {
    let server = TestServer::start().await;
    let mut client_b = attach(&server).await;
    let mut client_a = attach(&server).await;
    let mut driver = attach(&server).await;

    // One at a time: the per-connection RPC cap would reject a burst.
    for i in 0..30 {
        let (ok, _, error) = rpc(
            &mut driver,
            &format!("r{i}"),
            "create_session",
            json!({"name": format!("s{i}"), "config": {}}),
        )
        .await;
        assert!(ok, "create_session #{i} failed: {error:?}");
    }

    let mut b_seqs = Vec::new();
    while b_seqs.len() < 30 {
        if let Inbound::Event(event) = next_frame(&mut client_b).await
            && event_type(&event) == Some("session_created")
        {
            b_seqs.push(event["seq"].as_u64().unwrap());
        }
    }
    let mut a_seqs = Vec::new();
    while a_seqs.len() < 15 {
        if let Inbound::Event(event) = next_frame(&mut client_a).await
            && event_type(&event) == Some("session_created")
        {
            a_seqs.push(event["seq"].as_u64().unwrap());
        }
    }
    let last_seen = *a_seqs.last().unwrap();
    drop(client_a);

    let mut client_a = connect(&server).await;
    hello(&mut client_a, Some(last_seen), Some(&server.token)).await;
    assert_matches!(
        next_frame(&mut client_a).await,
        Inbound::Control(ServerFrame::Ready { .. })
    );
    loop {
        match next_frame(&mut client_a).await {
            Inbound::Event(event) if event_type(&event) == Some("session_created") => {
                a_seqs.push(event["seq"].as_u64().unwrap());
            }
            Inbound::Control(ServerFrame::ReplayEnd { .. }) => break,
            _ => {}
        }
    }
    assert_eq!(
        a_seqs, b_seqs,
        "live prefix + replayed tail must equal the always-connected sequence"
    );
}

/// Persistent and ephemeral events emitted interleaved arrive in strictly
/// increasing seq order, and no persistent event is dropped.
#[tokio::test]
async fn test_interleaved_persistent_and_ephemeral_events_arrive_in_seq_order() {
    let server = TestServer::start().await;
    let mut ws = attach(&server).await;

    const N: usize = 200;
    for i in 0..N {
        let event = if i % 2 == 0 {
            SwarmEvent::SystemLog(SystemLogPayload {
                level: "info".to_owned(),
                message: format!("tick {i}"),
                target: "test".to_owned(),
                timestamp: 0,
            })
        } else {
            SwarmEvent::WorkerKilled(WorkerKilledPayload {
                worker_id: uuid::Uuid::new_v4(),
            })
        };
        server.runtime.sink.emit(event);
    }

    let mut persistent = 0;
    let mut seqs = Vec::new();
    while persistent < N / 2 {
        if let Inbound::Event(event) = next_frame(&mut ws).await {
            seqs.push(event["seq"].as_u64().unwrap());
            if event_type(&event) == Some("worker_killed") {
                persistent += 1;
            }
        }
    }
    assert!(
        seqs.is_sorted_by(|a, b| a < b),
        "out-of-order seqs: {seqs:?}"
    );
}

/// Persisted history survives a daemon restart: a client reattaching to the
/// restarted daemon with its `lastSeq` receives exactly the events recorded
/// after it, even though they were recorded by another process lifetime.
#[tokio::test]
async fn test_reattach_after_restart_replays_events_recorded_by_the_new_daemon() {
    let first = TestServer::start().await;
    let data_dir = first.data_dir.clone();
    let token = first.token.clone();
    let mut client = attach(&first).await;
    let mut driver = attach(&first).await;
    for i in 0..3 {
        let (ok, _, error) = rpc(
            &mut driver,
            &format!("a{i}"),
            "create_session",
            json!({"name": format!("a{i}"), "config": {}}),
        )
        .await;
        assert!(ok, "{error:?}");
    }
    let mut seen = Vec::new();
    while seen.len() < 3 {
        if let Inbound::Event(event) = next_frame(&mut client).await
            && event_type(&event) == Some("session_created")
        {
            seen.push(event["seq"].as_u64().unwrap());
        }
    }
    let last_seen = *seen.last().unwrap();
    drop((driver, client));
    let dir = first.stop().await;

    let second = TestServer::start_in(data_dir, dir, Options::default()).await;
    assert_eq!(second.token, token, "the token survives the restart");
    let mut driver = attach(&second).await;
    for i in 0..2 {
        let (ok, _, error) = rpc(
            &mut driver,
            &format!("b{i}"),
            "create_session",
            json!({"name": format!("b{i}"), "config": {}}),
        )
        .await;
        assert!(ok, "{error:?}");
    }
    // An RPC answers before its event is persisted; the replay reads the
    // log, so wait for the writer before reattaching.
    second.runtime.engine.flush().await.unwrap();

    let mut ws = connect(&second).await;
    hello(&mut ws, Some(last_seen), Some(&token)).await;
    assert_matches!(
        next_frame(&mut ws).await,
        Inbound::Control(ServerFrame::Ready { .. })
    );
    let mut names = Vec::new();
    loop {
        match next_frame(&mut ws).await {
            Inbound::Event(event) => {
                assert!(
                    event["seq"].as_u64().unwrap() > last_seen,
                    "replayed an old event: {event}"
                );
                if event_type(&event) == Some("session_created") {
                    names.push(event["payload"]["name"].as_str().unwrap().to_owned());
                }
            }
            Inbound::Control(ServerFrame::ReplayEnd { .. }) => break,
            Inbound::Control(_) => {}
        }
    }
    assert_eq!(names, ["b0", "b1"]);
}

/// The browser client's `lastSeq` also counts ephemeral events, which
/// consume seqs but are never persisted. After a restart, events the new
/// daemon records must still sort after everything the client saw.
#[tokio::test]
async fn test_reattach_after_restart_with_an_ephemeral_tail_keeps_new_events() {
    let first = TestServer::start().await;
    let data_dir = first.data_dir.clone();
    let token = first.token.clone();
    let mut ws = attach(&first).await;
    let (ok, _, _) = rpc(
        &mut ws,
        "a",
        "create_session",
        json!({"name": "a", "config": {}}),
    )
    .await;
    assert!(ok);
    for i in 0..5 {
        first
            .runtime
            .sink
            .emit(SwarmEvent::SystemLog(SystemLogPayload {
                level: "info".to_owned(),
                message: format!("tail {i}"),
                target: "test".to_owned(),
                timestamp: 0,
            }));
    }
    let mut last_seen = 0;
    let mut tail = 0;
    while tail < 5 {
        if let Inbound::Event(event) = next_frame(&mut ws).await {
            last_seen = last_seen.max(event["seq"].as_u64().unwrap());
            if event_type(&event) == Some("system_log") && event["payload"]["target"] == "test" {
                tail += 1;
            }
        }
    }
    drop(ws);
    let dir = first.stop().await;

    let second = TestServer::start_in(data_dir, dir, Options::default()).await;
    let mut driver = attach(&second).await;
    let (ok, _, _) = rpc(
        &mut driver,
        "b",
        "create_session",
        json!({"name": "b", "config": {}}),
    )
    .await;
    assert!(ok);
    // An RPC answers before its event is persisted; the replay reads the
    // log, so wait for the writer before reattaching.
    second.runtime.engine.flush().await.unwrap();

    let mut ws = connect(&second).await;
    hello(&mut ws, Some(last_seen), Some(&token)).await;
    let mut names = Vec::new();
    loop {
        match next_frame(&mut ws).await {
            Inbound::Event(event) if event_type(&event) == Some("session_created") => {
                names.push(event["payload"]["name"].as_str().unwrap().to_owned());
            }
            Inbound::Control(ServerFrame::ReplayEnd { .. }) => break,
            _ => {}
        }
    }
    assert_eq!(
        names,
        ["b"],
        "the event recorded after the restart must be replayed"
    );
}

// ── RPC ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn test_rpc_round_trip_list_workers() {
    let server = TestServer::start().await;
    let mut ws = attach(&server).await;
    let (ok, result, error) = rpc(&mut ws, "abc", "list_workers", json!({})).await;
    assert!(ok, "list_workers failed: {error:?}");
    assert_eq!(result, Some(json!([])));
}

/// A provider session blocked on one question, as an adapter's would be.
struct AskingSession {
    listed: AgentSessionSnapshot,
    answers: tokio::sync::mpsc::UnboundedSender<(String, PermissionDecision)>,
    answered: AtomicBool,
}

impl AgentSession for AskingSession {
    fn session_key(&self) -> &SessionKey {
        &self.listed.session_key
    }
    fn snapshot(&self) -> Option<AgentSessionSnapshot> {
        let mut now = self.listed.clone();
        if self.answered.load(Ordering::SeqCst) {
            now.open_permissions.clear();
        }
        Some(now)
    }
    fn send_turn(&self, _turn: TurnInput) -> BoxFuture<'_, Result<TurnId, AppError>> {
        Box::pin(async { Err(AppError::AgentSessionBusy) })
    }
    fn await_turn_completion(&self, _turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async { Ok(()) })
    }
    fn cancel(&self, _turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async { Ok(()) })
    }
    fn respond_permission(
        &self,
        request: PermissionId,
        decision: PermissionDecision,
        _note: Option<String>,
    ) -> BoxFuture<'_, Result<bool, AppError>> {
        self.answered.store(true, Ordering::SeqCst);
        let _ = self.answers.send((request, decision));
        Box::pin(async { Ok(true) })
    }
    fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
        Box::pin(async {
            Ok(ExitSummary {
                exit_code: Some(0),
                signal: None,
            })
        })
    }
}

/// A question asked before a browser attached is on that browser's list, with
/// the seq that finds its event, and its answer reaches the session. The
/// first browser's next list no longer names it.
#[tokio::test]
async fn test_a_client_that_attaches_late_lists_and_answers_an_open_question() {
    let server = TestServer::start().await;
    let mut first = attach(&server).await;
    let worker_id = uuid::Uuid::new_v4();
    let request = AgentPermissionRequestPayload {
        worker_id,
        turn_id: "t1".to_owned(),
        request_id: "r1".to_owned(),
        tool_use_id: Some("toolu-1".to_owned()),
        tool: "Bash".to_owned(),
        input: json!({ "command": "git push" }),
        suggested_decision: None,
        denial_subclass: None,
        message: None,
        expires_at_ms: None,
    };
    let seq = server
        .runtime
        .sink
        .emit_awaiting_seq(
            SwarmEvent::AgentPermissionRequest(request.clone()),
            Provenance::default(),
        )
        .await
        .expect("written");
    let (answers, mut answered) = tokio::sync::mpsc::unbounded_channel();
    let session = AskingSession {
        listed: AgentSessionSnapshot {
            worker_id,
            provider: ProviderId::ClaudeCode,
            session_key: "key".to_owned(),
            model: "opus".to_owned(),
            trust_tier: TrustTier::Standard,
            cwd: "/work".to_owned(),
            in_home: None,
            capabilities: Capabilities {
                partial_deltas: true,
                resume: true,
                native_cost: true,
                permission_modes: vec!["standard".to_owned()],
                cancel_granularity: CancelGranularity::Graceful,
                interrupt_midturn: false,
                worktree_aware: true,
                interactive_permissions: true,
            },
            started_at_ms: 1,
            turn: Some(OpenTurn {
                turn_id: "t1".to_owned(),
                started_at_ms: 2,
                cancelling: false,
            }),
            open_permissions: vec![OpenPermission {
                request_id: request.request_id,
                seq: Some(seq),
                turn_id: request.turn_id,
                tool_use_id: request.tool_use_id,
                tool: request.tool,
                input: request.input,
                input_truncated: false,
                message: None,
                asked_at_ms: 3,
                expires_at_ms: None,
            }],
        },
        answers,
        answered: AtomicBool::new(false),
    };
    server
        .runtime
        .agent_session_registry
        .begin_attach(worker_id)
        .expect("attachable")
        .insert(Arc::new(session))
        .expect("registered");

    let mut second = attach(&server).await;
    let (ok, list, error) = rpc(&mut second, "l", "list_agent_sessions", json!({})).await;
    assert!(ok, "{error:?}");
    let list = list.expect("a result");
    let question = &list["sessions"][0]["openPermissions"][0];
    assert_eq!(question["seq"], seq);
    assert_eq!(question["toolUseId"], "toolu-1");
    assert!(list["asOfSeq"].as_u64() >= Some(seq));

    // The seq finds the whole event.
    let (_, page, _) = rpc(
        &mut second,
        "e",
        "events_since",
        json!({ "afterSeq": seq - 1, "limit": 1 }),
    )
    .await;
    let event = &page.expect("a page")[0]["payload"];
    assert_eq!(event["requestId"], question["requestId"]);
    assert_eq!(event["toolUseId"], question["toolUseId"]);

    let (ok, _, error) = rpc(
        &mut second,
        "a",
        "agent_permission_respond",
        json!({ "workerId": worker_id, "requestId": question["requestId"], "decision": "allow" }),
    )
    .await;
    assert!(ok, "{error:?}");
    assert_eq!(
        answered.try_recv(),
        Ok(("r1".to_owned(), PermissionDecision::Allow)),
        "the session has the answer by the time the client has its reply"
    );
    let (_, list, _) = rpc(&mut first, "l", "list_agent_sessions", json!({})).await;
    assert_eq!(
        list.expect("a result")["sessions"][0]["openPermissions"],
        json!([])
    );
}

/// A provider session that writes what an adapter writes: it starts a turn
/// with one question, and the first answer ends the question and the turn.
struct TalkingSession {
    worker_id: uuid::Uuid,
    session_key: SessionKey,
    sink: EventSink,
    asked: Mutex<Option<TurnInput>>,
    answered: AtomicBool,
    settled: SetOnce<()>,
}

impl TalkingSession {
    fn new(worker_id: uuid::Uuid, sink: EventSink) -> Self {
        Self {
            worker_id,
            session_key: "talking".to_owned(),
            sink,
            asked: Mutex::new(None),
            answered: AtomicBool::new(false),
            settled: SetOnce::new(),
        }
    }

    /// The message's id, and the attribution of every event of its turn.
    fn origin(&self) -> (Option<uuid::Uuid>, Provenance) {
        let asked = self.asked.lock();
        let turn = asked.as_ref().expect("a turn was sent");
        let provenance = Provenance {
            origin_worker: None,
            cause_seq: turn.cause_seq,
        };
        (turn.request_id, provenance)
    }
}

impl AgentSession for TalkingSession {
    fn session_key(&self) -> &SessionKey {
        &self.session_key
    }
    fn snapshot(&self) -> Option<AgentSessionSnapshot> {
        None
    }
    fn send_turn(&self, turn: TurnInput) -> BoxFuture<'_, Result<TurnId, AppError>> {
        *self.asked.lock() = Some(turn);
        let (request_id, provenance) = self.origin();
        let turn_id = "t".to_owned();
        self.sink.emit_with(
            SwarmEvent::AgentTurnDispatched(AgentTurnDispatchedPayload {
                worker_id: self.worker_id,
                turn_id: turn_id.clone(),
                request_id,
            }),
            provenance.clone(),
        );
        self.sink.emit_with(
            SwarmEvent::AgentPermissionRequest(AgentPermissionRequestPayload {
                worker_id: self.worker_id,
                turn_id: turn_id.clone(),
                request_id: "q".to_owned(),
                tool_use_id: None,
                tool: "Bash".to_owned(),
                input: json!({ "command": "git push" }),
                suggested_decision: None,
                denial_subclass: None,
                message: None,
                expires_at_ms: None,
            }),
            provenance,
        );
        Box::pin(async { Ok(turn_id) })
    }
    fn await_turn_completion(&self, _turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async {
            self.settled.wait().await;
            Ok(())
        })
    }
    fn cancel(&self, _turn: TurnId) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async { Ok(()) })
    }
    fn respond_permission(
        &self,
        request: PermissionId,
        decision: PermissionDecision,
        note: Option<String>,
    ) -> BoxFuture<'_, Result<bool, AppError>> {
        if self.answered.swap(true, Ordering::SeqCst) {
            return Box::pin(async { Ok(false) });
        }
        let (request_id, provenance) = self.origin();
        self.sink.emit_with(
            SwarmEvent::AgentPermissionResolved(AgentPermissionResolvedPayload {
                worker_id: self.worker_id,
                turn_id: "t".to_owned(),
                request_id: request,
                decision: Some(decision),
                by: ResolvedBy::User,
                note,
            }),
            provenance.clone(),
        );
        self.sink.emit_with(
            SwarmEvent::AgentTurnSettled(AgentTurnSettledPayload {
                worker_id: self.worker_id,
                turn_id: "t".to_owned(),
                status: AgentTurnStatus::Ok,
                error: None,
                cost_usd: None,
                usage: None,
                duration_ms: 1,
                num_turns: None,
                cancelled: None,
                request_id,
            }),
            provenance,
        );
        let _ = self.settled.set(());
        Box::pin(async { Ok(true) })
    }
    fn shutdown(&self) -> BoxFuture<'_, Result<ExitSummary, AppError>> {
        Box::pin(async {
            Ok(ExitSummary {
                exit_code: Some(0),
                signal: None,
            })
        })
    }
}

/// What a client that was never there reads afterwards is the whole of it, in
/// order, each row naming the message it came from.
#[tokio::test]
async fn test_a_late_client_replays_a_turn_from_its_message_to_its_ending() {
    let server = TestServer::start().await;
    // `rpc` skips the events that come before its reply, so one client asks
    // and one listens.
    let (mut first, mut listening) = (attach(&server).await, attach(&server).await);
    let worker_id = uuid::Uuid::new_v4();
    let session = TalkingSession::new(worker_id, server.runtime.sink.clone());
    server
        .runtime
        .agent_session_registry
        .begin_attach(worker_id)
        .expect("attachable")
        .insert(Arc::new(session))
        .expect("registered");

    let send = json!({ "workerId": worker_id, "prompt": "Go", "clientRequestId": "mine" });
    let (ok, sent, error) = rpc(&mut first, "s", "agent_send_turn", send).await;
    assert!(ok, "{error:?}");
    let sent = sent.expect("a reply");
    let asked = next_event(&mut listening, "agent_permission_request").await;
    let answer = json!({
        "workerId": worker_id, "requestId": "q", "decision": "deny", "note": "Not Now",
    });
    let respond = "agent_permission_respond";
    let (_, reply, _) = rpc(&mut first, "a", respond, answer.clone()).await;
    assert_eq!(reply, Some(json!({ "applied": true })));
    let (_, again, _) = rpc(&mut first, "b", respond, answer).await;
    assert_eq!(again, Some(json!({ "applied": false })));
    next_event(&mut listening, "agent_turn_settled").await;

    let from = sent["seq"].as_u64().expect("a seq");
    let since = json!({ "afterSeq": from - 1, "limit": 10 });
    let (_, page, _) = rpc(&mut first, "e", "events_since", since).await;
    let page = page.expect("a page");
    let rows = page.as_array().expect("rows");
    let types: Vec<_> = rows.iter().filter_map(event_type).collect();
    assert_eq!(
        types,
        [
            "agent_turn_requested",
            "agent_turn_dispatched",
            "agent_permission_request",
            "agent_permission_resolved",
            "agent_turn_settled",
        ]
    );
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(row["causeSeq"].as_u64(), (i > 0).then_some(from), "{row}");
    }
    assert!(rows.is_sorted_by_key(|row| row["seq"].as_u64()));
    assert_eq!(rows[0]["payload"]["clientRequestId"], "mine");
    assert_eq!(rows[0]["payload"]["prompt"], "Go");
    assert_eq!(rows[1]["payload"]["requestId"], sent["requestId"]);
    assert_eq!(rows[3]["payload"]["note"], "Not Now");
    assert_eq!(rows[4]["payload"]["requestId"], sent["requestId"]);
    assert_eq!(asked["seq"], rows[2]["seq"]);

    let mut late = connect(&server).await;
    hello(&mut late, Some(from - 1), Some(&server.token)).await;
    for row in rows {
        let wanted = event_type(row).expect("a type");
        assert_eq!(&next_event(&mut late, wanted).await, row);
    }
}

/// The text of a message rests in the event log's own files and in no other
/// file of the daemon, and a secret in it rests nowhere.
#[tokio::test]
async fn test_the_text_of_a_message_rests_in_the_event_log_only() {
    let server = TestServer::start().await;
    let mut ws = attach(&server).await;
    let worker_id = uuid::Uuid::new_v4();
    let session = TalkingSession::new(worker_id, server.runtime.sink.clone());
    server
        .runtime
        .agent_session_registry
        .begin_attach(worker_id)
        .expect("attachable")
        .insert(Arc::new(session))
        .expect("registered");
    let secret = format!("ghp_{}", "Q".repeat(36));
    let prompt = format!("the violet heron flies at noon {secret}");
    let send = json!({ "workerId": worker_id, "prompt": prompt });
    let (ok, _, error) = rpc(&mut ws, "s", "agent_send_turn", send).await;
    assert!(ok, "{error:?}");

    let mut holding = Vec::new();
    let mut dirs = vec![server.data_dir.clone()];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(dir).expect("a readable folder") {
            let path = entry.expect("an entry").path();
            if path.is_dir() {
                dirs.push(path);
                continue;
            }
            // The lock file cannot be read while the daemon holds it.
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            let holds = |text: &str| {
                bytes
                    .windows(text.len())
                    .any(|part| part == text.as_bytes())
            };
            assert!(!holds(&secret), "{} holds the secret", path.display());
            if holds("violet heron") {
                holding.push(path.file_name().expect("a name").display().to_string());
            }
        }
    }
    assert!(!holding.is_empty(), "the log holds the message");
    assert!(
        holding
            .iter()
            .all(|name| name.starts_with("swarm-events.db")),
        "{holding:?}"
    );
}

/// The remote policy is enforced at the network boundary: secret config
/// keys are denied by `Registry::dispatch_remote`'s `SecretFiltered` gate
/// (the predicate is `swarm_core::commands::config::is_secret_key`) before
/// the handler runs, for reads and writes alike.
#[tokio::test]
async fn test_secret_config_keys_are_denied_over_ws() {
    let server = TestServer::start().await;
    let mut ws = attach(&server).await;
    let (ok, _, error) = rpc(
        &mut ws,
        "r",
        "read_config",
        json!({"key": "anthropic_api_key"}),
    )
    .await;
    assert!(
        !ok && error.is_some(),
        "reading anthropic_api_key must be denied"
    );
    let (ok, _, error) = rpc(
        &mut ws,
        "w",
        "write_config",
        json!({"key": "anthropic_api_key", "value": "sk-ant-planted"}),
    )
    .await;
    assert!(
        !ok && error.is_some(),
        "writing anthropic_api_key must be denied"
    );
    let config =
        std::fs::read_to_string(server.data_dir.join("swarm-config.json")).unwrap_or_default();
    assert!(
        !config.contains("sk-ant-planted"),
        "the denied write must not persist"
    );
}

/// The gate is narrow: an ordinary key still round-trips.
#[tokio::test]
async fn test_ordinary_config_key_is_allowed_over_ws() {
    let server = TestServer::start().await;
    let mut ws = attach(&server).await;
    let (ok, _, error) = rpc(&mut ws, "r", "read_config", json!({"key": "max_workers"})).await;
    assert!(ok, "an ordinary key must not be denied: {error:?}");
}

/// `read_file`/`write_file` are denied outright over WS (`RemotePolicy::Denied`),
/// whatever the path, the daemon token's own file included.
#[tokio::test]
async fn test_file_commands_are_denied_over_ws() {
    let server = TestServer::start().await;
    let mut ws = attach(&server).await;
    let token_path = server.data_dir.join("daemon-token");
    let (ok, _, error) = rpc(&mut ws, "r", "read_file", json!({"path": token_path})).await;
    assert!(!ok, "read_file must be denied");
    assert_eq!(
        error,
        Some(json!(
            "\"read_file\" Is Not Available Over A Remote Connection."
        )),
        "read_file must be refused by RemotePolicy::Denied, not by the handler's deny list"
    );
    let (ok, _, error) = rpc(
        &mut ws,
        "w",
        "write_file",
        json!({"path": server.data_dir.join("x.txt"), "content": "x"}),
    )
    .await;
    assert!(!ok, "write_file must be denied");
    assert_eq!(
        error,
        Some(json!(
            "\"write_file\" Is Not Available Over A Remote Connection."
        )),
        "write_file must be refused by RemotePolicy::Denied"
    );
}

/// Past the per-connection cap, an `rpc` is answered at once with a busy
/// error instead of spawning more handler tasks.
#[tokio::test]
async fn test_concurrent_rpc_cap_returns_a_busy_result() {
    let server = TestServer::start().await;
    let mut ws = attach(&server).await;
    const N: usize = 20;
    for i in 0..N {
        send_frame(
            &mut ws,
            &ClientFrame::Rpc {
                id: format!("c{i}"),
                cmd: "list_workers".to_owned(),
                args: json!({}),
            },
        )
        .await;
    }
    let mut busy = false;
    for _ in 0..N {
        loop {
            if let Inbound::Control(ServerFrame::RpcResult { ok, error, .. }) =
                next_frame(&mut ws).await
            {
                busy |= !ok
                    && error
                        .as_ref()
                        .and_then(Value::as_str)
                        .is_some_and(|e| e.contains("Too Many Concurrent"));
                break;
            }
        }
    }
    assert!(busy, "expected a busy rpcResult for {N} unpaced RPCs");
}

/// An `rpc` frame that does not parse is still answered when its `id` is
/// readable, instead of leaving the client to time out.
#[tokio::test]
async fn test_malformed_rpc_frame_is_answered() {
    let server = TestServer::start().await;
    let mut ws = attach(&server).await;
    ws.send(WsMessage::Text(
        r#"{"frame":"rpc","id":"bad","cmd":42}"#.into(),
    ))
    .await
    .unwrap();
    let (ok, _, error) = rpc_reply(&mut ws, "bad").await;
    assert!(!ok);
    assert!(
        error
            .unwrap()
            .as_str()
            .unwrap()
            .starts_with("Malformed RPC Frame")
    );
}

// ── Shutdown ────────────────────────────────────────────────────────────

/// Cancelling the shutdown token closes every client with 1001 and lets
/// `serve` return.
#[tokio::test]
async fn test_shutdown_closes_clients_with_1001() {
    let server = TestServer::start().await;
    let mut ws = attach(&server).await;
    server.state.shutdown_token().cancel();
    assert_eq!(close_code(&mut ws).await, Some(1001));
    let TestServer { server, .. } = server;
    tokio::time::timeout(WAIT, server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

/// A socket still in its handshake is closed with 1001 as soon as shutdown
/// starts, not when its handshake deadline passes; otherwise an idle
/// unauthenticated socket would hold `serve`'s WebSocket drain for the
/// whole deadline.
#[tokio::test]
async fn test_shutdown_closes_pending_handshakes_promptly() {
    let server = TestServer::start_with(Options {
        limits: Limits {
            handshake_deadline: Duration::from_mins(1),
            ..Limits::default()
        },
        ..Options::default()
    })
    .await;
    let mut idle = connect(&server).await;
    // The upgrade response arrives before the server-side task starts; give
    // it a moment to reach the handshake.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let started = Instant::now();
    server.state.shutdown_token().cancel();
    assert_eq!(close_code(&mut idle).await, Some(1001));
    let TestServer { server, .. } = server;
    tokio::time::timeout(WAIT, server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "shutdown took {:?}",
        started.elapsed()
    );
}

// ── Slow ship mutations ─────────────────────────────────────────────────

/// How long the fixture's `pre-commit` hook runs: long enough that a reply
/// arriving early would show up as a daemon-side deadline, short enough for CI.
const HOOK_SLEEP: Duration = Duration::from_secs(3);

/// Runs `git args…` in `dir`, asserting success, and returns trimmed stdout.
#[track_caller]
fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

/// A repository with a linked worktree (the ship chain refuses a primary
/// checkout) whose `pre-commit` hook sleeps [`HOOK_SLEEP`], and a worker
/// registered on that worktree with an uncommitted change.
struct ShipFixture {
    worktree: PathBuf,
    worker_id: uuid::Uuid,
    /// Declared last so the repository outlives the registered worker.
    _dir: tempfile::TempDir,
}

impl ShipFixture {
    fn new(server: &TestServer) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let worktree = dir.path().join("worktree");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-b", "main"]);
        for (key, value) in [
            ("user.email", "swarmd-test@example.com"),
            ("user.name", "Swarmd Test"),
            // Hermetic against a developer's global signing and
            // line-ending settings.
            ("commit.gpgsign", "false"),
            ("core.autocrlf", "false"),
        ] {
            git(&repo, &["config", key, value]);
        }
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        git(&repo, &["add", "README.md"]);
        git(&repo, &["commit", "-m", "initial"]);
        let base_commit = git(&repo, &["rev-parse", "HEAD"]);
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "swarm/slow-ship",
                worktree.to_str().unwrap(),
            ],
        );

        // The hooks directory is shared by every linked worktree.
        let hook = repo.join(".git").join("hooks").join("pre-commit");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        std::fs::write(
            &hook,
            format!("#!/bin/sh\nsleep {}\n", HOOK_SLEEP.as_secs()),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::write(worktree.join("change.txt"), "work in progress\n").unwrap();

        let worker_id = uuid::Uuid::new_v4();
        server
            .runtime
            .registry
            .register(WorkerHandle {
                id: worker_id,
                state: WorkerState::Running,
                name: "ship".to_owned(),
                pid: None,
                started_at: 0,
                pty_writer: None,
                child: None,
                worktree_path: Some(worktree.display().to_string()),
                repo_root: Some(repo.display().to_string()),
                branch: Some("swarm/slow-ship".to_owned()),
                base_commit: Some(base_commit),
                last_shipped_seq: None,
                last_shipped_commit: None,
            })
            .unwrap();
        Self {
            worktree,
            worker_id,
            _dir: dir,
        }
    }

    /// The final-step `git_stage_commit` frame for `ship_id`.
    fn commit_frame(&self, rpc_id: &str, ship_id: uuid::Uuid) -> ClientFrame {
        ClientFrame::Rpc {
            id: rpc_id.to_owned(),
            cmd: "git_stage_commit".to_owned(),
            args: json!({
                "workerId": self.worker_id.to_string(),
                "shipId": ship_id.to_string(),
                "message": "feat: slow commit",
                "mode": "all",
                "finalStep": true,
            }),
        }
    }
}

/// The `payload` of an event of type `kind` for `ship_id`.
fn ship_payload<'a>(event: &'a Value, kind: &str, ship_id: uuid::Uuid) -> Option<&'a Value> {
    (event_type(event) == Some(kind) && event["payload"]["shipId"] == ship_id.to_string())
        .then_some(&event["payload"])
}

/// Whether `row` is the `ship_progress` row of a successful commit step.
fn is_commit_ok(row: &Value) -> bool {
    row["step"] == "commit" && row["status"] == "ok"
}

/// The daemon imposes no deadline of its own on an rpc: a commit held up by
/// a slow hook is answered on its connection only once it finishes, and its
/// `ship_progress` / `ship_settled` events arrive on that connection too.
#[tokio::test]
async fn test_slow_ship_commit_reply_arrives_late_on_its_connection() {
    let server = TestServer::start().await;
    let fixture = ShipFixture::new(&server);
    let mut ws = attach(&server).await;
    let ship_id = uuid::Uuid::new_v4();

    let started = Instant::now();
    send_frame(&mut ws, &fixture.commit_frame("slow", ship_id)).await;

    let mut reply = None;
    let mut commit_ok = false;
    let mut settled = Vec::new();
    // Ends when the reply, the commit row and the receipt have all arrived.
    tokio::time::timeout(WAIT + HOOK_SLEEP, async {
        while reply.is_none() || !commit_ok || settled.is_empty() {
            match next_frame(&mut ws).await {
                Inbound::Control(ServerFrame::RpcResult {
                    id,
                    ok,
                    result,
                    error,
                }) if id == "slow" => reply = Some((ok, result, error, started.elapsed())),
                Inbound::Event(event) => {
                    if let Some(row) = ship_payload(&event, "ship_progress", ship_id) {
                        commit_ok |= is_commit_ok(row);
                    }
                    if let Some(receipt) = ship_payload(&event, "ship_settled", ship_id) {
                        settled.push(receipt.clone());
                    }
                }
                Inbound::Control(_) => {}
            }
        }
    })
    .await
    .expect("the reply, the commit row and the receipt should all arrive");

    let (ok, result, error, elapsed) = reply.unwrap();
    assert!(ok, "git_stage_commit failed: {error:?}");
    assert!(
        elapsed >= HOOK_SLEEP,
        "the reply came after {elapsed:?}, before the hook finished"
    );
    let sha = result.as_ref().and_then(|r| r["sha"].as_str()).unwrap();
    assert_eq!(settled.len(), 1, "exactly one receipt: {settled:?}");
    assert_eq!(settled[0]["status"], "ok");
    assert_eq!(settled[0]["commitSha"], sha);
    assert_eq!(git(&fixture.worktree, &["rev-parse", "HEAD"]), sha);
}

/// A ship mutation keeps running after its connection closes, and a client
/// that reconnects with its last `seq` is handed the outcome by replay: the
/// `ship_progress` / `ship_settled` events arrive before `replayEnd`.
#[tokio::test]
async fn test_ship_outcome_replays_to_a_client_that_reconnects_mid_commit() {
    let server = TestServer::start().await;
    let fixture = ShipFixture::new(&server);
    let ship_id = uuid::Uuid::new_v4();

    let mut observer = attach(&server).await;
    let mut first = connect(&server).await;
    hello(&mut first, None, Some(&server.token)).await;
    let Inbound::Control(ServerFrame::Ready { server_seq, .. }) = next_frame(&mut first).await
    else {
        panic!("expected ready");
    };
    send_frame(&mut first, &fixture.commit_frame("lost", ship_id)).await;

    // The observer sees the daemon dispatch the rpc (its first progress
    // row) before `first` goes away, so closing cannot race the daemon
    // reading the frame. Dropping `first` leaves the reply nobody to go to;
    // the receipt reaching a connection that stayed open proves the commit
    // ran to completion after its sender left.
    let mut first = Some(first);
    let live = tokio::time::timeout(WAIT + HOOK_SLEEP, async {
        loop {
            if let Inbound::Event(event) = next_frame(&mut observer).await {
                if let Some(row) = ship_payload(&event, "ship_progress", ship_id)
                    && row["step"] == "staging"
                    && row["status"] == "running"
                {
                    first.take();
                }
                if let Some(receipt) = ship_payload(&event, "ship_settled", ship_id) {
                    return receipt.clone();
                }
            }
        }
    })
    .await
    .expect("the commit should finish and settle without its sender");
    assert!(first.is_none(), "the sender was dropped mid-commit");
    assert_eq!(live["status"], "ok", "live receipt: {live}");

    // Only now does the second client connect: everything it learns comes
    // from the log.
    let mut second = connect(&server).await;
    hello(&mut second, Some(server_seq), Some(&server.token)).await;
    let mut commit_ok = false;
    let mut settled = Vec::new();
    let mut seen = Vec::new();
    tokio::time::timeout(WAIT, async {
        loop {
            match next_frame(&mut second).await {
                Inbound::Control(ServerFrame::ReplayEnd { .. }) => break,
                Inbound::Event(event) => {
                    if let Some(row) = ship_payload(&event, "ship_progress", ship_id) {
                        commit_ok |= is_commit_ok(row);
                    }
                    if let Some(receipt) = ship_payload(&event, "ship_settled", ship_id) {
                        settled.push(receipt.clone());
                    }
                    seen.push(event);
                }
                Inbound::Control(_) => {}
            }
        }
    })
    .await
    .expect("replay should end");

    assert_eq!(settled.len(), 1, "one replayed receipt; frames: {seen:?}");
    assert_eq!(settled[0]["status"], "ok");
    assert_eq!(
        settled[0]["commitSha"],
        git(&fixture.worktree, &["rev-parse", "HEAD"]).as_str()
    );
    assert!(commit_ok, "the commit row is replayed; frames: {seen:?}");
}

// ── Reads of one thread ─────────────────────────────────────────────────

/// The browser and phone version sees what a thread changed, by a path inside
/// its worktree, and still reads no file of the host.
#[tokio::test]
async fn test_a_remote_client_sees_what_a_thread_changed_and_no_other_file() {
    let server = TestServer::start().await;
    let fixture = ShipFixture::new(&server);
    let mut ws = attach(&server).await;
    let id = fixture.worker_id.to_string();

    let (ok, changes, error) = rpc(&mut ws, "c", "worker_changes", json!({ "workerId": id })).await;
    assert!(ok, "{error:?}");
    let changes = changes.unwrap();
    assert_eq!(changes["files"][0]["path"], "change.txt");
    assert_eq!(changes["files"].as_array().unwrap().len(), 1);

    let (ok, diff, error) = rpc(
        &mut ws,
        "d",
        "worker_file_diff",
        json!({ "workerId": id, "path": "change.txt" }),
    )
    .await;
    assert!(ok, "{error:?}");
    assert!(
        diff.unwrap()["patch"]
            .as_str()
            .unwrap()
            .ends_with("+work in progress\n")
    );

    let token = server.data_dir.join("daemon-token").display().to_string();
    for path in ["../repo/README.md", "../repo/.git/config", token.as_str()] {
        let (ok, result, error) = rpc(
            &mut ws,
            path,
            "worker_file_diff",
            json!({ "workerId": id, "path": path }),
        )
        .await;
        assert!(!ok, "{path}: {result:?}");
        assert_eq!(
            error,
            Some(json!(
                "This File Does Not Differ From Where The Thread Began."
            )),
            "{path}"
        );
    }
}

/// A thread whose text is far more than a page comes in pages that a slow
/// link can take, and together they are all of it.
#[tokio::test]
async fn test_a_long_thread_is_read_back_page_by_page() {
    let server = TestServer::start().await;
    let worker_id = uuid::Uuid::new_v4();
    let mut sent = Vec::new();
    for n in 0..100 {
        let event = SwarmEvent::AgentToolResult(AgentToolResultPayload {
            worker_id,
            turn_id: "t1".to_owned(),
            tool_use_id: format!("u{n}"),
            is_error: false,
            content: json!("x".repeat(40 * 1024)),
        });
        let seq = server
            .runtime
            .sink
            .emit_awaiting_seq(event, Provenance::default())
            .await;
        sent.push(seq.expect("written"));
    }
    let mut ws = attach(&server).await;
    let (mut before, mut read, mut pages) = (Value::Null, Vec::new(), 0);
    loop {
        let args = json!({ "workerId": worker_id, "beforeSeq": before });
        let (ok, page, error) = rpc(&mut ws, "p", "worker_events", args).await;
        assert!(ok, "{error:?}");
        let page = page.unwrap();
        assert!(
            page.to_string().len() < 1024 * 1024 + 64 * 1024,
            "one page is one frame"
        );
        let events = page["events"].as_array().unwrap();
        assert!(
            events
                .iter()
                .all(|event| event["payload"]["truncated"] == true)
        );
        read.splice(
            0..0,
            events.iter().map(|event| event["seq"].as_u64().unwrap()),
        );
        pages += 1;
        before = page["nextBefore"].clone();
        if before.is_null() {
            break;
        }
    }
    assert_eq!(read, sent);
    assert!(pages >= 4, "{pages}");
}

/// Two hundred reads at once, as a window that lost its head could ask for
/// them: each is read or told to try again, and another command is not kept
/// waiting.
#[tokio::test(flavor = "multi_thread")]
async fn test_two_hundred_reads_do_not_hold_up_anything_else() {
    let server = TestServer::start().await;
    let registry = Arc::new(Registry::new());
    let mut reads = tokio::task::JoinSet::new();
    for _ in 0..200 {
        let (registry, ctx) = (registry.clone(), Ctx::from_runtime(&server.runtime));
        reads.spawn(async move {
            let args = json!({ "workerId": uuid::Uuid::new_v4() });
            registry.dispatch("worker_events", ctx, args).await
        });
    }
    let ctx = Ctx::from_runtime(&server.runtime);
    let others = registry.dispatch("list_workers", ctx, json!({}));
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), others)
            .await
            .unwrap(),
        Ok(json!([]))
    );
    let mut answered = 0;
    while let Some(read) = reads.join_next().await {
        match read.unwrap() {
            Ok(page) => {
                assert_eq!(page["events"], json!([]));
                answered += 1;
            }
            Err(error) => assert_eq!(error, json!("Too Many Reads Are Running. Try Again.")),
        }
    }
    assert!(answered > 0, "no read was answered");
}

// ── --serve-ui ──────────────────────────────────────────────────────────

fn web_bundle() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("index.html"),
        "<!doctype html><title>Swarm</title>",
    )
    .unwrap();
    std::fs::create_dir(dir.path().join("assets")).unwrap();
    std::fs::write(dir.path().join("assets").join("app-1234.js"), "export {};").unwrap();
    std::fs::write(dir.path().join(".env"), "SECRET=1").unwrap();
    std::fs::write(dir.path().join("assets").join(".hidden"), "SECRET=2").unwrap();
    dir
}

#[tokio::test]
async fn test_serve_ui_security_headers_caching_and_fallbacks() {
    let bundle = web_bundle();
    let server = TestServer::start_with(Options {
        serve_ui: Some(bundle.path().to_path_buf()),
        ..Options::default()
    })
    .await;
    let host = server.addr.to_string();

    let (status, headers, body) = http_get(server.addr, "/", &host).await;
    assert_eq!(status, 200);
    assert!(body.contains("<title>Swarm</title>"));
    assert_eq!(
        header(&headers, "content-security-policy"),
        Some(swarmd::serve_ui::CSP)
    );
    let csp = swarmd::serve_ui::CSP;
    assert!(csp.contains("frame-ancestors 'none'"));
    assert!(
        csp.contains("connect-src 'self';"),
        "no ws:/wss: wildcard: {csp}"
    );
    assert!(
        csp.contains("script-src 'self';") && !csp.contains("unsafe-eval"),
        "scripts stay strict: {csp}"
    );
    assert!(
        csp.contains("style-src 'self';"),
        "only <style> elements may be inline, not style attributes: {csp}"
    );
    assert!(
        csp.contains("object-src 'none'")
            && csp.contains("base-uri 'none'")
            && csp.contains("form-action 'self'"),
        "plugins, <base> and form targets stay locked down: {csp}"
    );
    // Literal values, not the server's own constant, so a weakened header fails.
    assert_eq!(header(&headers, "x-content-type-options"), Some("nosniff"));
    assert_eq!(header(&headers, "referrer-policy"), Some("no-referrer"));
    assert_eq!(
        header(&headers, "cross-origin-opener-policy"),
        Some("same-origin")
    );
    assert_eq!(
        header(&headers, "cross-origin-resource-policy"),
        Some("same-origin")
    );
    assert_eq!(header(&headers, "cache-control"), Some("no-cache"));

    // Client-side routes fall back to index.html.
    let (status, _, body) = http_get(server.addr, "/workers/abc", &host).await;
    assert_eq!(status, 200);
    assert!(body.contains("<title>Swarm</title>"));

    // Hashed assets are immutable; a missing one is a real 404.
    let (status, headers, _) = http_get(server.addr, "/assets/app-1234.js", &host).await;
    assert_eq!(status, 200);
    assert_eq!(
        header(&headers, "cache-control"),
        Some("public, max-age=31536000, immutable")
    );
    assert_eq!(header(&headers, "x-content-type-options"), Some("nosniff"));
    // A missing asset (say, requested while `pnpm build:web` rewrites the
    // bundle) must not be cached for a year.
    let (status, headers, _) = http_get(server.addr, "/assets/missing.js", &host).await;
    assert_eq!(status, 404);
    assert_eq!(header(&headers, "cache-control"), Some("no-store"));
    // Error responses carry the security headers too.
    assert_eq!(header(&headers, "x-content-type-options"), Some("nosniff"));

    // Hidden files are never served.
    for path in [
        "/.env",
        "/%2eenv",
        "/assets/.hidden",
        "/assets%2f.hidden",
        "/assets%2F.hidden",
        "/assets%5c.hidden",
        "/ENV~1",
        "/env%7e1",
        "/index.html:x",
        "/index.html%3ax",
    ] {
        let (status, _, _) = http_get(server.addr, path, &host).await;
        assert_eq!(status, 404, "{path}");
    }

    // The static routes sit behind the same Host allow-list as /ws.
    let (status, _, _) = http_get(server.addr, "/", "evil.example.com").await;
    assert_eq!(status, 403);
}

/// Outside `/assets`, a file in the bundle is served, a missing path whose
/// last segment has an extension (a browser's `/favicon.ico` probe) is a 404
/// that is never stored, and only a path without one gets `index.html`.
#[tokio::test]
async fn test_serve_ui_a_missing_file_is_a_404_and_only_a_route_gets_index_html() {
    let bundle = web_bundle();
    std::fs::write(bundle.path().join("robots.txt"), "User-agent: *\n").unwrap();
    let server = TestServer::start_with(Options {
        serve_ui: Some(bundle.path().to_path_buf()),
        ..Options::default()
    })
    .await;
    let host = server.addr.to_string();

    let (status, headers, body) = http_get(server.addr, "/robots.txt", &host).await;
    assert_eq!(status, 200);
    assert_eq!(body, "User-agent: *\n");
    assert_eq!(header(&headers, "cache-control"), Some("no-cache"));

    for path in [
        "/favicon.ico",
        "/favicon%2Eico",
        "/apple-touch-icon.png",
        "/workers/abc/report.json",
    ] {
        let (status, headers, body) = http_get(server.addr, path, &host).await;
        assert_eq!(status, 404, "{path}");
        assert!(!body.contains("<title>Swarm</title>"), "{path}: {body}");
        assert_eq!(
            header(&headers, "cache-control"),
            Some("no-store"),
            "{path}"
        );
        assert_eq!(
            header(&headers, "x-content-type-options"),
            Some("nosniff"),
            "{path}"
        );
        assert_eq!(
            header(&headers, "content-security-policy"),
            Some(swarmd::serve_ui::CSP),
            "{path}"
        );
    }

    for path in ["/workers/abc", "/settings/"] {
        let (status, headers, body) = http_get(server.addr, path, &host).await;
        assert_eq!(status, 200, "{path}");
        assert!(body.contains("<title>Swarm</title>"), "{path}: {body}");
        assert_eq!(
            header(&headers, "cache-control"),
            Some("no-cache"),
            "{path}"
        );
    }
}

/// The hashed icon `index.html` links to is an image under `/assets`, served
/// immutable and uncompressed with the security headers, so the tab icon
/// loads under the page's CSP (`img-src 'self'`).
#[tokio::test]
async fn test_serve_ui_serves_the_linked_icon_as_an_immutable_image() {
    let bundle = web_bundle();
    std::fs::write(
        bundle.path().join("assets").join("icon-32-abcd1234.png"),
        b"not a real png, only the extension matters",
    )
    .unwrap();
    let server = TestServer::start_with(Options {
        serve_ui: Some(bundle.path().to_path_buf()),
        ..Options::default()
    })
    .await;
    let host = server.addr.to_string();

    let (status, headers, _) = http_get_with(
        server.addr,
        "/assets/icon-32-abcd1234.png",
        &host,
        "Accept-Encoding: gzip, zstd\r\n",
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(header(&headers, "content-type"), Some("image/png"));
    assert_eq!(
        header(&headers, "cache-control"),
        Some("public, max-age=31536000, immutable")
    );
    assert_eq!(
        header(&headers, "content-encoding"),
        None,
        "images other than SVG stay uncompressed even when the client accepts gzip"
    );
    assert_eq!(header(&headers, "x-content-type-options"), Some("nosniff"));
    assert_eq!(
        header(&headers, "content-security-policy"),
        Some(swarmd::serve_ui::CSP),
        "the policy that lets the icon load is the one sent with it"
    );
    assert!(
        swarmd::serve_ui::CSP.contains("img-src 'self'"),
        "the icon loads from this origin"
    );
}

/// A client that accepts gzip gets a compressed body that still carries the
/// asset and security headers; a client that sends no `Accept-Encoding`
/// gets the plain body. Both carry the same weak `ETag`, and revalidating
/// with it gets a 304.
#[tokio::test]
async fn test_serve_ui_compresses_when_the_client_accepts_it() {
    let bundle = web_bundle();
    let source = "export const line = 'compressible';\n".repeat(64);
    std::fs::write(bundle.path().join("assets").join("big-1234.js"), &source).unwrap();
    let server = TestServer::start_with(Options {
        serve_ui: Some(bundle.path().to_path_buf()),
        ..Options::default()
    })
    .await;
    let host = server.addr.to_string();

    let (status, headers, _) = http_get_with(
        server.addr,
        "/assets/big-1234.js",
        &host,
        "Accept-Encoding: gzip\r\n",
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(header(&headers, "content-encoding"), Some("gzip"));
    assert_eq!(header(&headers, "vary"), Some("accept-encoding"));
    assert_eq!(
        header(&headers, "cache-control"),
        Some("public, max-age=31536000, immutable")
    );
    assert_eq!(
        header(&headers, "content-security-policy"),
        Some(swarmd::serve_ui::CSP)
    );
    assert_eq!(header(&headers, "x-content-type-options"), Some("nosniff"));
    let gzip_etag = header(&headers, "etag").unwrap().to_owned();
    assert!(gzip_etag.starts_with("W/\""), "{gzip_etag}");

    let (status, headers, body) = http_get(server.addr, "/assets/big-1234.js", &host).await;
    assert_eq!(status, 200);
    assert_eq!(header(&headers, "content-encoding"), None);
    assert_eq!(body, source);
    assert_eq!(header(&headers, "etag"), Some(gzip_etag.as_str()));

    let (status, headers, _) = http_get_with(
        server.addr,
        "/assets/big-1234.js",
        &host,
        &format!("Accept-Encoding: gzip\r\nIf-None-Match: {gzip_etag}\r\n"),
    )
    .await;
    assert_eq!(status, 304);
    assert_eq!(header(&headers, "etag"), Some(gzip_etag.as_str()));
}

/// tower-http's negotiation, as the `serve_ui` module doc states it: a `*`
/// entry counts for zstd and gzip, and a request that refuses identity and
/// accepts neither coding gets a 406 (the body passes through unchanged).
#[tokio::test]
async fn test_serve_ui_negotiates_a_wildcard_and_a_refused_identity() {
    let bundle = web_bundle();
    let source = "export const line = 'compressible';\n".repeat(64);
    std::fs::write(bundle.path().join("assets").join("big-1234.js"), &source).unwrap();
    let server = TestServer::start_with(Options {
        serve_ui: Some(bundle.path().to_path_buf()),
        ..Options::default()
    })
    .await;
    let host = server.addr.to_string();

    let (status, headers, _) = http_get_with(
        server.addr,
        "/assets/big-1234.js",
        &host,
        "Accept-Encoding: *\r\n",
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(header(&headers, "content-encoding"), Some("zstd"));

    for refusal in ["br, identity;q=0", "*;q=0"] {
        let (status, headers, body) = http_get_with(
            server.addr,
            "/assets/big-1234.js",
            &host,
            &format!("Accept-Encoding: {refusal}\r\n"),
        )
        .await;
        assert_eq!(status, 406, "{refusal}");
        assert_eq!(header(&headers, "content-encoding"), None, "{refusal}");
        assert_eq!(body, source, "{refusal}");
        assert_eq!(header(&headers, "x-content-type-options"), Some("nosniff"));
    }
}

// ── The compiled binary ─────────────────────────────────────────────────

fn swarmd_bin() -> Command {
    Command::new(env!("CARGO_BIN_EXE_swarmd"))
}

/// Runs `swarmd` to completion: `(exit code, stdout, stderr)`.
fn run(args: &[&str]) -> (Option<i32>, String, String) {
    let output = swarmd_bin()
        .args(args)
        .output()
        .expect("failed to run swarmd");
    (
        output.status.code(),
        String::from_utf8_lossy_owned(output.stdout),
        String::from_utf8_lossy_owned(output.stderr),
    )
}

/// A background `swarmd` process. Its stdout and stderr are drained on
/// threads (so the child never blocks on a full pipe) and stdout lines are
/// forwarded to a channel. Killed on drop.
struct Daemon {
    child: Child,
    lines: std_mpsc::Receiver<String>,
    stderr: Option<std::thread::JoinHandle<String>>,
}

impl Daemon {
    fn spawn(args: &[&str]) -> Self {
        let mut child = swarmd_bin()
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("failed to spawn swarmd");
        let stdout = child.stdout.take().unwrap();
        let (tx, lines) = std_mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let _ = tx.send(line);
            }
        });
        let mut stderr = child.stderr.take().unwrap();
        let stderr = std::thread::spawn(move || {
            let mut text = String::new();
            let _ = stderr.read_to_string(&mut text);
            text
        });
        Self {
            child,
            lines,
            stderr: Some(stderr),
        }
    }

    /// Waits for the "Listening On" line and returns it.
    fn listening_line(&mut self) -> String {
        let deadline = Instant::now() + WAIT;
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match self.lines.recv_timeout(left) {
                Ok(line) if line.contains("Listening On") => return line,
                Ok(_) => {}
                Err(_) => break,
            }
        }
        let _ = self.child.kill();
        panic!("swarmd did not print its Listening line: {}", self.stderr());
    }

    /// Waits for the process to exit and returns its exit code. Unix
    /// only, like its one caller: the graceful-shutdown test signals the
    /// daemon with SIGTERM, which Windows does not have.
    #[cfg(unix)]
    fn wait(&mut self) -> Option<i32> {
        let deadline = Instant::now() + WAIT;
        while Instant::now() < deadline {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status.code();
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("swarmd did not exit in time");
    }

    /// Everything the process wrote to stderr (waits for it to exit).
    fn stderr(&mut self) -> String {
        let _ = self.child.kill();
        self.stderr
            .take()
            .map(|handle| handle.join().unwrap())
            .unwrap_or_default()
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn path_str(path: &Path) -> &str {
    path.to_str().unwrap()
}

/// The non-loopback gate refuses a fresh data directory, and keeps refusing:
/// a refused run must not mint the token that would let a second identical
/// run through.
#[test]
fn test_fresh_dir_non_loopback_bind_is_refused_twice_in_a_row() {
    let dir = tempfile::tempdir().unwrap();
    for attempt in 1..=2 {
        let (code, _, stderr) = run(&["--bind", "0.0.0.0:0", "--data-dir", path_str(dir.path())]);
        assert_eq!(code, Some(1), "attempt {attempt}: {stderr}");
        assert!(
            stderr.contains("Refusing To Bind A Non-Loopback Address"),
            "{stderr}"
        );
        assert!(
            stderr.contains("Run `swarmd` Once With The Default Loopback Bind First"),
            "{stderr}"
        );
        assert!(
            !dir.path().join("daemon-token").exists(),
            "attempt {attempt} minted a token"
        );
    }
}

/// The exposure gate refuses a concrete private-LAN `--bind` without
/// `--allow-plaintext-lan`, and a public one even with it, before the data
/// directory is touched; with the override a LAN bind goes on to the
/// non-loopback token gate. No address is bound, so no such interface is
/// needed.
#[test]
fn test_plaintext_lan_bind_needs_the_override() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");

    let (code, _, stderr) = run(&["--bind", "192.168.0.1:0", "--data-dir", path_str(&data)]);
    assert_eq!(code, Some(1), "{stderr}");
    assert!(
        stderr.contains("Refusing To Bind 192.168.0.1:0"),
        "{stderr}"
    );
    assert!(stderr.contains("Need --allow-plaintext-lan"), "{stderr}");
    assert!(
        !data.exists(),
        "the exposure gate runs before any file work"
    );

    let (code, _, stderr) = run(&[
        "--bind",
        "203.0.113.4:0",
        "--allow-plaintext-lan",
        "--data-dir",
        path_str(&data),
    ]);
    assert_eq!(code, Some(1), "{stderr}");
    assert!(
        stderr.contains("Served Only On Loopback And Private IPv4 Networks"),
        "{stderr}"
    );
    assert!(!data.exists());

    let (code, _, stderr) = run(&[
        "--bind",
        "192.168.0.1:0",
        "--allow-plaintext-lan",
        "--data-dir",
        path_str(&data),
    ]);
    assert_eq!(code, Some(1), "{stderr}");
    assert!(
        stderr.contains("Refusing To Bind A Non-Loopback Address Without A Valid Daemon Token"),
        "{stderr}"
    );
    assert!(!data.join("daemon-token").exists());
}

/// The data directory (it holds the API key, the event log and the token)
/// ends up owner-only: an existing, looser directory is tightened, and a
/// missing nested path is created private at every level swarmd creates.
/// Both happen before the non-loopback gate, so a refused run is enough.
#[cfg(unix)]
#[test]
fn test_data_dir_is_made_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;

    let root = tempfile::tempdir().unwrap();
    let existing = root.path().join("existing");
    std::fs::create_dir(&existing).unwrap();
    std::fs::set_permissions(&existing, std::fs::Permissions::from_mode(0o755)).unwrap();
    let nested = root.path().join("new").join("data");

    for dir in [&existing, &nested] {
        let (code, _, stderr) = run(&["--bind", "0.0.0.0:0", "--data-dir", path_str(dir)]);
        assert_eq!(code, Some(1), "{stderr}");
        assert!(
            stderr.contains("Refusing To Bind A Non-Loopback Address"),
            "{stderr}"
        );
    }
    assert_eq!(mode(&existing), 0o700, "an existing directory is tightened");
    assert_eq!(mode(&nested), 0o700, "a new directory is private");
    assert_eq!(
        mode(nested.parent().unwrap()),
        0o700,
        "missing parents are created private too"
    );
}

/// A malformed token file does not satisfy the gate and is never
/// overwritten, not even by a loopback run.
#[test]
fn test_malformed_token_file_is_refused_and_kept() {
    let dir = tempfile::tempdir().unwrap();
    let token_file = dir.path().join("daemon-token");
    std::fs::write(&token_file, "x").unwrap();
    let (code, _, stderr) = run(&["--bind", "0.0.0.0:0", "--data-dir", path_str(dir.path())]);
    assert_eq!(code, Some(1));
    assert!(
        stderr.contains("Refusing To Bind A Non-Loopback Address"),
        "{stderr}"
    );
    assert!(stderr.contains("Cannot Read The Daemon Token"), "{stderr}");
    let (code, _, stderr) = run(&["--bind", "127.0.0.1:0", "--data-dir", path_str(dir.path())]);
    assert_eq!(code, Some(1));
    assert!(
        stderr.contains("Failed To Establish The Daemon Token"),
        "{stderr}"
    );
    assert_eq!(std::fs::read_to_string(&token_file).unwrap(), "x");
}

/// `--bind 127.0.0.1:0` serves on the address it prints, the printed line
/// carries no token when stdout is not a terminal, and the status line
/// after it names what is served.
#[tokio::test]
async fn test_port_zero_bind_serves_the_printed_address() {
    let dir = tempfile::tempdir().unwrap();
    let mut daemon = Daemon::spawn(&["--bind", "127.0.0.1:0", "--data-dir", path_str(dir.path())]);
    let line = daemon.listening_line();
    assert!(
        !line.contains("#t="),
        "the token must not reach a non-terminal log: {line}"
    );
    assert!(
        line.contains("swarmd connect-url --bind 127.0.0.1:"),
        "{line}"
    );

    let url = line
        .split_whitespace()
        .find(|word| word.starts_with("http://"))
        .unwrap();
    let addr = url
        .trim_start_matches("http://")
        .trim_end_matches('/')
        .to_owned();
    assert_ne!(addr, "127.0.0.1:0");
    assert_eq!(
        daemon.lines.recv_timeout(WAIT).unwrap(),
        "Serving Plaintext Clients On: Loopback Only",
        "the status line follows the listening line"
    );
    let token = DaemonToken::load(dir.path()).unwrap().unwrap();

    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
        .await
        .expect("the printed address accepts WebSocket upgrades");
    hello(&mut ws, None, Some(token.as_str())).await;
    assert_matches!(
        next_frame(&mut ws).await,
        Inbound::Control(ServerFrame::Ready { .. })
    );
}

/// A second daemon on the same data directory exits with status 75 and a
/// message naming the holder. Two real processes, so the OS-level lock is
/// what is tested.
#[test]
fn test_second_daemon_on_the_same_data_dir_exits_75() {
    let dir = tempfile::tempdir().unwrap();
    let mut first = Daemon::spawn(&["--bind", "127.0.0.1:0", "--data-dir", path_str(dir.path())]);
    first.listening_line();

    let (code, _, stderr) = run(&["--bind", "127.0.0.1:0", "--data-dir", path_str(dir.path())]);
    assert_eq!(code, Some(75), "{stderr}");
    assert!(stderr.contains("Swarm Is Already Running"), "{stderr}");
    assert!(
        stderr.contains("swarmd"),
        "the message names the holding shell: {stderr}"
    );
}

/// `--log-file` (what the Windows task uses) creates missing parent
/// directories and receives both the ordinary log and a fatal startup error,
/// without terminal color codes.
#[test]
fn test_log_file_receives_logs_and_fatal_errors() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("logs").join("swarmd.log");
    let args = [
        "--bind",
        "127.0.0.1:0",
        "--data-dir",
        path_str(dir.path()),
        "--log-file",
        path_str(&log),
    ];
    let mut first = Daemon::spawn(&args);
    first.listening_line();

    let (code, _, stderr) = run(&args);
    assert_eq!(code, Some(75), "{stderr}");
    let text = std::fs::read_to_string(&log).unwrap();
    assert!(text.contains("swarmd started"), "{text}");
    assert!(text.contains("Swarm Is Already Running"), "{text}");
    assert!(
        !text.contains('\u{1b}'),
        "no ANSI escapes in a log file: {text}"
    );
}

#[test]
fn test_help_version_and_usage_errors() {
    let (code, stdout, _) = run(&["--help"]);
    assert_eq!(code, Some(0));
    assert!(stdout.contains("Usage: swarmd"));
    let (code, stdout, _) = run(&["--version"]);
    assert_eq!(code, Some(0));
    assert_eq!(
        stdout.trim(),
        format!("swarmd {}", env!("CARGO_PKG_VERSION"))
    );
    for args in [&["--bind"][..], &["--nope"], &["--bind", "not-an-address"]] {
        let (code, _, stderr) = run(args);
        assert_eq!(code, Some(2), "{args:?}: {stderr}");
    }
}

/// `swarmd connect-url` prints the tokenized URL without ever minting.
#[test]
fn test_connect_url_prints_the_token_url() {
    let dir = tempfile::tempdir().unwrap();
    let (code, _, stderr) = run(&["connect-url", "--data-dir", path_str(dir.path())]);
    assert_eq!(code, Some(1), "{stderr}");
    assert!(
        !dir.path().join("daemon-token").exists(),
        "connect-url must never mint"
    );

    let token = DaemonToken::load_or_create(dir.path()).unwrap().token;
    let (code, stdout, _) = run(&[
        "connect-url",
        "--data-dir",
        path_str(dir.path()),
        "--bind",
        "0.0.0.0:9000",
    ]);
    assert_eq!(code, Some(0));
    assert_eq!(
        stdout.trim(),
        format!("http://127.0.0.1:9000/#t={}", token.as_str())
    );
}

/// SIGTERM (what systemd and launchd send) shuts down gracefully: exit 0,
/// every event accepted before it is in the event log, and the lock is
/// released for the next daemon.
///
/// `create_session` replies before its `session_created` is committed (the
/// emit is fire-and-forget), so the last of them can still be queued in the
/// event writer when the signal arrives; the shutdown drain must wait for
/// them rather than drop them.
#[cfg(unix)]
#[test]
fn test_sigterm_shuts_down_gracefully_and_releases_the_lock() {
    const SESSIONS: usize = 50;
    let dir = tempfile::tempdir().unwrap();
    let args = ["--bind", "127.0.0.1:0", "--data-dir", path_str(dir.path())];
    let mut daemon = Daemon::spawn(&args);
    let line = daemon.listening_line();
    let addr = line
        .split_whitespace()
        .find_map(|word| word.strip_prefix("http://"))
        .unwrap()
        .trim_end_matches('/')
        .to_owned();
    let token = DaemonToken::load(dir.path()).unwrap().unwrap();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
                .await
                .unwrap();
            hello(&mut ws, None, Some(token.as_str())).await;
            // One at a time: the per-connection RPC cap would reject a burst.
            for i in 0..SESSIONS {
                let (ok, _, error) = rpc(
                    &mut ws,
                    &format!("r{i}"),
                    "create_session",
                    json!({"name": format!("s{i}"), "config": {}}),
                )
                .await;
                assert!(ok, "create_session #{i} failed: {error:?}");
            }
        });
    let status = Command::new("kill")
        .args(["-TERM", &daemon.child.id().to_string()])
        .status()
        .unwrap();
    assert!(status.success());
    assert_eq!(daemon.wait(), Some(0));
    let stderr = daemon.stderr();
    assert!(stderr.contains("swarmd stopped"), "{stderr}");
    let log = swarm_core::orchestration::EventLog::open_readonly(
        &dir.path().join(swarm_core::runtime::EVENT_LOG_FILE),
    )
    .unwrap();
    let created = log
        .events_since(0, 10_000)
        .unwrap()
        .iter()
        .filter(|event| event.event_type == "session_created")
        .count();
    assert_eq!(created, SESSIONS, "an accepted event was lost on shutdown");
    drop(log);

    let mut next = Daemon::spawn(&args);
    next.listening_line();
}
