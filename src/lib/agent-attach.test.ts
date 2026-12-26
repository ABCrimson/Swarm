// attachSessions and readSessionList: how often the server's session list is
// read, and what each answer does. What the reads of `#lib/whole-request` bring is
// tested where it matters, beside the Allow button
// (#components/ai/AgentChat.attach.test.tsx).

import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachSessions, readSessionList } from "#lib/agent-attach";
import type { AgentSessionList } from "#lib/agent-events";
import { listAgentSessions } from "#lib/tauri";
import { useAgentSessionStore } from "#store/agent-sessions";

vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  listAgentSessions: vi.fn(),
}));

const LIST: AgentSessionList = {
  asOfSeq: 7,
  turns: { limit: 3, running: 0, queued: 0 },
  sessions: [],
};
const listed = () => useAgentSessionStore.getState().listed;

/** Presses the button of the toast as it is now, and gives the click it got. */
function pressAction(): Event {
  const { action } = vi.mocked(toast.error).mock.lastCall?.[1] ?? {};
  const event = new MouseEvent("click", { cancelable: true });
  (action as unknown as { readonly onClick: (event: Event) => void }).onClick(event);
  return event;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(listAgentSessions).mockReset();
  useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
});

afterEach(() => vi.useRealTimers());

describe("readSessionList", () => {
  it("shares one read between calls that overlap, and reads anew after it", async () => {
    vi.mocked(listAgentSessions).mockResolvedValue(LIST);
    await expect(Promise.all([readSessionList(), readSessionList()])).resolves.toEqual([
      true,
      true,
    ]);
    expect(listAgentSessions).toHaveBeenCalledTimes(1);
    expect(listed()).toBe(true);
    await readSessionList();
    expect(listAgentSessions).toHaveBeenCalledTimes(2);
  });

  it("leaves everything as it is when the server does not know the command, and says so", async () => {
    vi.mocked(listAgentSessions).mockResolvedValue(null);
    await expect(readSessionList()).resolves.toBe(false);
    expect(listed()).toBe(false);
  });
});

describe("attachSessions", () => {
  it("tries again after a failure, and stops at the first answer", async () => {
    vi.mocked(listAgentSessions).mockRejectedValueOnce(new Error("busy")).mockResolvedValue(LIST);
    const done = attachSessions(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(249);
    expect(listAgentSessions).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(listAgentSessions).toHaveBeenCalledTimes(2);
    expect(listed()).toBe(true);
  });

  it("gives up after five more tries and says so, until its Retry has read the list", async () => {
    vi.mocked(listAgentSessions).mockRejectedValue(new Error("busy"));
    const done = attachSessions(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(7749);
    expect(toast.error).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
    expect(listAgentSessions).toHaveBeenCalledTimes(6);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Running Agents Could Not Be Read", {
      id: "agent-list-unread",
      description: "An Agent May Be Waiting For An Answer That Is Not Shown Here.",
      duration: Number.POSITIVE_INFINITY,
      action: { label: "Retry", onClick: expect.any(Function) },
    });
    expect(toast.dismiss).not.toHaveBeenCalled();

    vi.mocked(listAgentSessions).mockResolvedValue(LIST);
    const event = pressAction();
    // Sonner takes the toast down unless the press is prevented; here the read does that.
    expect(event.defaultPrevented).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(listed()).toBe(true);
    expect(toast.dismiss).toHaveBeenCalledWith("agent-list-unread");
  });

  it("keeps the toast up, saying it is trying, while a Retry fails, and starts no second round", async () => {
    vi.mocked(listAgentSessions).mockRejectedValue(new Error("busy"));
    void attachSessions(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(7750);
    pressAction();
    expect(toast.error).toHaveBeenLastCalledWith(
      "Running Agents Could Not Be Read",
      expect.objectContaining({
        id: "agent-list-unread",
        action: { label: "Retrying…", onClick: expect.any(Function) },
      }),
    );
    expect(pressAction().defaultPrevented).toBe(true);
    await vi.advanceTimersByTimeAsync(7750);
    expect(listAgentSessions).toHaveBeenCalledTimes(12);
    expect(toast.dismiss).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenLastCalledWith(
      "Running Agents Could Not Be Read",
      expect.objectContaining({ action: { label: "Retry", onClick: expect.any(Function) } }),
    );
  });

  it("stops when the page goes away while it waits", async () => {
    vi.mocked(listAgentSessions).mockRejectedValue(new Error("busy"));
    const stop = new AbortController();
    const done = attachSessions(stop.signal);
    await vi.advanceTimersByTimeAsync(100);
    stop.abort();
    await done;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listAgentSessions).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });
});
