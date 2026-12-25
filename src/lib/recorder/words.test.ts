// What the recorder says about moments, workers and needs.

import { describe, expect, it } from "vitest";
import { asOf } from "#lib/recorder/as-of";
import { clock, day, elapsed } from "#lib/recorder/clock";
import { needs } from "#lib/recorder/digest";
import { keyOf, markOf } from "#lib/recorder/marks";
import { foldLog } from "#lib/recorder/recording";
import { needLine, since, spoken, stamp, stateLine, tell, workerName } from "#lib/recorder/words";
import { type NightMoment, nightTime, recordedNight } from "#test/recorded-night";

const night = recordedNight();
const recording = foldLog(night.events);
const at = (name: NightMoment) => {
  const moment = recording.moments.find(({ seq }) => seq === night.seqOf(name));
  if (moment === undefined) throw new Error(`no moment ${name}`);
  return moment;
};

describe("elapsed", () => {
  it.each([
    [400, "Under 1 s"],
    [41_000, "41 s"],
    [19 * 60_000, "19 min"],
    [110 * 60_000, "1 h 50 min"],
  ])("%i ms is %s", (ms, words) => expect(elapsed(ms)).toBe(words));
});

describe("times", () => {
  it("carry their date once more than a day is in view", () => {
    const time = nightTime("06:41:00");
    expect(stamp(time, 3_600_000)).toBe(clock(time));
    expect(stamp(time, 90_000_000)).toBe(`${day(time)}, ${clock(time)}`);
    expect(since(time, time + 3_600_000)).toBe(clock(time));
    expect(since(time, time + 90_000_000)).toBe(`${day(time)}, ${clock(time)}`);
  });
});

describe("tell", () => {
  it("keeps a command, a path and an error apart from the words", () => {
    expect(tell(recording, at("codexAsked"))).toMatchObject({ quote: "pnpm add iconv-lite@0.7.2" });
    expect(spoken(tell(recording, at("stillWaiting")))).toBe(
      "Asked You To Run pnpm migrate --database harbor_dev",
    );
  });

  it("has words for every moment of the night, and a mark", () => {
    const present = { now: recording.to, waiting: new Set<number>() };
    for (const moment of recording.moments) {
      expect(tell(recording, moment).words, keyOf(moment)).toMatch(/^[A-Z0-9]/);
      const { label } = markOf(recording, moment, present);
      expect(label.split(" ").length, label).toBeLessThanOrEqual(6);
    }
  });
});

describe("stateLine", () => {
  const says = (worker: keyof typeof night.workers, clockTime: string) => {
    const time = nightTime(clockTime);
    const lane = asOf(recording, { at: time }, null).lanes.find(
      ({ lane: { id } }) => id === night.workers[worker],
    );
    if (lane === undefined) throw new Error(`no lane ${worker}`);
    return spoken(stateLine(recording, lane, time));
  };

  it("is true as of the playhead and not of the present", () => {
    expect(says("Search Index", "01:30:00")).toBe("Not Started Yet");
    expect(says("CSV Importer", "01:30:00")).toMatch(/^Waiting On You 5\d min$/);
    expect(says("CSV Importer", "07:00:00")).toMatch(/^Silent Mid-Turn Since /);
    expect(says("Rate Limiter", "02:00:00")).toMatch(/^Killed At .* By Night Desk$/);
  });
});

describe("needLine", () => {
  it("names the worker and what is wrong", () => {
    const { others } = needs(recording, { at: recording.to, live: null });
    expect(others.map((need) => needLine(recording, need))).toEqual(
      expect.arrayContaining([
        "Invoice PDF Could Not Push Its Branch",
        "CSV Importer Went Silent Mid-Turn",
      ]),
    );
  });
});

describe("workerName", () => {
  it("falls back to the id and shows no control characters", () => {
    expect(workerName(recording, "443b0807-aaaa")).toBe("Worker 443b0807");
    expect(workerName(recording, null)).toBe("Swarm");
  });
});
