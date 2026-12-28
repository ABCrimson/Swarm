// The playhead, the window on the strip, the selection and playing, without a page.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { day } from "#lib/recorder/clock";
import { countWords, Deck, type DeckInput, gripWords, swarmAt } from "#lib/recorder/deck";
import { foldLog, LogFold } from "#lib/recorder/recording";
import { type NightMoment, nightTime, recordedNight } from "#test/recorded-night";

const night = recordedNight();
const recording = foldLog(night.events);
const input: DeckInput = { recording, now: recording.to, live: null, left: null };
const WIDTH = 926;

let deck: Deck;
const state = () => deck.store.getState();
const momentOf = (name: NightMoment) => {
  const moment = recording.moments.find(({ seq }) => seq === night.seqOf(name));
  if (moment === undefined) throw new Error(`no moment ${name}`);
  return moment;
};
const xOf = (at: number) => state().scale.x(at) - state().offset;

beforeEach(() => {
  vi.useFakeTimers();
  deck = new Deck(input, { from: null });
  deck.resize(WIDTH);
});

afterEach(() => {
  deck.rest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("opening", () => {
  it("shows all of the night, at the present", () => {
    expect(Deck.longer(state())).toBe(false);
    expect(state().atNow).toBe(true);
    expect(gripWords(state()).words).toBe("Now");
    expect(state().rows).toHaveLength(9);
  });

  it("opens on the stretch since a late leaving", () => {
    deck = new Deck(input, { from: nightTime("06:20:00") });
    deck.resize(WIDTH);
    const { scale, offset } = state();
    expect(Deck.longer(state())).toBe(true);
    expect(scale.at(offset)).toBeGreaterThan(nightTime("06:00:00"));
    expect(scale.at(offset)).toBeLessThan(nightTime("06:20:00"));
  });

  it("opens anew at every width until the reader moves the strip", () => {
    const from = nightTime("06:20:00");
    const opened = (...widths: readonly number[]) => {
      deck = new Deck(input, { from });
      for (const width of widths) {
        deck.load(input);
        deck.resize(width);
      }
      return { ppm: state().scale.ppm, offset: state().offset };
    };
    // The first width is of a page that has its gutter still.
    expect(opened(173, 390)).toEqual(opened(390));
    const reach = xOf(recording.to);
    expect(reach).toBeCloseTo(390 - 40, 0);
    deck.stretch(2, 100);
    const { ppm } = state().scale;
    deck.resize(500);
    expect(state().scale.ppm).toBe(ppm);
  });
});

describe("who asks in a chat", () => {
  const desk = night.workers["Night Desk"];
  const waiting = night.workers["Search Index"];
  const asked = (asking: readonly string[], more: Partial<DeckInput> = {}) =>
    new Deck({ ...input, asking, ...more }, { from: null });
  const counts = (at: Deck, pace: "head" | "desk" = "head") => {
    const now = at.store.getState();
    return countWords(swarmAt(now, now[pace]));
  };

  it("counts as waiting at the present, once, and never at a playhead in the past", () => {
    deck = asked([desk, waiting]);
    expect(state().asking).toEqual([desk]);
    expect(counts(deck)).toMatch(/^2 Waiting On You, /);
    // A mark selected at the present is a place in the log, which does not hold the chat's question.
    const { present } = state();
    const mark = { at: present.now, seq: recording.moments.at(-1)?.seq ?? -1 };
    expect(countWords(swarmAt(state(), mark))).toMatch(/^1 Waiting On You, /);
    deck.end();
    expect(state().said).toMatch(/2 Waiting On You, /);
    deck.goTo(nightTime("06:50:00"));
    expect(counts(deck)).toMatch(/^1 Waiting On You, /);
    expect(counts(deck, "desk")).toMatch(/^1 Waiting On You, /);
    expect(state().said).toMatch(/1 Waiting On You, /);
  });

  it("follows the chats", () => {
    deck = asked([desk]);
    deck.load(input);
    expect(state().asking).toEqual([]);
    deck.load({ ...input, asking: [desk] });
    expect(state().asking).toEqual([desk]);
  });

  it("is nobody whose Claude Code request is recorded as denied: the chat shows it until its turn settles", () => {
    const row = (seq: number, type: string, more: object) => ({
      seq,
      ts: seq * 1000,
      type,
      payload: { workerId: "a", ...more },
    });
    const rows = [
      row(1, "agent_session_started", {
        provider: "claude_code",
        sessionKey: "s",
        capabilities: {},
      }),
      row(2, "agent_permission_request", { turnId: "t", requestId: "r", tool: "Bash", input: {} }),
    ];
    const at = (now: number, ...more: ReturnType<typeof row>[]) =>
      asked(["a"], { recording: foldLog([...rows, ...more], now), now }).store.getState().asking;
    // In the log it waits for ten minutes. Then only the chat holds it: no denial is recorded.
    expect(at(5000)).toEqual([]);
    expect(at(2000 + 10 * 60_000)).toEqual(["a"]);
    const denial = [
      row(3, "agent_tool_call", { turnId: "t", toolUseId: "c", name: "Bash", input: {} }),
      row(4, "agent_tool_result", {
        turnId: "t",
        toolUseId: "c",
        content: "No Decision Arrived In Time",
        isError: true,
      }),
    ];
    expect(at(20_000, ...denial)).toEqual([]);
    // With the turn over the chat has let go of it, so what it asks now is another question.
    const over = row(5, "agent_turn_settled", { turnId: "t", status: "ok" });
    expect(at(20_000, ...denial, over)).toEqual(["a"]);
    // Another one can lie in a gap after it, and once its agent is gone the chat is the webview's.
    const fold = new LogFold();
    fold.append(rows);
    const torn = fold.snapshot(2000 + 10 * 60_000, { torn: true });
    expect(asked(["a"], { recording: torn, now: torn.now }).store.getState().asking).toEqual(["a"]);
    expect(at(2000 + 10 * 60_000, row(3, "agent_session_exited", { exitCode: 0 }))).toEqual(["a"]);
  });
});

describe("the counts in short", () => {
  it("are numbers alone where they are only of what is loaded", () => {
    const none = { waiting: 0, working: 2, unread: true, unanswered: false };
    expect(countWords(none, true)).toBe("As Loaded: 0 Waiting, 2 Working");
    expect(countWords(none)).toBe("As Loaded: None Waiting, 2 Working");
    expect(countWords({ ...none, unread: false }, true)).toBe("Nobody Waiting, 2 Working");
  });
});

describe("the needs", () => {
  it("are apart by when the person left, and not by the night", () => {
    const row = (seq: number, hours: number, workerId: string, type: string, more: object) => ({
      seq,
      ts: hours * 3_600_000,
      type,
      payload: { workerId, ...more },
    });
    const log = foldLog([
      row(1, 1, "a", "ship_settled", { shipId: "s", status: "error" }),
      row(2, 3, "b", "worker_state", { state: "error" }),
    ]);
    const older = (left: number | null) => {
      const { store } = new Deck({ recording: log, now: log.to, live: null, left }, { from: null });
      return store.getState().needs.others.map((need) => need.older);
    };
    expect(older(2 * 3_600_000)).toEqual([false, true]);
    expect(older(null)).toEqual([false, false]);
  });
});

describe("the growing log", () => {
  const later = (minutes: number): DeckInput => ({
    ...input,
    now: recording.to + minutes * 60_000,
  });

  it("carries a playhead that is at the present along", () => {
    deck.load(later(5));
    expect(state()).toMatchObject({ atNow: true, head: { at: recording.to + 300_000 } });
  });

  it("leaves a playhead in the past, and the stretch in view, where they are", () => {
    deck.show(nightTime("22:30:00"), nightTime("23:00:00"));
    deck.goTo(nightTime("22:40:00"));
    const before = state().scale.at(state().offset);
    deck.load(later(5));
    expect(state()).toMatchObject({ atNow: false, head: { at: nightTime("22:40:00") } });
    expect(Math.abs(state().scale.at(state().offset) - before)).toBeLessThan(50);
    deck.end();
    expect(state().atNow).toBe(true);
  });
});

describe("the window", () => {
  it("stretches around the pointer and never past the ends", () => {
    const at = state().scale.at(state().offset + 700);
    deck.stretch(3, 700);
    expect(Math.abs(xOf(at) - 700)).toBeLessThan(0.5);
    deck.stretch(1e-6, 10);
    expect(Deck.longer(state())).toBe(false);
  });

  it("says when all of it is in view", () => {
    deck.stretchStep(1);
    expect(state().said).toMatch(/ In View, Stretched$/);
    deck.showAll();
    expect(state().said).toBe("All Of The Recording Is In View");
  });

  it("says which stretch it opened", () => {
    const [from, to] = [nightTime("22:30:00"), nightTime("23:10:00")];
    deck.openStretch(from, to);
    expect(state().said).toBe(`${day(from)}, 40 min In View`);
    expect(state().scale.at(state().offset)).toBeGreaterThan(nightTime("22:20:00"));
  });

  it("pulls the strip along when the playhead is held at its edge", () => {
    deck.show(nightTime("22:30:00"), nightTime("23:00:00"));
    const { offset } = state();
    deck.drag(WIDTH - 2);
    expect(state().offset).toBeGreaterThan(offset);
  });
});

describe("folds", () => {
  it("opens one to true scale under the pointer and folds it again", () => {
    const [fold] = state().scale.tape.folds;
    if (fold === undefined) throw new Error("the night has a fold");
    const middle = (fold.from + fold.to) / 2;
    const x = xOf(middle);
    deck.toggleFold(fold.key, x);
    vi.advanceTimersByTime(500);
    expect(state().said).toBe("1 h 50 min Of Quiet, Opened");
    expect(state().scale.foldAt(middle)).toBeNull();
    expect(Math.abs(xOf(middle) - x)).toBeLessThan(1);
    deck.toggleFold(fold.key);
    vi.advanceTimersByTime(500);
    expect(state().scale.foldAt(middle)).not.toBeNull();
    expect(Deck.folded(state())).toBe(true);
  });

  it("names the fold the playhead is in", () => {
    deck.goTo(nightTime("01:30:00"));
    expect(gripWords(state()).words).toMatch(/, Quiet 1 h 50 min$/);
  });

  it("does not leave a fold half open when a second one follows at once", () => {
    const [a, b] = state().scale.tape.folds;
    if (a === undefined || b === undefined) throw new Error("the night has two folds");
    deck.toggleFold(a.key);
    vi.advanceTimersByTime(50);
    deck.toggleFold(b.key);
    vi.advanceTimersByTime(500);
    expect([...state().scale.tape.open.values()]).toEqual([1, 1]);
  });
});

describe("stepping", () => {
  it("goes through every mark once, also where marks share a time", () => {
    const seen: string[] = [];
    deck.home();
    for (let i = 0; i <= recording.moments.length; i++) {
      deck.step(1);
      const { picked } = state();
      if (state().said === "No Later Mark") break;
      seen.push(`${picked?.kind}:${picked?.seq}`);
    }
    expect(seen).toHaveLength(new Set(seen).size);
    expect(seen.length).toBeGreaterThanOrEqual(recording.moments.length - 1);
  });

  it("goes back from the present to a mark that was recorded just now", () => {
    const last = recording.moments.at(-1);
    deck = new Deck({ ...input, now: last?.at ?? 0 }, { from: null });
    deck.step(-1);
    expect(state().picked).toBe(last);
  });

  it("keeps to a lane, after End too, until Escape", () => {
    deck.moveLane(1);
    expect(state().lane).toBe(night.workers["Night Desk"]);
    deck.end();
    deck.step(-1);
    expect(state().picked?.worker).toBe(night.workers["Night Desk"]);
    deck.clear();
    expect(state()).toMatchObject({ picked: null, lane: night.workers["Night Desk"] });
    deck.clear();
    expect(state()).toMatchObject({ lane: null, said: "All Threads" });
  });

  it("walks a count around and says its place in it", () => {
    const list = recording.moments.filter(({ kind }) => kind === "failed" || kind === "cut");
    deck.walk("unfinished", list);
    expect(state().said).toMatch(/^1 Of 2\. /);
    deck.walk("unfinished", list);
    deck.walk("unfinished", list);
    expect(state().said).toMatch(/^1 Of 2\. /);
  });

  it("finds what waits on the person, and says when nothing does", () => {
    deck.nextWaiting();
    expect(state().picked?.seq).toBe(night.seqOf("stillWaiting"));
    deck.load({ ...input, live: new Set() });
    deck.nextWaiting();
    expect(state().said).toBe("No Loaded Request Is Waiting On You");
  });
});

describe("selecting", () => {
  it("puts the playhead on the mark and lights its chain", () => {
    deck.pick(momentOf("pushRejected"));
    expect(state().head).toEqual({
      at: momentOf("pushRejected").at,
      seq: night.seqOf("pushRejected"),
    });
    expect(state().lit?.moments.size).toBeGreaterThan(1);
    deck.zoomToChain();
    expect(state().said).toMatch(/ In View, The Whole Chain$/);
    deck.drag(100);
    expect(state()).toMatchObject({ picked: null, lit: null, atNow: false });
  });
});

describe("playing", () => {
  it("runs over a fold quickly and stops at the present", () => {
    deck.togglePlay();
    vi.advanceTimersByTime(30_000);
    expect(state().playing).toBe(true);
    // Nine hours at five minutes a second would take 106 seconds without the folds' own pace.
    vi.advanceTimersByTime(40_000);
    expect(state()).toMatchObject({ playing: false, atNow: true });
  });

  it("goes from mark to mark when motion is reduced", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    deck.togglePlay();
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(600);
      times.push(state().head.at);
    }
    const marks = new Set(recording.moments.map(({ at }) => at));
    expect(times.every((at) => marks.has(at))).toBe(true);
    expect(new Set(times).size).toBe(5);
  });

  it("stops at any other action", () => {
    deck.togglePlay();
    deck.drag(300);
    expect(state().playing).toBe(false);
  });
});

