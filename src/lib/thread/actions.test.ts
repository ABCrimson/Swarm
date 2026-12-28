import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as z from "zod";
import { AgentSpawnCommandError, agentSendTurn, agentSpawn } from "#lib/tauri";
import {
  goOnText,
  type NewThread,
  pin,
  rename,
  StartUnknownError,
  sayWhatGaveWay,
  settle,
  snooze,
  startThread,
  tomorrow,
} from "#lib/thread/actions";
import { isAsleep, isPutAway } from "#lib/thread/rail";
import type { StatusKind } from "#lib/thread/status";
import { NO_FACTS, sectionOf, type ThreadRow } from "#lib/thread/threads";
import { RpcConnectionLostError, RpcTimeoutError, transport } from "#lib/transport";
import { useAgentSessionStore } from "#store/agent-sessions";
import { useCompose } from "#store/compose";
import { undoLast, useNotices } from "#store/notices";
import { useThreadFacts } from "#store/thread-facts";
import { NOW, threadRecording } from "#test/threads-fixture";

vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentSpawn: vi.fn(),
  agentSendTurn: vi.fn(),
  readConfig: vi.fn(async () => null),
  writeConfig: vi.fn(async () => {}),
}));

/** Another one for each case: what was changed of a thread stays in its module. */
let thread = "";
const facts = () => useThreadFacts.getState().facts.get(thread) ?? NO_FACTS;
/** The thread as the rail has it now. */
const row = (family: StatusKind = "idle"): ThreadRow => ({
  id: thread,
  title: facts().title ?? "Tides",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "idle", since: NOW },
  unheard: false,
  family,
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: null,
  branch: null,
  inHome: false,
  baseCommit: null,
  provider: null,
  model: null,
  tier: null,
  open: true,
  lastSeq: 9,
  lastAt: NOW,
  facts: facts(),
});
/** Every thread of the list: this one, and what the case has beside it. */
const all = (...others: readonly ThreadRow[]): ReadonlyMap<string, ThreadRow> =>
  new Map([row(), ...others].map((one) => [one.id, one]));
const CHILD = "bbbbbbbb-0000-4000-8000-000000000002";
const UNDER = "cccccccc-0000-4000-8000-000000000003";
/** A turn of the fixture that failed, as the last word of its thread. */
const turn = [...threadRecording().lanes.values()]
  .flatMap(({ turns }) => turns)
  .find(({ outcome }) => outcome === "failed");
if (turn === undefined) throw new Error("The fixture has no failed turn");
const failed = (seq: number, since = NOW): Pick<ThreadRow, "status" | "family" | "lastSeq"> => ({
  status: { kind: "failed", since, turn: { ...turn, endSeq: seq, lastSeq: seq } },
  family: "failed",
  lastSeq: seq,
});
const said = () => useNotices.getState().notice?.text;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  thread = crypto.randomUUID();
  localStorage.clear();
  useAgentSessionStore.setState({ sessions: new Map(), transcripts: new Map() });
  useCompose.setState({ drafts: new Map(), queues: new Map(), refusals: new Map() });
  useNotices.getState().dismiss();
  vi.mocked(agentSpawn).mockReset().mockResolvedValue(thread);
  vi.mocked(agentSendTurn).mockReset().mockResolvedValue(null);
});

