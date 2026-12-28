// The words on the strip that depend on how much of it is in view, and the
// faces its canvas writes them in.

import "#test/browser-styles";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Stage, useRuler } from "#components/recorder/Stage";
import type { DomainEvent } from "#lib/event-bus";
import { Deck } from "#lib/recorder/deck";
import { stageOf } from "#lib/recorder/layout";
import { paintReel, readInk } from "#lib/recorder/paint";
import { foldLog, LogFold, type Recording } from "#lib/recorder/recording";
import { Scale } from "#lib/recorder/scale";
import { luminance, token } from "#test/contrast";

const HOUR = 3_600_000;
const END = new Date(2026, 11, 24, 6, 40).getTime();
const typed = (seq: number, ts: number): DomainEvent => ({
  seq,
  ts,
  type: "worker_input",
  payload: { workerId: "00000000-0000-4000-8000-00000000000a", preview: "ls" },
});

function Strip({ deck }: { readonly deck: Deck }): React.ReactElement {
  const ruler = useRuler(deck, false);
  const { recording, rows } = deck.store.getState();
  return (
    <Stage
      deck={deck}
      layout={stageOf(recording, rows, { height: 300, ruler: ruler.height, slim: false })}
      ruler={ruler}
      slim={false}
      torn={false}
      gripRef={{ current: null }}
      keysId="keys"
      onEnter={vi.fn()}
      onReload={vi.fn()}
    />
  );
}

function show(recording: Recording, left: number | null = null): Deck {
  const deck = new Deck({ recording, now: END, live: null, left }, { from: null });
  deck.resize(1000);
  render(<Strip deck={deck} />);
  return deck;
}

// Testing Library cleans up by itself only where `afterEach` is a global.
afterEach(cleanup);

describe("a time on the strip", () => {
  it.each([
    [
      "ten days",
      240,
      /^You Left \w+ \d+, \d\d:\d\d$/,
      /From \w+ \d+ \d\d:\d\d To \w+ \d+ \d\d:\d\d$/,
    ],
    ["one night", 9, /^You Left \d\d:\d\d$/, /From \d\d:\d\d To \d\d:\d\d$/],
  ])("has its date once more than a day is in view: %s", (_, hours, flag, fold) => {
    const from = END - hours * HOUR;
    const events = [typed(1, from), typed(2, from + (hours * HOUR) / 2), typed(3, END)];
    show(foldLog(events), from + (hours * HOUR) / 2);
    expect(screen.getByRole("button", { name: flag })).toBeInTheDocument();
    const [first] = screen.getAllByRole("button", { name: /Of Quiet, Folded$/ });
    expect(first?.title).toMatch(fold);
  });

  it("changes with the view: one night of the ten is told by its time", () => {
    // One mark ten days ago, then a night without a quiet stretch.
    const night = Array.from({ length: 180 }, (_, i) => typed(i + 2, END - (12 - i / 15) * HOUR));
    const events = [typed(1, END - 240 * HOUR), ...night];
    const deck = show(foldLog(events), END - 8 * HOUR);
    expect(screen.getByRole("button", { name: /^You Left \w+ \d+, / })).toBeInTheDocument();
    act(() => deck.show(END - 9 * HOUR, END - 7 * HOUR));
    expect(screen.getByRole("button", { name: /^You Left \d\d:\d\d$/ })).toBeInTheDocument();
  });
});

describe("the grip's value", () => {
  const paid = (seq: number): DomainEvent => ({
    seq,
    ts: END - HOUR,
    type: "agent_turn_settled",
    payload: {
      workerId: "00000000-0000-4000-8000-00000000000a",
      turnId: "t",
      status: "ok",
      costUsd: 2,
      durationMs: 1,
    },
  });
  const value = () =>
    screen.getByRole("slider", { name: "Playhead" }).getAttribute("aria-valuetext");

  it("names a sum only where a cost was given, and says when it is not all of it", () => {
    show(foldLog([typed(1, END - HOUR)]));
    expect(value()).toMatch(/^06:40, .*, Nobody Waiting, 0 Working$/);
  });

  it.each([
    [false, /, \$2\.00$/],
    [true, /, As Loaded: None Waiting, 0 Working, \$2\.00 As Loaded$/],
  ])("says what its sum is of, with earlier history not loaded: %s", (earlier, words) => {
    const fold = new LogFold();
    fold.append([paid(5)]);
    show(fold.snapshot(END, { earlier }));
    expect(value()).toMatch(words);
  });
});

