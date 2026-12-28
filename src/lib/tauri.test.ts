// #lib/tauri's command wrappers against a mocked Tauri `invoke`: the
// IPC payload each one sends, zod validation of every response, and the
// typed errors (with the original rejection as `cause`).

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import {
  AgentSpawnCommandError,
  agentPermissionRespond,
  agentSendTurn,
  agentSpawn,
  checkForUpdates,
  createSession,
  DESKTOP_ONLY_REASON,
  gitPush,
  gitShipPreflight,
  gitStageCommit,
  hasCapability,
  listAgentSessions,
  listSessions,
  listWorkers,
  readConfig,
  resizeWorker,
  ShipCommandError,
  sessionAddWorker,
  setAgentConcurrency,
  setMaxWorkers,
  spawnWorker,
  startupNotices,
  validateRepoRoot,
} from "#lib/tauri";
import type { UnpushedCommit } from "#store/types";

/** `true` swaps the active transport's capabilities for `wsTransport`'s (the `build:web` page: nothing desktop-only). */
const web = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/transport"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    transport: {
      ...actual.transport,
      get capabilities() {
        return web.on
          ? ({
              kind: "ws",
              workspaceBrowsing: false,
              nativeNotifications: false,
              autoUpdate: false,
              localAiChat: false,
              localStores: false,
            } as const)
          : actual.transport.capabilities;
      },
    },
  };
});

const WORKER_UUID = "550e8400-e29b-41d4-a716-446655440000";
const SESSION_UUID = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";

/** Sets the flag the desktop shell injects, so `isTauri()` is true and IPC is not short-circuited. */
function enableTauri(): void {
  vi.stubGlobal("isTauri", true);
}

function disableTauri(): void {
  vi.unstubAllGlobals();
}

beforeEach(() => {
  vi.mocked(tauriInvoke).mockReset();
  web.on = false;
  enableTauri();
});
afterEach(disableTauri);

describe("spawnWorker", () => {
  it("sends only name when shell/cwd/env are omitted", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(WORKER_UUID);

    await spawnWorker({ name: "Agent" });

    expect(tauriInvoke).toHaveBeenCalledWith("spawn_worker", { config: { name: "Agent" } });
  });

  it("includes shell/cwd/env in the IPC payload when specified", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(WORKER_UUID);

    await spawnWorker({
      name: "Agent",
      shell: "/bin/zsh",
      cwd: "/home/user/project",
      env: { FOO: "bar" },
    });

    expect(tauriInvoke).toHaveBeenCalledWith("spawn_worker", {
      config: {
        name: "Agent",
        shell: "/bin/zsh",
        cwd: "/home/user/project",
        env: { FOO: "bar" },
      },
    });
  });

  it("includes repoRoot/isolation in the IPC payload when specified", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(WORKER_UUID);

    await spawnWorker({
      name: "Agent",
      repoRoot: "C:/Projects/swarm",
      isolation: "worktree",
    });

    expect(tauriInvoke).toHaveBeenCalledWith("spawn_worker", {
      config: {
        name: "Agent",
        repoRoot: "C:/Projects/swarm",
        isolation: "worktree",
      },
    });
  });

  it("omits repoRoot/isolation entirely when not specified — zero regression for existing callers", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(WORKER_UUID);

    await spawnWorker({ name: "Agent" });

    const [, payload] = vi.mocked(tauriInvoke).mock.calls[0] as [string, { config: object }];
    expect(payload.config).not.toHaveProperty("repoRoot");
    expect(payload.config).not.toHaveProperty("isolation");
  });

  it("returns the worker id from a valid UUID response", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(WORKER_UUID);

    const id = await spawnWorker({ name: "Agent" });

    expect(id).toBe(WORKER_UUID);
  });

  it("Zod-validates the response and throws instead of trusting a malformed reply", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce({ not: "a uuid" });

    await expect(spawnWorker({ name: "Agent" })).rejects.toThrow(/Invalid Worker ID/);
  });

  it("returns null without invoking IPC when there is no Tauri bridge", async () => {
    disableTauri();

    const id = await spawnWorker({ name: "Agent" });

    expect(id).toBeNull();
    expect(tauriInvoke).not.toHaveBeenCalled();
  });
});

