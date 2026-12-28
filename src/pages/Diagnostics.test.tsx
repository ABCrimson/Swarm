import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Diagnostics } from "#pages/Diagnostics";
import { useSystemStore } from "#store/system";

/** `true` makes the active transport report no capabilities (the `build:web` page). */
const web = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  hasCapability: () => !web.on,
}));

const saveToFile = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<string | null>>());
vi.mock(import("#lib/export"), async (importOriginal) => ({
  ...(await importOriginal()),
  saveToFile,
}));

class MockResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

beforeEach(() => {
  web.on = false;
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  saveToFile.mockReset().mockResolvedValue(null);
  useSystemStore.setState(useSystemStore.getInitialState(), true);
});

const exportButton = () => screen.getByRole("button", { name: "Export Metrics" });

describe("Diagnostics", () => {
  it("says beside its title which moment is read", () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 26, 14, 2, 0) });
    render(<Diagnostics />);
    expect(screen.getByText("Now")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    fireEvent.change(screen.getByRole("slider", { name: "Moment" }), { target: { value: "18" } });
    expect(screen.getByText("14:02:02")).toBeInTheDocument();
    expect(screen.queryByText("Now")).toBeNull();
    vi.useRealTimers();
  });

  it("exports what the whole session kept as CSV, and says so", async () => {
    const user = userEvent.setup();
    render(<Diagnostics />);
    // An action of a head has a ground at rest; bare words end a line that repeats.
    expect(exportButton()).toHaveAttribute("data-variant", "secondary");
    expect(exportButton()).not.toHaveAttribute("aria-describedby");
    expect(exportButton()).toHaveAttribute(
      "title",
      "Every Sample Since The App Started, At Most 30 Minutes",
    );
    await user.click(exportButton());
    expect(saveToFile).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^time,cpu,memory,workerCount/),
      "swarm-metrics.csv",
      "CSV",
      "csv",
    );
  });

  // A path from the save dialog is filesystem-controlled, and an error has whatever the system said.
  it("shows the path and the error of an export escaped", async () => {
    const user = userEvent.setup();
    const rlo = String.fromCodePoint(0x202e);
    saveToFile.mockResolvedValueOnce(`C:\\new\\c${rlo}vsc.csv`);
    render(<Diagnostics />);
    await user.click(exportButton());
    expect(toast.success).toHaveBeenCalledWith(
      String.raw`Metrics Exported To C:\new\c<U+202E>vsc.csv`,
    );
    saveToFile.mockRejectedValueOnce(new Error(`disk${rlo} full`));
    await user.click(exportButton());
    expect(toast.error).toHaveBeenCalledWith(String.raw`Metrics Export Failed: disk\u202E full`);
  });

  it("cannot export where no file can be saved, and says why", async () => {
    web.on = true;
    const user = userEvent.setup();
    render(<Diagnostics />);
    expect(exportButton()).toBeDisabled();
    expect(exportButton()).toHaveAccessibleDescription("Available In The Desktop App Only");
    await user.click(exportButton());
    expect(saveToFile).not.toHaveBeenCalled();
  });
});
