import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Turn, type TurnProps } from "#components/thread/Turn";
import { DAY_MS } from "#lib/recorder/clock";
import type { PermissionRequest } from "#lib/recorder/recording";
import { marksOf } from "#lib/thread/spine";
import { type ThreadTurn, turnsOf } from "#lib/thread/turns";
import { THREADS, threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const all = Object.values(THREADS).flatMap(({ id }) => turnsOf(recording, id, null));
const pick = (is: (turn: ThreadTurn) => boolean): ThreadTurn => {
  const turn = all.find(is);
  if (turn === undefined) throw new Error("The fixture has no such turn");
  return turn;
};
const seqs = (turn: ThreadTurn) => marksOf([turn]).map(({ seq }) => seq);
const drawn = (page: ParentNode) =>
  [...page.querySelectorAll("[data-seq][data-mark]")].map((row) =>
    Number(row.getAttribute("data-seq")),
  );
const view = (turn: ThreadTurn, props: Partial<TurnProps> = {}) => (
  <Turn
    turn={turn}
    status={null}
    root={null}
    day={null}
    beside={false}
    partial={false}
    seen={null}
    picked={null}
    way={false}
    since={null}
    upTo={Number.POSITIVE_INFINITY}
    {...props}
  />
);
const fold = () => screen.getByRole("button", { expanded: false });
/** A settled turn with a fold of several steps. */
const long = pick(({ turn, items }) => turn.outcome === "finished" && items.length > 8);

describe("the marks of a turn", () => {
  it("puts every event that is a mark on a row, once, with its steps open", async () => {
    for (const turn of all.filter(({ turn: { outcome } }) => outcome !== "open").slice(0, 20)) {
      const { container, unmount } = render(view(turn));
      const closed = container.querySelector("button.fold");
      if (closed) await userEvent.setup().click(closed);
      expect(drawn(container)).toEqual(seqs(turn));
      unmount();
    }
  });

  it("keeps the marks of a closed fold on its line, no more than six", () => {
    const { container } = render(view(long));
    const lines = fold().querySelectorAll(".packed > i");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(new Set([...lines].map((line) => line.getAttribute("style"))).size).toBe(lines.length);
    expect(drawn(container).length).toBeLessThan(seqs(long).length);
  });

  it("opens the fold in which a selected step stands, and lets the reader close it again", async () => {
    const [step] = long.items.filter(({ kind }) => kind === "step");
    if (step === undefined) throw new Error("No step");
    const { container, rerender } = render(view(long));
    rerender(view(long, { picked: step.seq }));
    expect(container.querySelector("[data-picked]")).toHaveAttribute("data-seq", `${step.seq}`);
    await userEvent
      .setup()
      .click(screen.getAllByRole("button", { expanded: true })[0] ?? container);
    rerender(view({ ...long }, { picked: step.seq }));
    expect(fold()).toBeVisible();
  });

  it("says where the part begins that was not seen, or how much of it is folded", async () => {
    const middle = long.items[Math.floor(long.items.length / 2)];
    if (middle === undefined) throw new Error("No step");
    const seen = middle.seq - 1;
    const { container, rerender } = render(view(long, { seen, since: middle.at }));
    expect(fold().textContent).toMatch(/\d+ New/);
    await userEvent.setup().click(fold());
    const line = () => container.querySelector(".new-since");
    expect(line()).toHaveTextContent(/^New Since \d\d:\d\d$/);
    expect(line()?.nextElementSibling).toHaveAttribute("data-seq", `${middle.seq}`);
    expect(container.querySelectorAll(".new-since")).toHaveLength(1);
    // What came once it was open again is not counted.
    const later = render(view(long, { seen, since: middle.at, upTo: middle.seq }));
    expect(later.container.querySelector("button.fold")).toHaveTextContent(/(^|\D)1 New/);
    later.unmount();
    // A time alone would be read as one of the day beside it.
    rerender(view(long, { seen, since: middle.at - 2 * DAY_MS }));
    expect(line()).toHaveTextContent(/^New Since \S+ \d+, \d\d:\d\d$/);
  });

  it("says it before the end of a turn whose steps were all seen", () => {
    const failed = pick(({ turn }) => turn.outcome === "failed");
    const { endSeq, end } = failed.turn;
    if (endSeq === null || end === null) throw new Error("No end");
    const { container } = render(view(failed, { seen: endSeq - 1, since: end }));
    const line = container.querySelector(".new-since");
    expect(line?.nextElementSibling).toHaveAttribute("data-seq", `${endSeq}`);
    expect(container.querySelectorAll(".new-since")).toHaveLength(1);
  });

  it.each([
    [{ outcome: "failed", error: "You've hit your usage limit" }, "wait"],
    [{ outcome: "failed", error: "Boom" }, "fail"],
    [{ outcome: "cut", error: null, cancelled: false }, "fail"],
    [{ outcome: "cut", error: null, cancelled: true }, null],
  ] as const)(
    "gives the words of an end the colour of its mark, in every turn: %j",
    (more, tone) => {
      const end = { end: long.turn.start + 1000, endSeq: long.turn.lastSeq, ...more };
      const { container } = render(view({ ...long, turn: { ...long.turn, ...end } }));
      const ending = container.querySelector(".ending");
      expect(ending?.getAttribute("data-tone") ?? null).toBe(tone);
      expect(ending?.hasAttribute("data-limited")).toBe(tone === "wait");
    },
  );

  it("draws the way back only to a message that was recorded", () => {
    const step = long.items.find(({ kind }) => kind === "step");
    if (step === undefined || long.prompt === null) throw new Error("No step");
    const ways = (turn: ThreadTurn, picked: number | null, way = true) => {
      const { container, unmount } = render(view(turn, { picked, way }));
      const count = container.querySelectorAll("[data-way]").length;
      unmount();
      return count;
    };
    const asked = { ...long, prompt: { ...long.prompt, seq: long.turn.seq } };
    expect(ways(asked, step.seq)).toBe(1);
    expect(ways(asked, step.seq, false)).toBe(0);
    expect(ways(asked, long.turn.seq)).toBe(0);
    expect(ways({ ...long, prompt: null }, step.seq)).toBe(0);
  });

  it("says what the way back leads to, by which its foot finds the first line of that", () => {
    if (long.prompt === null) throw new Error("No message");
    const asked = { ...long, prompt: { ...long.prompt, seq: long.turn.seq } };
    const to = (picked: number | null | undefined): string | null => {
      const { container, unmount } = render(view(asked, { picked: picked ?? null, way: true }));
      const way = container.querySelector("[data-way]")?.getAttribute("data-way") ?? null;
      unmount();
      return way;
    };
    expect(to(long.items.find(({ kind }) => kind === "step")?.seq)).toBe("step");
    expect(to(long.items.find(({ kind }) => kind === "say")?.seq)).toBe("says");
    expect(to(long.items.findLast(({ kind }) => kind === "say")?.seq)).toBe("end");
    expect(to(long.turn.endSeq)).toBe("end");
  });

  it("gives a message the time at which it was sent, and not that of its turn", () => {
    if (long.prompt === null) throw new Error("No message");
    const at = Date.UTC(2026, 11, 24, 3, 7);
    const { container } = render(view({ ...long, prompt: { ...long.prompt, at } }));
    expect(container.querySelector(".at")).toHaveAttribute("datetime", "2026-12-24T03:07:00.000Z");
  });

  it("marks what is unseen only in a thread that was left before", () => {
    const last = seqs(long).at(-1) ?? 0;
    const news = () => page.querySelectorAll(".answer [data-new], .packed [data-new]").length;
    const { container: page, rerender } = render(view(long));
    expect(news()).toBe(0);
    rerender(view(long, { seen: last - 1 }));
    expect(news()).toBeGreaterThan(0);
    rerender(view(long, { seen: last }));
    expect(news()).toBe(0);
  });

  /** A turn that waits for an answer, and the state of its thread. */
  const waiting = () => {
    const turn = pick(({ turn, items }) => {
      const last = items.findLast(({ kind }) => kind === "ask");
      return turn.outcome === "open" && last?.kind === "ask" && last.request.outcome === "waiting";
    });
    const ask = turn.items.findLast(({ kind }) => kind === "ask");
    if (ask?.kind !== "ask") throw new Error("Nobody asks");
    const { seq, at, request } = ask;
    const status = { kind: "needs_you", since: at, request, deadline: null } as const;
    return { turn, ask: { seq, at }, status };
  };

  it("draws the wait of the question that is asked under the transcript", () => {
    const { turn, ask, status } = waiting();
    const { container } = render(view(turn, { status }));
    const now = container.querySelector(".now");
    expect(now).toHaveAttribute("data-seq", `${ask.seq}`);
    expect(now).toHaveAttribute("data-mark", "wait");
    expect(now).toHaveAttribute("data-live");
  });

  it("gives a question that was asked after its turn its place there while the dock asks it", () => {
    const known = [...recording.requests.values()].at(-1);
    if (known === undefined) throw new Error("No question");
    const seq = (long.turn.endSeq ?? long.turn.lastSeq) + 1;
    const at = (long.turn.end ?? long.turn.last) + 1000;
    const request: PermissionRequest = {
      ...known,
      seq,
      at,
      outcome: "waiting",
      answeredAt: null,
      endSeq: null,
      by: null,
    };
    const ask = { kind: "ask", seq, at, request, answer: null, untold: false } as const;
    const turn = { ...long, later: [ask] };
    const status = { kind: "needs_you", since: at, request, deadline: null } as const;
    const { container, rerender } = render(view(turn, { status, seen: seq - 1, since: at }));
    const now = container.querySelector(".later > .now");
    expect(now).toHaveAttribute("data-seq", `${seq}`);
    expect(now).toHaveAttribute("data-mark", "wait");
    // And what is unseen begins with it, also in the row that takes its place.
    expect(container.querySelector(".new-since")?.nextElementSibling).toBe(now);
    rerender(view(turn, { seen: seq - 1, since: at }));
    const row = container.querySelector(".later > .step");
    expect(row).toHaveAttribute("data-mark", "wait");
    expect(container.querySelector(".new-since")?.nextElementSibling).toBe(row);
    expect(container.querySelectorAll(".new-since")).toHaveLength(1);
  });

  it("says that nothing is new but the question that the dock asks", () => {
    const { turn, ask, status } = waiting();
    const { container } = render(view(turn, { status, seen: ask.seq - 1, since: ask.at }));
    const line = container.querySelector(".new-since");
    expect(line?.nextElementSibling).toBe(container.querySelector(".now"));
  });

  it("draws no failure where a person ended the turn, and nothing that runs in a thread that is over", () => {
    const call = long.items.find(({ kind }) => kind === "step");
    if (call?.kind !== "step") throw new Error("No step");
    const end = { end: long.turn.start + 1000, endSeq: long.turn.lastSeq };
    const cut = {
      ...long.turn,
      ...end,
      outcome: "cut",
      error: "Killed",
      cancelled: false,
    } as const;
    const { container, unmount } = render(view({ ...long, turn: cut }, { killed: true }));
    const ending = container.querySelector(".ending");
    expect(ending).toHaveAttribute("data-mark", "stop");
    expect(ending).not.toHaveAttribute("data-tone");
    unmount();
    const step = { ...call, call: { ...call.call, end: null, failed: false } };
    const open = { ...long, turn: { ...long.turn, outcome: "open" as const }, items: [step] };
    const live = (ended: boolean) => {
      const page = render(view(open, { ended }));
      const is = page.container.querySelector(".step")?.hasAttribute("data-live");
      page.unmount();
      return is;
    };
    expect([live(false), live(true)]).toEqual([true, false]);
  });
});
