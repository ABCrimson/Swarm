import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Loupe } from "#components/spine/Loupe";
import type { Place } from "#lib/thread/places";
import type { SpineMark } from "#lib/thread/spine";

const tile = document.createElement("main");
const mark = (seq: number, more: Partial<SpineMark> = {}): SpineMark => ({
  seq,
  at: seq * 1000,
  kind: "call",
  length: 6,
  turn: "t",
  end: null,
  open: false,
  limited: false,
  ...more,
});
const out = (count: number): readonly Place[] =>
  Array.from({ length: count }, (_, index) => ({ mark: mark(index), y: 40, row: null }));
const show = (places: readonly Place[], index: number, floor = 900) => {
  const near = places[index];
  if (near === undefined) throw new Error("No such place");
  const spread = { places, top: 48, bottom: 700, height: 900, floor };
  return render(
    <Loupe
      {...{ near, spread, tile }}
      title={"Tides \u202E"}
      words={({ seq }) => `Event ${seq}`}
      brief={() => null}
    />,
  ).container;
};
const lines = (container: HTMLElement) => container.querySelectorAll(".loupe > p:not(.loupe-foot)");

describe("Loupe", () => {
  it("lists seven marks around the one that is meant, and names the event", () => {
    const container = show(out(100), 50);
    expect([...lines(container)].map((line) => line.querySelector("span")?.textContent)).toEqual(
      [47, 48, 49, 50, 51, 52, 53].map((seq) => `Event ${seq}`),
    );
    expect(container.querySelector("[data-here]")).toHaveTextContent("Event 50");
    expect(container.querySelector(".loupe-foot")).toHaveTextContent(
      /^Tides \\u202E, \S+ \d+, Event 50$/,
    );
    // Whoever wrote them may write from right to left, and the time beside them does not.
    expect(container.querySelectorAll("span:not([dir='auto'])")).toHaveLength(0);
  });

  it("stays whole at both ends of the thread", () => {
    expect(lines(show(out(100), 0))).toHaveLength(7);
    expect(lines(show(out(100), 99))).toHaveLength(7);
    expect(lines(show(out(3), 1))).toHaveLength(3);
  });

  it("ends 8 px above an open question, with as many lines as fit", () => {
    const container = show(out(100), 50, 200);
    const list = container.querySelector<HTMLElement>(".loupe");
    const count = lines(container).length;
    expect(count).toBe(6);
    expect(Number.parseFloat(list?.style.top ?? "") + count * 24 + 38).toBeLessThanOrEqual(192);
    expect(show(out(100), 50, 60).querySelector(".loupe")).toBeNull();
  });

  it("says only the moment beside a row that is in sight", () => {
    const row = document.createElement("div");
    row.className = "step";
    const { container } = render(
      <Loupe
        near={{ mark: mark(5), y: 120, row }}
        spread={{ places: [], top: 48, bottom: 700, height: 900, floor: 900 }}
        tile={tile}
        title="Tides"
        words={() => "Ran It"}
        brief={() => "Failed"}
      />,
    );
    expect(container.querySelector(".spine-tip")).toHaveTextContent(/^\d\d:\d\d:05$/);
    expect(screen.queryByText(/Ran It|Failed/)).toBeNull();
  });

  it("says it above an open question also where the row stands under its edge", () => {
    const row = document.createElement("div");
    row.className = "step";
    const { container } = render(
      <Loupe
        near={{ mark: mark(5), y: 190, row }}
        spread={{ places: [], top: 48, bottom: 700, height: 900, floor: 200 }}
        tile={tile}
        title="Tides"
        words={() => "Ran It"}
        brief={() => null}
      />,
    );
    const tip = container.querySelector<HTMLElement>(".spine-tip");
    expect(tip?.style.getPropertyValue("--y")).toBe("176px");
  });
});
