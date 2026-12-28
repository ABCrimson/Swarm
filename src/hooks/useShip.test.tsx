import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { act, renderHook } from "@testing-library/react";
import { Activity } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INITIAL_SHIP_SNAPSHOT, type ShipSnapshot, shipReducer, useShip } from "#hooks/useShip";
import type { DomainEvent } from "#lib/event-bus";
import { EVENT_PAYLOAD_SCHEMAS } from "#lib/event-payloads";
import { ShipCommandError } from "#lib/tauri";
import { RpcConnectionLostError, rpcDeadlineMs } from "#lib/transport";
import { useCompose } from "#store/compose";
import type { CommitOutcome, PushOutcome, ShipContext, ShipPreflight } from "#store/types";

// ── Mocks ─────────────────────────────────────────────

type Handler = (e: DomainEvent) => void;

const handlers = new Map<string, Set<Handler>>();
let seq = 0;

/** Mirrors the event bus: a `ship_progress` payload reaches handlers only if it passes its schema. */
function emit(type: string, payload: unknown): void {
  if (type === "ship_progress") {
    const parsed = EVENT_PAYLOAD_SCHEMAS.ship_progress.safeParse(payload);
    if (!parsed.success) return;
    payload = parsed.data;
  }
  const e: DomainEvent = { seq: ++seq, ts: Date.now(), type, payload };
  for (const h of handlers.get(type) ?? []) h(e);
  for (const h of handlers.get("*") ?? []) h(e);
}

vi.mock(import("#lib/event-bus"), () => ({
  onEvent: (type: string, handler: Handler) => {
    const set = handlers.get(type) ?? new Set<Handler>();
    handlers.set(type, set);
    set.add(handler);
    return () => {
      set.delete(handler);
    };
  },
}));

const mockGitShipPreflight = vi.fn<(workerId: string, mode?: string) => Promise<ShipPreflight>>();
const mockGitStageCommit = vi.fn();
const mockGitPush = vi.fn();
const mockShipCompareUrl = vi.fn();
const mockShipContext = vi.fn<(workerId: string) => Promise<ShipContext>>();
/** Desktop (true, the default) or the browser build served by swarmd (false). */
const mockIsTauri = vi.fn<() => boolean>();

vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  gitShipPreflight: (...args) => mockGitShipPreflight(...args),
  gitStageCommit: (...args) => mockGitStageCommit(...args),
  gitPush: (...args) => mockGitPush(...args),
  shipCompareUrl: (...args) => mockShipCompareUrl(...args),
  shipContext: (...args) => mockShipContext(...args),
  isTauri: () => mockIsTauri(),
}));

const mockGenerateCausalProse =
  vi.fn<(input: unknown, model: string, signal?: AbortSignal) => Promise<string>>();

vi.mock(import("#lib/ship-causal"), async (importOriginal) => ({
  ...(await importOriginal()),
  generateCausalProse: (...args) => mockGenerateCausalProse(...args),
}));

// ── Fixtures ──────────────────────────────────────────

const WORKER_ID = "11111111-2222-4333-8444-555555555555";
const COMPARE_URL = "https://github.com/example/repo/compare/main...swarm/agent-abcd1234";

function makePreflight(overrides: Partial<ShipPreflight> = {}): ShipPreflight {
  return {
    workerId: WORKER_ID,
    branch: "swarm/agent-abcd1234",
    baseBranch: "main",
    remote: "https://github.com/example/repo.git",
    host: "github.com",
    hostSupportsCompare: true,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: ["src/main.ts"],
    untracked: [],
    skipped: [],
    diffStat: { filesChanged: 1, insertions: 5, deletions: 1 },
    canShip: true,
    blockers: [],
    ...overrides,
  };
}

function makeContext(overrides: Partial<ShipContext> = {}): ShipContext {
  return {
    workerId: WORKER_ID,
    seqFrom: 0,
    seqTo: 0,
    turns: [],
    commits: [],
    omittedTurnCount: 0,
    eventsTruncated: false,
    hasUncapturedWebviewActivity: false,
    ...overrides,
  };
}

function makeCommitOutcome(overrides: Partial<CommitOutcome> = {}): CommitOutcome {
  return {
    sha: "deadbeefcafef00d",
    filesChanged: 1,
    insertions: 5,
    deletions: 1,
    seqFrom: 0,
    seqTo: 10,
    skipped: [],
    ...overrides,
  };
}

function makePushOutcome(overrides: Partial<PushOutcome> = {}): PushOutcome {
  return { pushedRef: "origin/swarm/agent-abcd1234", sha: "deadbeefcafef00d", ...overrides };
}

function nothingToCommitError(): ShipCommandError {
  return new ShipCommandError({
    kind: "nothingToCommit",
    message: "The Working Tree Matches HEAD — Make A Change, Then Refresh Preflight.",
    remedy: null,
    output: null,
  });
}

function pushRejectedError(): ShipCommandError {
  return new ShipCommandError({
    kind: "pushRejected",
    message: "`origin` Has Commits This Branch Doesn't.",
    remedy: "fetchAndRebase",
    output: " ! [rejected]        swarm/agent-abcd1234 -> swarm/agent-abcd1234 (non-fast-forward)",
  });
}

/** The lead for a failure that is not a typed `ShipError`. */
const REQUEST_FAILED_LEAD =
  "The Ship Request Failed, And Ship Cannot Tell Whether Git Ran — Refresh Preflight To See What Landed, Then Ship Again.";

/** Resolves a `(workerId, shipId, …)` mock after emitting that ship's `ship_settled` receipt. */
function settlesWith<T>(value: T) {
  return async (workerId: string, shipId: string): Promise<T> => {
    emit("ship_settled", { shipId, workerId });
    return value;
  };
}

async function renderPreviewing() {
  const hook = renderHook(() => useShip(WORKER_ID));
  await act(async () => {
    await hook.result.current.runPreflight();
  });
  return hook;
}

beforeEach(() => {
  handlers.clear();
  mockShipContext.mockResolvedValue(makeContext());
  mockIsTauri.mockReturnValue(true);
});

afterEach(() => {
  handlers.clear();
  vi.useRealTimers();
});

