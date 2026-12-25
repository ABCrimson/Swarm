// The counts of an interval, what still needs a person, and one part of the swarm.

import { describe, expect, it } from "vitest";
import type { DomainEvent } from "#lib/event-bus";
import { asOf } from "#lib/recorder/as-of";
import { answered, digest, named, narrow, needs } from "#lib/recorder/digest";
import { turnReach, waitEnd } from "#lib/recorder/layout";
import { markOf } from "#lib/recorder/marks";
import { foldLog, LogFold, waitedUntil } from "#lib/recorder/recording";
import { foldsOf } from "#lib/recorder/scale";
import { thread } from "#lib/recorder/thread";
import { needLine } from "#lib/recorder/words";
import { nightTime, recordedNight } from "#test/recorded-night";

const night = recordedNight();
const recording = foldLog(night.events);
const { workers } = night;
const nameOf = (id: string | null) => recording.lanes.get(id ?? "")?.name;

describe("digest", () => {
  it("counts the whole night", () => {
    const all = digest(recording, recording.from);
    const settled = night.events.filter(({ type }) => type === "agent_turn_settled");
    expect(all.finished.length + all.unfinished.length).toBe(settled.length + 1);
    expect(all.unfinished.map(({ kind }) => kind)).toEqual([
      "failed",
      "interrupted",
      "cut",
      "silent",
      "interrupted",
    ]);
    expect(all.asked).toHaveLength(4);
    expect(all.commits.map(({ seq }) => seq)).toEqual([
      night.seqOf("goodCommit"),
      night.seqOf("badCommit"),
    ]);
    expect(all.shipped.map(({ seq }) => seq)).toEqual([night.seqOf("shipped")]);
    expect(all.shipFailed.map(({ seq }) => seq)).toEqual([night.seqOf("pushRejected")]);
    expect(all.dollars).toBeCloseTo(recording.spend.at(-1)?.dollars ?? 0);
    expect(all.priced).toEqual(["claude_code"]);
    expect(all.unpriced).toEqual(["codex"]);
  });

  it("counts only what lies in the interval", () => {
    const quiet = digest(recording, nightTime("00:32:00"), nightTime("02:20:00"));
    const { finished, unfinished, asked, commits, dollars } = quiet;
    expect([finished, unfinished, asked, commits, dollars]).toEqual([[], [], [], [], 0]);
    const morning = digest(recording, nightTime("05:00:00"));
    expect(morning.unfinished.map(({ seq }) => seq)).toEqual([night.seqOf("codexInterrupted")]);
    expect(morning.shipped).toEqual([]);
    expect(morning.to).toBe(recording.now);
  });
});

