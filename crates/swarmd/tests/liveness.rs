//! The liveness check on authenticated WebSockets ([`Limits::ping_interval`]
//! and [`Limits::liveness_timeout`]) on real loopback sockets: a client that
//! never answers a ping gives its connection slot back once one ping
//! interval plus the timeout passes, and a client that answers (tungstenite does so whenever it reads)
//! is never dropped.
//!
//! The limits are shrunk so no test waits long; every wait is bounded by
//! [`WAIT`] and ends on an event (a socket closing, a frame arriving), never
//! on a sleep.

use std::net::{Ipv4Addr, SocketAddr};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use tokio::io::AsyncReadExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use swarm_core::Paths;
use swarm_core::protocol::{ClientFrame, ServerFrame};
use swarm_core::runtime::{Runtime, RuntimeConfig};
use swarmd::auth::{DaemonToken, HostPolicy};
use swarmd::exposure::ExposurePolicy;
use swarmd::{AppState, Limits};

type WsStream = tokio_tungstenite::WebSocketStream<MaybeTlsStream<TcpStream>>;

/// The bound on every wait for something the server must do.
const WAIT: Duration = Duration::from_secs(10);

/// The ping interval the tests run with.
const PING_INTERVAL: Duration = Duration::from_millis(100);

/// The liveness timeout the tests run with.
const LIVENESS_TIMEOUT: Duration = Duration::from_millis(500);

/// How late past [`SILENCE_LIMIT`] the server may drop a silent client
/// and still count as on time: scheduling slack on a loaded test machine,
/// far below anything a missing liveness check could produce.
const SLACK: Duration = Duration::from_secs(3);

/// How long the server hears nothing from an idle client before it drops
/// it: the first ping goes out at most one interval after the last frame,
/// and its pong gets the liveness timeout.
const SILENCE_LIMIT: Duration = PING_INTERVAL.saturating_add(LIVENESS_TIMEOUT);

/// `swarmd::serve` with the full router on an ephemeral loopback port, one
/// authenticated connection slot and the shrunk liveness limits.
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
    async fn start() -> Self {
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
            Limits {
                max_connections: 1,
                ping_interval: PING_INTERVAL,
                liveness_timeout: LIVENESS_TIMEOUT,
                ..Limits::default()
            },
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

    async fn stop(self) {
        self.state.shutdown_token().cancel();
        tokio::time::timeout(WAIT, self.server)
            .await
            .expect("serve should return within the drain")
            .unwrap()
            .unwrap();
        self.runtime.metrics_cancel.cancel();
    }

    /// A Bearer-authenticated WebSocket past `hello`, `ready` and
    /// `replayEnd`, plus the moment just before its `hello` was sent: the
    /// last frame it sends unless the caller sends more.
    async fn attach(&self) -> (WsStream, Instant) {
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
            .expect("the single connection slot should be free");
        let hello_sent = Instant::now();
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
        (ws, hello_sent)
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
        if let WsMessage::Text(text) = next_message(ws).await {
            let value: serde_json::Value = serde_json::from_str(&text).unwrap();
            if value.get("frame").is_some() {
                return serde_json::from_value(value).unwrap();
            }
        }
    }
}

/// The next WebSocket message of any kind. Reading is what makes
/// tungstenite write its queued `Pong` replies.
async fn next_message(ws: &mut WsStream) -> WsMessage {
    tokio::time::timeout(WAIT, ws.next())
        .await
        .expect("timed out waiting for a WS message")
        .expect("the WebSocket ended")
        .expect("WS transport error")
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

/// A client that stays connected but never reads again, so it never
/// answers a ping, is dropped once [`SILENCE_LIMIT`] passes after its last
/// frame (`hello`), and its connection slot comes back: with one slot,
/// a second client then attaches at once.
#[tokio::test]
async fn test_client_that_never_answers_pings_is_dropped_and_frees_its_slot() {
    let server = Server::start().await;
    let (mut stale, hello_sent) = server.attach().await;

    // Read the socket underneath tungstenite from here on: everything the
    // server writes (events, pings) is drained, so its writer never stalls,
    // and no `Pong` is ever written back.
    let MaybeTlsStream::Plain(tcp) = stale.get_mut() else {
        panic!("a ws:// connection is plain TCP");
    };
    let mut drained = Vec::new();
    match tokio::time::timeout(WAIT, tcp.read_to_end(&mut drained)).await {
        Ok(Ok(_)) => {}
        Ok(Err(error)) => assert_eq!(
            error.kind(),
            std::io::ErrorKind::ConnectionReset,
            "unexpected read error: {error}"
        ),
        Err(_) => panic!("the server kept a client that never answers pings for {WAIT:?}"),
    }
    let dropped_after = hello_sent.elapsed();
    assert!(
        dropped_after >= SILENCE_LIMIT,
        "dropped {dropped_after:?} after the last frame, before the ping interval plus the liveness timeout"
    );
    assert!(
        dropped_after < SILENCE_LIMIT + SLACK,
        "dropped {dropped_after:?} after the last frame"
    );

    // The slot was released before the socket closed.
    let (mut fresh, _) = server.attach().await;
    round_trip(&mut fresh, "after-drop").await;
    server.stop().await;
}

/// A client that keeps reading answers every ping (tungstenite echoes each
/// ping's payload, an id the server counts up), so it outlives several
/// liveness timeouts without sending a frame of its own and is still served
/// at the end.
#[tokio::test]
async fn test_client_that_answers_pings_is_never_dropped() {
    let server = Server::start().await;
    let (mut healthy, hello_sent) = server.attach().await;

    let mut ids = Vec::new();
    while hello_sent.elapsed() < 4 * LIVENESS_TIMEOUT {
        match next_message(&mut healthy).await {
            WsMessage::Ping(payload) => {
                let id: [u8; 8] = payload[..].try_into().expect("an eight-byte ping id");
                ids.push(u64::from_be_bytes(id));
            }
            WsMessage::Close(frame) => panic!("the server closed a live client: {frame:?}"),
            _ => {}
        }
    }
    assert!(ids.len() >= 2, "the server sent {} pings", ids.len());
    assert!(ids.is_sorted_by(|a, b| a < b), "ping ids count up: {ids:?}");
    round_trip(&mut healthy, "still-served").await;
    server.stop().await;
}