describe("sessionAddWorker", () => {
  it("invokes session_add_worker with camelCase sessionId/workerId", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(undefined);

    await sessionAddWorker("session-1", "worker-1");

    expect(tauriInvoke).toHaveBeenCalledWith("session_add_worker", {
      sessionId: "session-1",
      workerId: "worker-1",
    });
  });
});

describe("gitPush", () => {
  const outcome = { pushedRef: "origin/swarm/x-abcd1234", sha: "a".repeat(40) };

  it("binds the push to the remote the preview showed", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(outcome);

    await gitPush(WORKER_UUID, SESSION_UUID, true, "https://github.com/example/repo.git");

    expect(tauriInvoke).toHaveBeenCalledWith("git_push", {
      workerId: WORKER_UUID,
      shipId: SESSION_UUID,
      finalStep: true,
      expectedRemote: "https://github.com/example/repo.git",
    });
  });

  it("sends no expectedRemote when the caller has no preview", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(outcome);

    await gitPush(WORKER_UUID, SESSION_UUID, false);

    expect(tauriInvoke).toHaveBeenCalledWith("git_push", {
      workerId: WORKER_UUID,
      shipId: SESSION_UUID,
      finalStep: false,
    });
  });

  it("sends what was shown only when there is something to compare", async () => {
    vi.mocked(tauriInvoke).mockResolvedValue(outcome);
    const shown = { branch: "swarm/x-abcd1234", sha: "c".repeat(40) };

    await gitPush(WORKER_UUID, SESSION_UUID, true, "https://github.com/example/repo.git", shown);

    expect(tauriInvoke).toHaveBeenLastCalledWith("git_push", {
      workerId: WORKER_UUID,
      shipId: SESSION_UUID,
      finalStep: true,
      expectedRemote: "https://github.com/example/repo.git",
      expectedBranch: shown.branch,
      expectedSha: shown.sha,
    });

    await gitPush(WORKER_UUID, SESSION_UUID, true, null);

    const args = vi.mocked(tauriInvoke).mock.lastCall?.[1];
    expect(Object.keys(args ?? {})).toEqual(["workerId", "shipId", "finalStep", "expectedRemote"]);
  });
});

describe("gitStageCommit", () => {
  const made = {
    sha: "a".repeat(40),
    filesChanged: 1,
    insertions: 1,
    deletions: 0,
    seqFrom: 0,
    seqTo: 0,
    skipped: [],
  };

  it("gives the seal back, and answers whether the commit is what was shown", async () => {
    const told = { ...made, asShown: false, message: "feat: x\n\nChange-Id: I1" };
    vi.mocked(tauriInvoke).mockResolvedValueOnce(told);

    const outcome = await gitStageCommit(
      WORKER_UUID,
      SESSION_UUID,
      "feat: x",
      "all",
      true,
      "c0ffee.all.1.2",
    );

    expect(outcome).toStrictEqual(told);
    expect(tauriInvoke).toHaveBeenCalledWith("git_stage_commit", {
      workerId: WORKER_UUID,
      shipId: SESSION_UUID,
      message: "feat: x",
      mode: "all",
      finalStep: true,
      expectedSeal: "c0ffee.all.1.2",
    });
  });

  // An older daemon sends no `asShown`; one that got no seal sends `null`.
  it.each([made, { ...made, asShown: null, message: null }])(
    "sends no seal that was not given, and reads the answer %#",
    async (answer) => {
      vi.mocked(tauriInvoke).mockResolvedValueOnce(answer);

      const outcome = await gitStageCommit(WORKER_UUID, SESSION_UUID, "feat: x", "staged", false);

      expect(outcome).toStrictEqual(answer);
      const args = vi.mocked(tauriInvoke).mock.lastCall?.[1];
      expect(Object.keys(args ?? {})).toEqual([
        "workerId",
        "shipId",
        "message",
        "mode",
        "finalStep",
      ]);
    },
  );
});

