//! When an authenticated connection counts as silent (see "Liveness" in the
//! [`super`] module doc).

use std::time::Duration;

use tokio::time::Instant;

#[cfg(doc)]
use crate::Limits;

/// One connection's liveness clock: when the client was last heard, and
/// where the ping sent to it since then is.
#[derive(Debug)]
pub(super) struct Liveness {
    /// [`Limits::ping_interval`] plus [`Limits::liveness_timeout`]: how long
    /// an idle client may go unheard.
    silence_limit: Duration,
    /// [`Limits::liveness_timeout`]: how long a client has to answer a ping
    /// once the writer has flushed it.
    liveness_timeout: Duration,
    /// When the client's last frame arrived.
    last_heard: Instant,
    /// A ping is queued and the writer has not flushed it yet.
    ping_queued: bool,
    /// When the writer flushed the first ping since `last_heard`.
    ping_flushed: Option<Instant>,
}

impl Liveness {
    /// A clock for a connection heard from at `now`.
    pub(super) fn new(now: Instant, ping_interval: Duration, liveness_timeout: Duration) -> Self {
        Self {
            silence_limit: ping_interval + liveness_timeout,
            liveness_timeout,
            last_heard: now,
            ping_queued: false,
            ping_flushed: None,
        }
    }

    /// A frame from the client (a pong among them) arrived at `now`.
    pub(super) fn heard(&mut self, now: Instant) {
        self.last_heard = now;
        self.ping_flushed = None;
    }

    /// Whether a ping tick should queue a ping: not while the previous one
    /// still waits in the writer, so pings never pile up behind a slow
    /// batch.
    pub(super) fn wants_ping(&self) -> bool {
        !self.ping_queued
    }

    /// A ping was queued for the writer.
    pub(super) fn ping_queued(&mut self) {
        self.ping_queued = true;
    }

    /// The writer flushed a batch holding the queued ping at `at`.
    pub(super) fn ping_flushed(&mut self, at: Instant) {
        self.ping_queued = false;
        // A flush from before the last frame heard is already answered.
        if at >= self.last_heard && self.ping_flushed.is_none() {
            self.ping_flushed = Some(at);
        }
    }

    /// When the client counts as silent unless a frame arrives first:
    /// `silence_limit` after it was last heard, or, when the first ping
    /// since then left the writer later than that allows,
    /// `liveness_timeout` after that ping was flushed, so its pong
    /// always gets the full timeout. `None` while that ping still waits in
    /// the writer, whose write deadline bounds the wait instead.
    pub(super) fn deadline(&self) -> Option<Instant> {
        let idle = self.last_heard + self.silence_limit;
        match self.ping_flushed {
            Some(flushed) => Some(idle.max(flushed + self.liveness_timeout)),
            None if self.ping_queued => None,
            None => Some(idle),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const INTERVAL: Duration = Duration::from_secs(20);
    const TIMEOUT: Duration = Duration::from_secs(40);

    fn secs(seconds: f64) -> Duration {
        Duration::from_secs_f64(seconds)
    }

    /// An idle client whose pings leave at once is silent 60 s after it was
    /// last heard, however many pings were flushed since: only the first
    /// ping after the last frame moves the deadline, so a peer that
    /// vanished without a FIN while its send buffer still takes pings is
    /// dropped on time.
    #[test]
    fn test_an_idle_client_is_silent_after_the_interval_plus_the_timeout() {
        let heard = Instant::now();
        let mut liveness = Liveness::new(heard, INTERVAL, TIMEOUT);
        assert_eq!(liveness.deadline(), Some(heard + secs(60.0)));
        for tick in 1..=5 {
            assert!(liveness.wants_ping());
            liveness.ping_queued();
            liveness.ping_flushed(heard + INTERVAL * tick);
            assert_eq!(liveness.deadline(), Some(heard + secs(60.0)), "tick {tick}");
        }
    }

    /// A ping that a batch held back until just before the 60 s mark still
    /// gets the full timeout from when it was flushed.
    #[test]
    fn test_a_ping_flushed_late_gets_the_full_timeout_for_its_pong() {
        let heard = Instant::now();
        let mut liveness = Liveness::new(heard, INTERVAL, TIMEOUT);
        liveness.ping_queued();
        liveness.ping_flushed(heard + secs(59.8));
        assert_eq!(liveness.deadline(), Some(heard + secs(99.8)));
    }

    /// While a ping waits in the writer there is no silence deadline, and no
    /// second ping is queued behind it.
    #[test]
    fn test_a_ping_still_in_the_writer_holds_the_deadline() {
        let heard = Instant::now();
        let mut liveness = Liveness::new(heard, INTERVAL, TIMEOUT);
        liveness.ping_queued();
        assert!(!liveness.wants_ping());
        assert_eq!(liveness.deadline(), None);
        liveness.ping_flushed(heard + secs(70.0));
        assert!(liveness.wants_ping());
        assert_eq!(liveness.deadline(), Some(heard + secs(110.0)));
    }

    /// A frame resets the clock, and a ping flushed before it does not
    /// count as the first ping after it.
    #[test]
    fn test_a_frame_resets_the_clock() {
        let start = Instant::now();
        let mut liveness = Liveness::new(start, INTERVAL, TIMEOUT);
        liveness.ping_queued();
        liveness.ping_flushed(start + secs(20.0));
        let pong = start + secs(21.0);
        liveness.heard(pong);
        assert_eq!(liveness.deadline(), Some(pong + secs(60.0)));

        liveness.ping_queued();
        liveness.heard(start + secs(30.0));
        // Flushed before the frame at 30 s.
        liveness.ping_flushed(start + secs(29.0));
        liveness.ping_queued();
        liveness.ping_flushed(start + secs(89.0));
        assert_eq!(liveness.deadline(), Some(start + secs(129.0)));
    }
}
