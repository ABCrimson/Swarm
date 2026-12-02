//! What a peer can hold before it sends a request: [`Limits::header_read_timeout`]
//! and [`Limits::max_open_connections`] on real loopback sockets, upgraded
//! WebSockets outside both, and the HTTP drain on shutdown
//! ([`swarmd::serve_router`]). What a refused peer can hold after it sends
//! one: nothing, because both refusals close their connection; and what a
//! served peer that stops reading, or a socket that pings before `hello`,
//! can hold: no slot or permit past its bound.
//!
//! The limits are shrunk so no test waits long; every wait is bounded by
//! [`WAIT`] and ends on an event (a socket closing, a response arriving),
//! never on a sleep.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::ConnectInfo;
use axum::routing::get;
use futures_util::{SinkExt, StreamExt};
use hyper::service::Service as _;
use hyper_util::service::TowerToHyperService;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_util::sync::CancellationToken;

use swarm_core::Paths;
use swarm_core::protocol::{ClientFrame, ServerFrame};
use swarm_core::runtime::{Runtime, RuntimeConfig};
use swarmd::auth::{DaemonToken, HostPolicy};
use swarmd::exposure::ExposurePolicy;
use swarmd::{AppState, ConnectionAddrs, Limits};

type WsStream = tokio_tungstenite::WebSocketStream<MaybeTlsStream<TcpStream>>;

/// The bound on every wait for something the server must do.
const WAIT: Duration = Duration::from_secs(10);

/// The header-read timeout the timeout tests run with.
const HEADER_TIMEOUT: Duration = Duration::from_millis(300);

/// `swarmd::serve` with the full router on an ephemeral loopback port.
struct Server {
    addr: SocketAddr,
    token: String,
    state: AppState,
    runtime: Runtime,
    server: JoinHandle<std::io::Result<()>>,
    /// Declared last so it is removed after the runtime closes its files.
    _dir: tempfile::TempDir,
}

impl Server {
    async fn start(limits: Limits) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let token = DaemonToken::load_or_create(dir.path()).unwrap().token;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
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
        let state = AppState::new(
            &runtime,
            token.clone(),
            HostPolicy::new(std::iter::empty()),
            ExposurePolicy::default(),
            limits,
        );
        let server = tokio::spawn({
            let state = state.clone();
            async move { swarmd::serve(listener, state, None).await }
        });
        Self {
            addr,
            token: token.as_str().to_owned(),
            state,
            runtime,
            server,
            _dir: dir,
        }
    }

    /// Cancels the server and waits for `serve` to return, bounded by
    /// [`WAIT`]; returns how long that took.
    async fn stop(self) -> Duration {
        let started = Instant::now();
        self.state.shutdown_token().cancel();
        tokio::time::timeout(WAIT, self.server)
            .await
            .expect("serve should return within the drain")
            .unwrap()
            .unwrap();
        let took = started.elapsed();
        self.runtime.metrics_cancel.cancel();
        took
    }

    /// A Bearer-authenticated WebSocket past `hello`, `ready` and
    /// `replayEnd`.
    async fn attach(&self) -> WsStream {
        let mut request = format!("ws://{}/ws", self.addr)
            .into_client_request()
            .unwrap();
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {}", self.token).parse().unwrap(),
        );
        let (mut ws, _) = tokio::time::timeout(WAIT, tokio_tungstenite::connect_async(request))
            .await
            .expect("the upgrade should complete")
            .unwrap();
        send(
            &mut ws,
            &ClientFrame::Hello {
                last_seq: None,
                token: None,
            },
        )
        .await;
        assert!(matches!(recv(&mut ws).await, ServerFrame::Ready { .. }));
        assert!(matches!(recv(&mut ws).await, ServerFrame::ReplayEnd { .. }));
        ws
    }
}

async fn send(ws: &mut WsStream, frame: &ClientFrame) {
    ws.send(WsMessage::Text(
        serde_json::to_string(frame).unwrap().into(),
    ))
    .await
    .unwrap();
}