describe("gitShipPreflight", () => {
  const older = {
    workerId: WORKER_UUID,
    branch: "swarm/x-abcd1234",
    baseBranch: "main",
    remote: null,
    host: null,
    hostSupportsCompare: false,
    upstream: null,
    ahead: 1,
    behind: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    skipped: [],
    diffStat: { filesChanged: 0, insertions: 0, deletions: 0 },
    canShip: false,
    blockers: [],
  };
  const sha = "a".repeat(40);
  const withheld = [{ path: ".env", reason: "Looks Like A Credential" }];
  const waiting: UnpushedCommit = {
    sha,
    subject: "feat: x",
    message: "feat: x",
    files: 2,
    withheld,
  };

  it.each([
    [
      "with what a commit and a push would send",
      {
        ...older,
        headSha: sha,
        seal: `${sha}.all.1.2`,
        gone: [".env"],
        unpushed: [waiting],
        unpushedMore: false,
        unpushedElsewhere: {
          branches: [{ branch: "origin/develop", commits: 63 }],
          moreBranches: 0,
          waiting: 63,
          withheld: [{ sha, subject: "feat: x", branch: "origin/develop", files: withheld }],
          allRead: true,
        },
      },
    ],
    [
      "of a branch without a commit",
      {
        ...older,
        headSha: null,
        seal: ".all.1.2",
        gone: [],
        unpushed: [],
        unpushedMore: false,
      },
    ],
    ["of an older daemon", older],
  ])("reads the answer %s", async (_name, answer) => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(answer);
    expect(await gitShipPreflight(WORKER_UUID, "all")).toStrictEqual(answer);
  });
});

describe("resizeWorker", () => {
  it("invokes resize_worker with the id and size", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(null);

    await resizeWorker(WORKER_UUID, 40, 120);

    expect(tauriInvoke).toHaveBeenCalledWith("resize_worker", {
      id: WORKER_UUID,
      rows: 40,
      cols: 120,
    });
  });
});

// ── createSession normalization ──────────────────────
//
// create_session requires its `config` argument (the registry rejects
// the call with "Invalid Arguments: missing field `config`" without
// it). Rust's Session has no `updatedAt` field and represents
// `createdAt` as Unix seconds, while the frontend's SessionSchema
// requires ISO-8601 strings for both, so a raw pass-through would
// leave `updatedAt` undefined in the store.

describe("createSession", () => {
  const RAW_SESSION = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "Research Session",
    workerIds: [],
    createdAt: 1_700_000_000, // unix seconds
    config: {},
  };

  it("sends config: {} alongside name — create_session requires it with no default", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(RAW_SESSION);

    await createSession("Research Session");

    expect(tauriInvoke).toHaveBeenCalledWith("create_session", {
      name: "Research Session",
      config: {},
    });
  });

  it("normalizes Rust's Unix-seconds createdAt to an ISO string", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(RAW_SESSION);

    const session = await createSession("Research Session");

    expect(session.createdAt).toBe(new Date(RAW_SESSION.createdAt * 1000).toISOString());
  });

  it("seeds updatedAt with the same ISO timestamp as createdAt — Rust has no updatedAt field", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(RAW_SESSION);

    const session = await createSession("Research Session");

    expect(session.updatedAt).toBe(session.createdAt);
  });

  it("rejects a fractional createdAt — Rust's created_at is an integer", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce({ ...RAW_SESSION, createdAt: 1_700_000_000.5 });

    await expect(createSession("Research Session")).rejects.toThrow(/Unexpected Shape/);
  });

  it("throws instead of returning a value that would fail SessionSchema downstream", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce({ id: "not-even-a-uuid" });

    await expect(createSession("Research Session")).rejects.toThrow(/Unexpected Shape/);
  });
});

// ── listSessions normalization ───────────────────────
//
// listSessions parses through the same SessionResponseSchema as
// createSession; useSessionEvents hydrates the store from it at startup.

