// What the server's session list brings to a thread's card, over the real
// agent-session store: the list, the live events and the loaded log each know
// a question at another moment, and the card shows the right one or none.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadTile } from "#components/thread/ThreadTile";
import { useThreads } from "#hooks/useThreads";
import type { AgentSessionSnapshot, OpenPermission } from "#lib/agent-events";
import type { DomainEvent } from "#lib/event-bus";
import { appLog, type FeedState } from "#lib/recorder/feed";
import { LogFold } from "#lib/recorder/recording";
import { agentPermissionRespond } from "#lib/tauri";
import { useAgentSessionStore } from "#store/agent-sessions";
import { useAnswers } from "#store/answers";
import { useWorkerStore } from "#store/workers";
import { installIntersectionObserver } from "#test/intersection-observer";

const feed = vi.hoisted(() => ({ state: null as FeedState | null, retry: vi.fn() }));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => feed }));
vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentPermissionRespond: vi.fn(),
}));

const W = "00000000-0000-4000-8000-00000000000a";
const NOW = 1_798_117_260_000;
const MIN = 60_000;
/** Two frames, then half a second, for the buttons and for the end of the text. */
const LIVE = 1100;

const session = {
  workerId: W,
  provider: "codex",
  sessionKey: "own",
  model: "gpt-6-astra",
  cwd: "/w",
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
  startedAtMs: NOW - MIN,
} as const satisfies Partial<AgentSessionSnapshot>;

const event = (seq: number, type: string, payload: object = {}): DomainEvent => ({
  seq,
  ts: NOW - MIN + seq,
  type,
  payload: { workerId: W, ...payload },
});

/** Codex's question number `requestId`, whose turn its input names too. */
const question = (turnId: string, command: string, requestId = "0") => ({
  turnId,
  requestId,
  tool: "commandExecution",
  input: { kind: "command", threadId: "own", turnId, itemId: `item-${turnId}`, command },
});
const asked = (seq: number, ...of: Parameters<typeof question>): DomainEvent =>
  event(seq, "agent_permission_request", question(...of));

/** The log up to a question of turn T1 at seq 4. */
const LOG = [
  event(1, "worker_spawned", { name: "Tides" }),
  event(2, "agent_session_started", session),
  event(3, "agent_tool_call", { turnId: "T1", toolUseId: "c1", name: "x", input: {} }),
  asked(4, "T1", "pnpm migrate"),
];

const listed = (
  seq: number | null,
  of: Partial<OpenPermission> & Pick<OpenPermission, "turnId" | "requestId">,
): OpenPermission => ({
  tool: "commandExecution",
  input: {},
  seq,
  inputTruncated: false,
  askedAtMs: NOW - 1000,
  ...of,
});

const store = useAgentSessionStore.getState;
/** The server's list, read at `asOfSeq`: what the session asks. */
const list = (asOfSeq: number, turnId: string | null, ...openPermissions: OpenPermission[]): void =>
  act(() =>
    store().hydrate({
      asOfSeq,
      turns: { limit: 3, running: 1, queued: 0 },
      sessions: [
        {
          ...session,
          capabilities: { ...session.capabilities, permissionModes: [] },
          turn: turnId === null ? null : { turnId, startedAtMs: NOW - MIN, cancelling: false },
          openPermissions,
        },
      ],
    }),
  );
/** The event as the live stream brings it to the agent chat. */
const chatHears = (seq: number, ...of: Parameters<typeof question>): void =>
  act(() =>
    store().applyEvent({
      type: "agent_permission_request",
      seq,
      ts: NOW,
      payload: { workerId: W, ...question(...of) },
    }),
  );

let fold: LogFold;
/** The feed has folded `events`; `torn`: what came before them could not be read. */
function logHolds(events: readonly DomainEvent[], torn = false): void {
  fold.append(events, torn);
  feed.state = {
    status: "ready",
    error: null,
    recording: fold.snapshot(NOW),
    earlier: null,
    loadingEarlier: false,
    earlierError: null,
  };
}

function Thread(): React.ReactNode {
  const row = useThreads().rows.get(W);
  return row === undefined ? null : (
    <ThreadTile
      panel={{ open: false, tab: "why" }}
      onPanel={() => {}}
      onGo={() => {}}
      thread={row}
      rows={new Map()}
      onBack={() => {}}
      onAct={() => {}}
      onGoOn={() => {}}
      onWorkers={() => {}}
    />
  );
}

const card = () => screen.queryByRole("region", { name: "Waiting For Your Answer" });
const text = () => screen.getByRole("region", { name: /^The Exact/ });
const allow = () => screen.getByRole("button", { name: "Allow Once" });
const wait = (ms = LIVE) => act(() => vi.advanceTimersByTimeAsync(ms));
const press = async (name = "Allow Once"): Promise<void> => {
  fireEvent.click(screen.getByRole("button", { name }));
  await wait(0);
};
const sent = () => vi.mocked(agentPermissionRespond).mock.calls;