/// The next control frame, skipping events, ping and pong.
async fn recv(ws: &mut WsStream) -> ServerFrame {
    loop {
        let message = tokio::time::timeout(WAIT, ws.next())
            .await
            .expect("timed out waiting for a WS message")
            .expect("the WebSocket ended")
            .expect("WS transport error");
        if let WsMessage::Text(text) = message {
            let value: serde_json::Value = serde_json::from_str(&text).unwrap();
            if value.get("frame").is_some() {
                return serde_json::from_value(value).unwrap();
            }
        }
    }
}

/// Proves a WebSocket session is still served: one `list_workers` round
/// trip.
async fn round_trip(ws: &mut WsStream, id: &str) {
    send(
        ws,
        &ClientFrame::Rpc {
            id: id.to_owned(),
            cmd: "list_workers".to_owned(),
            args: serde_json::json!({}),
        },
    )
    .await;
    loop {
        if let ServerFrame::RpcResult { id: reply, ok, .. } = recv(ws).await
            && reply == id
        {
            assert!(ok, "list_workers should succeed");
            return;
        }
    }
}

/// Reads until the server closes `stream` (EOF or a reset), bounded by
/// [`WAIT`]. Returns what arrived first and when the close was seen. A reset
/// reads as `ConnectionAborted` on Windows once a write of ours has already
/// failed on it.
async fn until_closed(stream: &mut TcpStream) -> (Vec<u8>, Instant) {
    let mut received = Vec::new();
    match tokio::time::timeout(WAIT, stream.read_to_end(&mut received)).await {
        Ok(Ok(_)) => {}
        Ok(Err(error)) => assert!(
            matches!(
                error.kind(),
                std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
            ),
            "unexpected read error: {error}"
        ),
        Err(_) => panic!("the server did not close the connection within {WAIT:?}"),
    }
    (received, Instant::now())
}

/// The status code of a raw HTTP/1.1 response.
fn status(response: &[u8]) -> u16 {
    let response = String::from_utf8_lossy(response);
    response
        .split(' ')
        .nth(1)
        .and_then(|code| code.parse().ok())
        .unwrap_or_else(|| panic!("not an HTTP response: {response:?}"))
}

/// A WebSocket opcode the tests read or write.
const OP_CLOSE: u8 = 0x8;
const OP_PING: u8 = 0x9;
const OP_PONG: u8 = 0xA;