describe("listSessions", () => {
  const RAW_SESSION_A = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "Session A",
    workerIds: [],
    createdAt: 1_700_000_000,
    config: {},
  };
  const RAW_SESSION_B = {
    id: "660e8400-e29b-41d4-a716-446655440001",
    name: "Session B",
    workerIds: ["770e8400-e29b-41d4-a716-446655440002"],
    createdAt: 1_700_000_100,
  };

  it("normalizes every session in the list the same way createSession does", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce([RAW_SESSION_A, RAW_SESSION_B]);

    const sessions = await listSessions();

    expect(sessions).toHaveLength(2);
    expect(sessions[0]?.createdAt).toBe(new Date(RAW_SESSION_A.createdAt * 1000).toISOString());
    expect(sessions[0]?.updatedAt).toBe(sessions[0]?.createdAt);
    expect(sessions[1]?.workerIds).toEqual(RAW_SESSION_B.workerIds);
    expect(sessions[1]?.updatedAt).toBe(sessions[1]?.createdAt);
  });

  it("throws instead of returning a list containing a malformed entry", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce([RAW_SESSION_A, { id: "not-a-uuid" }]);

    await expect(listSessions()).rejects.toThrow(/Unexpected Shape/);
  });

  it("returns an empty list without invoking IPC when there is no Tauri bridge", async () => {
    disableTauri();

    const sessions = await listSessions();

    expect(sessions).toEqual([]);
    expect(tauriInvoke).not.toHaveBeenCalled();
  });
});

describe("startupNotices", () => {
  const NOTICE = {
    level: "warn",
    message: "Git Unavailable",
    target: "swarm_core::git",
    timestamp: 1_700_000_000_000,
  };

  it("returns the backend's notices", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce([NOTICE]);

    await expect(startupNotices()).resolves.toEqual([NOTICE]);
    expect(vi.mocked(tauriInvoke).mock.lastCall?.[0]).toBe("startup_notices");
  });

  it("rejects a malformed notice", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce([{ level: "warn" }]);

    await expect(startupNotices()).rejects.toThrow(/Unexpected Shape/);
  });

  it("returns an empty list without invoking IPC when there is no Tauri bridge", async () => {
    disableTauri();

    await expect(startupNotices()).resolves.toEqual([]);
    expect(tauriInvoke).not.toHaveBeenCalled();
  });
});

describe("listAgentSessions", () => {
  const LIST = {
    asOfSeq: 12,
    turns: { limit: 3, running: 1, queued: 0 },
    sessions: [
      {
        workerId: WORKER_UUID,
        provider: "claude_code",
        sessionKey: "key",
        model: "opus",
        cwd: "/repo",
        capabilities: {
          partialDeltas: true,
          resume: true,
          nativeCost: true,
          permissionModes: ["standard"],
          cancelGranularity: "graceful",
          interruptMidturn: false,
          worktreeAware: true,
          interactivePermissions: true,
        },
        trustTier: "write_enabled",
        startedAtMs: 1,
        turn: null,
        openPermissions: [
          {
            requestId: "r1",
            seq: null,
            turnId: "t1",
            tool: "Bash",
            input: null,
            inputTruncated: true,
            message: null,
            askedAtMs: 2,
            expiresAtMs: null,
          },
        ],
      },
    ],
  };

  it("returns the server's list as it is", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(LIST);

    await expect(listAgentSessions()).resolves.toEqual(LIST);
    expect(vi.mocked(tauriInvoke).mock.lastCall?.[0]).toBe("list_agent_sessions");
  });

  it("is null for a server that does not know the command, whichever way it says so", async () => {
    vi.mocked(tauriInvoke).mockRejectedValueOnce('Unknown Command: "list_agent_sessions".');
    await expect(listAgentSessions()).resolves.toBeNull();
    vi.mocked(tauriInvoke).mockResolvedValueOnce(null);
    await expect(listAgentSessions()).resolves.toBeNull();
  });

  it("passes on every other failure, and rejects a malformed list", async () => {
    vi.mocked(tauriInvoke).mockRejectedValueOnce("Database Closed");
    await expect(listAgentSessions()).rejects.toBe("Database Closed");
    vi.mocked(tauriInvoke).mockResolvedValueOnce({ ...LIST, asOfSeq: "12" });
    await expect(listAgentSessions()).rejects.toThrow(/Unexpected Shape/);
  });

  it("is null without invoking IPC when there is no Tauri bridge", async () => {
    disableTauri();

    await expect(listAgentSessions()).resolves.toBeNull();
    expect(tauriInvoke).not.toHaveBeenCalled();
  });
});