describe("answered", () => {
  const W = "a";
  const MINUTE = 60_000;
  const log = (provider: string, input: object, call = true) =>
    foldLog(
      [
        ["worker_spawned", { name: "Probe" }],
        ["agent_session_started", { provider, sessionKey: "s", capabilities: {} }],
        ["agent_tool_call", { turnId: "t", toolUseId: call ? "c" : "other", name: "Bash", input }],
        [
          "agent_permission_request",
          {
            turnId: "t",
            requestId: "r",
            tool: "Bash",
            input: { ...input, ...(!call && { more: 1 }) },
          },
        ],
      ].map(([type, payload], i) => ({
        seq: i + 1,
        ts: i * 1000,
        type: String(type),
        payload: { workerId: W, ...(payload as object) },
      })),
      60 * MINUTE,
    );
  const waits = (of: ReturnType<typeof log>, at: number) =>
    needs(of, { at, live: new Set([W]) }).waiting.length;

  it("ends a wait when the chat has answered it, long before the log shows a result", () => {
    const asked = log("codex", {});
    expect(waits(asked, 5 * MINUTE)).toBe(1);
    const known = answered(asked, [new Map([[4, 2 * MINUTE]])]);
    expect(waits(known, 5 * MINUTE)).toBe(0);
    expect(waits(known, MINUTE)).toBe(1);
  });

  it("keeps a wait that the clock alone has run out, while its chat holds it open", () => {
    const asked = log("claude_code", {});
    expect(waits(asked, 60 * MINUTE)).toBe(0);
    const known = answered(asked, [new Map([[4, null]])]);
    expect(waits(known, 60 * MINUTE)).toBe(1);
    expect(known.moments.map(({ kind }) => kind)).not.toContain("silent");
  });

  it("counts the silence of the turn from the answer, not from the question", () => {
    for (const provider of ["codex", "claude_code"]) {
      const known = answered(log(provider, {}), [new Map([[4, 50 * MINUTE]])]);
      const others = (minute: number) =>
        needs(known, { at: minute * MINUTE, live: new Set([W]) }).others.map(({ kind }) => kind);
      expect(asOf(known, { at: 60 * MINUTE }).working).toBe(1);
      expect(others(60)).toEqual([]);
      expect(others(66)).toEqual(["silent"]);
      // The bar and the wait on the strip end there too.
      const [turn, [request], lane] = [
        known.turns.get("t"),
        known.requests.values().toArray(),
        known.lanes.get(W),
      ];
      if (turn === undefined || request === undefined || lane === undefined) {
        throw new Error("the log has a turn that asks");
      }
      const present = { now: 60 * MINUTE, waiting: new Set<number>() };
      expect(turnReach(turn, present)).toEqual({ end: 60 * MINUTE, frayed: false });
      expect(waitEnd(request, lane, present)).toBe(50 * MINUTE);
    }
    // Once the silence has lasted since the answer, the mark the log has of it stands.
    const long = answered(log("claude_code", {}), [new Map([[4, 2 * MINUTE]])]);
    expect(long.moments.map(({ kind }) => kind)).toContain("silent");
  });

  it("settles a sub-agent's question that outlived a turn of its worker", () => {
    const child = { threadId: "child", turnId: "u", itemId: "i", command: "ls" };
    const asked = foldLog(
      [
        ["worker_spawned", { name: "Probe" }],
        ["agent_session_started", { provider: "codex", sessionKey: "own", capabilities: {} }],
        ["agent_tool_call", { turnId: "t", toolUseId: "c", name: "Bash", input: {} }],
        [
          "agent_permission_request",
          { turnId: "u", requestId: "r", tool: "commandExecution", input: child },
        ],
        ["agent_turn_settled", { turnId: "t", status: "ok" }],
      ].map(([type, payload], i) => ({
        seq: i + 1,
        ts: i * MINUTE,
        type: String(type),
        payload: { workerId: W, ...(payload as object) },
      })),
      10 * MINUTE,
    );
    const of = (chats: Parameters<typeof answered>[1]) => {
      const { unanswered, others } = needs(answered(asked, chats), { live: new Set([W]) });
      return [unanswered, others.map(({ kind }) => kind)];
    };
    expect(of([new Map([[4, null]])])).toEqual([true, ["unanswered"]]);
    expect(of([new Map([[4, 6 * MINUTE]])])).toEqual([false, []]);
    // Until then nobody knew.
    const known = answered(asked, [new Map([[4, 6 * MINUTE]])]);
    expect(asOf(known, { at: 5 * MINUTE }).unanswered).toBe(true);
  });

  /** Asked at minute 1 in the turn `t`, with `after` behind it, answered in the chat at minute 3. */
  const settledLater = (
    provider: string,
    after: readonly (readonly [minute: number, type: string, payload: object])[],
    request: object = { turnId: "t", tool: "Bash", input: {} },
    chats: Parameters<typeof answered>[1] = [new Map([[4, 3 * MINUTE]])],
  ) =>
    answered(
      foldLog(
        [
          [0, "worker_spawned", { name: "Probe" }] as const,
          [0, "agent_session_started", { provider, sessionKey: "own", capabilities: {} }] as const,
          [1, "agent_tool_call", { turnId: "t", toolUseId: "c", name: "Bash", input: {} }] as const,
          [1, "agent_permission_request", { requestId: "r", ...request }] as const,
          ...after,
        ].map(([minute, type, payload], i) => ({
          seq: i + 1,
          ts: minute * MINUTE,
          type,
          payload: { workerId: W, ...payload },
        })),
        after.length === 0 ? 60 * MINUTE : 0,
      ),
      chats,
    );
  const result = { turnId: "t", toolUseId: "c", content: "Done", isError: false };
  const cancelled = { turnId: "t", status: "error", error: "Turn Cancelled" };
  const child = {
    turnId: "u",
    tool: "commandExecution",
    input: { threadId: "child", turnId: "u", itemId: "i", command: "ls" },
  };

  it.each([
    ["codex", "its result came an hour later", [[60, "agent_tool_result", result]], undefined],
    [
      "claude_code",
      "its result came an hour later",
      [[60, "agent_tool_result", result]],
      undefined,
    ],
    ["codex", "its turn was cancelled later", [[30, "agent_turn_settled", cancelled]], undefined],
    [
      "claude_code",
      "its turn was cancelled later",
      [[30, "agent_turn_settled", cancelled]],
      undefined,
    ],
    [
      "codex",
      "a sub-agent asked, and its worker's turn settled later",
      [[5, "agent_turn_settled", { turnId: "t", status: "ok" }]],
      child,
    ],
    ["codex", "nothing followed it", [], undefined],
    ["claude_code", "nothing followed it", [], undefined],
  ] as const)(
    "keeps the answer's time as the end of the wait: %s, %s",
    (provider, _, after, ask) => {
      const known = settledLater(provider, after, ask);
      const now = 61 * MINUTE;
      const [request, lane, moment] = [
        known.requests.get(4),
        known.lanes.get(W),
        known.moments.find(({ kind }) => kind === "asked"),
      ];
      if (request === undefined || lane === undefined || moment === undefined) {
        throw new Error("the log holds a request");
      }
      expect(asOf(known, { at: 2 * MINUTE }).waiting).toBe(1);
      for (const minute of [3, 5, 30, 60]) {
        expect(asOf(known, { at: minute * MINUTE }).waiting, `minute ${minute}`).toBe(0);
      }
      const present = { now, waiting: new Set<number>() };
      expect(waitEnd(request, lane, present)).toBe(3 * MINUTE);
      expect(lane.requests).toContain(request);
      expect(markOf(known, moment, present).label).toBe("Waited 2 min");
    },
  );

  /** A sub-agent asks at minute 1, its worker's turn settles at 5, and `after` follows. */
  const outlived = (after: Parameters<typeof settledLater>[1], chat: number | null) => {
    const rows = [[5, "agent_turn_settled", { turnId: "t", status: "ok" }] as const, ...after];
    const known = answered({ ...settledLater("codex", rows, child, []), now: 80 * MINUTE }, [
      new Map(chat === null ? [] : [[4, chat]]),
    ]);
    const [request, lane, moment] = [
      known.requests.get(4),
      known.lanes.get(W),
      known.moments.find(({ kind }) => kind === "asked"),
    ];
    if (request === undefined || lane === undefined || moment === undefined) {
      throw new Error("the log holds a request");
    }
    const present = { now: known.now, waiting: new Set<number>() };
    return {
      until: waitedUntil(request),
      end: waitEnd(request, lane, present),
      label: markOf(known, moment, present).label,
    };
  };
  const over = [
    70,
    "agent_block",
    {
      turnId: "later",
      blockIndex: 0,
      kind: "subAgentActivity",
      content: { type: "subAgentActivity", id: "a", agentThreadId: "child", kind: "completed" },
    },
  ] as const;

  it("ends the wait of a sub-agent that outlived its worker's turn at the answer, not at that turn's end", () => {
    const waited = { until: 61 * MINUTE, end: 61 * MINUTE, label: "Waited 1 h" };
    expect(outlived([], 61 * MINUTE)).toEqual(waited);
    expect(outlived([over], 61 * MINUTE)).toEqual(waited);
  });

  it("gives no length to the wait of a sub-agent whose answer nobody knows, until it is reported over", () => {
    expect(outlived([], null)).toEqual({ until: null, end: 5 * MINUTE, label: "Asked You" });
    // No answer can have come later than that.
    expect(outlived([over], null)).toEqual({
      until: 70 * MINUTE,
      end: 70 * MINUTE,
      label: "Waited 1 h 9 min",
    });
  });

  it("knows after the result, too, that a request was open past its ten minutes and until when", () => {
    const asked = settledLater("claude_code", [[60, "agent_tool_result", result]]);
    const known = answered(asked, [new Map([[4, 20 * MINUTE]])]);
    expect(asOf(known, { at: 15 * MINUTE }).waiting).toBe(1);
    expect(asOf(known, { at: 20 * MINUTE }).waiting).toBe(0);
  });

  it("puts no answer after the result that it led to", () => {
    const asked = settledLater("codex", [[2, "agent_tool_result", result]]);
    expect(asked.requests.get(4)?.answeredAt).toBe(2 * MINUTE);
  });

  it("counts the silence of a playhead in the past from the answer, and says so", () => {
    const at = 17 * MINUTE;
    for (const after of [[], [[60, "agent_tool_result", result]]] as const) {
      const known = settledLater("codex", after);
      expect(asOf(known, { at }).working).toBe(1);
      const [lane] = asOf(known, { at: 40 * MINUTE }).lanes;
      expect(lane).toMatchObject({
        state: "silent",
        since: 3 * MINUTE,
        explains: { at: 1 * MINUTE },
      });
    }
  });

  it.each(["codex", "claude_code"])(
    "counts a turn that fell silent after an answer as unfinished: %s",
    (provider) => {
      const known = settledLater(provider, []);
      expect(digest(known, 0).unfinished.map(({ kind, seq }) => [kind, seq])).toEqual([
        ["silent", 4],
      ]);
      const { others } = needs(known, { live: new Set([W]) });
      expect(others.map(({ kind }) => kind)).toEqual(["silent"]);
      // It lies behind the mark of the event it stands for, which its seq finds first.
      expect(known.moments.at(-1)?.kind).toBe("silent");
    },
  );

  it("makes no silent mark of a turn that another request holds, or that a gap follows", () => {
    const more = { turnId: "t", requestId: "r2", tool: "Bash", input: { command: "ls" } };
    const held = settledLater("codex", [[4, "agent_permission_request", more]]);
    const late = { ...held, now: 60 * MINUTE };
    const kinds = (of: typeof held) => of.moments.map(({ kind }) => kind);
    const again = answered(late, [new Map([[4, 3 * MINUTE]])]);
    expect(kinds(again)).not.toContain("silent");
    const tear = { from: MINUTE, to: 2 * MINUTE, fromSeq: 4, toSeq: Number.POSITIVE_INFINITY };
    const torn = { ...log("codex", {}), tears: [tear] };
    expect(kinds(answered(torn, [new Map([[4, 3 * MINUTE]])]))).not.toContain("silent");
  });

  it("changes nothing where the chats know no more than the log", () => {
    const asked = log("claude_code", {}, false);
    // A subagent's call is not in the log, and neither is its denial.
    expect(answered(asked, [new Map([[4, null]])])).toBe(asked);
    expect(answered(asked, [new Map([[99, 1]])])).toBe(asked);
    expect(answered(asked, [])).toBe(asked);
  });
});

