//! [`StallWatch`]: a socket wrapper that records since when its writes have
//! been blocked, so [`crate::serve_router`] can end an HTTP connection whose
//! peer stopped reading. hyper has no write timeout, and while a response
//! waits to be flushed it reads no new request head, so its header-read
//! clock does not run either.

use std::io::{self, IoSlice};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use parking_lot::Mutex;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::time::Instant;

/// The read side of a [`StallWatch`]: since when its writes have been
/// blocked, `None` while they go through.
#[derive(Clone, Debug, Default)]
pub(crate) struct Stall(Arc<Mutex<Option<Instant>>>);

impl Stall {
    /// How long the writes have been blocked as of `now`, if they are.
    pub(crate) fn blocked_for(&self, now: Instant) -> Option<Duration> {
        self.0
            .lock()
            .map(|since| now.saturating_duration_since(since))
    }
}

/// `io` with every write and flush watched: the first one that returns
/// `Pending` records the instant in its [`Stall`], and the next one that
/// completes clears it.
#[derive(Debug)]
pub(crate) struct StallWatch<T> {
    io: T,
    stall: Stall,
    /// Whether `stall` holds an instant, so the lock is taken only when that
    /// changes.
    stalled: bool,
}

impl<T> StallWatch<T> {
    /// Wraps `io`; the [`Stall`] reports on its writes.
    pub(crate) fn new(io: T) -> (Self, Stall) {
        let stall = Stall::default();
        let watched = Self {
            io,
            stall: stall.clone(),
            stalled: false,
        };
        (watched, stall)
    }

    fn record<R>(&mut self, poll: Poll<R>) -> Poll<R> {
        match (&poll, self.stalled) {
            (Poll::Pending, false) => {
                *self.stall.0.lock() = Some(Instant::now());
                self.stalled = true;
            }
            (Poll::Ready(_), true) => {
                *self.stall.0.lock() = None;
                self.stalled = false;
            }
            _ => {}
        }
        poll
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for StallWatch<T> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().io).poll_read(cx, buf)
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for StallWatch<T> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        let poll = Pin::new(&mut this.io).poll_write(cx, buf);
        this.record(poll)
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        let poll = Pin::new(&mut this.io).poll_write_vectored(cx, bufs);
        this.record(poll)
    }

    fn is_write_vectored(&self) -> bool {
        self.io.is_write_vectored()
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let poll = Pin::new(&mut this.io).poll_flush(cx);
        this.record(poll)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().io).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::AsyncWriteExt;

    use super::*;

    /// A write that blocks is recorded and stays recorded while it blocks;
    /// one that completes clears the record.
    #[tokio::test]
    async fn test_a_blocked_write_is_recorded_until_a_write_completes() {
        // A 16-byte pipe: writes block once it is full until it is read.
        let (writer, mut reader) = tokio_util::io::simplex::new(16);
        let (mut watched, stall) = StallWatch::new(writer);
        assert_eq!(stall.blocked_for(Instant::now()), None);

        watched.write_all(&[0; 16]).await.unwrap();
        let blocked = tokio::time::timeout(Duration::from_millis(50), watched.write_all(&[0; 1]));
        assert!(
            blocked.await.is_err(),
            "the full pipe should block the write"
        );
        assert!(stall.blocked_for(Instant::now()).is_some());

        let mut drained = [0; 16];
        tokio::io::AsyncReadExt::read_exact(&mut reader, &mut drained)
            .await
            .unwrap();
        watched.write_all(&[0; 1]).await.unwrap();
        assert_eq!(stall.blocked_for(Instant::now()), None);
    }
}