describe("the grip's words", () => {
  const words = () => gripWords(state()).words;

  it("say the present, a time, and the quiet it is in", () => {
    expect(words()).toBe("Now");
    deck.goTo(nightTime("23:10:00"));
    expect(words()).toMatch(/^\d\d:10:00$/);
    const [quiet] = recording.quiet;
    if (quiet === undefined) throw new Error("the night has a quiet stretch");
    deck.goTo((quiet.from + quiet.to) / 2);
    expect(words()).toMatch(/^\d\d:\d\d, Quiet 1 h 50 min$/);
    expect(gripWords(state()).inside).not.toBeNull();
  });

  it("carry the date in the live region when the strip is longer than a day", () => {
    deck.load({ ...input, now: recording.to + 30 * 3_600_000 });
    deck.home();
    expect(state().said).toMatch(/^Dec 23, \d\d:\d\d:\d\d\. Nobody Waiting, 0 Working$/);
  });
});

describe("moving", () => {
  it("hops by the minute and never past an end", () => {
    deck.goTo(nightTime("23:10:00"));
    deck.hop(60_000);
    expect(state().head.at).toBe(nightTime("23:11:00"));
    deck.hop(-86_400_000);
    expect(state().head.at).toBe(recording.from);
    deck.step(-1);
    deck.step(-1);
    expect(state().said).toBe("No Earlier Mark");
    deck.hop(86_400_000);
    expect(state()).toMatchObject({ atNow: true, head: { at: recording.to, seq: null } });
  });

  it("goes to where the strip is pressed, and pulls the strip after a playhead that leaves it", () => {
    deck.moveTo(200);
    expect(xOf(state().head.at)).toBeCloseTo(200, 3);
    deck.show(nightTime("22:10:00"), nightTime("22:20:00"));
    deck.goTo(nightTime("06:00:00"));
    const x = xOf(nightTime("06:00:00"));
    expect(x).toBeGreaterThan(0);
    expect(x).toBeLessThan(WIDTH);
  });

  it("shows what stands under the strip at a calmer pace, and all of it once the drag is over", () => {
    deck.drag(100);
    deck.drag(300);
    expect(state().desk.at).not.toBe(state().head.at);
    vi.advanceTimersByTime(60);
    expect(state().desk.at).toBe(state().head.at);
    deck.drag(500);
    deck.drop();
    expect(state().desk).toEqual(state().head);
    expect(state().said).toMatch(/Working$/);
  });
});