describe("agentSendTurn and agentPermissionRespond", () => {
  it("reads the replies of a send and of an answer, and an old daemon's silence", async () => {
    const reply = { requestId: "aaaaaaaa-0000-4000-8000-000000000001", seq: 7 };
    vi.mocked(tauriInvoke).mockResolvedValueOnce(reply).mockResolvedValueOnce(null);
    await expect(agentSendTurn("w", "Go", "mine")).resolves.toEqual(reply);
    expect(tauriInvoke).toHaveBeenLastCalledWith("agent_send_turn", {
      workerId: "w",
      prompt: "Go",
      clientRequestId: "mine",
    });
    await expect(agentSendTurn("w", "Go")).resolves.toBeNull();
    // Both transports send JSON, which leaves out a key without a value.
    expect(JSON.stringify(vi.mocked(tauriInvoke).mock.lastCall?.[1])).toBe(
      '{"workerId":"w","prompt":"Go"}',
    );
    vi.mocked(tauriInvoke)
      .mockResolvedValueOnce({ applied: false })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ applied: "yes" });
    await expect(agentPermissionRespond("w", "r", "deny", "No")).resolves.toEqual({
      applied: false,
    });
    await expect(agentPermissionRespond("w", "r", "deny")).resolves.toBeNull();
    await expect(agentPermissionRespond("w", "r", "deny")).rejects.toThrow("Unexpected Shape");
  });
});

// ── validateRepoRoot ─────────────────────────────────
//
// The Project Root picker must confirm a directory is a real git repo
// via a live Rust round-trip before persisting it — otherwise a typo
// or a moved/deleted repo silently poisons default_repo_root and every
// subsequent isolated spawn hard-fails with a raw git error.

describe("validateRepoRoot", () => {
  it("returns the toplevel path on success", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce("C:/Projects/swarm-orchestrator");

    const toplevel = await validateRepoRoot("C:/Projects/swarm-orchestrator/src-tauri");

    expect(tauriInvoke).toHaveBeenCalledWith("validate_repo_root", {
      path: "C:/Projects/swarm-orchestrator/src-tauri",
    });
    expect(toplevel).toBe("C:/Projects/swarm-orchestrator");
  });

  it("rejects when the backend reports the path is not a git repository", async () => {
    vi.mocked(tauriInvoke).mockRejectedValueOnce(
      new Error("C:/tmp is not inside a git repository"),
    );

    await expect(validateRepoRoot("C:/tmp")).rejects.toThrow(/not inside a git repository/);
  });

  it("Zod-validates the response and throws instead of trusting a malformed reply", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce({ not: "a path" });

    await expect(validateRepoRoot("C:/Projects/x")).rejects.toThrow(/Invalid Response/);
  });

  it("throws (never silently returns null) when there is no Tauri IPC bridge", async () => {
    disableTauri();

    await expect(validateRepoRoot("C:/Projects/x")).rejects.toThrow(
      "Validate Repo Root Returned An Invalid Response.",
    );
    expect(tauriInvoke).not.toHaveBeenCalled();
  });
});

