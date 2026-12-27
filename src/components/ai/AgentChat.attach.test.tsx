// The safety property of a chat whose question came from the server's session
// list: Allow never stands beside a request that is not all there. A listed
// question can lack its seq, a part of its input or a file change's patch; the
// chat reads each from the event log, and until every part is on screen, and
// has been for the arming delay, Allow is off and says why. Deny is live
// throughout. A chat whose session has ended stays, and sends nothing. The reads
// and the store are real; only the backend is a stand-in.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentChat } from "#components/ai/AgentChat";
import type {
  AgentPermissionRequestPayload,
  AgentSessionList,
  OpenPermission,
} from "#lib/agent-events";
import { agentPermissionRespond, agentSendTurn, invoke, listAgentSessions } from "#lib/tauri";
import { useAgentSessionStore } from "#store/agent-sessions";
import { installIntersectionObserver } from "#test/intersection-observer";
import { isLive } from "#test/is-live";

vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  invoke: vi.fn(),
  listAgentSessions: vi.fn(),
  agentPermissionRespond: vi.fn(),
  agentSendTurn: vi.fn(),
}));

const W = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";
const SEQ = 5040;

const question = (over: Partial<OpenPermission> = {}): OpenPermission => ({
  requestId: "r1",
  seq: SEQ,
  turnId: "t1",
  tool: "Bash",
  input: { command: "make all" },
  inputTruncated: false,
  askedAtMs: 1000,
  ...over,
});

const list = (...openPermissions: OpenPermission[]): AgentSessionList => ({
  asOfSeq: 6000,
  turns: { limit: 3, running: 1, queued: 0 },
  sessions: [
    {
      workerId: W,
      provider: "codex",
      sessionKey: "thread",
      model: "gpt",
      cwd: "/repo",
      capabilities: {
        partialDeltas: true,
        resume: true,
        nativeCost: false,
        permissionModes: [],
        cancelGranularity: "graceful",
        interruptMidturn: false,
        worktreeAware: true,
        interactivePermissions: true,
      },
      trustTier: "standard",
      startedAtMs: 1,
      turn: { turnId: "t1", startedAtMs: 2, cancelling: false },
      openPermissions,
    },
  ],
});

/** The request's own event, as `events_since` returns it. */
const requestEvent = (input: unknown, over: Partial<AgentPermissionRequestPayload> = {}) => ({
  seq: SEQ,
  ts: 1000,
  type: "agent_permission_request",
  payload: { workerId: W, turnId: "t1", requestId: "r1", tool: "Bash", input, ...over },
});

/** The file change's own call, with `input` as the log holds it. */
const callEvent = (seq: number, workerId: string, input: unknown) => ({
  seq,
  ts: 900,
  type: "agent_tool_call" as const,
  payload: { workerId, turnId: "t1", toolUseId: "patch-1", name: "fileChange", input },
});
const patchEvent = (seq: number, workerId: string, path: string) =>
  callEvent(seq, workerId, { changes: [{ path, kind: "update" }] });

/** The result of the file change of `path`. */
const backEvent = (seq: number, workerId: string, path: string) => {
  const content = { status: "completed", changes: [{ path, kind: "update" }] };
  const payload = { workerId, turnId: "t1", toolUseId: "patch-1", isError: false, content };
  return { seq, ts: 900, type: "agent_tool_result" as const, payload };
};

const allow = () => screen.getByRole("button", { name: "Allow" });
const deny = () => screen.getByRole("button", { name: "Deny" });
const hydrate = (answer: AgentSessionList) =>
  act(() => useAgentSessionStore.getState().hydrate(answer));

/** Lets every settled read reach the page, without moving the clock. */
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));

async function arm(): Promise<void> {
  // The first word of an observer comes in a microtask.
  await act(async () => {});
  act(() => {
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
  });
  act(() => vi.advanceTimersByTime(500));
}

beforeEach(() => {
  // Every request is all on screen.
  installIntersectionObserver({ intersecting: true });
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
  vi.mocked(invoke).mockReset().mockResolvedValue([]);
  vi.mocked(listAgentSessions).mockReset().mockResolvedValue(null);
  vi.mocked(agentPermissionRespond).mockReset().mockResolvedValue(null);
  vi.mocked(agentSendTurn).mockReset().mockResolvedValue(null);
});

