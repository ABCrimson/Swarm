//! When an authenticated connection counts as silent (see "Liveness" in the
//! [`super`] module doc).
//!
//! The clock keeps at most one ping in flight and names it: each ping carries
//! its id, an incrementing `u64`, as eight big-endian bytes, and a `Pong`
//! echoes a ping's application data (RFC 6455 section 5.5.3; tungstenite and
//! browsers answer by themselves), so a pong says which ping it answers. That
//! matters because the writer reports a ping's flush only once the whole
//! batch holding it is written, while the ping can reach the client, and its
//! pong come back, long before: a pong heard before the flush report still
//! answers its ping.

use std::time::Duration;

use tokio::time::Instant;

#[cfg(doc)]
use crate::Limits;

/// A ping's application data: its id as eight big-endian bytes.
pub(super) type PingPayload = [u8; 8];

/// Where the one ping in flight is. The next ping is queued only once this
/// one is answered and the writer has reported flushing it, so pings never
/// pile up behind a slow batch and every flush report is this ping's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ping {
    /// No ping in flight: the next tick queues one.
    Idle,
    /// Handed to the writer, which has not reported flushing it.
    Queued { id: u64 },
    /// Its pong arrived before the writer reported flushing it.
    Answered,
    /// The writer flushed it at `at`, and its pong has not arrived.
    Flushed { id: u64, at: Instant },
}

/// One connection's liveness clock: when the client was last heard, and
/// where the ping in flight is.
#[derive(Debug, Clone)]
pub(super) struct Liveness {
    /// [`Limits::ping_interval`] plus [`Limits::liveness_timeout`]: how long
    /// an idle client may go unheard.
    silence_limit: Duration,
    /// [`Limits::liveness_timeout`]: how long a client has to answer a ping
    /// once the writer has flushed it.
    liveness_timeout: Duration,
    /// When the client's last frame arrived, or the writer reported flushing
    /// a ping the client had already answered, whichever is later.
    last_heard: Instant,
    ping: Ping,
    /// The id the next ping carries.
    next_id: u64,
}

impl Liveness {
    /// A clock for a connection heard from at `now`.
    pub(super) fn new(now: Instant, ping_interval: Duration, liveness_timeout: Duration) -> Self {
        Self {
            silence_limit: ping_interval + liveness_timeout,
            liveness_timeout,
            last_heard: now,
            ping: Ping::Idle,
            next_id: 0,
        }
    }

    /// A ping tick. With no ping in flight, hands the next ping's payload to
    /// `queue` and counts the ping as queued if `queue` returns `true`; a
    /// ping `queue` could not queue (the writer has ended) is tried again on
    /// the next tick.
    pub(super) fn tick(&mut self, queue: impl FnOnce(PingPayload) -> bool) {
        if self.ping == Ping::Idle && queue(self.next_id.to_be_bytes()) {
            self.ping = Ping::Queued { id: self.next_id };
            self.next_id += 1;
        }
    }

    /// A frame other than a `Pong` arrived from the client at `now`.
    pub(super) fn heard(&mut self, now: Instant) {
        self.last_heard = now;
    }

    /// A `Pong` carrying `payload` arrived at `now`. It is a frame heard,
    /// and when it echoes the ping in flight it answers that ping, before or
    /// after the writer reported flushing it. Any other pong (unsolicited,
    /// or a repeat for an answered ping) is only a frame heard.
    pub(super) fn pong(&mut self, now: Instant, payload: &[u8]) {
        self.heard(now);
        let echoed = PingPayload::try_from(payload).ok().map(u64::from_be_bytes);
        self.ping = match self.ping {
            Ping::Queued { id } if echoed == Some(id) => Ping::Answered,
            Ping::Flushed { id, .. } if echoed == Some(id) => Ping::Idle,
            ping => ping,
        };
    }

    /// The writer flushed the batch holding the ping in flight at `at`.
    /// A ping answered before this report counts as heard at `at`.
    pub(super) fn ping_flushed(&mut self, at: Instant) {
        self.ping = match self.ping {
            Ping::Queued { id } => Ping::Flushed { id, at },
            Ping::Answered => {
                self.last_heard = self.last_heard.max(at);
                Ping::Idle
            }
            // No ping waits in the writer, so there is no flush to record.
            ping @ (Ping::Idle | Ping::Flushed { .. }) => ping,
        };
    }