describe("listWorkers", () => {
  it("maps Rust WorkerInfo rows onto Worker, seconds to ISO, nulls omitted", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce([
      {
        id: WORKER_UUID,
        state: "paused",
        name: "Agent",
        pid: 4242,
        startedAt: 1_758_585_600,
        worktreePath: "/wt/agent",
        branch: "swarm/agent-550e8400",
        repoRoot: "/repo",
        baseCommit: "a".repeat(40),
        lastShippedSeq: 41,
        lastShippedCommit: "b".repeat(40),
        windowsBuild: 26_300,
      },
      {
        id: SESSION_UUID,
        state: "running",
        name: "Shell",
        pid: null,
        startedAt: 0,
        worktreePath: null,
        branch: null,
        windowsBuild: null,
      },
    ]);

    await expect(listWorkers()).resolves.toStrictEqual([
      {
        id: WORKER_UUID,
        state: "paused",
        name: "Agent",
        pid: 4242,
        startedAt: "2025-09-23T00:00:00.000Z",
        worktreePath: "/wt/agent",
        branch: "swarm/agent-550e8400",
        repoRoot: "/repo",
        baseCommit: "a".repeat(40),
        lastShippedSeq: 41,
        lastShippedCommit: "b".repeat(40),
        windowsBuild: 26_300,
      },
      { id: SESSION_UUID, state: "running", name: "Shell", startedAt: "1970-01-01T00:00:00.000Z" },
    ]);
    expect(tauriInvoke).toHaveBeenCalledExactlyOnceWith("list_workers", undefined);
  });

  it("rejects an unexpected shape, keeping the zod error as the cause", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce([{ id: "nope" }]);

    const err = await listWorkers().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("List Workers Returned An Unexpected Shape.");
    expect((err as Error).cause).toBeInstanceOf(z.ZodError);
  });

  it.each(["pid", "worktreePath", "branch"])(
    "rejects a row that omits %s, which Rust always sends, so a rename cannot pass silently",
    async (key) => {
      const row: Record<string, unknown> = {
        id: WORKER_UUID,
        state: "running",
        name: "Shell",
        pid: null,
        startedAt: 0,
        worktreePath: null,
        branch: null,
        windowsBuild: null,
      };
      delete row[key];
      vi.mocked(tauriInvoke).mockResolvedValueOnce([row]);

      await expect(listWorkers()).rejects.toThrow(/Unexpected Shape/);
    },
  );

  it("accepts a row without windowsBuild, as a daemon older than the field sends it", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce([
      {
        id: WORKER_UUID,
        state: "running",
        name: "Shell",
        pid: 4242,
        startedAt: 0,
        worktreePath: null,
        branch: null,
        repoRoot: null,
        baseCommit: null,
        lastShippedSeq: null,
        lastShippedCommit: null,
      },
    ]);

    await expect(listWorkers()).resolves.toStrictEqual([
      {
        id: WORKER_UUID,
        state: "running",
        name: "Shell",
        pid: 4242,
        startedAt: "1970-01-01T00:00:00.000Z",
      },
    ]);
  });

  it("rejects a fractional startedAt", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce([
      {
        id: WORKER_UUID,
        state: "running",
        name: "Shell",
        pid: null,
        startedAt: 1.5,
        worktreePath: null,
        branch: null,
        windowsBuild: null,
      },
    ]);

    await expect(listWorkers()).rejects.toThrow(/Unexpected Shape/);
  });

  it("returns [] without a backend", async () => {
    disableTauri();

    await expect(listWorkers()).resolves.toStrictEqual([]);
    expect(tauriInvoke).not.toHaveBeenCalled();
  });
});

describe.each([
  ["setAgentConcurrency", setAgentConcurrency, "set_agent_concurrency", { limit: 4 }],
  ["setMaxWorkers", setMaxWorkers, "set_max_workers", { max: 4 }],
] as const)("%s", (_name, call, command, args) => {
  it("resolves to the cap the backend reports", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(3);

    await expect(call(4)).resolves.toBe(3);
    expect(tauriInvoke).toHaveBeenCalledExactlyOnceWith(command, args);
  });

  it("resolves to null for a null reply", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(null);

    await expect(call(4)).resolves.toBeNull();
  });

  it("resolves to null without a backend (invoke resolves undefined)", async () => {
    disableTauri();

    await expect(call(4)).resolves.toBeNull();
    expect(tauriInvoke).not.toHaveBeenCalled();
  });

  it.each([["four"], [0], [2.5]])(
    "rejects the unexpected reply %j with the parse error as cause",
    async (reply) => {
      vi.mocked(tauriInvoke).mockResolvedValueOnce(reply);

      const caught = await call(4).catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/Unexpected Shape/);
      expect((caught as Error).cause).toBeInstanceOf(z.ZodError);
    },
  );
});

describe("readConfig", () => {
  it("returns the value when it matches the schema", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce(8);

    await expect(readConfig("max_workers", z.int().positive())).resolves.toBe(8);
    expect(tauriInvoke).toHaveBeenCalledExactlyOnceWith("read_config", { key: "max_workers" });
  });

  it("returns null and logs the issues for a value that does not match the schema", async () => {
    using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(tauriInvoke).mockResolvedValueOnce("eight");

    await expect(readConfig("max_workers", z.int())).resolves.toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("max_workers"),
      expect.arrayContaining([expect.objectContaining({ code: "invalid_type" })]),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("eight");
  });

  it("returns null without a backend (invoke resolves undefined)", async () => {
    disableTauri();

    await expect(readConfig("max_workers", z.int())).resolves.toBeNull();
    expect(tauriInvoke).not.toHaveBeenCalled();
  });
});