describe("sayWhatGaveWay", () => {
  const waiting = () => useThreadFacts.getState().gaveWay;
  const other = (id: string, title: string): ThreadRow => ({ ...row(), id, title });

  it("names the thread and what was done to it, once", () => {
    sayWhatGaveWay(all());
    expect(said()).toBeUndefined();
    useThreadFacts.setState({ gaveWay: new Map([[thread, "Pinned"]]) });
    sayWhatGaveWay(all());
    expect(said()).toBe("Tides Was Pinned Elsewhere Meanwhile, So What You Did Was Not Kept");
    expect(waiting().size).toBe(0);
    // There is nothing to take back, and Ctrl+Z leaves it.
    expect(undoLast()).toBe(false);
  });

  it("names several in one line, and waits with one that is in no list yet", () => {
    const gaveWay = new Map([thread, CHILD, UNDER].map((id) => [id, "Settled"] as const));
    useThreadFacts.setState({ gaveWay });
    sayWhatGaveWay(all(other(CHILD, "Buoys")));
    const words = "Were Changed Elsewhere Meanwhile, So What You Did Was Not Kept";
    expect(said()).toBe(`Tides And Buoys ${words}`);
    expect([...waiting().keys()]).toEqual([UNDER]);
    const many = ["Buoys", "Locks", "Weirs"].map((title) => other(crypto.randomUUID(), title));
    const ids = [thread, ...many.map(({ id }) => id)];
    useThreadFacts.setState({ gaveWay: new Map(ids.map((id) => [id, "Settled"])) });
    sayWhatGaveWay(all(...many));
    expect(said()).toBe(`Tides, Buoys And 2 More ${words}`);
  });

  it("leaves the notice of something that was kept, and its undo", () => {
    pin(row());
    useThreadFacts.setState({ gaveWay: new Map([[CHILD, "Settled"]]) });
    const rows = all(other(CHILD, "Buoys"));
    sayWhatGaveWay(rows);
    expect(said()).toBe("Pinned: Tides");
    expect(undoLast()).toBe(true);
    expect(waiting().size).toBe(1);
    sayWhatGaveWay(rows);
    expect(said()).toMatch(/^Buoys Was Settled Elsewhere/);
  });

  it("waits while nobody sees the window", () => {
    useThreadFacts.setState({ gaveWay: new Map([[thread, "Renamed"]]) });
    const state = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    sayWhatGaveWay(all());
    expect(said()).toBeUndefined();
    state.mockRestore();
    sayWhatGaveWay(all());
    expect(said()).toMatch(/^Tides Was Renamed Elsewhere/);
  });
});

describe("settle", () => {
  it("puts a thread away, and undo gives back all that this took, once", () => {
    pin(row());
    const back = vi.fn();
    expect(settle(row(), all(), back)).toBe(true);
    expect(sectionOf(row())).toBe("settled");
    expect(facts().pinned).toBe(false);
    expect(said()).toBe("Settled: Tides");
    expect(undoLast()).toBe(true);
    expect(undoLast()).toBe(false);
    expect(back).toHaveBeenCalledOnce();
    expect(facts()).toMatchObject({ settledAt: null, pinned: true });
  });

  it.each([
    ["needs_you", "It Waits For Your Answer"],
    ["working", "It Is Working"],
    ["waiting", "It Waits For Its Sub-Agents"],
    ["queued", "A Message Is Queued"],
  ] as const)("leaves a thread that is %s where it is, and says why", (family, why) => {
    expect(settle(row(family), all())).toBe(false);
    expect(facts()).toEqual(NO_FACTS);
    expect(said()).toBe(`Tides Cannot Be Settled. ${why}`);
    expect(undoLast()).toBe(false);
  });

  it("leaves a thread whose queue waits for a word", () => {
    useCompose.getState().enqueue(thread, "Later");
    expect(settle(row(), all())).toBe(false);
    expect(said()).toBe("Tides Cannot Be Settled. A Message Is Queued");
  });

  it("puts away a turn that ended ahead of this clock", () => {
    const ahead = { ...row(), lastAt: NOW + 60_000 };
    settle(ahead, all(ahead));
    expect(facts().settledAt).toBe(NOW + 60_000);
  });

  it("brings a settled thread back", () => {
    settle(row(), all());
    expect(settle(row(), all())).toBe(true);
    expect(sectionOf(row())).toBe("quiet");
    expect(said()).toBe("Brought Back: Tides");
  });
});

