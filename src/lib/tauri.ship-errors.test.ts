// How #lib/tauri's ship wrappers treat a transport failure whose outcome is
// unknown: the original instance must reach the caller untouched, because
// `isOutcomeUnknown` (and `useShip`'s reconcile path) recognizes it by class.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { gitPush, gitStageCommit, ShipCommandError, shipCompareUrl } from "#lib/tauri";
import { isOutcomeUnknown, RpcConnectionLostError, RpcTimeoutError } from "#lib/transport";

const mockInvoke = vi.hoisted(() => vi.fn());

vi.mock(import("#lib/transport"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, transport: { ...actual.tauriTransport, invoke: mockInvoke } };
});

const WORKER_UUID = "550e8400-e29b-41d4-a716-446655440000";
const SHIP_UUID = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";

const calls: readonly (readonly [string, () => Promise<unknown>])[] = [
  ["gitStageCommit", () => gitStageCommit(WORKER_UUID, SHIP_UUID, "feat: x", "all", false)],
  ["gitPush", () => gitPush(WORKER_UUID, SHIP_UUID, true)],
  ["shipCompareUrl", () => shipCompareUrl(WORKER_UUID, SHIP_UUID, "feat: x", "body")],
];

beforeEach(() => {
  mockInvoke.mockReset();
});

describe.each(calls)("%s", (_name, call) => {
  it("rethrows an RpcTimeoutError as the same instance", async () => {
    const err = new RpcTimeoutError("git_push", 720_000);
    mockInvoke.mockRejectedValue(err);

    const caught = await call().catch((e: unknown) => e);
    expect(caught).toBe(err);
    expect(isOutcomeUnknown(caught)).toBe(true);
  });

  it("rethrows an RpcConnectionLostError as the same instance", async () => {
    const err = new RpcConnectionLostError("git_push");
    mockInvoke.mockRejectedValue(err);

    const caught = await call().catch((e: unknown) => e);
    expect(caught).toBe(err);
    expect(isOutcomeUnknown(caught)).toBe(true);
  });

  it("still turns a ShipError-shaped rejection into a ShipCommandError, keeping its output", async () => {
    const shipError = {
      kind: "unknown",
      message: "Git Refused The Push — Fix What It Reports Below, Then Ship Again.",
      remedy: null,
      output: "remote: error: GH006: Protected branch update failed",
    };
    mockInvoke.mockRejectedValue(shipError);

    const caught = await call().catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ShipCommandError);
    expect((caught as ShipCommandError).shipError).toStrictEqual(shipError);
    expect(isOutcomeUnknown(caught)).toBe(false);
  });

  it("parses a rejection whose output is an explicit null", async () => {
    const shipError = {
      kind: "noRemote",
      message:
        "The Repository Has No `origin` Remote To Push To — Add One, Then Refresh Preflight.",
      remedy: null,
      output: null,
    };
    mockInvoke.mockRejectedValue(shipError);

    const caught = await call().catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ShipCommandError);
    expect((caught as ShipCommandError).shipError).toStrictEqual(shipError);
  });

  // A `ship_settled` row persisted before `output` existed has no such key.
  it("parses a rejection without an output key as output null", async () => {
    const shipError = {
      kind: "pushRejected",
      message: "`origin` Has Commits This Branch Doesn't.",
      remedy: "fetchAndRebase",
    };
    mockInvoke.mockRejectedValue(shipError);

    const caught = await call().catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ShipCommandError);
    expect((caught as ShipCommandError).shipError).toStrictEqual({ ...shipError, output: null });
  });

  it("keeps the kind of a refusal because something changed", async () => {
    const shipError = {
      kind: "changed",
      message:
        "The Files Changed While You Read Them, So Nothing Was Committed — Read The Changes Again, Then Ship.",
      remedy: null,
      output: null,
    };
    mockInvoke.mockRejectedValue(shipError);

    const caught = await call().catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ShipCommandError);
    expect((caught as ShipCommandError).shipError).toStrictEqual(shipError);
  });

  // A newer daemon (over `swarmd --serve-ui`) may send a kind this client
  // does not know: its own lead and output still reach the notice.
  it("parses a rejection with an unknown kind as kind unknown, keeping its lead and output", async () => {
    mockInvoke.mockRejectedValue({
      kind: "futureKind",
      message: "L.",
      remedy: null,
      output: "git text",
    });

    const caught = await call().catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ShipCommandError);
    expect(caught instanceof ShipCommandError ? caught.shipError : caught).toStrictEqual({
      kind: "unknown",
      message: "L.",
      remedy: null,
      output: "git text",
    });
  });

  // A remedy this client does not know cannot be acted on, so it drops to no
  // remedy; the daemon's lead and git's output still reach the notice.
  it("parses a rejection with an unknown remedy as remedy null, keeping its kind, lead and output", async () => {
    mockInvoke.mockRejectedValue({
      kind: "pushRejected",
      message: "L.",
      remedy: "futureRemedy",
      output: "git text",
    });

    const caught = await call().catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ShipCommandError);
    expect(caught instanceof ShipCommandError ? caught.shipError : caught).toStrictEqual({
      kind: "pushRejected",
      message: "L.",
      remedy: null,
      output: "git text",
    });
  });

  // The `remedy` key is what tells a typed failure from an `Error`, which has
  // an own `message` too: an `Error` stays itself, so its text reaches the
  // notice as output under the lead that says Ship cannot tell whether git ran.
  // A rejection with no value carries no text git printed: its Error is blank,
  // so the notice shows no Git Output, where String() would say "null".
  it.each([null, undefined])(
    "turns a rejection with %s into an Error with no text",
    async (value) => {
      mockInvoke.mockImplementation(() => Promise.reject(value));

      const caught = await call().catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(ShipCommandError);
      expect(caught instanceof Error ? caught.message : caught).toBe("");
    },
  );

  it("leaves an Error rejection, which has no remedy key, as the same instance", async () => {
    const err = new Error("Socket Reset.");
    mockInvoke.mockRejectedValue(err);

    const caught = await call().catch((e: unknown) => e);
    expect(caught).toBe(err);
  });
});
