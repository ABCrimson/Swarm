import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetParticlesUnavailableWarning,
  warnParticlesUnavailable,
} from "#lib/particles-diagnostics";
import { useLogStore } from "#store/logs";

/** Messages the diagnostics wrote to the log store. */
function particleLogs(): string[] {
  return useLogStore
    .getState()
    .entries.filter((entry) => entry.source === "particles")
    .map((entry) => entry.message);
}

describe("warnParticlesUnavailable", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetParticlesUnavailableWarning();
    useLogStore.getState().clear();
  });

  it("writes a warn entry to the log store and briefly toasts a failure the user can notice", () => {
    warnParticlesUnavailable("No Compatible GPU Adapter Found");

    const [entry] = useLogStore.getState().entries;
    expect(entry).toMatchObject({
      level: "warn",
      source: "particles",
      message: "Particle Background Unavailable: No Compatible GPU Adapter Found",
    });
    expect(toast).toHaveBeenCalledExactlyOnceWith("Particle Background Off", {
      description: "No Compatible GPU Adapter Found",
      duration: 3000,
    });
  });

  it("only logs a WebView that does not expose WebGPU at all", () => {
    warnParticlesUnavailable("WebGPU Is Not Exposed By This WebView");

    expect(particleLogs()).toStrictEqual([
      "Particle Background Unavailable: WebGPU Is Not Exposed By This WebView",
    ]);
    expect(toast).not.toHaveBeenCalled();
  });

  it("reports one reason once, however often it recurs", () => {
    warnParticlesUnavailable("No Compatible GPU Adapter Found");
    warnParticlesUnavailable("No Compatible GPU Adapter Found");

    expect(particleLogs()).toHaveLength(1);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("reports a different reason, and again after a reset", () => {
    warnParticlesUnavailable("WebGPU Is Not Exposed By This WebView");
    warnParticlesUnavailable("No Compatible GPU Adapter Found");
    expect(toast).toHaveBeenCalledTimes(1);

    resetParticlesUnavailableWarning();
    warnParticlesUnavailable("No Compatible GPU Adapter Found");
    expect(toast).toHaveBeenCalledTimes(2);
    expect(particleLogs()).toHaveLength(3);
  });
});
