// The chain of a moment whose recorded cause lies before what is loaded: it is
// read from the log, and where the walk ends without a root the card says so.

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Details } from "#components/recorder/Details";
import type { DomainEvent } from "#lib/event-bus";
import { Deck } from "#lib/recorder/deck";
import type { LogSource } from "#lib/recorder/feed";
import { foldLog } from "#lib/recorder/recording";
import { momentAt } from "#lib/recorder/thread";

const DESK = "00000000-0000-4000-8000-00000000000a";
const OTHER = "00000000-0000-4000-8000-00000000000b";
const START = Date.UTC(2026, 11, 24, 12);
const row = (seq: number, type: string, causeSeq?: number): DomainEvent => ({
  seq,
  ts: START + seq * 1000,
  type,
  payload: { workerId: seq > 8 ? OTHER : DESK },
  ...(causeSeq !== undefined && { causeSeq }),
});
const EARLIER = [row(2, "agent_turn_started"), row(5, "tool_wished", 2)];
const LOADED = [row(9, "worker_killed", 5)];

function show(read: LogSource["read"]) {
  const recording = foldLog(LOADED);
  const deck = new Deck(
    { recording, now: recording.to, live: new Set(), left: null },
    { from: null },
  );
  const moment = momentAt(recording, 9);
  if (moment === null) throw new Error("not loaded");
  deck.pick(moment);
  const source: LogSource = { read, subscribe: () => () => undefined, head: () => 0 };
  render(
    <Details
      deck={deck}
      source={source}
      moment={moment}
      ref={null}
      inside={false}
      onOpenWorker={vi.fn()}
      onDone={vi.fn()}
    />,
  );
}

const readFrom =
  (events: readonly DomainEvent[]): LogSource["read"] =>
  async (after, limit) => ({
    events: events.filter(({ seq }) => seq > after).slice(0, limit),
    through: null,
  });
const chain = () => screen.getAllByRole("listitem").map((item) => item.textContent);

describe("a cause that is not loaded", () => {
  it("is read from the log, back to its root", async () => {
    show(readFrom([...EARLIER, ...LOADED]));
    expect(chain()[0]).toMatch(/^Reading Its Cause/);
    await screen.findByText("Agent Turn Started");
    expect(chain()).toEqual([
      expect.stringMatching(/^Agent Turn StartedWorker 00000000 Dec 24, .*Caused$/),
      expect.stringMatching(/^Tool WishedWorker 00000000 Dec 24, .*Caused$/),
      expect.stringMatching(/^Killed/),
    ]);
  });

  it("is said to be missing where the log no longer holds it", async () => {
    show(readFrom([...EARLIER.slice(1), ...LOADED]));
    expect(await screen.findByText("Not In The Log")).toBeInTheDocument();
    expect(chain()).toHaveLength(3);
  });

  it("is said to be unreadable when the read fails", async () => {
    show(() => Promise.reject(new Error("database is locked")));
    expect(await screen.findByText("Could Not Be Read")).toBeInTheDocument();
    expect(chain()).toHaveLength(2);
  });
});