describe("shipReducer", () => {
  it("seeds the deterministic message on the first preflight but never overwrites an edit", () => {
    const seeded = shipReducer(INITIAL_SHIP_SNAPSHOT, {
      type: "preflightLoaded",
      preflight: makePreflight(),
    });
    expect(seeded.state).toBe("previewing");
    expect(seeded.message).toMatch(/^feat: update src\/main\.ts/);

    const edited = shipReducer(seeded, { type: "messageChanged", message: "fix: my words" });
    const reloaded = shipReducer(edited, { type: "preflightLoaded", preflight: makePreflight() });
    expect(reloaded.message).toBe("fix: my words");
  });

  it("regenerates an unedited message for the mode a refresh was fetched for", () => {
    const preflight = makePreflight({ staged: ["a.ts"], unstaged: ["b.ts"] });
    const loaded = shipReducer(INITIAL_SHIP_SNAPSHOT, { type: "preflightLoaded", preflight });
    expect(loaded.message).toContain("b.ts");

    const toggled = shipReducer(loaded, { type: "modeChanged", mode: "staged" });
    const refreshed = shipReducer(toggled, {
      type: "preflightRefreshed",
      preflight,
      mode: "staged",
    });
    expect(refreshed.message).toContain("a.ts");
    expect(refreshed.message).not.toContain("b.ts");
  });

  it("keeps an edited message through a refresh", () => {
    const loaded = shipReducer(INITIAL_SHIP_SNAPSHOT, {
      type: "preflightLoaded",
      preflight: makePreflight(),
    });
    const edited = shipReducer(loaded, { type: "messageChanged", message: "fix: my words" });
    const refreshed = shipReducer(edited, {
      type: "preflightRefreshed",
      preflight: makePreflight({ unstaged: ["other.ts"] }),
      mode: "all",
    });
    expect(refreshed.message).toBe("fix: my words");
  });

  it("keeps the generated message when a refresh finds nothing left to commit", () => {
    const loaded = shipReducer(INITIAL_SHIP_SNAPSHOT, {
      type: "preflightLoaded",
      preflight: makePreflight(),
    });
    const refreshed = shipReducer(loaded, {
      type: "preflightRefreshed",
      preflight: makePreflight({ unstaged: [], ahead: 1 }),
      mode: "all",
    });
    expect(refreshed.message).toBe(loaded.message);
  });

  it("regenerates an unedited message for the next ship's files after a reset", () => {
    const loaded = shipReducer(INITIAL_SHIP_SNAPSHOT, {
      type: "preflightLoaded",
      preflight: makePreflight(),
    });
    const next = shipReducer(shipReducer(loaded, { type: "reset" }), {
      type: "preflightLoaded",
      preflight: makePreflight({ unstaged: ["next.ts"] }),
    });
    expect(next.message).toContain("next.ts");
    expect(next.message).not.toContain("src/main.ts");
  });

  it("drops a refreshed preflight fetched for a mode the user has since left (B3)", () => {
    const previewing: ShipSnapshot = {
      ...INITIAL_SHIP_SNAPSHOT,
      state: "previewing",
      mode: "staged",
      preflight: makePreflight({ staged: ["a.ts"] }),
    };
    const stale = shipReducer(previewing, {
      type: "preflightRefreshed",
      preflight: makePreflight({ unstaged: ["b.ts"] }),
      mode: "all",
    });
    expect(stale).toBe(previewing);

    const current = shipReducer(previewing, {
      type: "preflightRefreshed",
      preflight: makePreflight({ staged: ["a.ts", "c.ts"] }),
      mode: "staged",
    });
    expect(current.preflight?.staged).toEqual(["a.ts", "c.ts"]);
  });

  it("keeps the previous prose when a regenerate fails", () => {
    const ready = shipReducer(INITIAL_SHIP_SNAPSHOT, { type: "proseReady", prose: "Kept." });
    const failed = shipReducer(ready, { type: "proseFailed", reason: "Network Connection Failed" });
    expect(failed.aiProse).toBe("Kept.");
    expect(failed.aiProseState).toBe("failed");
    expect(failed.aiProseError).toBe("Network Connection Failed");
    expect(shipReducer(failed, { type: "proseStarted" }).aiProseError).toBeNull();
  });

  it("returns to idle with the previous prose and no error when a generation is cancelled", () => {
    const generating: ShipSnapshot = {
      ...INITIAL_SHIP_SNAPSHOT,
      aiProse: "x",
      aiProseState: "generating",
    };
    const cancelled = shipReducer(generating, { type: "proseCancelled" });
    expect(cancelled.aiProse).toBe("x");
    expect(cancelled.aiProseState).toBe("idle");
    expect(cancelled.aiProseError).toBeNull();
  });

  it("reset returns to the initial snapshot but keeps message and mode", () => {
    const busy: ShipSnapshot = {
      ...INITIAL_SHIP_SNAPSHOT,
      state: "settled",
      message: "feat: x",
      mode: "staged",
      preflight: makePreflight(),
      result: { commitSha: "abc" },
      contextState: "ready",
      context: makeContext(),
    };
    expect(shipReducer(busy, { type: "reset" })).toEqual({
      ...INITIAL_SHIP_SNAPSHOT,
      message: "feat: x",
      mode: "staged",
    });
  });

  it("actionInterrupted returns a running flow to idle like reset, keeping message and mode but dropping the stale preview", () => {
    const running: ShipSnapshot = {
      ...INITIAL_SHIP_SNAPSHOT,
      state: "running",
      preflight: makePreflight(),
      message: "feat: x",
      progress: [{ step: "Awaiting Confirmation", status: "running", detail: null }],
    };
    expect(shipReducer(running, { type: "actionInterrupted" })).toEqual({
      ...INITIAL_SHIP_SNAPSHOT,
      message: "feat: x",
      mode: "all",
    });
  });
});