    /// When the client counts as silent unless a frame arrives first:
    /// `silence_limit` after it was last heard, or, while a flushed ping is
    /// unanswered, `liveness_timeout` after that flush if that is later, so
    /// its pong always gets the full timeout. `None` while the ping still
    /// waits in the writer, whose write deadline bounds the wait instead.
    pub(super) fn deadline(&self) -> Option<Instant> {
        let idle = self.last_heard + self.silence_limit;
        match self.ping {
            Ping::Queued { .. } => None,
            Ping::Idle | Ping::Answered => Some(idle),
            Ping::Flushed { at, .. } => Some(idle.max(at + self.liveness_timeout)),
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

    /// Ticks the clock with a ping lane that takes the ping, and returns the
    /// ping's payload, or `None` when the clock queued no ping.
    fn tick(liveness: &mut Liveness) -> Option<PingPayload> {
        let mut queued = None;
        liveness.tick(|payload| {
            queued = Some(payload);
            true
        });
        queued
    }

    /// An idle client whose ping leaves at once and is never answered is
    /// silent 60 s after it was last heard, and no second ping is queued
    /// behind the unanswered one: a peer that vanished without a FIN while
    /// its send buffer still takes pings is dropped on time.
    #[test]
    fn test_an_idle_client_is_silent_after_the_interval_plus_the_timeout() {
        let heard = Instant::now();
        let mut liveness = Liveness::new(heard, INTERVAL, TIMEOUT);
        assert_eq!(liveness.deadline(), Some(heard + secs(60.0)));
        assert!(tick(&mut liveness).is_some());
        liveness.ping_flushed(heard + INTERVAL);
        assert_eq!(liveness.deadline(), Some(heard + secs(60.0)));
        for _ in 2..=5 {
            assert_eq!(tick(&mut liveness), None, "a second ping is not queued");
            assert_eq!(liveness.deadline(), Some(heard + secs(60.0)));
        }
    }

    /// A ping that a batch held back until just before the 60 s mark still
    /// gets the full timeout from when it was flushed.
    #[test]
    fn test_a_ping_flushed_late_gets_the_full_timeout_for_its_pong() {
        let heard = Instant::now();
        let mut liveness = Liveness::new(heard, INTERVAL, TIMEOUT);
        assert!(tick(&mut liveness).is_some());
        liveness.ping_flushed(heard + secs(59.8));
        assert_eq!(liveness.deadline(), Some(heard + secs(99.8)));
    }

    /// While a ping waits in the writer there is no read deadline, and no
    /// second ping is queued behind it; a ping the lane refused (the writer
    /// had ended) is not in flight, so the next tick queues it.
    #[test]
    fn test_a_ping_still_in_the_writer_holds_the_deadline() {
        let heard = Instant::now();
        let mut liveness = Liveness::new(heard, INTERVAL, TIMEOUT);
        liveness.tick(|_| false);
        assert_eq!(liveness.deadline(), Some(heard + secs(60.0)));
        assert!(tick(&mut liveness).is_some());
        assert_eq!(tick(&mut liveness), None);
        assert_eq!(liveness.deadline(), None);
        liveness.ping_flushed(heard + secs(70.0));
        assert_eq!(liveness.deadline(), Some(heard + secs(110.0)));
    }

    /// Only the pong that echoes the ping in flight answers it: another
    /// frame, or a pong with other data, moves the idle deadline but leaves
    /// the ping's own deadline in place, and no next ping is queued until
    /// the right pong arrives.
    #[test]
    fn test_only_the_echoing_pong_answers_the_ping() {
        let start = Instant::now();
        let mut liveness = Liveness::new(start, INTERVAL, TIMEOUT);
        let first = tick(&mut liveness).unwrap();
        liveness.ping_flushed(start + secs(50.0));
        liveness.heard(start + secs(1.0));
        liveness.pong(start + secs(2.0), &[]);
        liveness.pong(
            start + secs(3.0),
            &(u64::from_be_bytes(first) + 1).to_be_bytes(),
        );
        assert_eq!(liveness.deadline(), Some(start + secs(90.0)));
        assert_eq!(tick(&mut liveness), None);

        liveness.pong(start + secs(51.0), &first);
        assert_eq!(liveness.deadline(), Some(start + secs(111.0)));
        let second = tick(&mut liveness).unwrap();
        assert_ne!(first, second, "each ping carries its own id");
    }

    /// In a slow batch the ping can reach the client, and its pong come
    /// back, long before the writer reports the flush (tungstenite writes
    /// its buffer out once it passes `write_buffer_size`). That pong still
    /// answers the ping, so the next ping, queued behind another slow batch,
    /// gets no read deadline until it is flushed and then the full timeout.
    /// (The clock before ids armed a deadline at 95 s here and dropped a
    /// client that was reading the whole time.)
    #[test]
    fn test_a_pong_heard_before_its_flush_is_reported_answers_its_ping() {
        let start = Instant::now();
        let mut liveness = Liveness::new(start, INTERVAL, TIMEOUT);
        // P1 queued at 20 s and taken into a batch written from 20 s to 55 s.
        let first = tick(&mut liveness).unwrap();
        liveness.pong(start + secs(21.0), &first);
        assert_eq!(liveness.deadline(), Some(start + secs(81.0)));
        // The answered ping counts as heard when its flush is reported, so
        // the deadline is 60 s after the flush, not after the pong.
        liveness.ping_flushed(start + secs(55.0));
        assert_eq!(liveness.deadline(), Some(start + secs(115.0)));
        // P2 queued at 60 s behind a batch that takes 39.9 s.
        assert!(tick(&mut liveness).is_some());
        assert_eq!(liveness.deadline(), None, "P2 still waits in the writer");
        liveness.ping_flushed(start + secs(99.9));
        assert_eq!(liveness.deadline(), Some(start + secs(139.9)));
    }

    /// The contract, checked over every event sequence up to [`DEPTH`]
    /// events, against a model of the writer and the peer:
    ///
    /// - C1: a peer that answers every ping within the liveness timeout of
    ///   the moment it was handed to the socket is never dropped by the read
    ///   side, however flush reports, pongs, other frames and batches that
    ///   finish by the write deadline interleave (a tick may run before a
    ///   flush reported at the same instant).
    /// - C2: a read deadline is armed whenever the writer holds no ping, and
    ///   it is no later than the interval plus the timeout after the last
    ///   frame heard (or the flush of a ping answered before it), or the
    ///   timeout after the flush of an unanswered ping.
    /// - C3: no ping is queued while another is in the writer or flushed and
    ///   unanswered.
    ///
    /// Every tick, the regular ones included, offers its ping to a model of
    /// the one-slot ping lane, which refuses it only while the writer has
    /// not taken the ping before it; a refused tick would leave the clock
    /// idle with only the idle deadline, so the check fails on one.
    mod model {
        use super::*;

        /// Events per sequence.
        const DEPTH: usize = 7;

        /// The fixed steps time advances by, in seconds.
        const STEPS: [u64; 3] = [1, 20, 39];

        const I: u64 = INTERVAL.as_secs();
        const T: u64 = TIMEOUT.as_secs();

        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        enum Peer {
            /// Pongs every ping within the timeout of the ping reaching the
            /// socket; C1 is checked.
            Answers,
            /// May pong some pings and then stop sending anything; only C2
            /// and C3 are checked.
            MayFallSilent,
        }

        #[derive(Debug, Clone, Copy)]
        enum Event {
            /// An extra tick now (the regular ones fire as time advances).
            Tick,
            /// The ping is written and its batch flushed at once.
            FlushedNow,
            /// The ping reaches the socket; the rest of its batch is still
            /// being written.
            Enters,
            /// The batch whose ping reached the socket earlier is flushed.
            FlushedLate,
            /// The peer's pong, echoing the ping in flight.
            Pong,
            /// A pong echoing an earlier ping, or an empty one.
            StalePong,
            /// Any other frame from the peer.
            Frame,
            /// Time passes by this many seconds.
            Advance(u64),
        }

        const EVENTS: [Event; 10] = [
            Event::Tick,
            Event::FlushedNow,
            Event::Enters,
            Event::FlushedLate,
            Event::Pong,
            Event::StalePong,
            Event::Frame,
            Event::Advance(STEPS[0]),
            Event::Advance(STEPS[1]),
            Event::Advance(STEPS[2]),
        ];

        /// The ping in flight as the writer and the peer see it, in seconds
        /// since the start.
        #[derive(Debug, Clone, Copy)]
        struct Flight {
            payload: PingPayload,
            /// When it reached the socket.
            entered: Option<u64>,
            /// When the writer reported flushing its batch.
            flushed: Option<u64>,
            answered: bool,
        }

        #[derive(Debug, Clone)]
        struct World {
            peer: Peer,
            start: Instant,
            clock: Liveness,
            now: u64,
            last_heard: u64,
            flight: Option<Flight>,
            /// The payload of the last ping that is no longer in flight.
            previous: Option<PingPayload>,
            trace: Vec<Event>,
        }

        impl World {
            fn new(peer: Peer) -> Self {
                let start = Instant::now();
                Self {
                    peer,
                    start,
                    clock: Liveness::new(start, INTERVAL, TIMEOUT),
                    now: 0,
                    last_heard: 0,
                    flight: None,
                    previous: None,
                    trace: Vec::new(),
                }
            }

            fn at(&self, seconds: u64) -> Instant {
                self.start + Duration::from_secs(seconds)
            }

            /// A tick, driven as `ws.rs` drives it: the ping goes to the
            /// one-slot ping lane, which is free unless the writer has not
            /// yet taken the ping in flight.
            fn tick(&mut self) {
                let lane_free = self.flight.is_none_or(|f| f.entered.is_some());
                let mut queued = None;
                self.clock.tick(|payload| {
                    queued = Some(payload);
                    lane_free
                });
                let Some(payload) = queued else { return };
                assert!(
                    lane_free,
                    "C1: the ping lane refused a ping, so no ping goes out, after {:?}",
                    self.trace
                );
                assert!(
                    self.flight.is_none(),
                    "C3: a ping was queued while {:?} is in flight after {:?}",
                    self.flight,
                    self.trace
                );
                if let Some(previous) = self.previous {
                    assert!(
                        u64::from_be_bytes(payload) > u64::from_be_bytes(previous),
                        "each ping carries a new id"
                    );
                }
                self.flight = Some(Flight {
                    payload,
                    entered: None,
                    flushed: None,
                    answered: false,
                });
            }

            /// Applies `event` if it can happen now; `false` if it cannot.
            fn apply(&mut self, event: Event) -> bool {
                match event {
                    Event::Tick => self.tick(),
                    Event::FlushedNow | Event::Enters => {
                        let Some(flight) = self.flight.as_mut().filter(|f| f.entered.is_none())
                        else {
                            return false;
                        };
                        flight.entered = Some(self.now);
                        if matches!(event, Event::FlushedNow) {
                            self.flushed();
                        }
                    }
                    Event::FlushedLate => {
                        if !self
                            .flight
                            .is_some_and(|f| f.entered.is_some() && f.flushed.is_none())
                        {
                            return false;
                        }
                        self.flushed();
                    }
                    Event::Pong => {
                        let Some(flight) = self
                            .flight
                            .as_mut()
                            .filter(|f| f.entered.is_some() && !f.answered)
                        else {
                            return false;
                        };
                        flight.answered = true;
                        let payload = flight.payload;
                        self.clock.pong(self.at(self.now), &payload);
                        self.last_heard = self.now;
                        self.settle();
                    }
                    Event::StalePong => {
                        let payload = self.previous.map_or_else(Vec::new, Vec::from);
                        self.clock.pong(self.at(self.now), &payload);
                        self.last_heard = self.now;
                    }
                    Event::Frame => {
                        self.clock.heard(self.at(self.now));
                        self.last_heard = self.now;
                    }
                    Event::Advance(step) => return self.advance(step),
                }
                true
            }

            fn flushed(&mut self) {
                if let Some(flight) = self.flight.as_mut() {
                    flight.flushed = Some(self.now);
                    if flight.answered {
                        self.last_heard = self.now;
                    }
                }
                self.clock.ping_flushed(self.at(self.now));
                self.settle();
            }

            /// A ping both answered and flushed is no longer in flight.
            fn settle(&mut self) {
                if let Some(flight) = self.flight
                    && flight.answered
                    && flight.flushed.is_some()
                {
                    self.previous = Some(flight.payload);
                    self.flight = None;
                }
            }

            /// Moves time on by `step`, firing the regular ticks (every
            /// interval from the start) on the way. `false` if the step
            /// would outlast a batch's write deadline, or an answering
            /// peer's pong.
            fn advance(&mut self, step: u64) -> bool {
                let end = self.now + step;
                if let Some(flight) = self.flight
                    && let Some(entered) = flight.entered
                {
                    // The batch holding the ping is flushed by its write
                    // deadline, on the deadline's instant at the latest:
                    // tokio's `Timeout` polls the batch before its timer.
                    if flight.flushed.is_none() && end > entered + T {
                        return false;
                    }
                    if self.peer == Peer::Answers && !flight.answered && end >= entered + T {
                        return false;
                    }
                }
                let mut next_tick = (self.now / I + 1) * I;
                while next_tick <= end {
                    self.now = next_tick;
                    self.check_not_dropped();
                    self.tick();
                    self.check();
                    next_tick += I;
                }
                self.now = end;
                self.check_not_dropped();
                true
            }

            /// C1 as time passes: an answering peer's read deadline has not
            /// been reached.
            fn check_not_dropped(&self) {
                if self.peer == Peer::Answers
                    && let Some(deadline) = self.clock.deadline()
                {
                    assert!(
                        deadline > self.at(self.now),
                        "C1: an answering peer is dropped at {} s after {:?}",
                        self.now,
                        self.trace
                    );
                }
            }

            /// C1, C2 and C3 in the state after an event.
            fn check(&self) {
                let deadline = self.clock.deadline();
                let in_writer = self.flight.is_some_and(|f| f.flushed.is_none());
                let trace = &self.trace;
                match deadline {
                    None => assert!(
                        in_writer,
                        "C2: neither a read nor a write deadline after {trace:?}"
                    ),
                    Some(deadline) => {
                        let mut bound = self.last_heard + I + T;
                        if let Some(flight) = self.flight
                            && let Some(flushed) = flight.flushed
                            && !flight.answered
                        {
                            bound = bound.max(flushed + T);
                        }
                        assert!(
                            deadline <= self.at(bound),
                            "C2: the read deadline is past {bound} s after {trace:?}"
                        );
                    }
                }
                if self.peer != Peer::Answers {
                    return;
                }
                self.check_not_dropped();
                let Some(flight) = self.flight else { return };
                match flight.entered {
                    // The writer may hold it for batches on end, each under
                    // the write deadline, so any read deadline could come
                    // first.
                    None => assert_eq!(
                        deadline, None,
                        "C1: a read deadline while the ping waits in the writer after {trace:?}"
                    ),
                    Some(entered) if !flight.answered => assert!(
                        deadline.is_none_or(|deadline| deadline >= self.at(entered + T)),
                        "C1: the pong gets less than the timeout after {trace:?}"
                    ),
                    Some(_) => {}
                }
            }
        }

        /// Visits every sequence of up to `depth` more events from `world`,
        /// checking each prefix; returns how many sequences it checked.
        fn explore(world: &World, depth: usize) -> usize {
            if depth == 0 {
                return 1;
            }
            let mut checked = 1;
            for event in EVENTS {
                let mut next = world.clone();
                next.trace.push(event);
                if next.apply(event) {
                    next.check();
                    checked += explore(&next, depth - 1);
                }
            }
            checked
        }

        #[test]
        fn test_the_clock_meets_its_contract_under_every_interleaving() {
            for peer in [Peer::Answers, Peer::MayFallSilent] {
                let world = World::new(peer);
                world.check();
                let checked = explore(&world, DEPTH);
                assert!(checked > 100_000, "{peer:?}: only {checked} sequences");
            }
        }
    }
}