describe("the card of a question that the server's list names", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    installIntersectionObserver({ intersecting: true });
    fold = new LogFold();
    useAnswers.setState({ answers: new Map(), reasons: new Map() });
    useAgentSessionStore.setState(useAgentSessionStore.getInitialState(), true);
    useWorkerStore.setState({
      listed: true,
      workers: new Map([[W, { id: W, state: "running", startedAt: "2026-12-24T12:00:00Z" }]]),
    });
    vi.mocked(agentPermissionRespond).mockReset().mockResolvedValue({ applied: true });
  });

  it("is there after a reload in the middle of the question, and one answer goes out", async () => {
    logHolds(LOG);
    list(4, "T1", listed(4, question("T1", "pnpm migrate")));
    render(<Thread />);
    expect(text()).toHaveTextContent("pnpm migrate");
    await wait();
    await press();
    expect(sent()).toEqual([[W, "0", "allow"]]);
    expect(card()).toBeNull();
    // The chat's own row has moved with it.
    expect(store().transcripts.get(W)?.waitingApprovals).toBe(0);
  });

  it("is there before the event has a seq, with Allow held, and the chat's row moves with the answer", async () => {
    logHolds(LOG.slice(0, 3));
    list(3, "T1", listed(null, question("T1", "pnpm migrate")));
    const { rerender } = render(<Thread />);
    // The provider waits already, and nothing names the event that holds the whole of it.
    await wait(5000);
    expect(text()).toHaveTextContent("pnpm migrate");
    expect(allow()).toHaveAttribute("aria-disabled", "true");
    expect(allow()).toHaveAccessibleDescription("Allow Waits Until The Log Holds This Request");
    expect(screen.queryByRole("button", { name: "Read It Again" })).toBeNull();
    await press();
    expect(sent()).toEqual([]);
    chatHears(4, "T1", "pnpm migrate");
    logHolds(LOG);
    rerender(<Thread />);
    await wait();
    await press();
    expect(sent()).toEqual([[W, "0", "allow"]]);
    expect(store().transcripts.get(W)?.items).toMatchObject([{ seq: 4, state: "allow" }]);
  });

  it("can be denied before the event has a seq, once, and does not come back with the event", async () => {
    logHolds(LOG.slice(0, 3));
    list(3, "T1", listed(null, question("T1", "pnpm migrate")));
    const { rerender } = render(<Thread />);
    await wait();
    await press("Deny");
    expect(card()).toBeNull();
    chatHears(4, "T1", "pnpm migrate");
    logHolds(LOG);
    rerender(<Thread />);
    expect(card()).toBeNull();
    expect(sent()).toEqual([[W, "0", "deny"]]);
    expect(store().transcripts.get(W)?.items).toMatchObject([{ seq: 4, state: "deny" }]);
  });

  it("does not come back when the chat has answered the row that the list made", async () => {
    logHolds(LOG);
    list(3, "T1", listed(null, question("T1", "pnpm migrate")));
    chatHears(4, "T1", "pnpm migrate");
    render(<Thread />);
    expect(card()).not.toBeNull();
    const request = fold.snapshot(NOW).requests.get(4);
    act(() => void store().setPermissionState(W, "0", "answering"));
    expect(card()).toBeNull();
    act(() => void store().setPermissionState(W, "0", "deny"));
    expect(card()).toBeNull();
    // A press that was under way sends no second answer.
    if (request !== undefined) await useAnswers.getState().answer(request, "allow");
    expect(sent()).toEqual([]);
  });

  it("goes when a newer list does not name the question: it was answered elsewhere", async () => {
    logHolds(LOG);
    list(4, "T1", listed(4, question("T1", "pnpm migrate")));
    render(<Thread />);
    expect(card()).not.toBeNull();
    list(5, "T1");
    expect(card()).toBeNull();
    // A press that was under way brings no closed row back to the chat.
    const request = fold.snapshot(NOW).requests.get(4);
    if (request !== undefined) await useAnswers.getState().answer(request, "allow");
    expect(sent()).toEqual([]);
    expect(store().transcripts.get(W)?.items).toMatchObject([{ state: "gone" }]);
  });

  it("was never there when the question was answered before the page was loaded", () => {
    logHolds(LOG);
    list(4, "T1");
    chatHears(4, "T1", "pnpm migrate");
    render(<Thread />);
    expect(card()).toBeNull();
  });

  it("goes with the server's deadline, and is not there for one that had passed", async () => {
    logHolds(LOG.slice(0, 3));
    const ask = listed(40, { ...question("T1", "ls"), expiresAtMs: NOW + 5000 });
    list(50, "T1", ask);
    const { unmount } = render(<Thread />);
    expect(card()).toHaveTextContent("In 5 s");
    await wait(4999);
    expect(card()).not.toBeNull();
    await wait(1);
    expect(card()).toBeNull();
    unmount();
    list(51, "T1", { ...ask, expiresAtMs: NOW });
    render(<Thread />);
    expect(card()).toBeNull();
  });

  it("holds Allow over an input that the list cut until the log has given all of it", async () => {
    logHolds(LOG.slice(0, 3));
    const whole = asked(40, "T1", "echo first\nrm -rf build");
    let give = (_: Awaited<ReturnType<typeof appLog.read>>): void => {};
    const read = vi.spyOn(appLog, "read").mockReturnValue(new Promise((done) => (give = done)));
    const cut = question("T1", "echo first\nrm -r");
    list(50, "T1", listed(40, { ...cut, inputTruncated: true }));
    render(<Thread />);
    await wait(5000);
    // The part is shown, and said to be one.
    expect(text()).toHaveTextContent("echo first");
    expect(text()).toHaveAccessibleName("The Exact Command, Not Read Yet");
    expect(allow()).toHaveAccessibleDescription("Reading The Whole Request");
    await press();
    expect(sent()).toEqual([]);
    expect(read).toHaveBeenCalledWith(39, 1);
    await act(async () => give({ events: [whole], through: null }));
    expect(text()).toHaveTextContent("rm -rf build");
    await wait();
    await press();
    expect(sent()).toEqual([[W, "0", "allow"]]);
  });

  it("never allows a cut input that the log cannot complete, and can deny it", async () => {
    logHolds(LOG.slice(0, 3));
    vi.spyOn(appLog, "read").mockResolvedValue({ events: [], through: null });
    list(50, "T1", listed(40, { ...question("T1", "rm -r"), inputTruncated: true }));
    render(<Thread />);
    await wait(5000);
    expect(allow()).toHaveAttribute("aria-disabled", "true");
    expect(allow()).toHaveAccessibleDescription("The Log Does Not Hold This Request");
    await press();
    expect(sent()).toEqual([]);
    await press("Deny");
    expect(sent()).toEqual([[W, "0", "deny"]]);
  });

  describe("when two processes have both asked '0'", () => {
    // The first process ended in a part of the log that could not be read.
    const dead = "pnpm migrate";
    const next = "rm -rf /";

    it("does not offer the dead one while the new one has no seq, and then offers the new one", async () => {
      logHolds(LOG);
      list(80, "T9", listed(null, question("T9", next)));
      const { rerender } = render(<Thread />);
      expect(text()).toHaveTextContent(next);
      await wait(5000);
      expect(allow()).toHaveAttribute("aria-disabled", "true");
      // Whoever had the dead one on screen answers nothing.
      const old = fold.snapshot(NOW).requests.get(4);
      if (old === undefined) throw new Error("The log holds no question");
      await useAnswers.getState().answer(old, "allow");
      expect(sent()).toEqual([]);
      expect(useAnswers.getState().answers.get(4)).toMatchObject({ state: "failed" });

      chatHears(90, "T9", next);
      logHolds([asked(90, "T9", next)], true);
      rerender(<Thread />);
      expect(text()).toHaveTextContent(next);
      await wait();
      await press();
      expect(sent()).toEqual([[W, "0", "allow"]]);
      expect(store().transcripts.get(W)?.items).toMatchObject([{ seq: 90, state: "allow" }]);
    });

    it("answers the new one when the dead one's process ended before its question had a seq", async () => {
      logHolds(LOG.slice(0, 3));
      list(3, "T1", listed(null, question("T1", dead)));
      act(() => store().endSession(W, 70));
      chatHears(90, "T9", next);
      logHolds([asked(90, "T9", next)], true);
      render(<Thread />);
      await wait();
      await press();
      expect(sent()).toEqual([[W, "0", "allow"]]);
    });

    it("moves the new one's row in a chat that still shows the dead one's", async () => {
      logHolds(LOG);
      list(4, "T1", listed(4, question("T1", dead)));
      act(() => store().endSession(W, 70));
      act(() =>
        store().setSession(
          W,
          { ...session, capabilities: { ...session.capabilities, permissionModes: [] } },
          71,
        ),
      );
      chatHears(90, "T9", next);
      logHolds([asked(90, "T9", next)], true);
      render(<Thread />);
      expect(text()).toHaveTextContent(next);
      await wait();
      await press();
      expect(store().transcripts.get(W)?.items).toMatchObject([
        { id: "4", state: "expired" },
        { id: "90", state: "allow" },
      ]);
    });
  });
});