describe("useShip", () => {
  it("starts idle and transitions to previewing after a successful preflight, seeding the deterministic message", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());

    const { result } = renderHook(() => useShip(WORKER_ID));
    expect(result.current.state).toBe("idle");

    await act(async () => {
      await result.current.runPreflight();
    });

    expect(result.current.state).toBe("previewing");
    expect(result.current.preflight?.branch).toBe("swarm/agent-abcd1234");
    expect(result.current.message.length).toBeGreaterThan(0);
    expect(mockGitShipPreflight).toHaveBeenCalledWith(WORKER_ID, "all");
    expect(result.current.contextState).toBe("ready");
    expect(result.current.composedBody).toContain("## Causal Record");
  });

  it("transitions to failed when preflight itself rejects", async () => {
    mockGitShipPreflight.mockRejectedValue(
      new ShipCommandError({
        kind: "workerNotFound",
        message: "This Worker No Longer Exists — Select Another Worker To Ship.",
        remedy: null,
        output: null,
      }),
    );

    const { result } = renderHook(() => useShip(WORKER_ID));
    await act(async () => {
      await result.current.runPreflight();
    });

    expect(result.current.state).toBe("failed");
    expect(result.current.error).toStrictEqual({
      kind: "workerNotFound",
      message: "This Worker No Longer Exists — Select Another Worker To Ship.",
      remedy: null,
      output: null,
    });
  });

  // Anything that is not a typed ShipError (a task panic, a missing
  // backend) gets the client's own lead, with its text as the output.
  it("turns an untyped preflight failure into the request-failed lead with the error's text as output", async () => {
    mockGitShipPreflight.mockRejectedValue(new Error("task 7 panicked"));

    const { result } = renderHook(() => useShip(WORKER_ID));
    await act(async () => {
      await result.current.runPreflight();
    });

    expect(result.current.error).toStrictEqual({
      kind: "unknown",
      message: REQUEST_FAILED_LEAD,
      remedy: null,
      output: "task 7 panicked",
    });
  });

  it("gives an untyped failure with no text the request-failed lead and no output", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockRejectedValue(new Error(" \n"));

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitOnly();
    });

    expect(result.current.state).toBe("failed");
    expect(result.current.error).toStrictEqual({
      kind: "unknown",
      message: REQUEST_FAILED_LEAD,
      remedy: null,
      output: null,
    });
  });

  it("reports a failed causal-record fetch as failed (not loading forever), and retryContext recovers", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockShipContext.mockRejectedValueOnce(new Error("event log unavailable"));

    const { result } = await renderPreviewing();
    expect(result.current.state).toBe("previewing");
    expect(result.current.contextState).toBe("failed");
    expect(result.current.context).toBeNull();
    expect(result.current.composedBody).toBeNull();

    await act(async () => {
      await result.current.retryContext();
    });

    expect(result.current.contextState).toBe("ready");
    expect(result.current.context).not.toBeNull();
  });

  it("commitOnly awaits its own ship_settled receipt and reaches settled with the commit sha, without calling push", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockImplementation(settlesWith(makeCommitOutcome()));

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitOnly();
    });

    expect(result.current.state).toBe("settled");
    expect(result.current.result?.commitSha).toBe("deadbeefcafef00d");
    expect(mockGitPush).not.toHaveBeenCalled();
    expect(mockGitStageCommit).toHaveBeenCalledWith(
      WORKER_ID,
      expect.any(String),
      result.current.message,
      "all",
      true,
    );
  });

  it("commitAndPush stages with finalStep=false, then pushes with finalStep=true, and settles with the pushed ref", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    mockGitPush.mockImplementation(settlesWith(makePushOutcome()));

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitAndPush();
    });

    expect(mockGitStageCommit).toHaveBeenCalledWith(
      WORKER_ID,
      expect.any(String),
      expect.any(String),
      "all",
      false,
    );
    expect(mockGitPush).toHaveBeenCalledWith(
      WORKER_ID,
      expect.any(String),
      true,
      "https://github.com/example/repo.git",
    );
    expect(result.current.state).toBe("settled");
    expect(result.current.result?.pushedRef).toBe("origin/swarm/agent-abcd1234");
  });

  // The push is bound to the origin the preview showed. The real
  // #lib/tauri wrapper runs here, so the assertion is on the IPC payload.
  async function pushThroughTheRealWrapper(): Promise<void> {
    const actual = await vi.importActual<typeof import("#lib/tauri")>("#lib/tauri");
    // The flag the desktop shell injects, so the Tauri transport reaches `invoke`.
    vi.stubGlobal("isTauri", true);
    vi.mocked(tauriInvoke).mockImplementationOnce(async (cmd) => {
      if (cmd === "git_push") return makePushOutcome();
      throw new Error(`unexpected ${cmd}`);
    });
    mockGitPush.mockImplementation(
      async (
        workerId: string,
        shipId: string,
        finalStep: boolean,
        expectedRemote?: string | null,
      ) => {
        const outcome = await actual.gitPush(workerId, shipId, finalStep, expectedRemote);
        if (finalStep) emit("ship_settled", { shipId, workerId });
        return outcome;
      },
    );
  }

  it("commitAndPush sends the previewed remote as git_push's expectedRemote", async () => {
    mockGitShipPreflight.mockResolvedValue(
      makePreflight({ remote: "https://github.com/example/previewed.git" }),
    );
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    await pushThroughTheRealWrapper();

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitAndPush();
    });

    expect(result.current.state).toBe("settled");
    expect(tauriInvoke).toHaveBeenCalledExactlyOnceWith(
      "git_push",
      expect.objectContaining({
        finalStep: true,
        expectedRemote: "https://github.com/example/previewed.git",
      }),
    );
  });

  it("commitPushAndOpenCompare sends the previewed remote as git_push's expectedRemote", async () => {
    mockGitShipPreflight.mockResolvedValue(
      makePreflight({ remote: "https://github.com/example/previewed.git" }),
    );
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    mockShipCompareUrl.mockImplementation(settlesWith(COMPARE_URL));
    await pushThroughTheRealWrapper();

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitPushAndOpenCompare();
    });

    expect(result.current.state).toBe("settled");
    expect(tauriInvoke).toHaveBeenCalledExactlyOnceWith(
      "git_push",
      expect.objectContaining({
        finalStep: false,
        expectedRemote: "https://github.com/example/previewed.git",
      }),
    );
  });

  it("surfaces a push failure as the backend's typed ShipError (kind and remedy) and never calls shipCompareUrl", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    mockGitPush.mockRejectedValue(pushRejectedError());

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitPushAndOpenCompare();
    });

    expect(result.current.state).toBe("failed");
    expect(result.current.error?.kind).toBe("pushRejected");
    expect(result.current.error?.remedy).toBe("fetchAndRebase");
    expect(mockShipCompareUrl).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("refreshes preflight after a failed action, so a retry after commit-landed-then-push-failed recovers (B2)", async () => {
    // Preflight #1: dirty tree, nothing unpushed. Preflight #2 (the
    // silent refresh after the failed push): the commit landed, so the
    // tree is clean and one commit is unpushed.
    mockGitShipPreflight
      .mockResolvedValueOnce(makePreflight({ ahead: 0 }))
      .mockResolvedValueOnce(makePreflight({ ahead: 1, unstaged: [] }));
    mockGitStageCommit
      .mockResolvedValueOnce(makeCommitOutcome())
      .mockRejectedValueOnce(nothingToCommitError());
    mockGitPush
      .mockRejectedValueOnce(pushRejectedError())
      .mockImplementationOnce(settlesWith(makePushOutcome()));

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitAndPush();
    });

    expect(result.current.state).toBe("failed");
    expect(result.current.error?.kind).toBe("pushRejected");
    expect(mockGitShipPreflight).toHaveBeenCalledTimes(2);
    expect(result.current.preflight?.ahead).toBe(1);

    await act(async () => {
      await result.current.commitAndPush();
    });

    expect(result.current.state).toBe("settled");
    expect(result.current.result?.pushedRef).toBe("origin/swarm/agent-abcd1234");
  });

  it("opens the compare URL only after settling, and an opener failure downgrades to a warning toast without flipping state to failed", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    mockGitPush.mockResolvedValue(makePushOutcome());
    mockShipCompareUrl.mockImplementation(settlesWith(COMPARE_URL));
    vi.mocked(openUrl).mockRejectedValueOnce(new Error("no default browser configured"));

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitPushAndOpenCompare();
    });

    expect(result.current.state).toBe("settled");
    expect(result.current.result?.prUrl).toBe(COMPARE_URL);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(COMPARE_URL);
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      "Shipped, But Could Not Open The Compare Page: no default browser configured",
    );
  });

  it("escapes the opener's error in the warning toast", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    mockGitPush.mockResolvedValue(makePushOutcome());
    mockShipCompareUrl.mockImplementation(settlesWith(COMPARE_URL));
    vi.mocked(openUrl).mockRejectedValueOnce(new Error("no\u202Ebrowser"));

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitPushAndOpenCompare();
    });

    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      String.raw`Shipped, But Could Not Open The Compare Page: no\u202Ebrowser`,
    );
  });

  it("does not open the compare page in the browser build, where the opener has no bridge", async () => {
    mockIsTauri.mockReturnValue(false);
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    mockGitPush.mockResolvedValue(makePushOutcome());
    mockShipCompareUrl.mockImplementation(settlesWith(COMPARE_URL));

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitPushAndOpenCompare();
    });

    expect(result.current.state).toBe("settled");
    expect(result.current.result?.prUrl).toBe(COMPARE_URL);
    expect(openUrl).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("opens the compare page once on the desktop", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    mockGitPush.mockResolvedValue(makePushOutcome());
    mockShipCompareUrl.mockImplementation(settlesWith(COMPARE_URL));

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitPushAndOpenCompare();
    });

    expect(openUrl).toHaveBeenCalledExactlyOnceWith(COMPARE_URL);
  });

  it("sends the composed causal body (and the message title) to shipCompareUrl", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    mockGitPush.mockResolvedValue(makePushOutcome());
    mockShipCompareUrl.mockImplementation(settlesWith(COMPARE_URL));

    const { result } = await renderPreviewing();
    act(() => {
      result.current.setMessage("feat: title line\n\nbody line");
    });
    await act(async () => {
      await result.current.commitPushAndOpenCompare();
    });

    expect(mockShipCompareUrl).toHaveBeenCalledWith(
      WORKER_ID,
      expect.any(String),
      "feat: title line",
      expect.stringContaining("## Causal Record"),
    );
  });

  it("collects live ship_progress rows scoped to this worker's shipId, ignoring malformed payloads", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockImplementation(async (workerId: string, shipId: string) => {
      emit("ship_progress", {
        shipId,
        workerId,
        step: "staging",
        status: "ok",
        detail: "0 Skipped",
      });
      emit("ship_progress", { shipId, workerId, step: "commit", status: "ok", detail: null });
      // A different ship, and a payload that fails validation, never leak in.
      emit("ship_progress", {
        shipId: crypto.randomUUID(),
        workerId,
        step: "commit",
        status: "error",
      });
      emit("ship_progress", { shipId, workerId, step: "push", status: "exploded" });
      emit("ship_settled", { shipId, workerId });
      return makeCommitOutcome();
    });

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitOnly();
    });

    expect(result.current.progress).toEqual([
      { step: "staging", status: "ok", detail: "0 Skipped" },
      { step: "commit", status: "ok", detail: null },
    ]);
  });

  it("DIRECTIVE: the in-flight guard prevents a double-click from double-committing", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    const commit = Promise.withResolvers<CommitOutcome>();
    let capturedShipId = "";
    mockGitStageCommit.mockImplementation((_workerId: string, shipId: string) => {
      capturedShipId = shipId;
      return commit.promise;
    });

    const { result } = await renderPreviewing();

    // Two calls back to back, before the first can resolve — a
    // double-click landing before React re-renders to disable the button.
    let calls: Promise<void>[] = [];
    act(() => {
      calls = [result.current.commitOnly(), result.current.commitOnly()];
    });
    expect(mockGitStageCommit).toHaveBeenCalledTimes(1);

    await act(async () => {
      commit.resolve(makeCommitOutcome());
      emit("ship_settled", { shipId: capturedShipId, workerId: WORKER_ID });
      await Promise.all(calls);
    });

    expect(mockGitStageCommit).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe("settled");
  });

  it("reset() returns to idle and clears preflight/progress/error/result without touching message/mode", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockImplementation(settlesWith(makeCommitOutcome()));

    const { result } = await renderPreviewing();
    const seededMessage = result.current.message;
    await act(async () => {
      result.current.setMode("staged");
      await Promise.resolve();
    });
    await act(async () => {
      await result.current.commitOnly();
    });
    expect(result.current.state).toBe("settled");

    act(() => {
      result.current.reset();
    });

    expect(result.current.state).toBe("idle");
    expect(result.current.preflight).toBeNull();
    expect(result.current.result).toBeNull();
    expect(result.current.progress).toEqual([]);
    expect(result.current.message).toBe(seededMessage);
    expect(result.current.mode).toBe("staged");
  });

  // ── B1: a receipt may land up to 30 s after the final reply ──

  it("DIRECTIVE (B1): a ship_settled receipt that lands about 6 s after the push reply, inside the 30 s allowance, settles success", async () => {
    vi.useFakeTimers();
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    // gitPush resolves quickly, but the receipt EVENT arrives later on
    // its own transport path — the real-world race B1 describes.
    mockGitPush.mockResolvedValue(makePushOutcome());

    const { result } = await renderPreviewing();

    let actionPromise: Promise<void> = Promise.resolve();
    act(() => {
      actionPromise = result.current.commitAndPush();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const shipId = mockGitPush.mock.calls[0]?.[1] as string;
    expect(shipId).toBeTruthy();

    // Still inside the allowance: the flow keeps waiting for the receipt.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5900);
    });
    expect(result.current.state).toBe("running");

    await act(async () => {
      emit("ship_settled", { shipId, workerId: WORKER_ID });
      await vi.advanceTimersByTimeAsync(0);
      await actionPromise;
    });

    expect(result.current.state).toBe("settled");
  });

  it("DIRECTIVE (B1): a push slower than 30 s whose receipt arrives with its response settles success", async () => {
    vi.useFakeTimers();
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    const push = Promise.withResolvers<ReturnType<typeof makePushOutcome>>();
    mockGitPush.mockReturnValue(push.promise);

    const { result } = await renderPreviewing();

    let actionPromise: Promise<void> = Promise.resolve();
    act(() => {
      actionPromise = result.current.commitAndPush();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const shipId = mockGitPush.mock.calls[0]?.[1] as string;

    // The receipt clock must not run while the invoke is still in flight.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(result.current.state).toBe("running");

    await act(async () => {
      emit("ship_settled", { shipId, workerId: WORKER_ID });
      push.resolve(makePushOutcome());
      await vi.advanceTimersByTimeAsync(0);
      await actionPromise;
    });

    expect(result.current.state).toBe("settled");
  });

  it("an ok reply whose receipt is still missing after 30 s is awaiting confirmation, then settles with the reply's result when the receipt lands", async () => {
    vi.useFakeTimers();
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    mockGitPush.mockResolvedValue(makePushOutcome());

    const { result } = await renderPreviewing();

    let actionPromise: Promise<void> = Promise.resolve();
    act(() => {
      actionPromise = result.current.commitAndPush();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    const shipId = mockGitPush.mock.calls[0]?.[1] as string;

    expect(result.current.state).toBe("running");
    expect(result.current.error).toBeNull();
    expect(result.current.progress.at(-1)).toMatchObject({
      step: "Awaiting Confirmation",
      status: "running",
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
      emit("ship_settled", {
        shipId,
        workerId: WORKER_ID,
        commitSha: null,
        pushedRef: null,
        prUrl: null,
        status: "ok",
        error: null,
      });
      await vi.advanceTimersByTimeAsync(0);
      await actionPromise;
    });

    expect(result.current.state).toBe("settled");
    expect(result.current.result).toEqual({
      commitSha: "deadbeefcafef00d",
      pushedRef: "origin/swarm/agent-abcd1234",
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("an ok reply with no receipt returns to idle at 30 s + rpcDeadlineMs of the final step, with a warning and never a failure", async () => {
    vi.useFakeTimers();
    const { rpcDeadlineMs } = await import("#lib/transport");
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    mockGitPush.mockResolvedValue(makePushOutcome());

    const { result } = await renderPreviewing();

    let actionPromise: Promise<void> = Promise.resolve();
    act(() => {
      actionPromise = result.current.commitAndPush();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000 + rpcDeadlineMs("git_push") - 1);
    });
    expect(result.current.state).toBe("running");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await actionPromise;
    });

    expect(result.current.state).toBe("idle");
    expect(result.current.preflight).toBeNull();
    expect(result.current.error).toBeNull();
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("an ok reply followed by an error receipt fails with the receipt's error", async () => {
    vi.useFakeTimers();
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
    mockGitPush.mockResolvedValue(makePushOutcome());

    const { result } = await renderPreviewing();

    let actionPromise: Promise<void> = Promise.resolve();
    act(() => {
      actionPromise = result.current.commitAndPush();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    const shipId = mockGitPush.mock.calls[0]?.[1] as string;
    const rejected = pushRejectedError().shipError;

    await act(async () => {
      emit("ship_settled", {
        shipId,
        workerId: WORKER_ID,
        status: "error",
        error: rejected,
      });
      await vi.advanceTimersByTimeAsync(0);
      await actionPromise;
    });

    expect(result.current.state).toBe("failed");
    expect(result.current.error).toEqual(rejected);
  });

  // ── B2: NothingToCommit recovery when there's already unpushed work ──

  it("DIRECTIVE (B2): commit-only, then commitAndPush on a clean tree with ahead=1 → push runs and settles success (no re-staging)", async () => {
    mockGitShipPreflight
      .mockResolvedValueOnce(makePreflight({ ahead: 0 }))
      .mockResolvedValueOnce(makePreflight({ ahead: 1, staged: [], unstaged: [], untracked: [] }));
    mockGitStageCommit
      .mockImplementationOnce(settlesWith(makeCommitOutcome()))
      .mockRejectedValueOnce(nothingToCommitError());
    mockGitPush.mockImplementation(settlesWith(makePushOutcome()));

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitOnly();
    });
    expect(result.current.state).toBe("settled");
    expect(mockGitPush).not.toHaveBeenCalled();

    act(() => {
      result.current.reset();
    });
    await act(async () => {
      await result.current.runPreflight();
    });
    expect(result.current.preflight?.ahead).toBe(1);

    await act(async () => {
      await result.current.commitAndPush();
    });

    expect(mockGitStageCommit).toHaveBeenCalledTimes(2);
    expect(mockGitPush).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe("settled");
    // No fresh commit on the second ship — the sha comes from the push.
    expect(result.current.result?.commitSha).toBe("deadbeefcafef00d");
  });

  it("DIRECTIVE (B2): does NOT recover from NothingToCommit when ahead is 0 — genuinely nothing to ship", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight({ ahead: 0 }));
    mockGitStageCommit.mockRejectedValue(nothingToCommitError());

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitAndPush();
    });

    expect(result.current.state).toBe("failed");
    expect(result.current.error?.kind).toBe("nothingToCommit");
    expect(mockGitPush).not.toHaveBeenCalled();
  });

  // ── AI prose ──

  it("regenerateProse stores the generated prose and folds it into the composed body", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGenerateCausalProse.mockResolvedValue("Tightened the preflight.");

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.regenerateProse();
    });

    expect(result.current.aiProseState).toBe("ready");
    expect(result.current.aiProse).toBe("Tightened the preflight.");
    expect(result.current.composedBody).toContain("Tightened the preflight.");
  });

  it("aborts an in-flight prose stream when the flow unmounts (a worker switch)", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    const pending = Promise.withResolvers<string>();
    mockGenerateCausalProse.mockReturnValue(pending.promise);

    const { result, unmount } = await renderPreviewing();
    act(() => {
      void result.current.regenerateProse();
    });
    const signal = mockGenerateCausalProse.mock.lastCall?.[2];
    expect(signal?.aborted).toBe(false);

    unmount();

    expect(signal?.aborted).toBe(true);
    pending.resolve("");
  });

  it("treats hiding the flow mid-generation as a cancel, and generates again once shown", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGenerateCausalProse.mockImplementation(
      (_input, _model, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("Request Cancelled")));
        }),
    );
    let mode: "visible" | "hidden" = "visible";
    const { result, rerender } = renderHook(() => useShip(WORKER_ID), {
      wrapper: ({ children }) => <Activity mode={mode}>{children}</Activity>,
    });
    await act(async () => {
      await result.current.runPreflight();
    });
    act(() => {
      void result.current.regenerateProse();
    });
    expect(result.current.aiProseState).toBe("generating");

    mode = "hidden";
    await act(async () => rerender());
    expect(mockGenerateCausalProse.mock.lastCall?.[2]?.aborted).toBe(true);
    mode = "visible";
    await act(async () => rerender());

    expect(result.current.aiProseState).toBe("idle");
    expect(result.current.aiProseError).toBeNull();

    act(() => {
      void result.current.regenerateProse();
    });
    expect(mockGenerateCausalProse).toHaveBeenCalledTimes(2);
    expect(mockGenerateCausalProse.mock.lastCall?.[2]?.aborted).toBe(false);
  });

  // ── B3: mode toggle refetches preflight for the new mode ─────────

  it("DIRECTIVE (B3): switching staging mode while previewing refetches preflight for that mode", async () => {
    mockGitShipPreflight
      .mockResolvedValueOnce(makePreflight({ staged: ["a.env"] }))
      .mockResolvedValueOnce(
        makePreflight({
          staged: ["a.env"],
          skipped: [{ path: "a.env", reason: "Skipped — Looks Like A Credential" }],
        }),
      );

    const { result } = await renderPreviewing();
    expect(mockGitShipPreflight).toHaveBeenNthCalledWith(1, WORKER_ID, "all");

    await act(async () => {
      result.current.setMode("staged");
      await Promise.resolve();
    });

    expect(mockGitShipPreflight).toHaveBeenNthCalledWith(2, WORKER_ID, "staged");
    expect(result.current.mode).toBe("staged");
    expect(result.current.preflight?.skipped).toHaveLength(1);
  });

  it("toasts and keeps the previous preview when a mode-switch refetch fails", async () => {
    mockGitShipPreflight
      .mockResolvedValueOnce(makePreflight())
      .mockRejectedValueOnce(new Error("boom"));

    const { result } = await renderPreviewing();
    const before = result.current.preflight;

    await act(async () => {
      result.current.setMode("staged");
      await Promise.resolve();
      await Promise.resolve();
    });

    // An untyped failure toasts its own text, not the client's lead for a ship request.
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Could Not Refresh The Preview: boom",
      undefined,
    );
    expect(result.current.preflight).toBe(before);
  });

  // `shipCommand` turns a null or undefined rejection into a blank Error.
  it.each([
    ["a blank", ""],
    ["an all-blank", " \n"],
  ])("toasts a failed refresh with %s reason without a colon", async (_name, message) => {
    mockGitShipPreflight
      .mockResolvedValueOnce(makePreflight())
      .mockRejectedValueOnce(new Error(message, { cause: null }));

    const { result } = await renderPreviewing();
    await act(async () => {
      result.current.setMode("staged");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Could Not Refresh The Preview.",
      undefined,
    );
  });

  // A toast cannot scroll or be copied from, and newlines escape to a literal
  // \n: it shows git's first non-blank line, cut at 200 characters, with an
  // ellipsis when anything was left out, and stays up 10 s instead of 4.
  it.each([
    ["one line", "fatal: unable to read tree 4b825dc6", "fatal: unable to read tree 4b825dc6"],
    [
      "several lines after blank ones",
      "\n   \r\nerror: src/a.ts: lint failed\nerror: src/b.ts: lint failed\n",
      "error: src/a.ts: lint failed…",
    ],
    ["one long line", `remote: ${"x".repeat(300)}`, `remote: ${"x".repeat(192)}…`],
    // Cut by code point, so no surrogate half is left, and escaped after the cut.
    [
      "a long line of astral characters and an RLO",
      `${String.fromCodePoint(0x202e)}${String.fromCodePoint(0x1f600).repeat(250)}`,
      `\\u202E${String.fromCodePoint(0x1f600).repeat(199)}…`,
    ],
  ])(
    "toasts a failed refresh's lead with the first line of git's output (%s) for 10 s",
    async (_name, output, description) => {
      mockGitShipPreflight.mockResolvedValueOnce(makePreflight()).mockRejectedValueOnce(
        new ShipCommandError({
          kind: "unknown",
          message:
            "A Git Command Failed Before Ship Finished — Refresh Preflight To See What Landed, Then Ship Again.",
          remedy: null,
          output,
        }),
      );

      const { result } = await renderPreviewing();
      await act(async () => {
        result.current.setMode("staged");
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        "Could Not Refresh The Preview: A Git Command Failed Before Ship Finished — Refresh Preflight To See What Landed, Then Ship Again.",
        { description, duration: 10_000 },
      );
    },
  );

  it("toasts a failed refresh whose output is all blank without a description", async () => {
    mockGitShipPreflight
      .mockResolvedValueOnce(makePreflight())
      .mockRejectedValueOnce(
        new ShipCommandError({ kind: "unknown", message: "L.", remedy: null, output: " \n\t\n" }),
      );

    const { result } = await renderPreviewing();
    await act(async () => {
      result.current.setMode("staged");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Could Not Refresh The Preview: L.",
      undefined,
    );
  });

  it.each([
    [
      "`git status` Ran Longer Than 30 Seconds And Was Stopped — Refresh Preflight To See What Landed, Then Ship Again.",
      "git status Ran Longer Than 30 Seconds And Was Stopped — Refresh Preflight To See What Landed, Then Ship Again.",
    ],
    // Git allows a backtick inside a branch name; it stays in the name.
    [
      "Branch `release/v1`rc` Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
      "Branch release/v1`rc Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
    ],
    [
      "Branch `release/fix`.v2` Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
      "Branch release/fix`.v2 Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
    ],
    [
      "Branch `feat`,x` Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
      "Branch feat`,x Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
    ],
  ])("drops a failed refresh lead's backticks from the toast: %s", async (message, shown) => {
    mockGitShipPreflight
      .mockResolvedValueOnce(makePreflight())
      .mockRejectedValueOnce(
        new ShipCommandError({ kind: "timeout", message, remedy: null, output: null }),
      );

    const { result } = await renderPreviewing();
    await act(async () => {
      result.current.setMode("staged");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      `Could Not Refresh The Preview: ${shown}`,
      undefined,
    );
  });

  it("escapes the lead a failed refresh toasts", async () => {
    mockGitShipPreflight.mockResolvedValueOnce(makePreflight()).mockRejectedValueOnce(
      new ShipCommandError({
        kind: "unknown",
        message: "a\u202Eb\n",
        remedy: null,
        output: null,
      }),
    );

    const { result } = await renderPreviewing();
    await act(async () => {
      result.current.setMode("staged");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      String.raw`Could Not Refresh The Preview: a\u202Eb\n`,
      undefined,
    );
  });

  it("keeps the action's error as the only message when the refetch after a failed action also fails", async () => {
    mockGitShipPreflight
      .mockResolvedValueOnce(makePreflight())
      .mockRejectedValueOnce(new Error("boom"));
    mockGitStageCommit.mockResolvedValueOnce(makeCommitOutcome());
    mockGitPush.mockRejectedValueOnce(pushRejectedError());

    const { result } = await renderPreviewing();
    await act(async () => {
      await result.current.commitAndPush();
    });

    expect(result.current.state).toBe("failed");
    expect(toast.error).not.toHaveBeenCalled();
  });
});

// ── A lost reply is unknown, never failed (M0.6) ──────

describe("useShip: a lost reply over the daemon", () => {
  /** Starts `start` and lets its first steps run; returns the action promise and the shipId of the first `call`. */
  async function startShip(
    start: () => Promise<void>,
    call: { mock: { calls: unknown[][] } },
  ): Promise<{ action: Promise<void>; shipId: string }> {
    let action: Promise<void> = Promise.resolve();
    act(() => {
      action = start();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    return { action, shipId: call.mock.calls[0]?.[1] as string };
  }

  function receipt(shipId: string, fields: Record<string, unknown>) {
    return {
      shipId,
      workerId: WORKER_ID,
      commitSha: null,
      pushedRef: null,
      prUrl: null,
      status: "ok",
      error: null,
      ...fields,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome());
  });

  it("keeps a push whose reply was lost running, then settles from the replayed receipt", async () => {
    const { RpcConnectionLostError } = await import("#lib/transport");
    mockGitPush.mockRejectedValue(new RpcConnectionLostError("git_push"));
    const { result } = await renderPreviewing();
    const { action, shipId } = await startShip(() => result.current.commitAndPush(), mockGitPush);

    expect(result.current.state).toBe("running");
    expect(result.current.error).toBeNull();
    expect(result.current.progress.at(-1)).toMatchObject({
      step: "Awaiting Confirmation",
      status: "running",
    });

    await act(async () => {
      emit(
        "ship_settled",
        receipt(shipId, { commitSha: "c0ffee", pushedRef: "origin/swarm/x", status: "ok" }),
      );
      await vi.advanceTimersByTimeAsync(0);
      await action;
    });

    expect(result.current.state).toBe("settled");
    expect(result.current.result).toEqual({ commitSha: "c0ffee", pushedRef: "origin/swarm/x" });
    expect(result.current.progress.at(-1)).toMatchObject({
      step: "Awaiting Confirmation",
      status: "ok",
    });
  });

  it("a receipt recorded before the reply was declared lost settles at once", async () => {
    const { RpcConnectionLostError } = await import("#lib/transport");
    const lost = Promise.withResolvers<never>();
    mockGitPush.mockReturnValue(lost.promise);
    const { result } = await renderPreviewing();
    const { action, shipId } = await startShip(() => result.current.commitAndPush(), mockGitPush);

    await act(async () => {
      emit("ship_settled", receipt(shipId, { pushedRef: "origin/swarm/x" }));
      lost.reject(new RpcConnectionLostError("git_push"));
      await vi.advanceTimersByTimeAsync(0);
      await action;
    });

    expect(result.current.state).toBe("settled");
    expect(result.current.result).toEqual({
      commitSha: "deadbeefcafef00d",
      pushedRef: "origin/swarm/x",
    });
  });

  it("a real failure still refreshes the preview quietly", async () => {
    mockGitPush.mockRejectedValue(pushRejectedError());
    const { result } = await renderPreviewing();
    const preflightCalls = mockGitShipPreflight.mock.calls.length;
    const { action } = await startShip(() => result.current.commitAndPush(), mockGitPush);
    await act(async () => {
      await action;
    });

    expect(result.current.state).toBe("failed");
    expect(mockGitShipPreflight.mock.calls.length).toBeGreaterThan(preflightCalls);
  });

  it("fails with the receipt's error when the replayed receipt says the push failed", async () => {
    const { RpcConnectionLostError } = await import("#lib/transport");
    mockGitPush.mockRejectedValue(new RpcConnectionLostError("git_push"));
    const { result } = await renderPreviewing();
    const { action, shipId } = await startShip(() => result.current.commitAndPush(), mockGitPush);
    const rejected = pushRejectedError().shipError;
    const preflightCalls = mockGitShipPreflight.mock.calls.length;

    await act(async () => {
      emit("ship_settled", receipt(shipId, { status: "error", error: rejected }));
      await vi.advanceTimersByTimeAsync(0);
      await action;
    });

    expect(result.current.state).toBe("failed");
    expect(result.current.error).toEqual(rejected);
    expect(mockGitShipPreflight.mock.calls.length).toBeGreaterThan(preflightCalls);
  });

  // A receipt that says the ship failed but carries no error.
  it("fails with the daemon's no-reason lead when the replayed receipt says the push failed without an error", async () => {
    const { RpcConnectionLostError } = await import("#lib/transport");
    mockGitPush.mockRejectedValue(new RpcConnectionLostError("git_push"));
    const { result } = await renderPreviewing();
    const { action, shipId } = await startShip(() => result.current.commitAndPush(), mockGitPush);

    await act(async () => {
      emit("ship_settled", receipt(shipId, { status: "error", error: null }));
      await vi.advanceTimersByTimeAsync(0);
      await action;
    });

    const lead =
      "The Daemon Reported The Ship Failed Without Saying Why — Refresh Preflight To See What Landed.";
    expect(result.current.state).toBe("failed");
    expect(result.current.error).toStrictEqual({
      kind: "unknown",
      message: lead,
      remedy: null,
      output: null,
    });
    expect(result.current.progress.at(-1)).toStrictEqual({
      step: "Awaiting Confirmation",
      status: "error",
      detail: lead,
    });
  });

  // A `ship_settled` row persisted before `output` existed replays without
  // the key; the event bus parses it with `output: null`.
  it("fails with a replayed receipt's error that has no output key, as output null", async () => {
    const { RpcConnectionLostError } = await import("#lib/transport");
    mockGitPush.mockRejectedValue(new RpcConnectionLostError("git_push"));
    const { result } = await renderPreviewing();
    const { action, shipId } = await startShip(() => result.current.commitAndPush(), mockGitPush);
    const oldError = {
      kind: "pushRejected",
      message: "`origin` Has Commits This Branch Doesn't.",
      remedy: "fetchAndRebase",
    };
    const payload = EVENT_PAYLOAD_SCHEMAS.ship_settled.parse(
      receipt(shipId, { status: "error", error: oldError }),
    );

    await act(async () => {
      emit("ship_settled", payload);
      await vi.advanceTimersByTimeAsync(0);
      await action;
    });

    expect(result.current.state).toBe("failed");
    expect(result.current.error).toStrictEqual({ ...oldError, output: null });
  });

  it("a lost commit reply with a commit ok row and no receipt returns to idle (the panel reloads the preview), and a second ship meanwhile does not re-commit", async () => {
    const { RpcTimeoutError, rpcDeadlineMs } = await import("#lib/transport");
    mockGitStageCommit.mockRejectedValue(
      new RpcTimeoutError("git_stage_commit", rpcDeadlineMs("git_stage_commit")),
    );
    const { result } = await renderPreviewing();
    const { action, shipId } = await startShip(
      () => result.current.commitAndPush(),
      mockGitStageCommit,
    );
    const preflightCalls = mockGitShipPreflight.mock.calls.length;

    await act(async () => {
      emit("ship_progress", { shipId, workerId: WORKER_ID, step: "commit", status: "ok" });
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(result.current.state).toBe("running");

    await act(async () => {
      await result.current.commitAndPush();
    });
    expect(mockGitStageCommit).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      await action;
    });

    expect(result.current.state).toBe("idle");
    expect(result.current.preflight).toBeNull();
    expect(result.current.error).toBeNull();
    expect(result.current.progress).toEqual([]);
    // ShipPanel reloads the preview on the transition into idle; the hook
    // itself must not quietly refetch and then claim the preview is fresh.
    expect(mockGitShipPreflight.mock.calls.length).toBe(preflightCalls);
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(vi.mocked(toast.warning).mock.calls[0]?.[0]).not.toMatch(/Is Refreshed/);
    expect(mockGitPush).not.toHaveBeenCalled();
  });

  it("the receipt following the lost call's terminal row still settles the flow", async () => {
    const { RpcTimeoutError, rpcDeadlineMs } = await import("#lib/transport");
    mockGitPush.mockRejectedValue(new RpcTimeoutError("git_push", rpcDeadlineMs("git_push")));
    const { result } = await renderPreviewing();
    const { action, shipId } = await startShip(() => result.current.commitAndPush(), mockGitPush);

    await act(async () => {
      emit("ship_progress", { shipId, workerId: WORKER_ID, step: "push", status: "ok" });
      await vi.advanceTimersByTimeAsync(5_000);
      emit("ship_settled", receipt(shipId, { pushedRef: "origin/swarm/x" }));
      await vi.advanceTimersByTimeAsync(0);
      await action;
    });

    expect(result.current.state).toBe("settled");
  });

  it("a lost reply with no events stays running until rpcDeadlineMs, then returns to idle, never failed", async () => {
    const { RpcConnectionLostError, rpcDeadlineMs } = await import("#lib/transport");
    mockGitPush.mockRejectedValue(new RpcConnectionLostError("git_push"));
    const { result } = await renderPreviewing();
    const { action } = await startShip(() => result.current.commitAndPush(), mockGitPush);
    const preflightCalls = mockGitShipPreflight.mock.calls.length;
    const deadline = rpcDeadlineMs("git_push");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(deadline - 1);
    });
    expect(result.current.state).toBe("running");
    expect(mockGitShipPreflight.mock.calls.length).toBe(preflightCalls);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await action;
    });

    expect(result.current.state).toBe("idle");
    expect(result.current.preflight).toBeNull();
    expect(result.current.error).toBeNull();
    expect(mockGitShipPreflight.mock.calls.length).toBe(preflightCalls);
    expect(toast.warning).toHaveBeenCalledOnce();
  });

  it("opens the compare page from a receipt that settled a lost compare reply, only on the desktop", async () => {
    const { RpcConnectionLostError } = await import("#lib/transport");
    mockGitPush.mockResolvedValue(makePushOutcome());
    mockShipCompareUrl.mockRejectedValue(new RpcConnectionLostError("ship_compare_url"));
    const { result } = await renderPreviewing();
    const { action, shipId } = await startShip(
      () => result.current.commitPushAndOpenCompare(),
      mockShipCompareUrl,
    );

    await act(async () => {
      emit("ship_settled", receipt(shipId, { prUrl: COMPARE_URL }));
      await vi.advanceTimersByTimeAsync(0);
      await action;
    });

    expect(result.current.state).toBe("settled");
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(COMPARE_URL);
  });

  it("a healthy 45-second push settles, so the hook imposes no 30 s limit of its own", async () => {
    const push = Promise.withResolvers<ReturnType<typeof makePushOutcome>>();
    mockGitPush.mockReturnValue(push.promise);
    const { result } = await renderPreviewing();
    const { action, shipId } = await startShip(() => result.current.commitAndPush(), mockGitPush);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(result.current.state).toBe("running");
    expect(result.current.progress.some((row) => row.step === "Awaiting Confirmation")).toBe(false);

    await act(async () => {
      emit("ship_settled", receipt(shipId, { pushedRef: "origin/swarm/agent-abcd1234" }));
      push.resolve(makePushOutcome());
      await vi.advanceTimersByTimeAsync(0);
      await action;
    });

    expect(result.current.state).toBe("settled");
    expect(result.current.result).toEqual({
      commitSha: "deadbeefcafef00d",
      pushedRef: "origin/swarm/agent-abcd1234",
    });
  });

  it("F3: a ship started while a lost reply is unreconciled says so instead of doing nothing", async () => {
    const { RpcConnectionLostError, rpcDeadlineMs } = await import("#lib/transport");
    mockGitPush.mockRejectedValue(new RpcConnectionLostError("git_push"));
    const { result } = await renderPreviewing();
    const { action } = await startShip(() => result.current.commitAndPush(), mockGitPush);

    await act(async () => {
      await result.current.commitAndPush();
    });

    expect(toast.info).toHaveBeenCalledOnce();
    expect(vi.mocked(toast.info).mock.calls[0]?.[0]).toMatch(/Awaiting/);
    expect(mockGitStageCommit).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(rpcDeadlineMs("git_push"));
      await action;
    });
  });

  it("F3: a plain double-click on a running ship stays silent", async () => {
    const push = Promise.withResolvers<ReturnType<typeof makePushOutcome>>();
    mockGitPush.mockReturnValue(push.promise);
    const { result } = await renderPreviewing();
    const { action, shipId } = await startShip(() => result.current.commitAndPush(), mockGitPush);

    await act(async () => {
      await result.current.commitAndPush();
    });

    expect(toast.info).not.toHaveBeenCalled();
    expect(mockGitStageCommit).toHaveBeenCalledTimes(1);

    await act(async () => {
      emit("ship_settled", receipt(shipId, {}));
      push.resolve(makePushOutcome());
      await vi.advanceTimersByTimeAsync(0);
      await action;
    });
  });

  it("a command's own error is still a real failure, not an unknown outcome", async () => {
    mockGitPush.mockRejectedValue(pushRejectedError());
    const { result } = await renderPreviewing();
    const { action } = await startShip(() => result.current.commitAndPush(), mockGitPush);
    await act(async () => {
      await action;
    });

    expect(result.current.state).toBe("failed");
    expect(result.current.error?.kind).toBe("pushRejected");
  });
});

