//! The connection's writer task: drains the ping, control and event lanes
//! into the socket (see "Lanes and ordering" in the [`super`] module doc).

use std::time::Duration;

use axum::body::Bytes;
use axum::extract::ws::{Message, Utf8Bytes};
use futures_util::{Sink, SinkExt};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

use super::liveness::PingPayload;

/// Frames the writer coalesces into one flush.
const WRITE_BATCH: usize = 64;

/// A batch takes no further frame once it holds this many bytes. The deadline
/// is one batch's, and a message a person sent is a frame of up to 256 KiB of
/// text: 64 of those in a replay would be more than a slow link carries in time.
const WRITE_BATCH_BYTES: usize = 256 * 1024;

/// Why [`write_frames`] stopped before writing a close frame.
#[derive(Debug, thiserror::Error)]
pub(super) enum WriteError<E> {
    /// The socket refused a frame or a flush.
    #[error("{0}")]
    Sink(E),
    /// One batch was not written within the deadline: the peer stopped
    /// reading, or its link is too slow to serve.
    #[error("a batch of frames was not written within {0:?}")]
    Stalled(Duration),
}

/// Drains the lanes into the socket, coalescing whatever is already queued
/// into one flush. Each frame it picks is the ping waiting on `pings` if
/// there is one, else the next control frame, else the next event, so a
/// ping waits at most for the batch being flushed. Returns after writing a
/// close frame, or once every lane is closed and empty. After each flush of
/// a batch that held a ping, sends the instant of that flush on `pinged`,
/// so the connection's liveness clock knows when the ping left.
///
/// # Errors
///
/// [`WriteError::Stalled`] when one batch (its frames and their flush) is
/// not written within `deadline`. The deadline covers the whole batch,
/// because `feed` waits for the sink to be ready as well as `flush` does,
/// and only runs while there is something to write: an idle connection
/// waits on its lanes for ever.
pub(super) async fn write_frames<S: Sink<Message> + Unpin>(
    mut sink: S,
    mut events: mpsc::Receiver<Utf8Bytes>,
    mut control: mpsc::Receiver<Message>,
    mut pings: mpsc::Receiver<PingPayload>,
    deadline: Duration,
    pinged: &watch::Sender<Instant>,
) -> Result<(), WriteError<S::Error>> {
    loop {
        let first = tokio::select! {
            biased;
            Some(payload) = pings.recv() => ping_message(payload),
            Some(message) = control.recv() => message,
            Some(text) = events.recv() => Message::Text(text),
            else => return Ok(()),
        };
        let batch = write_batch(&mut sink, first, &mut events, &mut control, &mut pings);
        let written = tokio::time::timeout(deadline, batch)
            .await
            .map_err(|_| WriteError::Stalled(deadline))?
            .map_err(WriteError::Sink)?;
        if written.ping {
            pinged.send_replace(Instant::now());
        }
        if written.closing {
            return Ok(());
        }
    }
}

/// A `Ping` carrying `payload`.
fn ping_message(payload: PingPayload) -> Message {
    Message::Ping(Bytes::copy_from_slice(&payload))
}

/// What one flushed batch held.
struct Written {
    /// A close frame, which ends the writer.
    closing: bool,
    /// A `Ping`.
    ping: bool,
}

/// The bytes of a frame's text or data.
fn weight(message: &Message) -> usize {
    match message {
        Message::Text(text) => text.len(),
        Message::Binary(data) | Message::Ping(data) | Message::Pong(data) => data.len(),
        Message::Close(_) => 0,
    }
}

/// Writes `first` and up to `WRITE_BATCH - 1` frames already queued behind
/// it (a ping first, then control, then events), then flushes. It stops
/// sooner once the batch holds [`WRITE_BATCH_BYTES`]. A ping queued while the
/// batch is still being collected joins it.
async fn write_batch<S: Sink<Message> + Unpin>(
    sink: &mut S,
    first: Message,
    events: &mut mpsc::Receiver<Utf8Bytes>,
    control: &mut mpsc::Receiver<Message>,
    pings: &mut mpsc::Receiver<PingPayload>,
) -> Result<Written, S::Error> {
    let mut closing = matches!(first, Message::Close(_));
    let mut ping = matches!(first, Message::Ping(_));
    let mut bytes = weight(&first);
    sink.feed(first).await?;
    let mut batched = 1;
    while !closing && batched < WRITE_BATCH && bytes < WRITE_BATCH_BYTES {
        let next = if let Ok(payload) = pings.try_recv() {
            ping = true;
            ping_message(payload)
        } else if let Ok(message) = control.try_recv() {
            message
        } else if let Ok(text) = events.try_recv() {
            Message::Text(text)
        } else {
            break;
        };
        closing = matches!(next, Message::Close(_));
        bytes += weight(&next);
        sink.feed(next).await?;
        batched += 1;
    }
    sink.flush().await?;
    Ok(Written { closing, ping })
}