describe("needs", () => {
  it("names what waits on a person, then the rest worst first", () => {
    const { waiting, others } = needs(recording);
    expect(waiting.map(({ request }) => request.seq)).toEqual([night.seqOf("stillWaiting")]);
    expect(others.map(({ kind, moment }) => [kind, nameOf(moment.worker)])).toEqual([
      ["shipFailed", "Invoice PDF"],
      ["silent", "CSV Importer"],
      ["exited", "Soak Test"],
      ["killedWithWork", "Rate Limiter"],
    ]);
  });

  it("does not count a denial that was already decided, or an answered request", () => {
    const seqs = needs(recording).waiting.map(({ moment }) => moment.seq);
    expect(seqs).not.toContain(night.seqOf("alreadyDenied"));
    expect(seqs).not.toContain(night.seqOf("codexAsked"));
  });

  it("does not wait on a worker that no longer exists", () => {
    const at = recording.to + 60 * 60_000;
    expect(needs(recording, { at }).waiting).toHaveLength(1);
    expect(needs(recording, { at, live: new Set() }).waiting).toEqual([]);
  });

  it("names a worker that went while its own request held its turn", () => {
    const crashed = foldLog([
      row(1, "worker_spawned", { name: "Probe" }),
      row(2, "agent_session_started", { provider: "codex", sessionKey: "s", capabilities: {} }),
      row(3, "agent_tool_call", { turnId: "t", toolUseId: "c", name: "commandExecution" }),
      row(4, "agent_permission_request", {
        turnId: "t",
        requestId: "r",
        tool: "commandExecution",
        input: { threadId: "s", turnId: "t", itemId: "c", command: "pnpm migrate" },
      }),
    ]);
    const at = crashed.to + 8 * 3_600_000;
    const gone = needs(crashed, { at, live: new Set() });
    expect(gone.waiting).toEqual([]);
    expect(gone.others.map((need) => needLine(crashed, need, crashed.to))).toEqual([
      "Probe Went Silent Mid-Turn",
    ]);
    expect(gone.others).toMatchObject([{ kind: "silent", older: false, moment: { turn: "t" } }]);
    expect(needs(crashed, { at, live: new Set(), since: at }).others[0]?.older).toBe(true);
    const listed = needs(crashed, { at, live: new Set([A]) });
    expect(listed.waiting).toHaveLength(1);
    expect(listed.others).toEqual([]);
  });

  it("names a silent turn once, whether or not its worker is known to be gone", () => {
    const at = recording.to + 60 * 60_000;
    const later = foldLog(night.events, at);
    const silent = (live: Set<string> | null) =>
      needs(later, { at, live }).others.filter(({ kind }) => kind === "silent");
    const turns = silent(new Set()).flatMap(({ moment }) => ("turn" in moment ? moment.turn : []));
    expect(turns).toHaveLength(new Set(turns).size);
    expect(turns.length).toBe(silent(null).length + 1);
  });

  const A = "00000000-0000-4000-8000-00000000000a";
  const row = (seq: number, type: string, more: object): DomainEvent => ({
    seq,
    ts: seq * 1000,
    type,
    payload: { workerId: A, ...more },
  });
  const kinds = (...rows: DomainEvent[]) => needs(foldLog(rows)).others.map(({ kind }) => kind);

  it("still names a request of an agent whose shell has exited", () => {
    const start = (provider: string) =>
      row(1, "agent_session_started", { provider, sessionKey: "s", capabilities: {} });
    const ask = (seq: number) =>
      row(seq, "agent_permission_request", {
        turnId: "t",
        requestId: "r",
        tool: "Bash",
        input: {},
      });
    const exit = (seq: number) => row(seq, "worker_state", { state: "error" });
    for (const provider of ["claude_code", "codex"]) {
      for (const rows of [
        [ask(2), exit(3)],
        [exit(2), ask(3)],
      ]) {
        const { waiting, others } = needs(foldLog([start(provider), ...rows]));
        expect(waiting).toHaveLength(1);
        expect(others).toEqual([]);
      }
    }
  });

  it.each([
    ["claude_code", "Bash", { command: "pnpm migrate" }],
    ["codex", "commandExecution", { itemId: "c", command: "pnpm migrate" }],
  ])(
    "names a request of an agent that was first heard after its shell's exit: %s",
    (provider, tool, input) => {
      const spawned = { name: "Probe" };
      const started = { provider, sessionKey: "s", capabilities: {} };
      const asks = { turnId: "t", requestId: "r", tool, input };
      const calls = { turnId: "t", toolUseId: "c", name: tool, input };
      const exit = { state: "error" };
      for (const rows of [
        // The shell dies while the agent is still being started.
        [
          row(1, "worker_spawned", spawned),
          row(2, "worker_state", exit),
          row(3, "agent_session_started", started),
          row(4, "agent_permission_request", asks),
        ],
        // The agent's start lies before what is loaded.
        [
          row(1, "worker_state", exit),
          row(2, "agent_tool_call", calls),
          row(3, "agent_permission_request", asks),
        ],
      ]) {
        const { waiting, others } = needs(foldLog(rows));
        expect(waiting).toHaveLength(1);
        expect(others).toEqual([]);
      }
    },
  );

  it("puts what happened since the person left before what is older, whatever its kind", () => {
    const HOUR = 3_600_000;
    const by = (workerId: string, seq: number, hours: number, type: string, more: object) => ({
      ...row(seq, type, { workerId, ...more }),
      ts: hours * HOUR,
    });
    // Two nights, each with an "Invoice PDF" that could not ship; the second also has a crash.
    const log = [
      by("a", 1, 1, "worker_spawned", { name: "Invoice PDF" }),
      by("a", 2, 1, "ship_settled", { shipId: "a", status: "error" }),
      by("b", 3, 25, "worker_spawned", { name: "Invoice PDF" }),
      by("b", 4, 25, "ship_settled", { shipId: "b", status: "error" }),
      by("c", 5, 25.5, "worker_state", { state: "error" }),
    ];
    const list = (since?: number) =>
      needs(foldLog(log), since === undefined ? {} : { since }).others.map((need) => [
        need.moment.seq,
        need.older,
      ]);
    // Without a time that the person left, the newest night is what is new.
    expect(list()).toEqual([
      [4, false],
      [5, false],
      [2, true],
    ]);
    expect(list(0)).toEqual([
      [4, false],
      [2, false],
      [5, false],
    ]);
    expect(list(26 * HOUR).map(([, older]) => older)).toEqual([true, true, true]);
  });

  it("lets go of a failure once a later attempt made it good", () => {
    const failedShip = row(1, "ship_settled", { shipId: "a", status: "error" });
    expect(kinds(failedShip)).toEqual(["shipFailed"]);
    expect(kinds(failedShip, row(2, "ship_settled", { shipId: "b", status: "ok" }))).toEqual([]);
    const turn = { status: "error", error: "Boom", durationMs: 1 };
    const failedTurn = row(1, "agent_turn_settled", { turnId: "a", ...turn });
    expect(kinds(failedTurn)).toEqual(["turnFailed"]);
    const next = { turnId: "b", status: "ok", durationMs: 1 };
    expect(kinds(failedTurn, row(2, "agent_turn_settled", next))).toEqual([]);
  });

  it.each(["claude_code", "codex"])(
    "names a worker whose agent died in its turn: %s",
    (provider) => {
      const died = {
        status: "error",
        error: "Process Exited Without A Receipt (x)",
        durationMs: 0,
      };
      const rows = [
        row(1, "worker_spawned", { name: "Probe" }),
        row(2, "agent_session_started", { provider, sessionKey: "s", capabilities: {} }),
        row(3, "agent_tool_call", { turnId: "t", toolUseId: "c", name: "Bash", input: {} }),
        row(4, "agent_turn_settled", { turnId: "t", ...died }),
        row(5, "agent_session_exited", { exitCode: 1 }),
      ];
      const cut = needs(foldLog(rows)).others;
      expect(cut).toMatchObject([{ kind: "turnFailed", moment: { kind: "cut", seq: 4 } }]);
      // The same without a settlement: the session's end is all that tells it.
      expect(needs(foldLog(rows.filter(({ seq }) => seq !== 4))).others).toMatchObject([
        { kind: "turnFailed", moment: { kind: "cut", seq: 5 } },
      ]);
      expect(kinds(...rows, row(6, "worker_killed", {}))).toEqual([]);
      const next = { turnId: "u", status: "ok", durationMs: 1 };
      expect(kinds(...rows, row(6, "agent_turn_settled", next))).toEqual([]);
    },
  );

  it.each(["claude_code", "codex"])(
    "names a worker once its shell and its agent are gone: %s",
    (provider) => {
      const spawned = row(1, "worker_spawned", { name: "Probe" });
      const session = (seq: number) =>
        row(seq, "agent_session_started", { provider, sessionKey: "s", capabilities: {} });
      const call = { turnId: "t", toolUseId: "c", name: "Bash", input: {} };
      const turn = (error: string | null) => ({
        turnId: "t",
        status: error ? "error" : "ok",
        error,
      });
      const shell = (seq: number) => row(seq, "worker_state", { state: "error" });
      const agent = (seq: number) => row(seq, "agent_session_exited", { exitCode: 1 });
      const orders = [
        [
          spawned,
          session(2),
          row(3, "agent_tool_call", call),
          row(4, "agent_turn_settled", turn(null)),
          shell(5),
          agent(6),
        ],
        [
          spawned,
          session(2),
          row(3, "agent_tool_call", call),
          shell(4),
          row(5, "agent_turn_settled", turn("Process Exited Without A Receipt (x)")),
          agent(6),
        ],
        [spawned, shell(2), session(3), agent(4)],
        [spawned, session(2), agent(3), shell(4)],
      ];
      for (const rows of orders) {
        const folded = foldLog(rows);
        expect(folded.lanes.get(A)?.ends).toHaveLength(1);
        expect(needs(folded).others.map((need) => needLine(folded, need, folded.to))).toEqual([
          "Probe Stopped By Itself",
        ]);
        const end = rows.length;
        const again = foldLog([
          ...rows,
          session(end + 1),
          row(end + 2, "agent_permission_request", {
            turnId: "u",
            requestId: "r",
            tool: "Bash",
            input: {},
          }),
        ]);
        expect(needs(again)).toMatchObject({ waiting: [{}], others: [] });
        expect(again.lanes.get(A)?.ends).toEqual([]);
      }
    },
  );

  it("asks nothing about a worker killed with nothing to lose, or killed after its shell exited", () => {
    const exited = row(1, "worker_state", { state: "error" });
    expect(kinds(exited)).toEqual(["exited"]);
    expect(kinds(exited, row(2, "worker_killed", {}))).toEqual([]);
  });
});