describe("a thread with sub-agents", () => {
  const parent = (more: Partial<ThreadRow> = {}) => ({ ...row(), children: [CHILD], ...more });
  const child = (more: Partial<ThreadRow>) => ({ ...row(), id: CHILD, parent: thread, ...more });

  it("sleeps, and is settled, although a sub-agent failed after its own last word", () => {
    const wrong = child({ ...failed(12, NOW + 60_000), facts: NO_FACTS });
    const now = parent({ family: "failed" });
    expect(snooze(now, all(now, wrong))).toBe(true);
    expect(facts().seenSeq).toBe(12);
    const slept = parent({ family: "failed" });
    expect(isAsleep(slept, all(slept, wrong), NOW)).toBe(true);
    expect(settle(slept, all(slept, wrong))).toBe(true);
    expect(facts().settledAt).toBe(NOW + 60_000);
    const settled = parent();
    expect(isPutAway(settled, all(settled, wrong))).toBe(true);
  });

  it("stays while one further down asks, and is not brought back by the press", () => {
    settle(row(), all());
    const request = threadRecording().requests.values().next().value;
    if (request === undefined) throw new Error("The fixture has no request");
    const asks = {
      ...child({ family: "needs_you", facts: NO_FACTS }),
      id: UNDER,
      parent: CHILD,
      status: { kind: "needs_you", since: NOW, request, deadline: null },
    } as const;
    const rows = all(parent(), child({ children: [UNDER], facts: NO_FACTS }), asks);
    expect(settle(parent(), rows)).toBe(false);
    expect(said()).toBe("Tides Cannot Be Settled. A Sub-Agent Waits For Your Answer");
    expect(snooze(parent(), rows)).toBe(false);
    expect(facts().settledAt).toBe(NOW);
    // One right under it gives the thread its state, and is still the one that asks.
    const near = all(parent({ family: "needs_you" }), { ...asks, id: CHILD, parent: thread });
    expect(snooze(parent({ family: "needs_you" }), near)).toBe(false);
    expect(said()).toBe("Tides Cannot Be Snoozed. A Sub-Agent Waits For Your Answer");
  });
});

describe("snooze, pin and rename", () => {
  it("sleeps until nine tomorrow on the wall's clock, and has a way back", () => {
    const at = new Date(tomorrow(NOW));
    expect([at.getHours(), at.getMinutes()]).toEqual([9, 0]);
    expect(at.getDate()).not.toBe(new Date(NOW).getDate());
    expect(snooze(row("finished"), all())).toBe(true);
    // How far it was read, and when: "New Since" names the time.
    expect(facts()).toMatchObject({ snoozedUntil: tomorrow(NOW), seenSeq: 9, seenAt: NOW });
    undoLast();
    expect(facts()).toMatchObject({ snoozedUntil: null, seenSeq: 0, seenAt: null });
    snooze(row(), all());
    snooze(row(), all());
    expect(said()).toBe("Woken: Tides");
    expect(facts().snoozedUntil).toBeNull();
    expect(snooze(row("needs_you"), all())).toBe(false);
  });

  it("puts a thread to sleep again that a failed turn woke before its time", () => {
    snooze(row(), all());
    useNotices.getState().dismiss();
    // It failed after it was put to sleep, so it stands in the list again.
    const woken = { ...row(), ...failed(12) };
    expect(snooze(woken, all(woken))).toBe(true);
    expect(said()).toBe("Snoozed Until Tomorrow, 09:00: Tides");
    expect(facts()).toMatchObject({ snoozedUntil: tomorrow(NOW), seenSeq: 12 });
  });

  it("brings a settled thread back when it is pinned", () => {
    settle(row(), all());
    pin(row());
    expect(facts()).toMatchObject({ pinned: true, settledAt: null });
    pin(row());
    expect(facts().pinned).toBe(false);
  });

  it("gives a title, and takes an empty one for the worker's name", () => {
    rename(row(), "  Tide Tables ");
    expect(facts().title).toBe("Tide Tables");
    rename(row(), " ");
    expect(facts().title).toBeNull();
    useNotices.getState().dismiss();
    rename(row(), "Tides");
    expect(said()).toBeUndefined();
  });
});

describe("a notice", () => {
  it("goes after five seconds, but not from under a pointer, and takes the undo with it", () => {
    settle(row(), all());
    vi.advanceTimersByTime(4000);
    useNotices.getState().hold(true);
    vi.advanceTimersByTime(60_000);
    expect(said()).toBe("Settled: Tides");
    useNotices.getState().hold(false);
    vi.advanceTimersByTime(5000);
    expect(said()).toBeUndefined();
    expect(undoLast()).toBe(false);
    expect(sectionOf(row())).toBe("settled");
  });

  it("stands for as long as the focus is on it, also when it came where the focus was", () => {
    const line = document.body.appendChild(document.createElement("div"));
    line.className = "notice";
    line.tabIndex = -1;
    line.focus();
    settle(row(), all());
    vi.advanceTimersByTime(60_000);
    expect(said()).toBe("Settled: Tides");
    line.remove();
    vi.advanceTimersByTime(5000);
    expect(said()).toBeUndefined();
  });
});