#[cfg(test)]
mod tests {
    use axum::extract::ws::close_code;

    use std::convert::Infallible;
    use std::pin::Pin;
    use std::task::{Context, Poll};

    use super::*;
    use crate::ws::{
        CONTROL_LANE_CAPACITY, EVENT_LANE_CAPACITY, PING_LANE_CAPACITY, close_message,
    };

    /// A deadline no test reaches unless the sink is wedged.
    const DEADLINE: Duration = Duration::from_secs(10);

    /// A socket whose peer stopped reading: it never takes another frame.
    struct Wedged;

    impl Sink<Message> for Wedged {
        type Error = Infallible;

        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
            Poll::Pending
        }

        fn start_send(self: Pin<&mut Self>, _: Message) -> Result<(), Infallible> {
            unreachable!("poll_ready never reports ready")
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
            Poll::Pending
        }

        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
            Poll::Pending
        }
    }

    /// A socket that takes every frame at once and, as it takes the first,
    /// queues `ping` on the ping lane: a ping queued while a batch is being
    /// collected.
    struct PingsMidBatch {
        written: Vec<Message>,
        ping: Option<(mpsc::Sender<PingPayload>, PingPayload)>,
    }

    impl Sink<Message> for PingsMidBatch {
        type Error = Infallible;

        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
            Poll::Ready(Ok(()))
        }

        fn start_send(self: Pin<&mut Self>, message: Message) -> Result<(), Infallible> {
            let this = self.get_mut();
            this.written.push(message);
            if let Some((pings, payload)) = this.ping.take() {
                pings.try_send(payload).unwrap();
            }
            Ok(())
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
            Poll::Ready(Ok(()))
        }

        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
            Poll::Ready(Ok(()))
        }
    }

    /// An empty, closed ping lane.
    fn no_pings() -> mpsc::Receiver<PingPayload> {
        mpsc::channel(PING_LANE_CAPACITY).1
    }

    /// A `pinged` sender nothing reads.
    fn pinged() -> watch::Sender<Instant> {
        watch::Sender::new(Instant::now())
    }

    /// The text of every message a writer produced, in wire order.
    fn texts(written: &[Message]) -> Vec<&str> {
        written
            .iter()
            .map(|message| match message {
                Message::Text(text) => text.as_str(),
                Message::Close(_) => "<close>",
                other => panic!("unexpected message {other:?}"),
            })
            .collect()
    }

    /// An `rpcResult` queued behind a flood of events is written first, and
    /// the events keep their order after it: the writer serves the control
    /// lane before the event lane, so the result never waits for the flood
    /// to drain.
    #[tokio::test]
    async fn test_writer_serves_rpc_results_before_a_queued_event_flood() {
        const FLOOD: usize = 1000;
        let (events_tx, events_rx) = mpsc::channel(EVENT_LANE_CAPACITY);
        let (control_tx, control_rx) = mpsc::channel(CONTROL_LANE_CAPACITY);
        for seq in 0..FLOOD {
            events_tx
                .try_send(Utf8Bytes::from(format!("event {seq}")))
                .unwrap();
        }
        control_tx
            .try_send(Message::Text("rpcResult".into()))
            .unwrap();
        drop((events_tx, control_tx));

        let mut written = Vec::new();
        write_frames(
            &mut written,
            events_rx,
            control_rx,
            no_pings(),
            DEADLINE,
            &pinged(),
        )
        .await
        .unwrap();
        let written = texts(&written);
        assert_eq!(written.len(), FLOOD + 1);
        assert_eq!(written[0], "rpcResult", "the control lane goes first");
        let events: Vec<_> = (0..FLOOD).map(|seq| format!("event {seq}")).collect();
        assert_eq!(written[1..], events, "events keep their FIFO order");
    }

    /// Counts what is written between two flushes, in bytes of text.
    #[derive(Default)]
    struct Weighs {
        batch: usize,
        flushed: Vec<usize>,
    }

    impl Sink<Message> for Weighs {
        type Error = Infallible;

        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
            Poll::Ready(Ok(()))
        }

        fn start_send(self: Pin<&mut Self>, message: Message) -> Result<(), Infallible> {
            self.get_mut().batch += message.into_data().len();
            Ok(())
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
            let this = self.get_mut();
            this.flushed.push(std::mem::take(&mut this.batch));
            Poll::Ready(Ok(()))
        }

        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
            Poll::Ready(Ok(()))
        }
    }

    /// The deadline is one batch's, so a batch must be something a slow link
    /// can carry within it: a replay of long messages is written a few at a
    /// time, not 64 at once.
    #[tokio::test]
    async fn test_a_batch_of_long_frames_is_bounded_in_bytes() {
        const FRAMES: usize = 20;
        let long = "x".repeat(WRITE_BATCH_BYTES / 2 + 1);
        let (events_tx, events_rx) = mpsc::channel(EVENT_LANE_CAPACITY);
        let (_, control_rx) = mpsc::channel(CONTROL_LANE_CAPACITY);
        for _ in 0..FRAMES {
            events_tx.try_send(Utf8Bytes::from(long.as_str())).unwrap();
        }
        drop(events_tx);
        let mut sink = Weighs::default();
        write_frames(
            &mut sink,
            events_rx,
            control_rx,
            no_pings(),
            DEADLINE,
            &pinged(),
        )
        .await
        .unwrap();
        assert_eq!(sink.flushed, [2 * long.len(); FRAMES / 2]);
    }

    /// A close frame on the control lane ends the writer at once, without
    /// first draining the queued events.
    #[tokio::test]
    async fn test_writer_stops_after_a_close_frame() {
        let (events_tx, events_rx) = mpsc::channel(EVENT_LANE_CAPACITY);
        let (control_tx, control_rx) = mpsc::channel(CONTROL_LANE_CAPACITY);
        for seq in 0..10 {
            events_tx
                .try_send(Utf8Bytes::from(seq.to_string()))
                .unwrap();
        }
        control_tx
            .try_send(close_message(close_code::AWAY, "Bye."))
            .unwrap();

        let mut written = Vec::new();
        write_frames(
            &mut written,
            events_rx,
            control_rx,
            no_pings(),
            DEADLINE,
            &pinged(),
        )
        .await
        .unwrap();
        assert_eq!(texts(&written), ["<close>"]);
    }

    /// A socket that stops taking frames ends the writer with `Stalled` once
    /// the deadline passes, instead of holding the connection for ever. The
    /// lanes stay open, so nothing else could end it.
    #[tokio::test]
    async fn test_writer_gives_up_on_a_socket_that_takes_no_frame() {
        let deadline = Duration::from_millis(50);
        let (events_tx, events_rx) = mpsc::channel(EVENT_LANE_CAPACITY);
        let (_control_tx, control_rx) = mpsc::channel(CONTROL_LANE_CAPACITY);
        events_tx.try_send(Utf8Bytes::from("event")).unwrap();

        let ended = tokio::time::timeout(
            DEADLINE,
            write_frames(
                Wedged,
                events_rx,
                control_rx,
                no_pings(),
                deadline,
                &pinged(),
            ),
        )
        .await
        .expect("the writer should give up on its own");
        assert!(
            matches!(ended, Err(WriteError::Stalled(stalled)) if stalled == deadline),
            "{ended:?}"
        );
        drop(events_tx);
    }

    /// A flushed batch that held a ping publishes when it was flushed; one
    /// without a ping publishes nothing.
    #[tokio::test]
    async fn test_writer_publishes_when_a_ping_was_flushed() {
        let (pinged, mut flushed) = watch::channel(Instant::now());
        let (events_tx, events_rx) = mpsc::channel(EVENT_LANE_CAPACITY);
        let (control_tx, control_rx) = mpsc::channel(CONTROL_LANE_CAPACITY);
        events_tx.try_send(Utf8Bytes::from("event")).unwrap();
        drop((events_tx, control_tx));
        let mut written = Vec::new();
        write_frames(
            &mut written,
            events_rx,
            control_rx,
            no_pings(),
            DEADLINE,
            &pinged,
        )
        .await
        .unwrap();
        assert!(!flushed.has_changed().unwrap(), "no ping was written");

        let before = Instant::now();
        let (events_tx, events_rx) = mpsc::channel(EVENT_LANE_CAPACITY);
        let (control_tx, control_rx) = mpsc::channel(CONTROL_LANE_CAPACITY);
        let (pings_tx, pings_rx) = mpsc::channel(PING_LANE_CAPACITY);
        events_tx.try_send(Utf8Bytes::from("event")).unwrap();
        pings_tx.try_send(7_u64.to_be_bytes()).unwrap();
        drop((events_tx, control_tx, pings_tx));
        let mut written = Vec::new();
        write_frames(
            &mut written,
            events_rx,
            control_rx,
            pings_rx,
            DEADLINE,
            &pinged,
        )
        .await
        .unwrap();
        assert!(
            matches!(written.first(), Some(Message::Ping(payload)) if payload[..] == 7_u64.to_be_bytes()),
            "the ping carries its payload"
        );
        assert!(
            flushed.has_changed().unwrap(),
            "the ping's flush is published"
        );
        assert!(*flushed.borrow_and_update() >= before);
    }

    /// A ping is taken ahead of a full control lane: with 256 `rpcResult`
    /// frames and a flood of events queued, the ping lane still takes the
    /// ping, and it is the first frame written.
    #[tokio::test]
    async fn test_writer_writes_a_ping_ahead_of_a_full_control_lane() {
        const EVENTS: usize = 100;
        let (events_tx, events_rx) = mpsc::channel(EVENT_LANE_CAPACITY);
        let (control_tx, control_rx) = mpsc::channel(CONTROL_LANE_CAPACITY);
        let (pings_tx, pings_rx) = mpsc::channel(PING_LANE_CAPACITY);
        for seq in 0..CONTROL_LANE_CAPACITY {
            control_tx
                .try_send(Message::Text(format!("rpcResult {seq}").into()))
                .unwrap();
        }
        assert!(
            control_tx
                .try_send(Message::Text("one more".into()))
                .is_err(),
            "the control lane is full"
        );
        for seq in 0..EVENTS {
            events_tx
                .try_send(Utf8Bytes::from(format!("event {seq}")))
                .unwrap();
        }
        pings_tx
            .try_send(1_u64.to_be_bytes())
            .expect("the ping lane takes a ping while the control lane is full");
        drop((events_tx, control_tx, pings_tx));

        let mut written = Vec::new();
        write_frames(
            &mut written,
            events_rx,
            control_rx,
            pings_rx,
            DEADLINE,
            &pinged(),
        )
        .await
        .unwrap();
        assert_eq!(written.len(), 1 + CONTROL_LANE_CAPACITY + EVENTS);
        assert!(matches!(written[0], Message::Ping(_)), "{:?}", written[0]);
        assert_eq!(texts(&written[1..])[0], "rpcResult 0");
    }

    /// A ping queued while a batch is being collected joins that batch,
    /// ahead of the control frames still queued, and the batch's flush is
    /// published.
    #[tokio::test]
    async fn test_a_ping_queued_mid_batch_joins_it_ahead_of_control_frames() {
        let (pinged, flushed) = watch::channel(Instant::now());
        let (events_tx, events_rx) = mpsc::channel(EVENT_LANE_CAPACITY);
        let (control_tx, control_rx) = mpsc::channel(CONTROL_LANE_CAPACITY);
        let (pings_tx, pings_rx) = mpsc::channel(PING_LANE_CAPACITY);
        for seq in 0..3 {
            control_tx
                .try_send(Message::Text(format!("rpcResult {seq}").into()))
                .unwrap();
        }
        events_tx.try_send(Utf8Bytes::from("event")).unwrap();
        drop((events_tx, control_tx));
        let mut sink = PingsMidBatch {
            written: Vec::new(),
            ping: Some((pings_tx, 3_u64.to_be_bytes())),
        };

        write_frames(
            &mut sink, events_rx, control_rx, pings_rx, DEADLINE, &pinged,
        )
        .await
        .unwrap();
        let order: Vec<_> = sink
            .written
            .iter()
            .map(|message| match message {
                Message::Ping(_) => "<ping>",
                Message::Text(text) => text.as_str(),
                other => panic!("unexpected message {other:?}"),
            })
            .collect();
        assert_eq!(
            order,
            [
                "rpcResult 0",
                "<ping>",
                "rpcResult 1",
                "rpcResult 2",
                "event"
            ]
        );
        assert!(
            flushed.has_changed().unwrap(),
            "the ping's flush is published"
        );
    }
}