/// A `/ws` upgrade with no token from a socket with a small receive buffer.
/// Returns the socket once the `101` head has been read, byte by byte, so
/// nothing the server sends after it is consumed.
async fn raw_upgrade(addr: SocketAddr) -> TcpStream {
    let socket = TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(1024).unwrap();
    let mut stream = socket.connect(addr).await.unwrap();
    stream
        .write_all(
            format!(
                "GET /ws HTTP/1.1\r\nHost: {addr}\r\nUpgrade: websocket\r\n\
                 Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
                 Sec-WebSocket-Version: 13\r\n\r\n"
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        let byte = tokio::time::timeout(WAIT, stream.read_u8())
            .await
            .expect("the upgrade response should arrive")
            .expect("the server closed the socket before answering the upgrade");
        head.push(byte);
    }
    assert_eq!(status(&head), 101, "{}", String::from_utf8_lossy(&head));
    stream
}

/// One masked client `Ping` with the largest control payload, 125 bytes.
fn masked_ping() -> Vec<u8> {
    let mask = [0x37, 0xfa, 0x21, 0x3d];
    let mut frame = vec![0x80 | OP_PING, 0x80 | 125];
    frame.extend_from_slice(&mask);
    frame.extend((0..125).map(|index| b'p' ^ mask[index % 4]));
    frame
}

/// The (opcode, payload) of every complete unmasked server frame in
/// `bytes`, which holds only control frames (payloads under 126 bytes).
fn server_frames(bytes: &[u8]) -> Vec<(u8, &[u8])> {
    let mut frames = Vec::new();
    let mut rest = bytes;
    while let [first, second, tail @ ..] = rest {
        let len = usize::from(second & 0x7f);
        assert!(len < 126, "an unexpected data frame from the server");
        let Some((payload, after)) = tail.split_at_checked(len) else {
            break;
        };
        frames.push((first & 0x0f, payload));
        rest = after;
    }
    frames
}

fn short_timeout() -> Limits {
    Limits {
        header_read_timeout: HEADER_TIMEOUT,
        ..Limits::default()
    }
}

/// A socket that connects and sends nothing is closed, with no response,
/// once the header-read timeout passes.
#[tokio::test]
async fn test_silent_socket_is_closed_after_the_header_read_timeout() {
    let server = Server::start(short_timeout()).await;
    let opened = Instant::now();
    let mut silent = TcpStream::connect(server.addr).await.unwrap();
    let (received, closed) = until_closed(&mut silent).await;
    assert_eq!(received, b"");
    assert!(
        closed - opened >= HEADER_TIMEOUT,
        "closed after {:?}",
        closed - opened
    );
    server.stop().await;
}

/// Half a request head holds the connection no longer than nothing does.
#[tokio::test]
async fn test_partial_request_head_is_closed_after_the_header_read_timeout() {
    let server = Server::start(short_timeout()).await;
    let opened = Instant::now();
    let mut partial = TcpStream::connect(server.addr).await.unwrap();
    partial
        .write_all(format!("GET /ws HTTP/1.1\r\nHost: {}\r\n", server.addr).as_bytes())
        .await
        .unwrap();
    let (received, closed) = until_closed(&mut partial).await;
    assert_eq!(received, b"");
    assert!(
        closed - opened >= HEADER_TIMEOUT,
        "closed after {:?}",
        closed - opened
    );
    server.stop().await;
}

/// An idle keep-alive connection waits for its next request head under the
/// same clock, so it is closed once the timeout passes after a response.
#[tokio::test]
async fn test_idle_keep_alive_connection_is_closed_after_the_header_read_timeout() {
    let server = Server::start(short_timeout()).await;
    let mut idle = TcpStream::connect(server.addr).await.unwrap();
    idle.write_all(format!("GET /missing HTTP/1.1\r\nHost: {}\r\n\r\n", server.addr).as_bytes())
        .await
        .unwrap();
    // The 404 is small and arrives in the first read; the connection stays
    // open (keep-alive) until the timeout.
    let mut response = vec![0; 4096];
    let read = tokio::time::timeout(WAIT, idle.read(&mut response))
        .await
        .unwrap()
        .unwrap();
    let answered = Instant::now();
    assert_eq!(status(&response[..read]), 404);
    let (rest, closed) = until_closed(&mut idle).await;
    assert_eq!(rest, b"");
    // The clock restarts when hyper starts waiting for the next head, which
    // is before the client sees the response; allow for that ordering.
    assert!(
        closed - answered >= HEADER_TIMEOUT / 2,
        "closed {:?} after the response",
        closed - answered
    );
    server.stop().await;
}

/// The cap counts sockets from accept: with it full of silent sockets a
/// legitimate client waits in the listen backlog, is served once a silent
/// socket times out, and is never accepted and dropped. Upgraded WebSockets
/// leave the count (three sessions fit under a cap of two) and the header
/// clock never runs on them: they still answer after the silent sockets
/// were closed by it.
#[tokio::test]
async fn test_cap_full_of_silent_sockets_serves_a_client_after_they_time_out() {
    let header_timeout = Duration::from_millis(500);
    let server = Server::start(Limits {
        max_open_connections: 2,
        header_read_timeout: header_timeout,
        ..Limits::default()
    })
    .await;

    let mut sessions = Vec::new();
    for _ in 0..3 {
        sessions.push(server.attach().await);
    }

    let mut silent = Vec::new();
    for _ in 0..2 {
        silent.push(TcpStream::connect(server.addr).await.unwrap());
    }
    let silent_closed = silent
        .into_iter()
        .map(|mut socket| tokio::spawn(async move { until_closed(&mut socket).await }))
        .collect::<Vec<_>>();

    let asked = Instant::now();
    let mut client = TcpStream::connect(server.addr).await.unwrap();
    client
        .write_all(
            format!(
                "GET /missing HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
                server.addr
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let (response, answered) = until_closed(&mut client).await;
    assert_eq!(status(&response), 404);
    // Every slot was held by a silent socket accepted before this client
    // connected, so it waited for one of their timers.
    assert!(
        answered - asked >= header_timeout / 2,
        "served after {:?}, before any silent socket could time out",
        answered - asked
    );
    for closed in silent_closed {
        let (received, _) = closed.await.unwrap();
        assert_eq!(received, b"");
    }

    for (index, session) in sessions.iter_mut().enumerate() {
        round_trip(session, &format!("after-timeout-{index}")).await;
    }
    server.stop().await;
}

/// A `Host` the allow-list refuses, in a request that asks for keep-alive.
const REFUSED_HOST_REQUEST: &str = "GET /ws HTTP/1.1\r\nHost: rebind.example\r\n\r\n";

/// The Host/Origin refusal is answered once and its connection closed,
/// though the request asked for keep-alive: the header-read timeout is a
/// minute, so only the response's `Connection: close` can end it in time.
#[tokio::test]
async fn test_host_refusal_closes_its_connection() {
    let server = Server::start(Limits {
        header_read_timeout: Duration::from_mins(1),
        ..Limits::default()
    })
    .await;
    let mut refused = TcpStream::connect(server.addr).await.unwrap();
    refused
        .write_all(REFUSED_HOST_REQUEST.as_bytes())
        .await
        .unwrap();
    let (response, _) = until_closed(&mut refused).await;
    assert_eq!(status(&response), 403);
    let response = String::from_utf8(response).unwrap().to_ascii_lowercase();
    assert!(response.contains("\r\nconnection: close\r\n"), "{response}");
    server.stop().await;
}

/// The exposure gate's refusal carries `Connection: close` too. A request
/// with no connection addresses has no ends to judge and is refused, which
/// reaches the gate without a non-loopback interface.
#[tokio::test]
async fn test_exposure_refusal_closes_its_connection() {
    let server = Server::start(Limits::default()).await;
    let request = axum::http::Request::get("/ws")
        .header("host", server.addr.to_string())
        .body(axum::body::Body::empty())
        .unwrap();
    let response = TowerToHyperService::new(swarmd::router(server.state.clone(), None))
        .call(request)
        .await
        .unwrap();
    assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
    assert_eq!(
        response.headers().get(axum::http::header::CONNECTION),
        Some(&axum::http::HeaderValue::from_static("close"))
    );
    server.stop().await;
}

/// A refused peer cannot keep its slot by pipelining requests and never
/// reading the answers: the first refusal closes the connection, so with a
/// cap of one a legitimate client queued behind it is served long before
/// the (minute-long) header-read timeout could free the slot. Without the
/// close the 403s fill the peer's small receive buffer and the server's
/// send buffer, hyper stops reading heads, and the slot is never freed.
#[tokio::test]
async fn test_refused_peer_that_pipelines_and_never_reads_does_not_hold_its_slot() {
    let server = Server::start(Limits {
        max_open_connections: 1,
        header_read_timeout: Duration::from_mins(1),
        ..Limits::default()
    })
    .await;

    let socket = TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(2048).unwrap();
    let mut attacker = socket.connect(server.addr).await.unwrap();
    let batch = REFUSED_HOST_REQUEST.repeat(1000);
    let flood = tokio::spawn(async move {
        // Ends when the server closes the socket; the cap bounds the flood
        // if it never does. Nothing is ever read from `attacker`.
        for _ in 0..200 {
            if attacker.write_all(batch.as_bytes()).await.is_err() {
                break;
            }
        }
        attacker
    });

    let mut client = TcpStream::connect(server.addr).await.unwrap();
    client
        .write_all(
            format!(
                "GET /missing HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
                server.addr
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    // `until_closed` bounds this by `WAIT`, far under the header-read timeout.
    let (response, _) = until_closed(&mut client).await;
    assert_eq!(status(&response), 404);

    flood.abort();
    server.stop().await;
}

/// A served peer cannot keep its slot by pipelining requests and never
/// reading the answers: once hyper's writes to it have been blocked for the
/// write-stall timeout, its connection ends, so with a cap of one a client
/// queued behind it is served. hyper reads no new head while a response
/// waits to be flushed, so the minute-long header-read clock never frees
/// it.
#[tokio::test]
async fn test_served_peer_that_pipelines_and_never_reads_does_not_hold_its_slot() {
    let server = Server::start(Limits {
        max_open_connections: 1,
        header_read_timeout: Duration::from_mins(1),
        write_stall_timeout: Duration::from_millis(500),
        ..Limits::default()
    })
    .await;

    let socket = TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(2048).unwrap();
    let mut reader_gone = socket.connect(server.addr).await.unwrap();
    let batch = format!("GET /missing HTTP/1.1\r\nHost: {}\r\n\r\n", server.addr).repeat(1000);
    let flood = tokio::spawn(async move {
        // Ends when the server closes the socket; the cap bounds the flood
        // if it never does. Nothing is ever read from `reader_gone`.
        for _ in 0..200 {
            if reader_gone.write_all(batch.as_bytes()).await.is_err() {
                break;
            }
        }
        reader_gone
    });

    let mut client = TcpStream::connect(server.addr).await.unwrap();
    client
        .write_all(
            format!(
                "GET /missing HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
                server.addr
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    // `until_closed` bounds this by `WAIT`, far past the write-stall timeout
    // plus one stall check.
    let (response, _) = until_closed(&mut client).await;
    assert_eq!(status(&response), 404);

    flood.abort();
    server.stop().await;
}

/// A request head far past the 64 KiB read buffer is refused (`431`, or a
/// reset that discards it) and its connection closed at once, with keep-alive
/// asked for and a minute-long header-read timeout, so with a cap of one the
/// next client is served.
#[tokio::test]
async fn test_oversized_request_head_is_refused_and_frees_its_slot() {
    let server = Server::start(Limits {
        max_open_connections: 1,
        header_read_timeout: Duration::from_mins(1),
        ..Limits::default()
    })
    .await;
    let mut oversized = TcpStream::connect(server.addr).await.unwrap();
    let head = format!(
        "GET /missing HTTP/1.1\r\nHost: {}\r\nX-Padding: {}\r\n\r\n",
        server.addr,
        // hyper checks the cap only while a head is incomplete, and one read
        // can take up to the cap again, so this is past twice the cap and
        // still under hyper's default of about 400 KiB.
        "a".repeat(256 * 1024)
    );
    // The server may close before it has read all of it.
    let _ = oversized.write_all(head.as_bytes()).await;
    let (response, _) = until_closed(&mut oversized).await;
    if !response.is_empty() {
        assert_eq!(status(&response), 431);
    }

    let mut client = TcpStream::connect(server.addr).await.unwrap();
    client
        .write_all(
            format!(
                "GET /missing HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
                server.addr
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let (response, _) = until_closed(&mut client).await;
    assert_eq!(status(&response), 404);
    server.stop().await;
}

/// A socket that pings before `hello` and never reads cannot pile up pongs
/// or hold its handshake permit: past four control frames the handshake is
/// closed as invalid, long before the (minute-long) handshake deadline, with
/// at most one pong per ping it read, and with a pool of one a fresh
/// unauthenticated upgrade is admitted right after.
#[tokio::test]
async fn test_pings_before_hello_are_capped_and_free_the_handshake_permit() {
    let server = Server::start(Limits {
        max_pending_handshakes: 1,
        handshake_deadline: Duration::from_mins(1),
        ..Limits::default()
    })
    .await;
    let mut flood = raw_upgrade(server.addr).await;
    flood.write_all(&masked_ping().repeat(16)).await.unwrap();

    // `until_closed` bounds this by `WAIT`, far under the handshake deadline.
    let (received, _) = until_closed(&mut flood).await;
    let frames = server_frames(&received);
    let pongs = frames.iter().filter(|(op, _)| *op == OP_PONG).count();
    assert!(
        pongs <= 5,
        "{pongs} pongs queued for a peer that never read"
    );
    if let Some((OP_CLOSE, payload)) = frames.last() {
        assert_eq!(payload.get(..2), Some(&1008_u16.to_be_bytes()[..]));
    }

    let admitted = raw_upgrade(server.addr).await;
    drop(admitted);
    server.stop().await;
}

/// Shutdown closes an idle keep-alive connection and a silent socket at
/// once, refuses new connections, and does not wait for either timeout:
/// both are far longer than the bound on `stop`.
#[tokio::test]
async fn test_shutdown_closes_idle_and_silent_connections_at_once() {
    let server = Server::start(Limits {
        header_read_timeout: Duration::from_mins(1),
        drain_timeout: Duration::from_mins(1),
        ..Limits::default()
    })
    .await;
    let addr = server.addr;
    let mut idle = TcpStream::connect(addr).await.unwrap();
    idle.write_all(format!("GET /missing HTTP/1.1\r\nHost: {addr}\r\n\r\n").as_bytes())
        .await
        .unwrap();
    let mut response = vec![0; 4096];
    let read = tokio::time::timeout(WAIT, idle.read(&mut response))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(status(&response[..read]), 404);
    let mut silent = TcpStream::connect(addr).await.unwrap();

    let took = server.stop().await;
    assert!(took < WAIT, "shutdown took {took:?}");
    assert_eq!(until_closed(&mut idle).await.0, b"");
    assert_eq!(until_closed(&mut silent).await.0, b"");
    assert!(
        TcpStream::connect(addr).await.is_err(),
        "the listener should be closed after shutdown"
    );
}

/// A request in flight when shutdown starts is answered in full, with the
/// peer address its handler saw through `ConnectInfo`, and `serve_router`
/// returns once it has.
#[tokio::test]
async fn test_shutdown_finishes_a_request_in_flight() {
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let app = Router::new().route(
        "/slow",
        get({
            let (entered, release) = (Arc::clone(&entered), Arc::clone(&release));
            move |ConnectInfo(addrs): ConnectInfo<ConnectionAddrs>| async move {
                entered.notify_one();
                release.notified().await;
                addrs.remote.to_string()
            }
        }),
    );
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let shutdown = CancellationToken::new();
    let limits = Limits {
        header_read_timeout: Duration::from_mins(1),
        drain_timeout: Duration::from_mins(1),
        ..Limits::default()
    };
    let server = tokio::spawn({
        let shutdown = shutdown.clone();
        async move { swarmd::serve_router(listener, app, &limits, &shutdown).await }
    });

    let mut client = TcpStream::connect(addr).await.unwrap();
    let peer = client.local_addr().unwrap();
    client
        .write_all(format!("GET /slow HTTP/1.1\r\nHost: {addr}\r\n\r\n").as_bytes())
        .await
        .unwrap();
    tokio::time::timeout(WAIT, entered.notified())
        .await
        .unwrap();
    shutdown.cancel();
    assert!(
        !server.is_finished(),
        "serve_router returned with a request in flight"
    );
    release.notify_one();

    // Keep-alive was disabled by the shutdown, so the server closes the
    // connection after this response.
    let (response, _) = until_closed(&mut client).await;
    let response = String::from_utf8(response).unwrap();
    assert_eq!(status(response.as_bytes()), 200);
    assert!(response.ends_with(&format!("\r\n\r\n{peer}")), "{response}");
    tokio::time::timeout(WAIT, server).await.unwrap().unwrap();
}
