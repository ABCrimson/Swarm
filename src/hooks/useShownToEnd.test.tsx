import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useShownToEnd } from "#hooks/useShownToEnd";
import {
  cover,
  installIntersectionObserver,
  observations,
  setIntersecting,
} from "#test/intersection-observer";

interface Props {
  readonly revision?: number;
  readonly whole?: boolean;
  readonly dwell?: number;
  readonly live?: boolean;
}

/** What a press asks, at the moment of the press. */
let readable = (): boolean => false;

function Well({ revision = 1, whole = true, dwell = 500, live = true }: Props): React.ReactElement {
  const well = useRef<HTMLDivElement>(null);
  const hold = useShownToEnd(well, { revision, whole, dwell, live });
  const { shown, known, at, end } = hold;
  return (
    <div ref={well}>
      <output>{`${shown ? "shown" : "held"} ${known ? "known" : "unknown"}`}</output>
      <i>{at}</i>
      <button
        type="button"
        onClick={() => {
          readable = hold.readable;
        }}
        onDoubleClick={hold.again}
      />
      <div ref={end}>
        <span data-testid="left" />
        <span data-testid="right" />
      </div>
    </div>
  );
}

const said = () => screen.getByRole("status").textContent;
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const FRAME = 16;

describe("useShownToEnd", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installIntersectionObserver({ intersecting: false });
  });

  it("is held until both corners were on screen for the whole dwell", async () => {
    render(<Well />);
    expect(said()).toBe("held unknown");
    await wait(0);
    expect(said()).toBe("held known");
    act(() => setIntersecting(true));
    await wait(499);
    expect(said()).toBe("held known");
    await wait(1);
    expect(said()).toBe("shown known");
  });

  it("counts again when the end leaves the screen, and one corner is not enough", async () => {
    render(<Well />);
    await wait(0);
    act(() => setIntersecting(true));
    await wait(400);
    act(() => setIntersecting(false, screen.getByTestId("right")));
    await wait(1000);
    expect(said()).toBe("held known");
    act(() => setIntersecting(true));
    await wait(499);
    expect(said()).toBe("held known");
    await wait(1);
    expect(said()).toBe("shown known");
  });

  it("is held again when the end is scrolled away after it was shown", async () => {
    installIntersectionObserver({ intersecting: true });
    render(<Well />);
    await wait(500);
    expect(said()).toBe("shown known");
    act(() => setIntersecting(false, screen.getByTestId("left")));
    expect(said()).toBe("held known");
    act(() => setIntersecting(true));
    await wait(499);
    expect(said()).toBe("held known");
    await wait(1);
    expect(said()).toBe("shown known");
  });

  // On screen by its geometry, and under a toast.
  it("counts no time in which something lies over the end", async () => {
    installIntersectionObserver({ intersecting: true });
    cover(true);
    render(<Well />);
    await wait(2000);
    expect(said()).toBe("held known");
    expect(screen.getByText("covered")).toBeVisible();
    cover(false);
    await wait(FRAME + 400);
    expect(screen.getByText("glass")).toBeVisible();
    cover(true);
    await wait(FRAME);
    expect(screen.getByText("covered")).toBeVisible();
    cover(false);
    await wait(499);
    expect(said()).toBe("held known");
    await wait(FRAME + 1);
    expect(said()).toBe("shown known");
    cover(true);
    await wait(FRAME);
    expect(said()).toBe("held known");
  });

  it("looks once more when the dwell is over, and at every question of a press", async () => {
    // No frame runs: only the end of the dwell and the press can find what came over it.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("requestAnimationFrame", () => 1);
    installIntersectionObserver({ intersecting: true });
    render(<Well />);
    await wait(400);
    fireEvent.click(screen.getByRole("button"));
    expect(readable()).toBe(true);
    cover(true);
    expect(readable()).toBe(false);
    await wait(1000);
    expect(said()).toBe("held known");
  });

  it("begins the dwell again when what came over the end at its last moment goes at once", async () => {
    installIntersectionObserver({ intersecting: true });
    render(<Well />);
    await wait(499);
    // Between two frames, just when the dwell ends.
    cover(true);
    await wait(1);
    cover(false);
    expect(said()).toBe("held known");
    await wait(499);
    expect(said()).toBe("held known");
    await wait(FRAME + 1);
    expect(said()).toBe("shown known");
  });

  it.each([
    ["a keyboard over its foot", { height: 300 }],
    ["a zoomed page that is moved aside", { offsetLeft: 40 }],
  ])(
    "holds while the end is out of the part of the window that is in sight: %s",
    async (_, view) => {
      const whole = { offsetLeft: 0, offsetTop: 0, width: 800, height: 600 };
      vi.stubGlobal("visualViewport", { ...whole, ...view });
      installIntersectionObserver({ intersecting: true });
      render(<Well />);
      const row = screen.getByTestId("left").parentElement;
      if (row === null) throw new Error("No last line");
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 400, 600, 21));
      await wait(1000);
      expect(said()).toBe("held known");
      vi.stubGlobal("visualViewport", whole);
      await wait(FRAME + 500);
      expect(said()).toBe("shown known");
    },
  );

  it("says that a page is zoomed in too far to show a whole line, and lives when it is zoomed out", async () => {
    const whole = { offsetLeft: 0, offsetTop: 0, width: 800, height: 600 };
    vi.stubGlobal("visualViewport", { ...whole, width: 590 });
    installIntersectionObserver({ intersecting: true });
    render(<Well />);
    const row = screen.getByTestId("left").parentElement;
    if (row === null) throw new Error("No last line");
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 400, 600, 21));
    await wait(1000);
    expect(said()).toBe("held known");
    expect(screen.getByText("zoomed")).toBeVisible();
    vi.stubGlobal("visualViewport", whole);
    await wait(FRAME + 500);
    expect(said()).toBe("shown known");
  });

  it.each([
    ["the middle of a line above it", 330, "held known"],
    // Nobody can make out a line of which half is hidden.
    ["the half of a line above it, and of the next", 340, "held known"],
    // A pointer does not hit there what the well cuts off.
    ["what is scrolled away", 290, "shown known"],
  ])(
    "asks for the lines above the end too, as far as they are in the view: %s",
    async (_, y, is) => {
      installIntersectionObserver({ intersecting: true });
      render(<Well />);
      const row = screen.getByTestId("left").parentElement;
      const well = row?.parentElement;
      if (!row || !well) throw new Error("No last line");
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 400, 600, 20));
      vi.spyOn(well, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 300, 620, 130));
      vi.spyOn(document, "elementFromPoint").mockImplementation((_x, at) =>
        at < 300 || Math.abs(at - y) < 10 ? document.body : row,
      );
      await wait(1000);
      expect(said()).toBe(is);
    },
  );

  it("watches on for as long as it may be scrolled away, or without `live` until it was shown", async () => {
    installIntersectionObserver({ intersecting: true });
    const live = render(<Well />);
    await wait(500);
    expect(said()).toBe("shown known");
    expect(observations()).toHaveLength(2);
    live.unmount();
    expect(observations()).toEqual([]);
    render(<Well live={false} />);
    await wait(500);
    expect(said()).toBe("shown known");
    expect(observations()).toEqual([]);
    cover(true);
    await wait(100);
    expect(said()).toBe("shown known");
  });

  it("says where the end is before the dwell is over", async () => {
    const { rerender } = render(<Well />);
    await wait(0);
    expect(screen.getByText("away")).toBeVisible();
    act(() => setIntersecting(true));
    expect(said()).toBe("held known");
    expect(screen.getByText("glass")).toBeVisible();
    act(() => setIntersecting(false, screen.getByTestId("left")));
    expect(screen.getByText("away")).toBeVisible();
    act(() => setIntersecting(true));
    rerender(<Well revision={2} />);
    expect(screen.getByText("away")).toBeVisible();
  });

  it("waits for word of both corners", async () => {
    installIntersectionObserver({ intersecting: true });
    render(<Well dwell={0} />);
    act(() => setIntersecting(true, screen.getByTestId("left")));
    expect(said()).toBe("held unknown");
    await wait(0);
    expect(said()).toBe("shown known");
  });

  it("is held in the very render that brings another revision", async () => {
    installIntersectionObserver({ intersecting: true });
    const { rerender } = render(<Well />);
    await wait(500);
    expect(said()).toBe("shown known");
    rerender(<Well revision={2} />);
    expect(said()).toBe("held unknown");
    await wait(500);
    expect(said()).toBe("shown known");
  });

  it("watches nothing while content is missing, and keeps what was shown when a value is cut", async () => {
    installIntersectionObserver({ intersecting: true });
    const { rerender } = render(<Well live={false} whole={false} dwell={0} />);
    await wait(5000);
    expect(said()).toBe("held known");
    rerender(<Well live={false} dwell={0} />);
    await wait(0);
    expect(said()).toBe("shown known");
    rerender(<Well live={false} whole={false} dwell={0} />);
    expect(said()).toBe("shown known");
  });

  it("never shows anything without an IntersectionObserver", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    render(<Well />);
    await wait(5000);
    expect(said()).toBe("held known");
  });

  it("starts the dwell again when it is asked to", async () => {
    installIntersectionObserver({ intersecting: true });
    render(<Well />);
    await wait(400);
    fireEvent.doubleClick(screen.getByRole("button"));
    await wait(400);
    expect(said()).toBe("held known");
    await wait(100);
    expect(said()).toBe("shown known");
  });
});
