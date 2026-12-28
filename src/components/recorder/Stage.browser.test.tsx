// The words on the strip that depend on how much of it is in view, and the
// faces its canvas writes them in.

import "#test/browser-styles";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Stage, useRuler } from "#components/recorder/Stage";
import type { DomainEvent } from "#lib/event-bus";
import { Deck } from "#lib/recorder/deck";
import { stageOf } from "#lib/recorder/layout";
import { foldLog, LogFold, type Recording } from "#lib/recorder/recording";
import { luminance } from "#test/contrast";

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
});

it("writes on the canvas in the faces of the app", async () => {
  show(foldLog([typed(1, END - HOUR), typed(2, END)]));
  await document.fonts.ready;
  const font = () => document.querySelector("canvas")?.getContext("2d")?.font ?? "";
  await expect.poll(font).toMatch(/Hanken Grotesk Variable|IBM Plex Mono/);
});