describe("narrow", () => {
  const some = new Set([workers["Rate Limiter"], workers["CSV Importer"]]);
  const part = narrow(recording, some);

  it("keeps the lanes, marks, files and money of some workers", () => {
    expect([...part.lanes.keys()]).toEqual([workers["CSV Importer"], workers["Rate Limiter"]]);
    expect(new Set(part.moments.map(({ worker }) => worker))).toEqual(some);
    expect(part.spend).toEqual([]);
    expect(part.files.at(-1)?.distinct).toBe(4);
    const priced = narrow(recording, new Set([workers["API Pagination"]]));
    expect(priced.spend.at(-1)?.dollars).toBeCloseTo(
      recording.lanes.get(workers["API Pagination"])?.money.at(-1)?.dollars ?? 0,
    );
  });

  it("finds the quiet between their own events", () => {
    expect(part.quiet.length).toBeGreaterThan(0);
    expect(part.quiet).toContainEqual(expect.objectContaining({ from: nightTime("00:31:09.030") }));
    const lone = narrow(recording, new Set([workers["Soak Test"]]));
    const lane = recording.lanes.get(workers["Soak Test"]);
    expect([lone.from, lone.to]).toEqual([lane?.first, lane?.last]);
    expect(lone.quiet.map(({ from, to }) => [from, to])).toEqual([
      [nightTime("22:13:46"), nightTime("00:24:12")],
    ]);
  });

  it("holds time still over the whole log, as the marks do, when the clock is set back", () => {
    const spawn = (seq: number, minute: number, workerId: string): DomainEvent => ({
      seq,
      ts: minute * 60_000,
      type: "worker_spawned",
      payload: { workerId, name: workerId },
    });
    const log = [spawn(1, 0, "a"), spawn(2, 100, "b"), spawn(3, 40, "a"), spawn(4, 41, "a")];
    const { to, moments, quiet } = narrow(foldLog(log), new Set(["a"]));
    expect(to).toBe(100 * 60_000);
    expect(moments.at(-1)?.at).toBe(to);
    expect(quiet.map((gap) => [gap.from, gap.to])).toEqual([[0, to]]);
  });

  it("still follows a cause to a worker that is not shown", () => {
    const killed = part.moments.find(({ kind }) => kind === "killed");
    if (killed === undefined) throw new Error("no kill");
    expect(thread(part, killed).before.map(({ moment }) => moment.worker)).toEqual([
      workers["Night Desk"],
    ]);
  });

  it("keeps what could not be read before, between and after their events", () => {
    const row = (seq: number, minute: number, workerId: string): DomainEvent => ({
      seq,
      ts: minute * 60_000,
      type: "worker_input",
      payload: { workerId, preview: "ls" },
    });
    const fold = new LogFold();
    fold.append([row(1, 0, "b")]);
    fold.append([row(5, 10, "b"), row(6, 20, "a"), row(7, 30, "b")], true);
    fold.append([row(9, 40, "b"), row(10, 50, "a")], true);
    const part = narrow(fold.snapshot(80 * 60_000, { torn: true }), new Set(["a"]));
    const spans = foldsOf(part, 80 * 60_000).map(({ kind, from, to }) => [
      kind,
      from / 60_000,
      to / 60_000,
    ]);
    expect([part.from, part.to]).toEqual([0, 50 * 60_000]);
    expect(spans).toEqual([
      ["tear", 0, 10],
      ["quiet", 10, 20],
      ["quiet", 20, 30],
      ["tear", 30, 40],
      ["quiet", 40, 50],
      ["tear", 50, 80],
    ]);
  });

  it("claims no quiet across history that is not loaded", () => {
    const fold = new LogFold();
    const row = (seq: number, ts: number): DomainEvent => ({
      seq,
      ts,
      type: "worker_state",
      payload: { workerId: "a", state: "running" },
    });
    fold.append([row(1, 0)]);
    fold.append([row(2, 3_600_000)], true);
    fold.append([row(3, 7_200_000)]);
    const { quiet } = narrow(fold.snapshot(), new Set(["a"]));
    expect(quiet.map(({ fromSeq }) => fromSeq)).toEqual([2]);
  });

  it("does not begin a worker before its recorded start for the sake of a tear", () => {
    const fold = new LogFold();
    const spawn = (seq: number, workerId: string): DomainEvent => ({
      seq,
      ts: seq * 1000,
      type: "worker_spawned",
      payload: { workerId, name: workerId },
    });
    fold.append([spawn(1, "b")]);
    fold.append([spawn(5, "a")], true);
    expect(narrow(fold.snapshot(), new Set(["a"]))).toMatchObject({ from: 5000, tears: [] });
  });
});

describe("named", () => {
  const later = foldLog(night.events.filter(({ seq }) => seq > night.seqOf("firstAfterCrash")));
  const id = workers["Search Index"];
  const nameless = foldLog([
    { seq: 1, ts: 0, type: "worker_input", payload: { workerId: id, preview: "ls" } },
  ]);

  it("names a lane whose spawn is not loaded, and leaves a recorded name alone", () => {
    expect(nameless.lanes.get(id)?.name).toBeNull();
    expect(named(nameless, new Map([[id, "Search Index"]])).lanes.get(id)?.name).toBe(
      "Search Index",
    );
    const recorded = named(recording, new Map([[id, "Another Name"]]));
    expect(recorded).toBe(recording);
  });

  it("is the same recording when it changes nothing", () => {
    expect(named(later, new Map())).toBe(later);
    expect(named(nameless, new Map([["other", "Other"]]))).toBe(nameless);
  });
});
