//! The connection's writer task: drains the control and event lanes into
//! the socket (see "Lanes and ordering" in the [`super`] module doc).

use std::time::Duration;

use axum::extract::ws::{Message, Utf8Bytes};
use futures_util::{Sink, SinkExt};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

/// Frames the writer coalesces into one flush.
const WRITE_BATCH: usize = 64;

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

/// Drains both lanes into the socket, control first, coalescing whatever is
/// already queued into one flush. Returns after writing a close frame, or
/// once both lanes are closed and empty. After each flush of a batch that
/// held a `Ping`, sends the instant of that flush on `pinged`, so the
/// connection's liveness clock knows when the ping left.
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
    deadline: Duration,
    pinged: &watch::Sender<Instant>,
) -> Result<(), WriteError<S::Error>> {
    loop {
        let first = tokio::select! {
            biased;
            Some(message) = control.recv() => message,
            Some(text) = events.recv() => Message::Text(text),
            else => return Ok(()),
        };
        let batch = write_batch(&mut sink, first, &mut events, &mut control);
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

/// What one flushed batch held.
struct Written {
    /// A close frame, which ends the writer.
    closing: bool,
    /// A `Ping`.
    ping: bool,
}

/// Writes `first` and up to [`WRITE_BATCH`] frames already queued behind it
/// (control first), then flushes.
async fn write_batch<S: Sink<Message> + Unpin>(
    sink: &mut S,
    first: Message,
    events: &mut mpsc::Receiver<Utf8Bytes>,
    control: &mut mpsc::Receiver<Message>,
) -> Result<Written, S::Error> {
    let mut closing = matches!(first, Message::Close(_));
    let mut ping = matches!(first, Message::Ping(_));
    sink.feed(first).await?;
    let mut batched = 1;
    while !closing && batched < WRITE_BATCH {
        let next = match control.try_recv() {
            Ok(message) => message,
            Err(_) => match events.try_recv() {
                Ok(text) => Message::Text(text),
                Err(_) => break,
            },
        };
        closing = matches!(next, Message::Close(_));
        ping |= matches!(next, Message::Ping(_));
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
    use crate::ws::{CONTROL_LANE_CAPACITY, EVENT_LANE_CAPACITY, close_message};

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
        write_frames(&mut written, events_rx, control_rx, DEADLINE, &pinged())
            .await
            .unwrap();
        let written = texts(&written);
        assert_eq!(written.len(), FLOOD + 1);
        assert_eq!(written[0], "rpcResult", "the control lane goes first");
        let events: Vec<_> = (0..FLOOD).map(|seq| format!("event {seq}")).collect();
        assert_eq!(written[1..], events, "events keep their FIFO order");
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
        write_frames(&mut written, events_rx, control_rx, DEADLINE, &pinged())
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
            write_frames(Wedged, events_rx, control_rx, deadline, &pinged()),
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
        write_frames(&mut written, events_rx, control_rx, DEADLINE, &pinged)
            .await
            .unwrap();
        assert!(!flushed.has_changed().unwrap(), "no ping was written");

        let before = Instant::now();
        let (events_tx, events_rx) = mpsc::channel(EVENT_LANE_CAPACITY);
        let (control_tx, control_rx) = mpsc::channel(CONTROL_LANE_CAPACITY);
        events_tx.try_send(Utf8Bytes::from("event")).unwrap();
        control_tx
            .try_send(Message::Ping(axum::body::Bytes::new()))
            .unwrap();
        drop((events_tx, control_tx));
        let mut written = Vec::new();
        write_frames(&mut written, events_rx, control_rx, DEADLINE, &pinged)
            .await
            .unwrap();
        assert!(matches!(written.first(), Some(Message::Ping(_))));
        assert!(
            flushed.has_changed().unwrap(),
            "the ping's flush is published"
        );
        assert!(*flushed.borrow_and_update() >= before);
    }
}
