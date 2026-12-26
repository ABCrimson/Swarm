import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useShownToEnd } from "#hooks/useShownToEnd";
import {
  installIntersectionObserver,
  observations,
  setIntersecting,
} from "#test/intersection-observer";

interface Props {
  readonly revision?: number;
  readonly whole?: boolean;
  readonly dwell?: number;
}

function Well({ revision = 1, whole = true, dwell = 500 }: Props): React.ReactElement {
  const well = useRef<HTMLDivElement>(null);
  const { shown, known, atEnd, end, showMore } = useShownToEnd(well, { revision, whole, dwell });
  return (
    <div ref={well} data-testid="well">
      <output>{`${shown ? "shown" : "held"} ${known ? "known" : "unknown"}`}</output>
      <i>{atEnd ? "at the end" : "before the end"}</i>
      <button type="button" onClick={showMore}>
        More
      </button>
      <div ref={end}>
        <span data-testid="left" />
        <span data-testid="right" />
      </div>
    </div>
  );
}

const said = () => screen.getByRole("status").textContent;
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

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
    expect(observations()).toEqual([]);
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

  it("says that the end is on screen before the dwell is over", async () => {
    const { rerender } = render(<Well />);
    await wait(0);
    expect(screen.getByText("before the end")).toBeVisible();
    act(() => setIntersecting(true));
    expect(said()).toBe("held known");
    expect(screen.getByText("at the end")).toBeVisible();
    act(() => setIntersecting(false, screen.getByTestId("left")));
    expect(screen.getByText("before the end")).toBeVisible();
    act(() => setIntersecting(true));
    rerender(<Well revision={2} />);
    expect(screen.getByText("before the end")).toBeVisible();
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
    const { rerender } = render(<Well whole={false} dwell={0} />);
    await wait(5000);
    expect(said()).toBe("held known");
    rerender(<Well dwell={0} />);
    await wait(0);
    expect(said()).toBe("shown known");
    rerender(<Well whole={false} dwell={0} />);
    expect(said()).toBe("shown known");
  });

  it("never shows anything without an IntersectionObserver", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    render(<Well />);
    await wait(5000);
    expect(said()).toBe("held known");
  });

  it("scrolls on by one well less two lines and starts the dwell again", async () => {
    installIntersectionObserver({ intersecting: true });
    render(<Well />);
    const well = screen.getByTestId("well");
    vi.spyOn(well, "clientHeight", "get").mockReturnValue(226);
    await wait(400);
    fireEvent.click(screen.getByRole("button"));
    expect(well.scrollTop).toBe(184);
    await wait(400);
    expect(said()).toBe("held known");
    await wait(100);
    expect(said()).toBe("shown known");
  });

  it("scrolls on in a well of less than two lines, too", () => {
    render(<Well />);
    const well = screen.getByTestId("well");
    vi.spyOn(well, "clientHeight", "get").mockReturnValue(30);
    fireEvent.click(screen.getByRole("button"));
    expect(well.scrollTop).toBe(1);
  });
});
