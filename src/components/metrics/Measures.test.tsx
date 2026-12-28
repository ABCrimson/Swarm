import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { getDefaultStore } from "jotai";
import { Activity } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Measures } from "#components/metrics/Measures";
import { alertThresholdsAtom, DEFAULT_THRESHOLDS } from "#lib/alerts";
import { hasCapability } from "#lib/tauri";
import { useAiStore } from "#store/ai";
import { useSystemStore } from "#store/system";

vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  hasCapability: vi.fn(),
}));

const fresh = useSystemStore.getInitialState();
const line = (name: string) => within(screen.getByRole("listitem", { name }));
/** One second in which the machine says `cpuPercent`. */
const second = (cpuPercent: number, memoryTotalMb = 16_000) =>
  act(() => {
    vi.advanceTimersByTime(1000 - (Date.now() % 1000) - 1);
    useSystemStore
      .getState()
      .recordSample(
        { cpuPercent, memoryMb: 8192, memoryTotalMb, workerCount: 2, tokensPerSec: 0 },
        Date.now(),
      );
    vi.advanceTimersByTime(1);
  });

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 11, 26, 14, 2, 0) });
  vi.mocked(hasCapability).mockReturnValue(true);
  useSystemStore.setState(fresh, true);
  useAiStore.setState(useAiStore.getInitialState(), true);
  getDefaultStore().set(alertThresholdsAtom, DEFAULT_THRESHOLDS);
});
afterEach(() => vi.useRealTimers());

