import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Spine } from "#components/spine/Spine";
import { DAY_MS } from "#lib/recorder/clock";
import { marksOf } from "#lib/thread/spine";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { turnsOf } from "#lib/thread/turns";
import { THREADS, threadRecording } from "#test/threads-fixture";

const { id } = THREADS.harmonics;
const turns = turnsOf(threadRecording(), id, null);
const marks = marksOf(turns);
const thread: ThreadRow = {
  id,
  title: "Harmonics",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "idle", since: 0 },
  unheard: false,
  family: "idle",
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: null,
  inHome: false,
  branch: null,
  baseCommit: null,
  provider: "claude_code",
  model: null,
  tier: null,
  open: true,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
};

const onSelect = vi.fn();
const onWhy = vi.fn();
const onLeave = vi.fn();

/** Without a layout every row is out of sight, so this suite is about order, keys and words. */
function Tile({
  of = turns,
  selected = null,
  killed = false,
}: {
  of?: typeof turns;
  selected?: number | null;
  killed?: boolean;
}) {
  const tileRef = useRef<HTMLElement>(null);
  return (
    <main ref={tileRef} className="tile">
      <div role="log">
        {of.map(({ id: turn }) => (
          <div key={turn} className="turn" data-turn={turn} />
        ))}
      </div>
      <Spine
        {...{ thread, selected, tileRef, onSelect, onWhy, onLeave }}
        turns={of}
        root={null}
        overOf={() => ({ killed, foreign: false, ended: killed, away: false })}
      />
    </main>
  );
}
/** Without a layout the tile has no height, and no list fits in it. */
const tall = () =>
  vi
    .spyOn(screen.getByRole("main"), "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 900, 900));
const slider = () => screen.getByRole("slider", { name: "What Was Recorded" });
const seqAt = (index: number) => marks.at(index)?.seq;

beforeEach(() => {
  onSelect.mockReset();
  onWhy.mockReset();
  onLeave.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Spine", () => {
  it("is one stop with as many places as marks, and begins at the newest", () => {
    render(<Tile />);
    expect(slider()).toHaveAttribute("aria-valuemin", "1");
    expect(slider()).toHaveAttribute("aria-valuemax", `${marks.length}`);
    expect(slider()).toHaveAttribute("aria-valuenow", `${marks.length}`);
    expect(screen.getAllByRole("slider")).toHaveLength(1);
  });

  it("draws nothing for a thread that was only started", () => {
    render(<Tile of={[]} />);
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("says when, who, what and how long", async () => {
    const user = userEvent.setup();
    render(<Tile />);
    await user.tab();
    const ran = marks.findIndex(({ end, at }) => end !== null && end - at >= 1000);
    if (ran < 0) throw new Error("Nothing in the fixture took a second");
    await user.keyboard("{Home}");
    for (let i = 0; i < ran; i++) await user.keyboard("{ArrowDown}");
    expect(slider()).toHaveAttribute("aria-valuenow", `${ran + 1}`);
    expect(slider().getAttribute("aria-valuetext")).toMatch(
      /^\d\d:\d\d:\d\d, Claude Code, \S.*, \d+ (s|min).*$/,
    );
  });

  it("says the day of an event that is not of the newest one's", () => {
    const [first] = turns;
    if (first?.prompt?.seq == null) throw new Error("No message");
    const at = first.turn.start - 2 * DAY_MS;
    const older = { ...first, prompt: { ...first.prompt, at } };
    render(<Tile of={[older, ...turns.slice(1)]} selected={first.prompt.seq} />);
    expect(slider().getAttribute("aria-valuetext")).toMatch(/^\S+ \d+, \d\d:\d\d:\d\d, \S/);
  });

  it("goes along with the arrows, by ten with the page keys, and stops at both ends", async () => {
    const user = userEvent.setup();
    render(<Tile />);
    await user.tab();
    const now = () => Number(slider().getAttribute("aria-valuenow"));
    await user.keyboard("{ArrowDown}");
    expect(now()).toBe(marks.length);
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(now()).toBe(marks.length - 2);
    await user.keyboard("{Home}");
    expect(now()).toBe(1);
    await user.keyboard("{ArrowUp}");
    expect(now()).toBe(1);
    await user.keyboard("{PageDown}");
    expect(now()).toBe(Math.min(marks.length, 11));
    await user.keyboard("{End}");
    expect(now()).toBe(marks.length);
  });

  it("selects with Enter and with Space, asks why with W, and leaves with Escape", async () => {
    const user = userEvent.setup();
    render(<Tile />);
    await user.tab();
    await user.keyboard("{Home}{Enter}");
    expect(onSelect).toHaveBeenLastCalledWith(seqAt(0));
    await user.keyboard("{ArrowDown} ");
    expect(onSelect).toHaveBeenLastCalledWith(seqAt(1));
    await user.keyboard("w");
    expect(onWhy).toHaveBeenLastCalledWith(seqAt(1));
    await user.keyboard("{Escape}");
    expect(onLeave).toHaveBeenCalledOnce();
  });

  it("takes no letter with a modifier, which is somebody else's", () => {
    render(<Tile />);
    act(() => slider().focus());
    expect(fireEvent.keyDown(slider(), { key: "w", ctrlKey: true })).toBe(true);
    expect(onWhy).not.toHaveBeenCalled();
  });

  it("goes on from what is selected", async () => {
    const user = userEvent.setup();
    render(<Tile selected={seqAt(2) ?? null} />);
    expect(slider()).toHaveAttribute("aria-valuenow", "3");
    await user.tab();
    await user.keyboard("{ArrowUp}");
    expect(slider()).toHaveAttribute("aria-valuenow", "2");
  });

  it("opens nothing under a pointer that rests while the page changes", () => {
    render(<Tile />);
    tall();
    fireEvent.pointerMove(slider(), { clientX: 10, clientY: 40 });
    fireEvent.pointerMove(slider(), { clientX: 10, clientY: 40 });
    expect(document.querySelector(".loupe")).toBeNull();
    fireEvent.pointerMove(slider(), { clientX: 10, clientY: 42 });
    expect(document.querySelector(".loupe")).not.toBeNull();
    fireEvent.pointerLeave(slider());
    expect(document.querySelector(".loupe")).toBeNull();
  });

  it("shows no words for a tap, and shows them for a finger that stays", () => {
    vi.useFakeTimers();
    render(<Tile />);
    tall();
    const finger = { pointerType: "touch", pointerId: 1, isPrimary: true, button: 0, clientY: 40 };
    fireEvent.pointerDown(slider(), finger);
    expect(document.querySelector(".loupe")).toBeNull();
    fireEvent.pointerUp(slider(), finger);
    expect(onSelect).toHaveBeenCalledOnce();
    fireEvent.pointerDown(slider(), finger);
    act(() => vi.advanceTimersByTime(250));
    expect(document.querySelector(".loupe")).not.toBeNull();
  });

  it("scrolls the thread as a thumb would when it is pulled, and selects nothing", () => {
    render(<Tile />);
    const log = screen.getByRole("log");
    Object.defineProperties(log, {
      scrollHeight: { value: 10_000 },
      clientHeight: { value: 500 },
    });
    log.scrollTop = -4000;
    const mouse = { pointerType: "mouse", pointerId: 1, isPrimary: true, button: 0 };
    fireEvent.pointerDown(slider(), { ...mouse, clientY: 100 });
    fireEvent.pointerMove(slider(), { ...mouse, clientY: 90 });
    expect(log.scrollTop).toBe(-4200);
    fireEvent.pointerMove(slider(), { ...mouse, clientY: 150 });
    expect(log.scrollTop).toBe(-3000);
    fireEvent.pointerUp(slider(), mouse);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("pulls from where the thread stands by now, also when an answer came under the hand", () => {
    render(<Tile />);
    const log = screen.getByRole("log");
    const size = { scrollHeight: 10_000, clientHeight: 500 };
    Object.defineProperties(log, {
      scrollHeight: { get: () => size.scrollHeight },
      clientHeight: { get: () => size.clientHeight },
    });
    log.scrollTop = -4000;
    const mouse = { pointerType: "mouse", pointerId: 1, isPrimary: true, button: 0 };
    fireEvent.pointerDown(slider(), { ...mouse, clientY: 100 });
    fireEvent.pointerMove(slider(), { ...mouse, clientY: 90 });
    // The browser holds the words where they are while 1,000 px grow under them.
    size.scrollHeight += 1000;
    log.scrollTop -= 1000;
    fireEvent.pointerMove(slider(), { ...mouse, clientY: 89 });
    expect(log.scrollTop).toBe(-5222);
  });

  // Chromium rounds what is written to `scrollTop`, and WebKit cuts it off.
  it.each([
    ["rounds", Math.round],
    ["cuts off", Math.trunc],
  ])(
    "goes with a slow hand in a short thread where the browser %s a part of a pixel",
    (_, whole) => {
      render(<Tile />);
      const log = screen.getByRole("log");
      const ratio = 1.4;
      let top = 0;
      Object.defineProperties(log, {
        scrollHeight: { value: 1400 },
        clientHeight: { value: 1000 },
        scrollTop: {
          get: () => top,
          set: (to: number) => {
            top = Math.max(-400, Math.min(0, whole(to)));
          },
        },
      });
      const finger = { pointerType: "touch", pointerId: 1, isPrimary: true, button: 0 };
      const to = (clientY: number) => fireEvent.pointerMove(slider(), { ...finger, clientY });
      for (const moves of [40, 80, 120]) {
        top = -100;
        fireEvent.pointerDown(slider(), { ...finger, clientY: 500 });
        for (let i = 1; i <= moves; i += 1) to(500 - (40 * i) / moves);
        expect(Math.abs(top + 100 + 40 * ratio)).toBeLessThanOrEqual(1);
        for (let i = moves; i >= 0; i -= 1) to(500 - (40 * i) / moves);
        expect(Math.abs(top + 100)).toBeLessThanOrEqual(1);
        fireEvent.pointerUp(slider(), finger);
      }
    },
  );

  it("takes a press for a pull from 4 px on", () => {
    render(<Tile />);
    const log = screen.getByRole("log");
    Object.defineProperties(log, { scrollHeight: { value: 1000 }, clientHeight: { value: 500 } });
    log.scrollTop = -300;
    const mouse = { pointerType: "mouse", pointerId: 1, isPrimary: true, button: 0 };
    fireEvent.pointerDown(slider(), { ...mouse, clientY: 100 });
    fireEvent.pointerMove(slider(), { ...mouse, clientY: 97 });
    expect(log.scrollTop).toBe(-300);
    fireEvent.pointerUp(slider(), { ...mouse, clientY: 97 });
    expect(onSelect).toHaveBeenCalledOnce();
    fireEvent.pointerDown(slider(), { ...mouse, clientY: 100 });
    fireEvent.pointerMove(slider(), { ...mouse, clientY: 96 });
    expect(log.scrollTop).toBe(-308);
    fireEvent.pointerUp(slider(), { ...mouse, clientY: 96 });
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it("says nothing to a finger that pulls for long, or that has gone", () => {
    vi.useFakeTimers();
    render(<Tile />);
    tall();
    const finger = { pointerType: "touch", pointerId: 1, isPrimary: true, button: 0 };
    fireEvent.pointerDown(slider(), { ...finger, clientY: 100 });
    fireEvent.pointerMove(slider(), { ...finger, clientY: 80 });
    act(() => vi.advanceTimersByTime(300));
    expect(document.querySelector(".loupe")).toBeNull();
    fireEvent.pointerUp(slider(), { ...finger, clientY: 80 });
    fireEvent.pointerDown(slider(), { ...finger, clientY: 100 });
    fireEvent.pointerUp(slider(), { ...finger, clientY: 100 });
    act(() => vi.advanceTimersByTime(300));
    expect(document.querySelector(".loupe")).toBeNull();
  });

  it("selects what a finger tapped, and not what a key has shown before", () => {
    render(<Tile />);
    tall();
    const finger = { pointerType: "touch", pointerId: 1, isPrimary: true, button: 0, clientY: 890 };
    fireEvent.pointerDown(slider(), finger);
    fireEvent.pointerUp(slider(), finger);
    const tapped = onSelect.mock.lastCall;
    act(() => slider().focus());
    fireEvent.keyDown(slider(), { key: "Home" });
    fireEvent.pointerDown(slider(), finger);
    fireEvent.pointerUp(slider(), finger);
    expect(tapped).not.toEqual([seqAt(0)]);
    expect(onSelect).toHaveBeenLastCalledWith(...(tapped ?? []));
  });

  it("lets go of the thread when the system takes the finger, and selects nothing", () => {
    render(<Tile />);
    const log = screen.getByRole("log");
    Object.defineProperties(log, {
      scrollHeight: { value: 10_000 },
      clientHeight: { value: 500 },
    });
    for (const end of ["pointerCancel", "lostPointerCapture"] as const) {
      log.scrollTop = -4000;
      const finger = { pointerType: "touch", pointerId: 1, isPrimary: true, button: 0 };
      fireEvent.pointerDown(slider(), { ...finger, clientY: 100 });
      fireEvent[end](slider(), finger);
      fireEvent.pointerMove(slider(), { ...finger, clientY: 150 });
      expect(log.scrollTop).toBe(-4000);
    }
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shows the selected event with the first key after a press, and goes to an end at once", async () => {
    const user = userEvent.setup();
    render(<Tile selected={seqAt(4) ?? null} />);
    tall();
    act(() => slider().focus());
    const mouse = { pointerType: "mouse", pointerId: 1, isPrimary: true, button: 0, clientY: 40 };
    fireEvent.pointerDown(slider(), mouse);
    expect(document.querySelector(".loupe")).not.toBeNull();
    fireEvent.pointerUp(slider(), mouse);
    expect(document.querySelector(".loupe")).toBeNull();
    expect(slider()).toHaveAttribute("aria-valuenow", "5");
    await user.keyboard("{ArrowUp}");
    expect(slider()).toHaveAttribute("aria-valuenow", "5");
    expect(document.querySelector(".loupe")).not.toBeNull();
    await user.keyboard("{ArrowUp}");
    expect(slider()).toHaveAttribute("aria-valuenow", "4");
    fireEvent.pointerDown(slider(), mouse);
    fireEvent.pointerUp(slider(), mouse);
    await user.keyboard("{Home}");
    expect(slider()).toHaveAttribute("aria-valuenow", "1");
  });

  it("leaves a press of another button, and a second finger, to nobody", () => {
    render(<Tile />);
    const log = screen.getByRole("log");
    const one = { pointerType: "touch", pointerId: 1, isPrimary: true, button: 0, clientY: 40 };
    fireEvent.pointerDown(slider(), { ...one, button: 2 });
    fireEvent.pointerUp(slider(), { ...one, button: 2 });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.pointerDown(slider(), one);
    const other = { ...one, pointerId: 2, isPrimary: false };
    fireEvent.pointerDown(slider(), other);
    fireEvent.pointerMove(slider(), { ...other, clientY: 400 });
    fireEvent.pointerUp(slider(), other);
    expect(log.scrollTop).toBe(0);
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.pointerUp(slider(), one);
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it("gives the wheel to the transcript, but not the zoom of the page", () => {
    render(<Tile />);
    const log = screen.getByRole("log");
    fireEvent.wheel(slider(), { deltaY: -120 });
    expect(log.scrollTop).toBe(-120);
    fireEvent.wheel(slider(), { deltaY: -120, ctrlKey: true });
    expect(log.scrollTop).toBe(-120);
  });

  it("acts once for a key that is held, and forgets what is meant with the focus", async () => {
    render(<Tile />);
    tall();
    act(() => slider().focus());
    for (const key of ["Enter", "w"]) {
      fireEvent.keyDown(slider(), { key });
      expect(fireEvent.keyDown(slider(), { key, repeat: true })).toBe(false);
    }
    expect(onSelect).toHaveBeenCalledOnce();
    expect(onWhy).toHaveBeenCalledOnce();
    fireEvent.keyDown(slider(), { key: "Home" });
    expect(document.querySelector(".loupe")).not.toBeNull();
    act(() => slider().blur());
    expect(document.querySelector(".loupe")).toBeNull();
    expect(slider()).toHaveAttribute("aria-valuenow", `${marks.length}`);
  });

  it("says nobody's name with a message, and an end as its row tells it", () => {
    const own = turns[0]?.prompt?.seq ?? null;
    const { rerender } = render(<Tile selected={own} />);
    expect(slider().getAttribute("aria-valuetext")).not.toContain("Claude Code");
    const { id: loader } = THREADS.loader;
    const cut = turnsOf(threadRecording(), loader, null);
    const end = cut.at(-1)?.turn.endSeq ?? null;
    rerender(<Tile of={cut} selected={end} />);
    expect(slider().getAttribute("aria-valuetext")).toMatch(/The Agent's Process Ended/);
    rerender(<Tile of={cut} selected={end} killed />);
    expect(slider().getAttribute("aria-valuetext")).toMatch(/Stopped At/);
  });
});