describe("the strip in both themes", () => {
  afterEach(() => document.documentElement.removeAttribute("data-theme"));

  /** What the canvas shows a little inside its left edge, between two lanes' marks. */
  const paper = (): number => {
    const canvas = document.querySelector("canvas");
    const at = canvas?.getContext("2d")?.getImageData(4, Math.round(canvas.height * 0.6), 1, 1);
    const [r = 0, g = 0, b = 0] = at?.data ?? [];
    return luminance([`rgb(${r} ${g} ${b})`]);
  };

  it("is drawn again when the theme changes under it, without an event of its own", async () => {
    const { documentElement: html } = document;
    html.setAttribute("data-theme", "dark");
    show(foldLog([typed(1, END - HOUR), typed(2, END)]));
    await expect.poll(paper).toBeLessThan(0.1);
    html.setAttribute("data-theme", "light");
    await expect.poll(paper).toBeGreaterThan(0.8);
    html.setAttribute("data-theme", "dark");
    await expect.poll(paper).toBeLessThan(0.1);
  });

  it("changes in the frame in which the page around it does", async () => {
    const { documentElement: html } = document;
    html.setAttribute("data-theme", "dark");
    show(foldLog([typed(1, END - HOUR), typed(2, END)]));
    await expect.poll(paper).toBeLessThan(0.1);
    html.setAttribute("data-theme", "light");
    // What has seen the attribute has run, and no frame has been drawn yet.
    await Promise.resolve();
    expect(paper()).toBeGreaterThan(0.8);
  });

  it("shows by day a mark after the playhead as it does one before it", () => {
    document.documentElement.setAttribute("data-theme", "light");
    const [veil, strip] = [token("veil"), token("strip")];
    const apart = (color: string): number => {
      const [mark, ground] = [luminance([strip, color, veil]), luminance([strip, veil])];
      return (Math.max(mark, ground) + 0.05) / (Math.min(mark, ground) + 0.05);
    };
    for (const name of ["work", "amber", "rose", "still"]) {
      expect(apart(token(name)), name).toBeGreaterThanOrEqual(3);
    }
    // The paper is dimmed, not covered.
    const [bare, dimmed] = [luminance([strip]), luminance([strip, veil])];
    expect((bare + 0.05) / (dimmed + 0.05)).toBeLessThan(1.5);
  });
});