describe("Measures", () => {
  it("says that nothing was measured yet, and shows no nought", () => {
    render(<Measures />);
    expect(line("CPU").getByText("Not Measured Yet")).toBeInTheDocument();
    expect(line("CPU").queryByText(/^0/)).toBeNull();
    expect(line("Memory").getByText("Not Measured Yet")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/^Not Measured Yet$/);
    const moment = screen.getByRole("slider", { name: "Moment" });
    expect(moment).toBeDisabled();
    expect(moment).toHaveAttribute("aria-valuetext", "Not Measured Yet");
    // It begins no further on than the traces end, where it would widen the page.
    expect(moment.style.getPropertyValue("--moment-from")).toBe("1");
  });

  it("does not call a machine well that it has not heard from", () => {
    render(<Measures />);
    second(10);
    act(() => vi.advanceTimersByTime(8000));
    expect(screen.getByRole("status")).toHaveTextContent(/^No News For 8 s$/);
  });

  it("gives no share of a memory whose size is not known", () => {
    render(<Measures />);
    second(10, 0);
    expect(line("Memory").getByText("8.0 GB")).toBeInTheDocument();
    expect(line("Memory").queryByText(/^Of /)).toBeNull();
    expect(line("Memory").queryByText(/High|Critical/)).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(
      "CPU Is Not Over Its Limit, Memory's Share Is Not Known",
    );
  });

  it("says a value over its limit with a word, and first of all", () => {
    render(<Measures />);
    second(10);
    expect(screen.getByRole("status")).toHaveTextContent("Nothing Over Its Limit");
    second(DEFAULT_THRESHOLDS.cpuCritical);
    expect(line("CPU").getByText("Critical")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("CPU Is Critical");
  });

  it("reads one moment across every line, holds still for it, and comes back to now", () => {
    render(<Measures />);
    for (const cpu of [10, 20, 30]) second(cpu);
    expect(line("CPU").getByText("30.0%")).toBeInTheDocument();
    const moment = screen.getByRole("slider", { name: "Moment" });
    expect(moment).toHaveAttribute("aria-valuetext", "Now");
    // Three samples are three steps: none leads to a second before the first.
    expect(moment).toHaveAttribute("min", "17");
    fireEvent.change(moment, { target: { value: "17" } });
    expect(line("CPU").getByText("10.0%")).toBeInTheDocument();
    expect(moment).toHaveAttribute("aria-valuetext", expect.stringMatching(/^14:02:01, 2 s Ago$/));
    second(90);
    expect(line("CPU").getByText("10.0%")).toBeInTheDocument();
    fireEvent.change(moment, { target: { value: "19" } });
    expect(line("CPU").getByText("90.0%")).toBeInTheDocument();
  });

  it("lets a moment go with Escape, and with a pointer that leaves", () => {
    render(<Measures />);
    for (const cpu of [10, 20, 30]) second(cpu);
    const moment = screen.getByRole("slider", { name: "Moment" });
    vi.spyOn(moment, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 216, 100));
    // The box reaches half a thumb over the first and the last of the three samples.
    fireEvent.pointerMove(moment, { clientX: 108, pointerType: "mouse" });
    expect(line("CPU").getByText("20.0%")).toBeInTheDocument();
    fireEvent.pointerLeave(moment, { pointerType: "mouse" });
    expect(line("CPU").getByText("30.0%")).toBeInTheDocument();

    fireEvent.pointerMove(moment, { clientX: 108, pointerType: "mouse" });
    fireEvent.click(moment);
    fireEvent.pointerLeave(moment, { pointerType: "mouse" });
    expect(line("CPU").getByText("20.0%")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Now: Nothing Over Its Limit");
    fireEvent.keyDown(moment, { key: "Escape" });
    expect(line("CPU").getByText("30.0%")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/^Nothing Over Its Limit$/);
  });

  it("shows the machine at once where it was heard already, and takes no sample while hidden", () => {
    const page = (mode: "visible" | "hidden") => (
      <Activity mode={mode}>
        <Measures />
      </Activity>
    );
    useSystemStore
      .getState()
      .recordSample(
        { cpuPercent: 40, memoryMb: 1, memoryTotalMb: 2, workerCount: 0, tokensPerSec: 0 },
        Date.now(),
      );
    const { rerender } = render(page("visible"));
    expect(line("CPU").getByText("40.0%")).toBeInTheDocument();
    rerender(page("hidden"));
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(60_000);
    rerender(page("visible"));
    act(() => vi.advanceTimersByTime(0));
    expect(screen.getByRole("status")).toHaveTextContent("No News For 60 s");
  });

  it("names the models while there are two, and the requests that wait by what they are worth", () => {
    render(<Measures />);
    const spent = (model: string, inputTokens: number) => ({
      model,
      inputTokens,
      outputTokens: 0,
      provider: "anthropic" as const,
      costUsd: 0,
      timestamp: Date.now(),
    });
    useAiStore.setState(({ cumulativeUsage }) => ({
      cumulativeUsage: { ...cumulativeUsage, history: [spent("claude-sonnet-5-6", 400)] },
      queue: ["normal", "critical", "critical"].map((priority) => ({
        id: crypto.randomUUID(),
        priority: priority as "normal" | "critical",
        workerId: "w",
        messages: [],
        status: "pending" as const,
      })),
    }));
    second(10);
    expect(line("Tokens A Second").getByText("40")).toBeInTheDocument();
    expect(line("Tokens A Second").queryByText(/Sonnet/)).toBeNull();
    expect(line("Waiting Requests").getByText("2 Critical, 1 Normal")).toBeInTheDocument();
    useAiStore.setState(({ cumulativeUsage }) => ({
      cumulativeUsage: {
        ...cumulativeUsage,
        history: [...cumulativeUsage.history, spent("claude-haiku-5-5", 120)],
      },
    }));
    second(10);
    expect(line("Tokens A Second").getByText("Sonnet 40, Haiku 12")).toBeInTheDocument();
  });

  it("speaks of the built-in chat only where there is one, and says what it leaves out", () => {
    const { unmount } = render(<Measures />);
    expect(
      screen.getByText("Threads Of Claude Code And Codex Are Not Counted Here"),
    ).toBeInTheDocument();
    unmount();
    vi.mocked(hasCapability).mockReturnValue(false);
    render(<Measures />);
    expect(screen.queryByRole("listitem", { name: "Tokens A Second" })).toBeNull();
  });
});