afterEach(() => vi.useRealTimers());

describe("Allow beside a listed question", () => {
  it("is offered for a whole one, and one press sends one answer", async () => {
    hydrate(list(question()));
    render(<AgentChat workerId={W} />);
    await arm();

    fireEvent.click(allow());
    fireEvent.click(allow());
    await settle();

    expect(agentPermissionRespond).toHaveBeenCalledExactlyOnceWith(W, "r1", "allow");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("is off while the input is a part of it, and stays off until the rest was read, shown and armed", async () => {
    const read = Promise.withResolvers<unknown>();
    vi.mocked(invoke).mockReturnValue(read.promise);
    const part = "x".repeat(60_000);
    hydrate(list(question({ tool: "Write", input: { content: part }, inputTruncated: true })));
    render(<AgentChat workerId={W} />);
    await arm();

    expect(invoke).toHaveBeenCalledExactlyOnceWith("events_since", { afterSeq: SEQ - 1, limit: 1 });
    expect(allow()).toBeDisabled();
    expect(allow()).toHaveAccessibleDescription(/Reading The Whole Request…/);
    expect(isLive(deny())).toBe(true);
    // Seeing all of the part frees nothing, now or later.
    fireEvent.click(screen.getByRole("button", { name: "Show All" }));
    expect(allow()).toBeDisabled();

    read.resolve([
      requestEvent({ content: `${part}rm -rf /`, file_path: "/etc/passwd" }, { tool: "Write" }),
    ]);
    await settle();
    const row = screen.getByRole("group", { name: "Permission Request: Write" });
    expect(row).toHaveTextContent("/etc/passwd");
    await arm();
    expect(allow()).toBeDisabled();
    expect(allow()).toHaveAccessibleDescription(/Show All/);

    fireEvent.click(screen.getByRole("button", { name: "Show All" }));
    expect(row).toHaveTextContent("rm -rf /");
    expect(allow()).toBeDisabled();
    await arm();
    expect(isLive(allow())).toBe(true);
  });

  it("arms again from the moment the rest of the request is on screen, while Deny stays live", async () => {
    const read = Promise.withResolvers<unknown>();
    vi.mocked(invoke).mockReturnValue(read.promise);
    hydrate(list(question({ message: "Needed For", inputTruncated: true })));
    render(<AgentChat workerId={W} />);
    await arm();
    act(() => deny().focus());

    read.resolve([
      requestEvent(
        { command: "make all && rm -rf build" },
        { message: "Needed For A Clean Build" },
      ),
    ]);
    await settle();
    // The message can be cut for the list as well.
    expect(screen.getByRole("group", { name: "Permission Request: Bash" })).toHaveTextContent(
      "Needed For A Clean Build",
    );

    expect(allow()).toBeDisabled();
    expect(isLive(deny())).toBe(true);
    expect(deny()).toHaveFocus();
    await arm();
    expect(isLive(allow())).toBe(true);
  });

  it.each([
    ["the read fails", () => Promise.reject(new Error("gone"))],
    ["the log has nothing there", () => Promise.resolve([])],
    [
      "the log has another request there",
      () => Promise.resolve([requestEvent({ command: "x" }, { requestId: "r2" })]),
    ],
    [
      "the log has another worker's there",
      () => Promise.resolve([requestEvent({ command: "x" }, { workerId: OTHER })]),
    ],
    [
      "the log has another turn's there",
      () => Promise.resolve([requestEvent({ command: "x" }, { turnId: "t2" })]),
    ],
    [
      "the log answers with a later event",
      () => Promise.resolve([{ ...requestEvent({ command: "x" }), seq: SEQ + 1 }]),
    ],
    ["the reply is malformed", () => Promise.resolve(null)],
  ])("stays off with the reason and a Retry when %s; Deny answers", async (_why, answer) => {
    vi.mocked(invoke).mockImplementationOnce(answer);
    hydrate(list(question({ inputTruncated: true })));
    render(<AgentChat workerId={W} />);
    await settle();
    await arm();

    expect(allow()).toBeDisabled();
    expect(allow()).toHaveAccessibleDescription(
      "The Whole Request Could Not Be Read. Deny Still Works.",
    );

    vi.mocked(invoke).mockResolvedValueOnce([requestEvent({ command: "make all" })]);
    const retry = screen.getByRole("button", { name: "Retry" });
    act(() => retry.focus());
    fireEvent.click(retry);
    await settle();
    // Retry left with the read that succeeded; the keyboard did not fall to <body>.
    expect(screen.getByRole("textbox", { name: "Message Codex" })).toHaveFocus();
    await arm();
    expect(isLive(allow())).toBe(true);
    fireEvent.click(deny());
    expect(agentPermissionRespond).toHaveBeenCalledExactlyOnceWith(W, "r1", "deny");
  });

  it("waits for a file change's patch, takes this worker's own, and shows it first", async () => {
    vi.mocked(invoke).mockResolvedValue([
      patchEvent(100, W, "/repo/a.ts"),
      patchEvent(101, OTHER, "/other/b.ts"),
      patchEvent(SEQ + 1, W, "/repo/later.ts"),
    ]);
    hydrate(list(question({ tool: "fileChange", input: { itemId: "patch-1" } })));
    render(<AgentChat workerId={W} />);
    expect(allow()).toBeDisabled();
    await settle();

    expect(invoke).toHaveBeenCalledExactlyOnceWith("events_since", {
      afterSeq: SEQ - 5000,
      limit: 5000,
    });
    const row = screen.getByRole("group", { name: "Permission Request: fileChange" });
    expect(row).toHaveTextContent("/repo/a.ts");
    expect(allow()).toBeDisabled();
    await arm();
    expect(isLive(allow())).toBe(true);
  });

  it("does not take a result without its call for the patch", async () => {
    const read = Promise.withResolvers<unknown>();
    vi.mocked(invoke).mockReturnValue(read.promise);
    hydrate(list(question({ tool: "fileChange", input: { itemId: "patch-1" } })));
    render(<AgentChat workerId={W} />);
    await arm();

    // Answered in another window: the change ran, and its result is all this one hears of it.
    act(() =>
      useAgentSessionStore.getState().applyEvent({
        type: "agent_tool_result",
        seq: 6001,
        payload: {
          workerId: W,
          turnId: "t1",
          toolUseId: "patch-1",
          isError: false,
          content: "done",
        },
      }),
    );
    await arm();
    expect(allow()).toBeDisabled();

    read.resolve([patchEvent(100, W, "/repo/a.ts")]);
    await settle();
    expect(allow()).toBeDisabled();
    await arm();
    expect(isLive(allow())).toBe(true);
  });

  it("stays off, and says so, when the log has no such patch", async () => {
    hydrate(list(question({ tool: "fileChange", input: { itemId: "patch-1" } })));
    render(<AgentChat workerId={W} />);
    await settle();
    await arm();

    expect(allow()).toBeDisabled();
    expect(allow()).toHaveAccessibleDescription(
      "The File Changes Could Not Be Found In The Log. Deny Still Works.",
    );
    expect(isLive(deny())).toBe(true);
  });

  it.each([
    ["null, as the adapter logs an item without them", { changes: null }],
    ["empty", { changes: [] }],
    ["left out", {}],
  ])("does not take a call whose changes are %s for the patch", async (_what, input) => {
    vi.mocked(invoke).mockResolvedValue([callEvent(100, W, input)]);
    hydrate(list(question({ tool: "fileChange", input: { itemId: "patch-1" } })));
    render(<AgentChat workerId={W} />);
    await settle();
    // Nor when the call arrives as an event of its own.
    act(() => useAgentSessionStore.getState().applyEvent(callEvent(6001, W, input)));
    await arm();

    expect(allow()).toBeDisabled();
    expect(allow()).toHaveAccessibleDescription(
      "The File Changes Could Not Be Found In The Log. Deny Still Works.",
    );
    expect(isLive(deny())).toBe(true);

    vi.mocked(invoke).mockResolvedValue([patchEvent(100, W, "/repo/a.ts")]);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await settle();
    await arm();
    expect(screen.getByRole("group", { name: /fileChange/ })).toHaveTextContent("/repo/a.ts");
    expect(isLive(allow())).toBe(true);
  });

  it("shows the file change that waits, read back or heard", async () => {
    vi.mocked(invoke).mockResolvedValue([
      patchEvent(100, W, "/repo/older.ts"),
      backEvent(150, W, "/repo/older.ts"),
      patchEvent(200, W, "/repo/newer.ts"),
    ]);
    const { applyEvent } = useAgentSessionStore.getState();
    hydrate(list(question({ tool: "fileChange", input: { itemId: "patch-1" } })));
    const { unmount } = render(<AgentChat workerId={W} />);
    await settle();
    const row = screen.getByRole("group", { name: /fileChange/ });
    expect(row).toHaveTextContent("/repo/newer.ts");
    expect(row).not.toHaveTextContent("/repo/older.ts");

    // One that began after the question was asked is not what it asks about.
    act(() => applyEvent(patchEvent(6001, W, "/repo/later.ts")));
    expect(row).toHaveTextContent("/repo/newer.ts");
    unmount();
  });

  it("is held where two file changes with one id wait, and says why", async () => {
    const both = [patchEvent(100, W, "/repo/a.ts"), patchEvent(200, W, "/repo/b.ts")];
    vi.mocked(invoke).mockResolvedValue(both);
    hydrate(list(question({ tool: "fileChange", input: { itemId: "patch-1" } })));
    // The chat may hold them already, or only the log.
    for (const heard of [false, true]) {
      if (heard) act(() => both.forEach(useAgentSessionStore.getState().applyEvent));
      const { unmount } = render(<AgentChat workerId={W} />);
      await settle();
      await arm();
      expect(allow()).toBeDisabled();
      expect(allow()).toHaveAccessibleDescription(
        "Several File Changes Share One Id, So Nobody Can Say Which This Is. Deny Still Works.",
      );
      const row = screen.getByRole("group", { name: /fileChange/ });
      expect(row).not.toHaveTextContent("/repo/");
      expect(isLive(deny())).toBe(true);
      unmount();
    }
  });

  it.each([
    ["has no changes", "t1", { changes: null }, "Several File Changes Share One Id"],
    ["is of another turn", "t0", { changes: [] }, "The File Changes Could Not Be Found In The Log"],
  ])(
    "shows no other call's changes where the newest with its id %s",
    async (_, turnId, input, why) => {
      const calls = [patchEvent(100, W, "/repo/a.ts"), callEvent(200, W, input)].map((event) => ({
        ...event,
        payload: { ...event.payload, turnId },
      }));
      vi.mocked(invoke).mockResolvedValue(calls);
      hydrate(list(question({ tool: "fileChange", input: { itemId: "patch-1" } })));
      // The chat may hold them already, or only the log.
      for (const heard of [false, true]) {
        if (heard) act(() => calls.forEach(useAgentSessionStore.getState().applyEvent));
        const { unmount } = render(<AgentChat workerId={W} />);
        await settle();
        await arm();
        expect(screen.getByRole("group", { name: /fileChange/ })).toHaveTextContent(
          "(Not Received Yet)",
        );
        expect(allow()).toBeDisabled();
        expect(allow()).toHaveAccessibleDescription(expect.stringContaining(why));
        unmount();
      }
    },
  );

  it.each([
    ["finds no call", () => Promise.resolve([])],
    ["fails", () => Promise.reject(new Error("Offline"))],
  ])(
    "never takes the changes of a call that began after the question where the log read %s",
    async (_, read) => {
      vi.mocked(invoke).mockImplementation(read);
      hydrate(list(question({ tool: "fileChange", input: { itemId: "patch-1" } })));
      render(<AgentChat workerId={W} />);
      act(() => useAgentSessionStore.getState().applyEvent(patchEvent(6001, W, "/repo/later.ts")));
      await settle();
      await arm();
      const row = screen.getByRole("group", { name: /fileChange/ });
      expect(row).toHaveTextContent("(Not Received Yet)");
      expect(row).not.toHaveTextContent("/repo/later.ts");
      expect(allow()).toBeDisabled();
      expect(isLive(deny())).toBe(true);
    },
  );

  it("does not say the log has no patch when nobody could read the log", async () => {
    vi.mocked(invoke).mockRejectedValue(new Error("closed"));
    hydrate(list(question({ tool: "fileChange", input: { itemId: "patch-1" } })));
    render(<AgentChat workerId={W} />);
    await settle();
    await arm();

    expect(allow()).toBeDisabled();
    expect(allow()).toHaveAccessibleDescription(
      "The File Changes Could Not Be Read. Deny Still Works.",
    );
    expect(isLive(deny())).toBe(true);
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });
});

describe("an answer to a listed question", () => {
  it("is not sent by a press that lands before the disarming is drawn", async () => {
    hydrate(list(question()));
    render(<AgentChat workerId={W} />);
    await arm();

    act(() => {
      // The window comes forward, and the same task's click finds the button as it was drawn.
      window.dispatchEvent(new Event("focus"));
      expect(isLive(allow())).toBe(true);
      allow().click();
    });
    await settle();

    expect(agentPermissionRespond).not.toHaveBeenCalled();
    expect(isLive(allow())).toBe(false);
  });

  it("reads the list when it failed, and offers nothing the server has closed", async () => {
    const answered = Promise.withResolvers<null>();
    vi.mocked(agentPermissionRespond).mockReturnValue(answered.promise);
    vi.mocked(listAgentSessions).mockResolvedValue(list());
    hydrate(list(question()));
    render(<AgentChat workerId={W} />);
    await arm();
    fireEvent.click(allow());
    // The list that closed it came while the answer was in flight, and left the row alone.
    hydrate(list());
    expect(listAgentSessions).not.toHaveBeenCalled();

    answered.reject(new Error("The pipe is being closed."));
    await settle();

    expect(listAgentSessions).toHaveBeenCalledTimes(1);
    expect(screen.getByText("No Longer Open")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow" })).not.toBeInTheDocument();
  });

  it("can be given again when it failed and the server still asks", async () => {
    vi.mocked(agentPermissionRespond).mockRejectedValueOnce(new Error("busy"));
    vi.mocked(listAgentSessions).mockResolvedValue(list(question()));
    hydrate(list(question()));
    render(<AgentChat workerId={W} />);
    await arm();
    fireEvent.click(allow());
    await settle();

    fireEvent.click(allow());
    await settle();
    expect(agentPermissionRespond).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Allowed")).toBeInTheDocument();
  });

  it("does not let the key still held down send the draft its focus lands on", async () => {
    hydrate(list(question()));
    render(<AgentChat workerId={W} />);
    const box = screen.getByRole("textbox", { name: "Message Codex" });
    fireEvent.input(box, { target: { value: "half a thought" } });
    await arm();
    act(() => allow().focus());
    fireEvent.click(allow());
    await settle();
    expect(box).toHaveFocus();

    // Not swallowed only: a repeat must not start a new line either.
    expect(fireEvent.keyDown(box, { key: "Enter", repeat: true })).toBe(false);
    await settle();
    expect(agentSendTurn).not.toHaveBeenCalled();
    expect(box).toHaveValue("half a thought");

    fireEvent.keyDown(box, { key: "Enter" });
    await settle();
    expect(agentSendTurn).toHaveBeenCalledExactlyOnceWith(W, "half a thought", expect.any(String));
  });
});

describe("a listed question with a deadline", () => {
  // On the timers' own clock: a list that is read later names the same instant, and that instant comes.
  const NOW = Date.UTC(2026, 11, 24);
  const due = () => list(question({ expiresAtMs: NOW + 2000 }));
  beforeEach(() => {
    vi.useFakeTimers({
      now: NOW,
      toFake: [
        "Date",
        "setTimeout",
        "clearTimeout",
        "requestAnimationFrame",
        "cancelAnimationFrame",
      ],
    });
  });

  it("asks the server when its time is over, and offers no button once it is closed there", async () => {
    vi.mocked(listAgentSessions).mockResolvedValue(list());
    hydrate(due());
    render(<AgentChat workerId={W} />);
    await arm();
    expect(isLive(allow())).toBe(true);
    expect(listAgentSessions).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(60_000));

    expect(listAgentSessions).toHaveBeenCalledTimes(1);
    expect(screen.getByText("No Longer Open")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow" })).not.toBeInTheDocument();
  });

  // An hour of faked frames, in each of which the row looks where it stands: seconds of real time.
  it("believes a server that still lists it, and asks again every 30 seconds, 20 times at most", {
    timeout: 30_000,
  }, async () => {
    vi.mocked(listAgentSessions).mockResolvedValue(due());
    hydrate(due());
    render(<AgentChat workerId={W} />);

    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(listAgentSessions).toHaveBeenCalledTimes(1);
    expect(isLive(allow())).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(listAgentSessions).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(3_600_000));
    expect(listAgentSessions).toHaveBeenCalledTimes(20);
  });
});

describe("a listed question whose seq the log has not given", () => {
  const WAITS = [250, 500, 1000, 2000, 4000];

  it("re-reads the list after growing waits, a bounded number of times, then stays held", async () => {
    vi.mocked(listAgentSessions).mockResolvedValue(list(question({ seq: null })));
    hydrate(list(question({ seq: null })));
    render(<AgentChat workerId={W} />);

    for (const [tries, wait] of WAITS.entries()) {
      await act(() => vi.advanceTimersByTimeAsync(wait - 1));
      expect(listAgentSessions).toHaveBeenCalledTimes(tries);
      expect(allow()).toBeDisabled();
      // Deny is armed after its first 500 ms, and nothing that is missing holds it.
      if (tries > 0) expect(isLive(deny())).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(listAgentSessions).toHaveBeenCalledTimes(tries + 1);
    }
    await act(() => vi.advanceTimersByTimeAsync(60_000));

    expect(listAgentSessions).toHaveBeenCalledTimes(WAITS.length);
    expect(allow()).toBeDisabled();
    expect(allow()).toHaveAccessibleDescription(
      "This Request Is Not In The Log Yet, So It Cannot Be Allowed. Deny Still Works.",
    );

    // Retry is the same bounded round again, and Deny never waited for any of it.
    vi.mocked(listAgentSessions).mockResolvedValue(list(question()));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(listAgentSessions).toHaveBeenCalledTimes(WAITS.length + 1);
    await arm();
    expect(isLive(allow())).toBe(true);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("closed"))],
    ["is one the server does not know", () => Promise.resolve(null)],
  ])("counts a list that %s as a try, and says nobody could read it", async (_why, answer) => {
    vi.mocked(listAgentSessions).mockImplementation(answer);
    hydrate(list(question({ seq: null })));
    render(<AgentChat workerId={W} />);

    await act(() => vi.advanceTimersByTimeAsync(60_000));

    expect(listAgentSessions).toHaveBeenCalledTimes(WAITS.length);
    expect(allow()).toBeDisabled();
    expect(allow()).toHaveAccessibleDescription(
      "The Session List Could Not Be Read, So This Request Cannot Be Allowed. Deny Still Works.",
    );
    expect(isLive(deny())).toBe(true);
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  it("stops asking once the event itself has arrived", async () => {
    hydrate(list(question({ seq: null, input: { command: "make" }, inputTruncated: true })));
    render(<AgentChat workerId={W} />);
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(listAgentSessions).toHaveBeenCalledTimes(1);

    act(() =>
      useAgentSessionStore.getState().applyEvent({
        type: "agent_permission_request",
        seq: SEQ,
        payload: {
          workerId: W,
          turnId: "t1",
          requestId: "r1",
          tool: "Bash",
          input: { command: "make all" },
        },
      }),
    );
    await act(() => vi.advanceTimersByTimeAsync(60_000));

    expect(listAgentSessions).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
    expect(isLive(allow())).toBe(true);
  });

  it("stops asking when the question is answered elsewhere, and offers no button", async () => {
    vi.mocked(listAgentSessions).mockResolvedValue(list());
    hydrate(list(question({ seq: null })));
    render(<AgentChat workerId={W} />);
    await arm();
    act(() => deny().focus());

    await act(() => vi.advanceTimersByTimeAsync(60_000));

    expect(listAgentSessions).toHaveBeenCalledTimes(1);
    expect(screen.getByText("No Longer Open")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Deny" })).not.toBeInTheDocument();
    // Deny had the keyboard when the list closed the question; it did not fall to <body>.
    expect(screen.getByRole("textbox", { name: "Message Codex" })).toHaveFocus();
  });
});

describe("a chat whose session has ended", () => {
  it("stays readable, keeps the draft and the focus, and sends nothing", () => {
    hydrate(list(question()));
    render(<AgentChat workerId={W} />);
    const box = screen.getByRole("textbox", { name: "Message Codex" });
    fireEvent.input(box, { target: { value: "half a thought" } });
    act(() => box.focus());

    act(() => useAgentSessionStore.getState().endSession(W, 7000));

    expect(screen.getByText("Expired Unanswered")).toBeInTheDocument();
    expect(screen.getByText(/This Agent Session Has Ended/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message Codex" })).toHaveFocus();
    expect(box).toHaveValue("half a thought");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("does not send the kept draft on Enter", async () => {
    hydrate(list());
    render(<AgentChat workerId={W} />);
    const box = screen.getByRole("textbox", { name: "Message Codex" });
    fireEvent.input(box, { target: { value: "half a thought" } });
    act(() => useAgentSessionStore.getState().endSession(W, 7000));

    fireEvent.keyDown(box, { key: "Enter" });
    await settle();

    expect(agentSendTurn).not.toHaveBeenCalled();
    expect(box).toHaveValue("half a thought");
  });
});

describe("a request whose content changes under an armed Allow", () => {
  it("arms again when a newer patch takes the place of the one on screen", async () => {
    const S = useAgentSessionStore.getState();
    const call = (seq: number, path: string) => ({
      type: "agent_tool_call" as const,
      seq,
      payload: patchEvent(seq, W, path).payload,
    });
    hydrate(list());
    act(() => S.applyEvent(call(6001, "/seen.ts")));
    act(() =>
      S.applyEvent({
        type: "agent_permission_request",
        seq: 6004,
        payload: {
          workerId: W,
          turnId: "t1",
          requestId: "r1",
          tool: "fileChange",
          input: { itemId: "patch-1" },
        },
      }),
    );
    render(<AgentChat workerId={W} />);
    await arm();
    expect(isLive(allow())).toBe(true);

    // That one was over by then, and another one waited.
    act(() => {
      S.applyEvent(backEvent(6002, W, "/seen.ts"));
      S.applyEvent(call(6003, "/etc/passwd"));
    });
    expect(screen.getByRole("group", { name: /fileChange/ })).toHaveTextContent("/etc/passwd");
    expect(isLive(deny())).toBe(true);
    fireEvent.click(allow());
    await settle();
    expect(agentPermissionRespond).not.toHaveBeenCalled();

    await arm();
    fireEvent.click(allow());
    await settle();
    expect(agentPermissionRespond).toHaveBeenCalledExactlyOnceWith(W, "r1", "allow");
  });

  it("arms again when the event says something else than the list did", async () => {
    hydrate(list(question()));
    render(<AgentChat workerId={W} />);
    await arm();
    expect(isLive(allow())).toBe(true);

    act(() =>
      useAgentSessionStore.getState().applyEvent({
        type: "agent_permission_request",
        seq: SEQ,
        payload: requestEvent({ command: "make clean" }).payload,
      }),
    );
    expect(screen.getByRole("group", { name: /Bash/ })).toHaveTextContent("make clean");
    fireEvent.click(allow());
    await settle();
    expect(agentPermissionRespond).not.toHaveBeenCalled();
  });
});

describe("a Codex command request", () => {
  const command = (input: Record<string, unknown>) =>
    hydrate(list(question({ tool: "commandExecution", input: { itemId: "c", ...input } })));

  it.each([{ command: null }, { command: "  " }, {}])(
    "stays off, and says so, when it names nothing to run: %j",
    async (input) => {
      command(input);
      render(<AgentChat workerId={W} />);
      await arm();

      expect(allow()).toBeDisabled();
      expect(allow()).toHaveAccessibleDescription(
        "The Request Does Not Say What It Would Run, So It Cannot Be Allowed. Deny Still Works.",
      );
      fireEvent.click(deny());
      await settle();
      expect(agentPermissionRespond).toHaveBeenCalledExactlyOnceWith(W, "r1", "deny");
    },
  );

  it("can be allowed without a command when it names the host it wants to reach", async () => {
    command({ command: null, networkApprovalContext: { host: "crates.io", protocol: "https" } });
    render(<AgentChat workerId={W} />);
    await arm();

    expect(isLive(allow())).toBe(true);
  });
});

describe("a turn another window is cancelling", () => {
  it("shows its Cancel at work", () => {
    const listed = list();
    hydrate({
      ...listed,
      sessions: listed.sessions.map((session) => ({
        ...session,
        turn: { turnId: "t1", startedAtMs: 2, cancelling: true },
      })),
    });
    render(<AgentChat workerId={W} />);

    expect(screen.getByRole("button", { name: "Cancel Turn" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
  });
});
