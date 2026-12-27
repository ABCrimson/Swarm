// The design's fixture, cut to what it needs: 25 threads of three
// invented projects, seen on 24 December 2026 at 07:01 in UTC-6. The rows are
// envelopes as the log keeps them, in seq order (`threads-fixture.ndjson`, one
// per line). Left out are most of the old turns; the spawns stay, so a thread
// numbers its turns from the first one that is here. It holds the message and the
// start of each agent's turn but the oldest ("tabs"), which a build that recorded
// neither ran; two messages that wait; and who or what ended a question.

import type { DomainEvent } from "#lib/event-bus";
import { foldLog, type Recording } from "#lib/recorder/recording";
import rows from "./threads-fixture.ndjson?raw";

/** When the fixture is looked at. */
export const NOW = 1_798_117_260_000;

export const threadEvents: readonly DomainEvent[] = rows
  .trimEnd()
  .split("\n")
  .map((row): DomainEvent => JSON.parse(row));

/** The events up to `NOW`, folded; `more` come after them. */
export function threadRecording(more: readonly DomainEvent[] = [], now = NOW): Recording {
  return foldLog([...threadEvents, ...more], now);
}

export interface FixtureThread {
  readonly id: string;
  /** What the design says it reads. */
  readonly status: string;
  readonly alive: boolean;
  /** When it was last looked at; null when never. */
  readonly seenAt: number | null;
}

export const THREADS = {
  "search-index": {
    id: "963cca9c-9f1a-42e5-9b7e-6742c0c103ed",
    status: "needs_you",
    alive: true,
    seenAt: 1_798_115_730_000,
  },
  "invoice-pdf": {
    id: "67680114-2e46-460b-ab6c-46e0bc102c25",
    status: "finished",
    alive: true,
    seenAt: 1_798_116_950_000,
  },
  "docs-sweep": {
    id: "191c6896-ea57-4b60-8696-52e1c30e052c",
    status: "finished",
    alive: true,
    seenAt: 1_798_116_880_000,
  },
  "csv-importer": {
    id: "88f0d5f6-1c93-4c49-8d83-2ba1be51ed88",
    status: "silent",
    alive: false,
    seenAt: 1_798_100_830_000,
  },
  "api-pagination": {
    id: "bd1332ae-6e60-4c0a-a49d-383ac1357408",
    status: "finished",
    alive: false,
    seenAt: 1_798_086_840_000,
  },
  "flaky-ledger-test": {
    id: "654f0db2-862f-4cda-858c-a834a54c9d6d",
    status: "finished",
    alive: false,
    seenAt: 1_798_086_910_000,
  },
  "rate-limiter": {
    id: "10c77244-3747-498b-b6e9-c1339fedca0f",
    status: "stopped",
    alive: false,
    seenAt: 1_798_086_780_000,
  },
  "night-desk": {
    id: "03dc2901-83b8-4a9c-b177-893464390af6",
    status: "ended",
    alive: false,
    seenAt: 1_798_089_460_000,
  },
  "soak-test": {
    id: "f7d880c2-ab8e-4b96-ad11-c853202c60cc",
    status: "ended",
    alive: false,
    seenAt: 1_798_085_670_000,
  },
  arabic: {
    id: "096f681f-dc92-40d7-afc4-08220b91737f",
    status: "working",
    alive: true,
    seenAt: 1_798_116_980_000,
  },
  fresh: {
    id: "66c751fd-9963-4b33-85fa-7664b10cd9df",
    status: "new",
    alive: true,
    seenAt: 1_798_117_258_000,
  },
  columnar: {
    id: "67abed7b-e82b-4700-85a4-0db531a12d8c",
    status: "waiting",
    alive: true,
    seenAt: 1_798_114_710_000,
  },
  writer: {
    id: "4511c749-fd15-4d80-8863-d5de2b6c10db",
    status: "working",
    alive: true,
    seenAt: 1_798_116_595_000,
  },
  backfill: {
    id: "e6ca609c-518a-477c-99ec-672de02aa30e",
    status: "needs_you",
    alive: true,
    seenAt: 1_798_116_000_000,
  },
  plans: {
    id: "1ad8fbba-23de-47e4-896f-83b4a9ec6f79",
    status: "finished",
    alive: true,
    seenAt: null,
  },
  compactor: {
    id: "272bd8c4-fcbe-4d82-a601-41eac5585537",
    status: "queued",
    alive: true,
    seenAt: null,
  },
  once: {
    id: "6ffee0d1-69ef-490f-bea9-76c5bcce612f",
    status: "ended",
    alive: false,
    seenAt: 1_798_070_640_000,
  },
  wire: {
    id: "3126ffde-2f99-4373-a3d7-8becf65581fc",
    status: "stopped",
    alive: true,
    seenAt: 1_798_110_750_000,
  },
  tides: {
    id: "1ce193f6-187e-447d-9a8f-58742abd5e62",
    status: "working",
    alive: true,
    seenAt: 1_798_117_065_000,
  },
  harmonics: {
    id: "288ed3ec-5050-4278-a298-f7e750e2af11",
    status: "finished",
    alive: true,
    seenAt: 1_798_111_990_000,
  },
  loader: {
    id: "8f154f5d-c0f4-4528-a220-0d7a6ed16c5a",
    status: "failed",
    alive: false,
    seenAt: 1_798_114_255_000,
  },
  stations: {
    id: "d2f716e6-9ade-47b8-893e-61970e7411ff",
    status: "limited",
    alive: true,
    seenAt: 1_798_116_650_000,
  },
  forecast: {
    id: "a7392201-40fc-437f-b107-28d0bc4a1ad0",
    status: "ended",
    alive: false,
    seenAt: 1_797_867_600_000,
  },
  hebrew: {
    id: "0c5e2db0-a552-40a4-98f4-7d304a4bae4e",
    status: "idle",
    alive: true,
    seenAt: 1_798_110_840_000,
  },
  tabs: {
    id: "723f16ec-3993-4544-b21d-654d382d8734",
    status: "ended",
    alive: false,
    seenAt: 1_797_550_860_000,
  },
} as const satisfies Readonly<Record<string, FixtureThread>>;