describe("startThread", () => {
  const request: NewThread = {
    project: "/dev/tern",
    place: "worktree",
    provider: "claude_code",
    model: "sonnet",
    tier: "standard",
    prompt: "Check the tides\nAt Gull Point",
  };

  it("starts it where it was told to, and gives it the message", async () => {
    await expect(startThread(request)).resolves.toBe(thread);
    await startThread({ ...request, place: "checkout", provider: "codex", model: null });
    await startThread({ ...request, project: null, place: "worktree" });
    const name = "Check the tides";
    expect(vi.mocked(agentSpawn).mock.calls).toEqual([
      [{ name, repoRoot: "/dev/tern" }, "claude_code", "sonnet", "standard"],
      [{ name, cwd: "/dev/tern", isolation: "none" }, "codex", undefined, "standard"],
      [{ name }, "claude_code", "sonnet", "standard"],
    ]);
    expect(vi.mocked(agentSendTurn).mock.calls[0]?.slice(0, 2)).toEqual([thread, request.prompt]);
  });

  it("sends nothing when no thread was started, and passes the reason on", async () => {
    vi.mocked(agentSpawn).mockRejectedValueOnce(
      new AgentSpawnCommandError(thread, "Not Signed In"),
    );
    await expect(startThread(request)).rejects.toThrow("Not Signed In");
    vi.mocked(agentSpawn).mockRejectedValueOnce(new RpcTimeoutError("agent_spawn", 30_000));
    await expect(startThread(request)).rejects.toThrow(StartUnknownError);
    // An answer that nobody can read says that something ran.
    const unread = new Error("An Invalid Worker ID", { cause: new z.ZodError([]) });
    vi.mocked(agentSpawn).mockRejectedValueOnce(unread);
    await expect(startThread(request)).rejects.toThrow(StartUnknownError);
    vi.mocked(agentSpawn).mockResolvedValueOnce(null);
    await expect(startThread(request)).rejects.toThrow("No Backend Transport Available");
    expect(agentSendTurn).not.toHaveBeenCalled();
  });

  it.each([new RpcConnectionLostError("agent_spawn"), new RpcTimeoutError("agent_spawn", 30_000)])(
    "does not call a thread failed whose answer was lost on the way: $name",
    async (error) => {
      // The command itself, which wraps whatever the transport rejects with.
      const { agentSpawn: real } = await vi.importActual<typeof import("#lib/tauri")>("#lib/tauri");
      vi.mocked(agentSpawn).mockImplementationOnce(real);
      vi.stubGlobal("isTauri", true);
      const invoke = vi.spyOn(transport, "invoke").mockRejectedValue(error);
      onTestFinished(() => {
        invoke.mockRestore();
        vi.unstubAllGlobals();
      });
      await expect(startThread(request)).rejects.toThrow(StartUnknownError);
    },
  );

  it("puts a first message that was refused into the thread's box", async () => {
    vi.mocked(agentSendTurn).mockRejectedValueOnce(new Error("The Queue Is Full"));
    await startThread(request);
    await vi.waitFor(() => {
      expect(useCompose.getState().drafts.get(`thread:${thread}`)).toBe(request.prompt);
    });
    expect(useCompose.getState().refusals.get(thread)?.reason).toBe("The Queue Is Full");
  });
});

describe("goOnText", () => {
  it("holds the request, what was never sent and the branch, and says that a request is cut", () => {
    const all = {
      request: "Fix it",
      isCut: true,
      unsent: ["", "Then test"],
      branch: "swarm/tides",
    };
    expect(goOnText(all)).toBe(
      [
        "Fix it",
        "The message above is only the beginning of what was written.",
        "Then test",
        "The work so far is on the branch swarm/tides.",
      ].join("\n\n"),
    );
    expect(goOnText({ request: null, isCut: false, unsent: [], branch: null })).toBe("");
    const refused = { request: "Fix it", isCut: false, unsent: ["Fix it"], branch: null };
    expect(goOnText(refused)).toBe("Fix it");
  });
});