describe("typed command errors", () => {
  it("turns a structured ship rejection into a ShipCommandError with the raw value as cause", async () => {
    const shipError = {
      kind: "pushRejected",
      message: "`origin` Has Commits This Branch Doesn't.",
      remedy: "fetchAndRebase",
    };
    vi.mocked(tauriInvoke).mockRejectedValueOnce(shipError);

    const err = await gitPush(WORKER_UUID, SESSION_UUID, true).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ShipCommandError);
    // A rejection without `output` (a row persisted before the key) parses with `output: null`.
    expect((err as ShipCommandError).shipError).toStrictEqual({ ...shipError, output: null });
    expect((err as ShipCommandError).message).toBe("`origin` Has Commits This Branch Doesn't.");
    expect((err as ShipCommandError).cause).toBe(shipError);
  });

  it("wraps a plain string rejection in an Error that keeps it as the cause", async () => {
    vi.mocked(tauriInvoke).mockRejectedValueOnce("git exited with 128");

    const err = await gitPush(WORKER_UUID, SESSION_UUID, true).catch((e: unknown) => e);

    expect(err).not.toBeInstanceOf(ShipCommandError);
    expect((err as Error).message).toBe("git exited with 128");
    expect((err as Error).cause).toBe("git exited with 128");
  });

  it("turns an agent_spawn attach failure into an AgentSpawnCommandError carrying the worker id", async () => {
    const raw = { workerId: WORKER_UUID, message: "Claude Code Is Not Signed In." };
    vi.mocked(tauriInvoke).mockRejectedValueOnce(raw);

    const err = await agentSpawn({ name: "Agent" }, "claude_code", undefined, undefined).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(AgentSpawnCommandError);
    expect((err as AgentSpawnCommandError).workerId).toBe(WORKER_UUID);
    expect((err as AgentSpawnCommandError).message).toBe("Claude Code Is Not Signed In.");
    expect((err as AgentSpawnCommandError).cause).toBe(raw);
  });
});

describe("checkForUpdates", () => {
  it("accepts the updater's null body/date", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce({
      available: true,
      version: "0.9.0",
      body: null,
      date: null,
    });

    await expect(checkForUpdates()).resolves.toStrictEqual({
      available: true,
      version: "0.9.0",
      body: null,
      date: null,
    });
  });

  it("rejects a response without `available`", async () => {
    vi.mocked(tauriInvoke).mockResolvedValueOnce({ version: "0.9.0" });

    await expect(checkForUpdates()).rejects.toThrow("Update Check Returned An Unexpected Shape.");
  });

  it("rejects instead of reporting up to date without a Tauri bridge", async () => {
    disableTauri();

    await expect(checkForUpdates()).rejects.toThrow("Update Checks Need The Desktop App");
    expect(tauriInvoke).not.toHaveBeenCalled();
  });

  it("rejects instead of reporting up to date when the transport has no updater", async () => {
    web.on = true;

    await expect(checkForUpdates()).rejects.toThrow("Update Checks Need The Desktop App");
    expect(tauriInvoke).not.toHaveBeenCalled();
  });
});

describe("hasCapability", () => {
  it("offers every desktop feature on the desktop transport", () => {
    expect(hasCapability("workspaceBrowsing")).toBe(true);
    expect(hasCapability("nativeNotifications")).toBe(true);
    expect(hasCapability("autoUpdate")).toBe(true);
    expect(hasCapability("localAiChat")).toBe(true);
    expect(hasCapability("localStores")).toBe(true);
  });

  it("offers none of them on the ws transport (the build:web page)", () => {
    web.on = true;

    expect(hasCapability("workspaceBrowsing")).toBe(false);
    expect(hasCapability("nativeNotifications")).toBe(false);
    expect(hasCapability("autoUpdate")).toBe(false);
    expect(hasCapability("localAiChat")).toBe(false);
    expect(hasCapability("localStores")).toBe(false);
  });

  it("names the reason a gated control shows", () => {
    expect(DESKTOP_ONLY_REASON).toBe("Available In The Desktop App Only");
  });
});