describe("the window by keys and wheel", () => {
  it("stretches and squeezes in steps, and says how much is in view", () => {
    deck.stretchStep(1);
    expect(state().said).toMatch(/ In View, Stretched$/);
    deck.stretchStep(1);
    deck.stretchStep(-1);
    expect(state().said).toMatch(/ In View, Squeezed$/);
    deck.stretchStep(-1);
    expect(state().said).toBe("All Of The Recording Is In View");
    deck.zoomToChain();
    expect(state().said).toBe("Select A Mark First");
  });

  it("pulls once a frame, however many turns of the wheel arrive in it", () => {
    deck.stretch(8, 400);
    const before = state().offset;
    const drawn = vi.fn();
    deck.store.subscribe(drawn);
    deck.pull(10);
    deck.pull(15);
    expect(drawn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);
    expect(state().offset).toBeCloseTo(before + 25, 3);
    expect(drawn).toHaveBeenCalledOnce();
  });

  it("puts a time at its left edge", () => {
    deck.stretch(8, 400);
    deck.pullTo(nightTime("23:00:00"));
    expect(xOf(nightTime("23:00:00"))).toBeCloseTo(0, 3);
  });

  it("keeps its middle when its width changes, and ignores a hidden page's width of 0", () => {
    deck.stretch(8, 400);
    const middle = state().scale.at(state().offset + WIDTH / 2);
    deck.resize(0);
    expect(state().width).toBe(WIDTH);
    deck.resize(600);
    expect(xOf(middle)).toBeCloseTo(300, 3);
  });
});