describe("what tells one thing on the strip from another without a word", () => {
  const MIN = 60_000;
  const start = END - 20 * MIN;
  const worker = (n: number) =>
    `00000000-0000-4000-8000-0000000000${n.toString(16).padStart(2, "0")}`;
  const step = (
    seq: number,
    minute: number,
    type: string,
    payload: Readonly<Record<string, unknown>>,
    of = 10,
  ): DomainEvent => ({
    seq,
    ts: start + minute * MIN,
    type,
    payload: { workerId: worker(of), ...payload },
  });
  const settled = (error: string) => ({ status: "error", error, costUsd: null, durationMs: 1 });

  type Pixel = readonly [red: number, green: number, blue: number];
  const pixelOf = (canvas: HTMLCanvasElement, x: number, y: number): Pixel => {
    const ratio = canvas.width / (Number.parseFloat(canvas.style.width) || canvas.width);
    const at = canvas
      .getContext("2d")
      ?.getImageData(Math.floor(x * ratio), Math.floor(y * ratio), 1, 1);
    const [r = 0, g = 0, b = 0] = at?.data ?? [];
    return [r, g, b];
  };
  /** The pixel that `names`, painted one over the other, leave. */
  const made = (...names: readonly string[]): Pixel => {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (ctx === null) throw new Error("No 2D context");
    for (const name of names) {
      ctx.fillStyle = token(name);
      ctx.fillRect(0, 0, 9, 9);
    }
    return pixelOf(canvas, 4, 4);
  };
  const apart = (a: Pixel, b: Pixel): number =>
    Math.max(...a.map((v, i) => Math.abs(v - (b[i] ?? 0))));

  /** Reads the strip at a minute of a lane, `off` pixels under the middle of its bar. */
  const reader = (deck: Deck) => {
    const canvas = document.querySelector("canvas");
    if (canvas === null) throw new Error("No Strip");
    const { recording, rows, scale, offset } = deck.store.getState();
    const ruler = Number.parseFloat(
      document.querySelector<HTMLElement>(".rec-stage")?.style.getPropertyValue("--ruler") ?? "",
    );
    const stage = stageOf(recording, rows, { height: 300, ruler, slim: false });
    return {
      stage,
      at: (minute: number, off = 0, of = 10): Pixel => {
        const row = stage.rows.find(({ lane }) => lane.id === worker(of));
        if (row === undefined) throw new Error("No Lane");
        return pixelOf(canvas, scale.x(start + minute * MIN) - offset, row.cy + off);
      },
    };
  };

  it("tells a turn that met a limit from one that failed, and a call that failed by its height", () => {
    const deck = show(
      foldLog([
        step(1, 0, "agent_block", { turnId: "a", kind: "text", content: "x" }),
        step(2, 3, "agent_turn_settled", { turnId: "a", ...settled("Usage limit reached") }),
        step(3, 5, "agent_block", { turnId: "b", kind: "text", content: "x" }),
        step(4, 8, "agent_turn_settled", { turnId: "b", ...settled("Exit 1") }),
        step(5, 10, "agent_block", { turnId: "c", kind: "text", content: "x" }),
        step(6, 11, "agent_tool_call", { turnId: "c", toolUseId: "1", name: "Bash", input: {} }),
        step(7, 13, "agent_tool_result", {
          turnId: "c",
          toolUseId: "1",
          isError: true,
          content: "",
        }),
        step(8, 15, "agent_tool_call", { turnId: "c", toolUseId: "2", name: "Bash", input: {} }),
        step(9, 17, "agent_tool_result", {
          turnId: "c",
          toolUseId: "2",
          isError: false,
          content: "",
        }),
        step(10, 20, "agent_turn_settled", { turnId: "c", status: "ok", error: null }),
      ]),
    );
    const { stage, at } = reader(deck);
    const soft = (name: string) => made("strip", "strip-lit", name);
    expect(apart(at(1.5), soft("wait-soft"))).toBeLessThan(4);
    expect(apart(at(6.5), soft("fail-soft"))).toBeLessThan(4);
    // A pixel inside the edge of the bar: what came through stops short of it.
    const edge = 1.5 - (stage.rows[0]?.bar ?? 0) / 2;
    expect(apart(at(12), made("rose"))).toBeLessThan(4);
    expect(apart(at(12, edge), made("rose"))).toBeLessThan(4);
    expect(apart(at(16), made("work"))).toBeLessThan(4);
    expect(apart(at(16, edge), soft("work-soft"))).toBeLessThan(4);
  });

  it("cuts the mark of a wait in two where lanes are too thin for a sign, and leaves a failure whole", () => {
    // One of them does something all the time, so that nothing is folded.
    const others = Array.from({ length: 23 }, (_, i) =>
      step(0, 1 + i * 0.8, "worker_input", { preview: "ls" }, i + 11),
    );
    const deck = show(
      foldLog(
        [
          step(1, 5, "agent_permission_request", {
            turnId: "a",
            requestId: "r",
            tool: "Bash",
            input: {},
          }),
          step(2, 5.001, "agent_permission_resolved", {
            turnId: "a",
            requestId: "r",
            by: "user",
            decision: "deny",
          }),
          step(3, 12, "agent_turn_settled", { turnId: "a", ...settled("Exit 1") }),
          ...others,
        ]
          .toSorted((a, b) => a.ts - b.ts)
          .map((event, i) => ({ ...event, seq: i + 1 })),
      ),
    );
    const { stage, at } = reader(deck);
    expect(stage.rows[0]?.radius).toBeLessThan(4);
    const [amber, rose] = [made("amber"), made("rose")];
    for (const off of [-2, 2]) {
      expect(apart(at(5, off), amber), `${off}`).toBeLessThan(90);
      expect(apart(at(12, off), rose), `${off}`).toBeLessThan(90);
    }
    expect(apart(at(5), amber)).toBeGreaterThan(90);
    expect(apart(at(12), rose)).toBeLessThan(90);
  });

  it("cuts the notch of a wait in two on the reel, and leaves that of a failure whole", () => {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (ctx === null) throw new Error("No 2D context");
    paintReel(ctx, {
      recording: foldLog([typed(1, 0), typed(2, 100 * MIN)]),
      scale: new Scale({ from: 0, to: 100 * MIN, folds: [], open: new Map() }, 1),
      present: { now: 100 * MIN, waiting: new Set() },
      ink: readInk(document.body),
      spots: [
        { at: 20 * MIN, tone: "wait" },
        { at: 60 * MIN, tone: "fail" },
      ],
      width: 100,
      height: 22,
    });
    const notch = (x: number) => [2, 4, 6].map((y) => pixelOf(canvas, x, y));
    const [amber, rose] = [made("amber"), made("rose")];
    expect(notch(20)).toEqual([amber, made("strip"), amber]);
    expect(notch(60)).toEqual([rose, rose, rose]);
  });
});

it("writes on the canvas in the faces of the app", async () => {
  show(foldLog([typed(1, END - HOUR), typed(2, END)]));
  await document.fonts.ready;
  const font = () => document.querySelector("canvas")?.getContext("2d")?.font ?? "";
  await expect.poll(font).toMatch(/Hanken Grotesk Variable|IBM Plex Mono/);
});