describe("a ship beside the page that shows it", () => {
  type Shown = NonNullable<NonNullable<Parameters<typeof useShip>[1]>["shown"]>;
  const read = vi.fn<() => Promise<void>>();
  const KEY = `ship:${WORKER_ID}` as const;
  const typed = () => useCompose.getState().drafts.get(KEY);
  const waiting = { sha: "beef", subject: "wip", message: "wip\n\nmore", files: 1, withheld: [] };

  function page(over: Partial<ShipPreflight> = {}, mode: Shown["mode"] = "all"): Shown {
    const facts = { seal: "s1", headSha: "beef", branch: "swarm/x", unpushed: [] };
    return { preflight: makePreflight({ ...facts, ...over }), mode, read };
  }

  /** The hook beside a page that shows this preflight. */
  async function beside(over: Partial<ShipPreflight> = {}, workerId = WORKER_ID) {
    const hook = renderHook((props: { shown: Shown }) => useShip(workerId, props), {
      initialProps: { shown: page(over) },
    });
    await act(async () => {});
    return hook;
  }

  /** A push that ends when it is told to. */
  function heldPush() {
    const { promise, resolve } = Promise.withResolvers<void>();
    mockGitPush.mockImplementation(async (workerId: string, shipId: string) => {
      await promise;
      return settlesWith(makePushOutcome())(workerId, shipId);
    });
    return resolve;
  }

  beforeEach(() => {
    localStorage.clear();
    useCompose.setState({ drafts: new Map() });
    read.mockResolvedValue();
    mockGitStageCommit.mockResolvedValue(makeCommitOutcome({ sha: "c0ffee", asShown: true }));
    mockGitPush.mockImplementation(settlesWith(makePushOutcome()));
  });

  it("hands back the seal that is on the screen, and names what it is about to push", async () => {
    const { result } = await beside();
    expect(result.current.shipId).toBeNull();
    await act(() => result.current.commitAndPush());
    expect(mockGitStageCommit.mock.lastCall?.at(-1)).toBe("s1");
    expect(mockGitPush.mock.lastCall?.at(-1)).toEqual({ branch: "swarm/x", sha: "c0ffee" });
    expect(result.current.state).toBe("settled");
    expect(result.current.shipId).toBe(mockGitPush.mock.lastCall?.[1]);
    expect(read).toHaveBeenCalledOnce();
    act(() => result.current.reset());
    expect(result.current.shipId).toBeNull();
  });

  it("asks for no preflight of its own, and sends no seal that was read behind the screen", async () => {
    const { result } = await beside();
    mockGitShipPreflight.mockResolvedValue(makePreflight({ seal: "s2" }));
    mockGitPush.mockRejectedValue(pushRejectedError());
    await act(() => result.current.commitAndPush());
    expect(result.current.state).toBe("failed");
    await act(() => result.current.commitAndPush());
    expect(mockGitStageCommit.mock.calls.map((call) => call.at(-1))).toEqual(["s1", "s1"]);
    await act(() => result.current.runPreflight());
    act(() => result.current.setMode("staged"));
    expect(result.current.mode).toBe("all");
    expect(mockGitShipPreflight).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["a preflight", null],
    ["a seal", { seal: undefined }],
    ["a commit it stands on", { headSha: null }],
  ])("sends nothing without %s", async (_, over) => {
    const { seal: _seal, ...rest } = page().preflight ?? makePreflight();
    const preflight =
      over === null ? null : "seal" in over ? rest : makePreflight({ seal: "s1", ...over });
    const shown: Shown = { preflight, mode: "all", read };
    const { result } = renderHook(() => useShip(WORKER_ID, { shown }));
    await act(async () => {});
    for (const press of ["commitOnly", "commitAndPush", "commitPushAndOpenCompare"] as const) {
      await act(() => result.current[press]());
    }
    expect(mockGitStageCommit).not.toHaveBeenCalled();
    expect(mockGitPush).not.toHaveBeenCalled();
    expect(result.current.state).toBe("idle");
  });

  it("pushes nowhere without a destination that was shown, and may still commit", async () => {
    const { result } = await beside({ remote: null });
    await act(() => result.current.commitAndPush());
    await act(() => result.current.commitPushAndOpenCompare());
    expect(mockGitStageCommit).not.toHaveBeenCalled();
    mockGitStageCommit.mockImplementation(settlesWith(makeCommitOutcome({ asShown: true })));
    await act(() => result.current.commitOnly());
    expect(mockGitStageCommit.mock.lastCall?.slice(-2)).toEqual([true, "s1"]);
    expect(result.current.state).toBe("settled");
    expect(mockGitPush).not.toHaveBeenCalled();
  });

  it("does not push a commit that a hook changed", async () => {
    const { result } = await beside();
    mockGitStageCommit.mockResolvedValue(
      makeCommitOutcome({ sha: "c0ffee", asShown: false, message: "Other words" }),
    );
    for (const press of ["commitAndPush", "commitPushAndOpenCompare"] as const) {
      await act(() => result.current[press]());
      expect(mockGitPush).not.toHaveBeenCalled();
      expect(result.current).toMatchObject({
        state: "settled",
        result: { commitSha: "c0ffee", asShown: false, message: "Other words" },
      });
    }
  });

  it("goes on when a hook only added a line, and holds the message as it was committed", async () => {
    const { result } = await beside();
    const message = "feat: x\n\nTicket: 1";
    mockGitStageCommit.mockResolvedValue(
      makeCommitOutcome({ sha: "c0ffee", asShown: true, message }),
    );
    mockShipCompareUrl.mockImplementation(settlesWith(COMPARE_URL));
    for (const press of ["commitAndPush", "commitPushAndOpenCompare"] as const) {
      await act(() => result.current[press]());
      expect(result.current).toMatchObject({
        state: "settled",
        result: { commitSha: "c0ffee", pushedRef: "origin/swarm/agent-abcd1234", message },
      });
    }
    expect(mockGitPush).toHaveBeenCalledTimes(2);
  });

  it("keeps the message as it was committed when the receipt of the push alone was lost", async () => {
    vi.useFakeTimers();
    const { result } = await beside();
    mockGitStageCommit.mockResolvedValue(
      makeCommitOutcome({ sha: "c0ffee", asShown: true, message: "Kept" }),
    );
    mockGitPush.mockImplementation(async (workerId: string, shipId: string) => {
      setTimeout(() => emit("ship_settled", { shipId, workerId, status: "ok" }), 31_000);
      return makePushOutcome();
    });
    await act(async () => {
      const action = result.current.commitAndPush();
      await vi.advanceTimersByTimeAsync(31_000);
      await action;
    });
    expect(result.current).toMatchObject({
      state: "settled",
      result: { commitSha: "c0ffee", message: "Kept", asShown: true },
    });
  });

  it("pushes the head that was shown when nothing is left to commit", async () => {
    const { result } = await beside({ unstaged: [], ahead: 2, unpushed: [waiting] });
    mockGitStageCommit.mockRejectedValue(nothingToCommitError());
    mockShipCompareUrl.mockImplementation(settlesWith(COMPARE_URL));
    await act(() => result.current.commitAndPush());
    expect(mockGitPush.mock.lastCall?.at(-1)).toEqual({ branch: "swarm/x", sha: "beef" });
    await act(() => result.current.commitPushAndOpenCompare());
    expect(mockGitPush.mock.lastCall?.at(-1)).toEqual({ branch: "swarm/x", sha: "beef" });
    // The page has no field then: its title is that of the newest commit that waits.
    expect(mockShipCompareUrl.mock.lastCall?.[2]).toBe("wip");
  });

  it("without `shown` no call carries one argument more than it did", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight({ seal: "s1", headSha: "beef" }));
    const { result } = await renderPreviewing();
    await act(() => result.current.commitAndPush());
    expect(mockGitStageCommit.mock.lastCall).toHaveLength(5);
    expect(mockGitPush.mock.lastCall).toHaveLength(4);
    act(() => result.current.setMessage("Typed"));
    expect(typed()).toBeUndefined();
  });

  it("a new preflight of the page, or another mode, makes the message again unless it was typed", async () => {
    const { result, rerender } = await beside();
    expect(result.current.message).toContain("src/main.ts");
    const both = { staged: ["a.ts"], unstaged: ["b.ts"] };
    rerender({ shown: page(both) });
    expect(result.current.message).toContain("b.ts");
    rerender({ shown: page(both, "staged") });
    expect(result.current.message).not.toContain("b.ts");
    expect(result.current.mode).toBe("staged");
    act(() => result.current.setMessage("My words"));
    rerender({ shown: page({ unstaged: ["c.ts"] }) });
    expect(result.current.message).toBe("My words");
  });

  it("fetches the record once for the page's preflights", async () => {
    const { result, rerender } = await beside();
    expect(result.current.contextState).toBe("ready");
    rerender({ shown: page({ unstaged: ["b.ts"] }) });
    await act(async () => {});
    expect(mockShipContext).toHaveBeenCalledOnce();
    expect(result.current.composedBody).toContain("## Causal Record");
  });

  it.each([
    ["ended well", () => {}, "settled"],
    ["failed", () => mockGitPush.mockRejectedValue(pushRejectedError()), "failed"],
    [
      "a hook changed",
      () => mockGitStageCommit.mockResolvedValue(makeCommitOutcome({ asShown: false })),
      "settled",
    ],
    [
      "nobody confirmed",
      () => mockGitPush.mockRejectedValue(new RpcConnectionLostError("git_push")),
      "idle",
    ],
  ])(
    "the page is read again after a ship that %s, before another can begin",
    async (_, arrange, state) => {
      vi.useFakeTimers();
      const { result } = await beside();
      arrange();
      const { promise, resolve } = Promise.withResolvers<void>();
      read.mockReturnValue(promise);
      let action = Promise.resolve();
      await act(async () => {
        action = result.current.commitAndPush();
        await vi.advanceTimersByTimeAsync(rpcDeadlineMs("git_push"));
      });
      expect(result.current.state).toBe(state);
      expect(read).toHaveBeenCalledOnce();
      await act(() => result.current.commitAndPush());
      expect(mockGitStageCommit).toHaveBeenCalledOnce();
      await act(async () => {
        resolve();
        await action;
      });
      expect(mockShipContext).toHaveBeenCalledTimes(2);
      await act(async () => {
        const again = result.current.commitAndPush();
        await vi.advanceTimersByTimeAsync(rpcDeadlineMs("git_push"));
        await again;
      });
      expect(mockGitStageCommit).toHaveBeenCalledTimes(2);
      if (state === "idle") {
        expect(result.current.shipId).toBeNull();
        expect(toast.info).not.toHaveBeenCalledWith(expect.stringContaining("Awaiting"));
      }
    },
  );

  it("ends once the page was read, and keeps the newest record in whatever order they come", async () => {
    const { result } = await beside();
    const [older, newer] = [1, 2].map(() => Promise.withResolvers<ShipContext>());
    if (older === undefined || newer === undefined) throw new Error("No records");
    mockShipContext.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    await act(() => result.current.commitAndPush());
    await act(() => result.current.commitAndPush());
    expect(mockGitStageCommit).toHaveBeenCalledTimes(2);
    await act(async () => newer.resolve(makeContext({ seqTo: 9 })));
    await act(async () => older.resolve(makeContext({ seqTo: 3 })));
    expect(result.current.context?.seqTo).toBe(9);
  });

  it("opens the compare page without waiting for the reading", async () => {
    const { result } = await beside();
    mockShipCompareUrl.mockImplementation(settlesWith(COMPARE_URL));
    const { promise, resolve } = Promise.withResolvers<void>();
    read.mockReturnValue(promise);
    let action = Promise.resolve();
    await act(async () => {
      action = result.current.commitPushAndOpenCompare();
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
    });
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(COMPARE_URL);
    await act(async () => {
      resolve();
      await action;
    });
    expect(openUrl).toHaveBeenCalledOnce();
  });

  it("the message that was typed is there after the view was left, and a message that was made is made again", async () => {
    const first = await beside();
    expect(typed()).toBeUndefined();
    first.unmount();
    const second = await beside({ unstaged: ["b.ts"] });
    expect(second.result.current.message).toContain("b.ts");
    const made = second.result.current.message;
    act(() => second.result.current.setMessage("My words"));
    expect(typed()).toBe("My words");
    second.unmount();
    const third = await beside();
    expect(third.result.current.message).toBe("My words");
    third.unmount();
    // Back to the words that were made: nothing was typed.
    useCompose.getState().setDraft(KEY, "");
    const fourth = await beside({ unstaged: ["b.ts"] });
    act(() => fourth.result.current.setMessage(`${made}!`));
    act(() => fourth.result.current.setMessage(made));
    expect(typed()).toBeUndefined();
    expect(fourth.result.current.message).toBe(made);
  });

  it("what was typed goes when the ship ends, also when a hook changed the commit", async () => {
    for (const asShown of [true, false]) {
      mockGitStageCommit.mockResolvedValue(makeCommitOutcome({ asShown }));
      const { result, rerender, unmount } = await beside();
      act(() => result.current.setMessage("My words"));
      await act(() => result.current.commitAndPush());
      expect(typed()).toBeUndefined();
      expect(result.current.message).toBe("");
      rerender({ shown: page({ unstaged: ["next.ts"] }) });
      expect(result.current.message).toContain("next.ts");
      unmount();
    }
  });

  it("says why a press sends nothing while the ship of a view that is gone still ends", async () => {
    const gone = await beside();
    const release = heldPush();
    const running = gone.result.current.commitAndPush();
    await act(async () => {});
    gone.unmount();
    const { result } = await beside();
    await act(() => result.current.commitAndPush());
    expect(mockGitStageCommit).toHaveBeenCalledOnce();
    expect(result.current.state).toBe("idle");
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(
      "Nothing Was Sent: The Last Ship Of This Thread Is Still Ending. Press Again In A Moment.",
    );
    await act(async () => {
      release();
      await running;
    });
  });

  it("shows the record that this view asked for, also when one for a view that is gone came first", async () => {
    const finish = heldPush();
    const gone = await beside();
    const running = gone.result.current.commitAndPush();
    await act(async () => {});
    gone.unmount();
    const own = Promise.withResolvers<ShipContext>();
    mockShipContext.mockReturnValueOnce(own.promise);
    const { result } = await beside();
    expect(result.current.contextState).toBe("loading");
    await act(async () => {
      finish();
      await running;
    });
    await act(async () => own.resolve(makeContext()));
    expect(result.current.contextState).toBe("ready");
  });

  it("what was typed goes when the view was left before the ship ended, also from the view that came after it", async () => {
    const finish = heldPush();
    const { result, unmount } = await beside();
    act(() => result.current.setMessage("My words"));
    let action = Promise.resolve();
    await act(async () => {
      action = result.current.commitAndPush();
    });
    unmount();
    const after = await beside();
    expect(after.result.current.message).toBe("My words");
    await act(async () => {
      finish();
      await action;
    });
    expect(typed()).toBeUndefined();
    expect(after.result.current.message).toBe("");
    expect(read).toHaveBeenCalledOnce();
  });

  it("words typed since the press stay", async () => {
    const finish = heldPush();
    const { result } = await beside();
    act(() => result.current.setMessage("My words"));
    let action = Promise.resolve();
    await act(async () => {
      action = result.current.commitAndPush();
    });
    act(() => result.current.setMessage("For the next one"));
    await act(async () => {
      finish();
      await action;
    });
    expect(result.current.message).toBe("For the next one");
    expect(typed()).toBe("For the next one");
  });

  it("what was typed stays when the ship fails or is not known", async () => {
    vi.useFakeTimers();
    for (const error of [pushRejectedError(), new RpcConnectionLostError("git_push")]) {
      mockGitPush.mockRejectedValue(error);
      const { result, unmount } = await beside();
      act(() => result.current.setMessage("My words"));
      await act(async () => {
        const action = result.current.commitAndPush();
        await vi.advanceTimersByTimeAsync(rpcDeadlineMs("git_push"));
        await action;
      });
      expect(typed()).toBe("My words");
      expect(result.current.message).toBe("My words");
      unmount();
    }
  });

  it("what was typed goes when the commit that holds it is pushed later, and words for the next one stay", async () => {
    mockGitStageCommit.mockRejectedValue(nothingToCommitError());
    for (const [words, left] of [
      ["wip", undefined],
      ["wi", "wi"],
    ] as const) {
      useCompose.setState({ drafts: new Map([[KEY, words]]) });
      const { result, unmount } = await beside({ unstaged: [], ahead: 1, unpushed: [waiting] });
      await act(() => result.current.commitAndPush());
      expect(result.current.state).toBe("settled");
      expect(typed()).toBe(left);
      expect(result.current.message).toBe(left ?? "");
      unmount();
    }
  });

  it("the summary goes with the push that carried it, and stays when nothing was pushed", async () => {
    const { result } = await beside();
    act(() => result.current.setAiProse("Why."));
    mockGitPush.mockRejectedValueOnce(pushRejectedError());
    await act(() => result.current.commitAndPush());
    expect(result.current.aiProse).toBe("Why.");
    await act(() => result.current.commitAndPush());
    expect(result.current.aiProse).toBeNull();
  });

  it("two threads have two drafts", async () => {
    const other = "22222222-2222-4333-8444-555555555555";
    const [one, two] = [await beside(), await beside({}, other)];
    act(() => one.result.current.setMessage("One"));
    act(() => two.result.current.setMessage("Two"));
    await act(() => one.result.current.commitAndPush());
    expect([...useCompose.getState().drafts]).toEqual([[`ship:${other}`, "Two"]]);
    expect(two.result.current.message).toBe("Two");
  });

  it("a draft that arrives from another window while this one types does not replace what is typed", async () => {
    const { result } = await beside();
    act(() => result.current.setMessage("Mine"));
    act(() => useCompose.setState({ drafts: new Map([[KEY, "Theirs"]]) }));
    expect(result.current.message).toBe("Mine");
  });
});