describe("all folds at once", () => {
  it("open to true scale and close again, at once when motion is reduced", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    expect(Deck.folded(state())).toBe(true);
    deck.toggleAllFolds();
    expect(state().said).toBe("All Quiet Is Open At True Scale");
    expect(Deck.folded(state())).toBe(false);
    deck.toggleAllFolds();
    expect(state().said).toBe("All Quiet Is Folded");
    expect(Deck.longer(state())).toBe(false);
  });

  it("leaves a fold it does not know alone", () => {
    const before = state();
    deck.toggleFold(-1);
    expect(state()).toBe(before);
  });
});

describe("a log that grows under a selection", () => {
  it("keeps the mark, and lights the chain of the newer recording", () => {
    const upTo = night.events.filter(({ seq }) => seq <= night.seqOf("pushRejected"));
    const early = foldLog(upTo);
    deck = new Deck({ ...input, recording: early, now: early.to }, { from: null });
    deck.resize(WIDTH);
    const picked = early.moments.find(({ kind }) => kind === "commit");
    if (picked === undefined) throw new Error("the night has a commit");
    deck.pick(picked);
    deck.load(input);
    expect(state().picked).toMatchObject({ kind: "commit", seq: picked.seq });
    expect(state().picked).not.toBe(picked);
    expect(state().chain?.moment).toBe(state().picked);
  });

  it("steps within a count, and keeps counting", () => {
    const list = recording.moments.filter(({ kind }) => kind === "asked");
    deck.walk("asked", list);
    deck.step(1);
    expect(state().said).toMatch(new RegExp(`^2 Of ${list.length}\\. `));
    deck.step(-1);
    expect(state().picked).toBe(list[0]);
  });
});
