// One invented night as `events_since` returns it, for the recorder's suites:
// nine workers, two stretches of quiet, a crash, and every shape the adapters
// and the engine record that a reader of the log has to get right. Each of
// those has a label in `NightMoment`.
//
// What makes it a log and not a list (crates/swarm-core/src):
// - events that are never persisted use up seqs, `system_metrics` alone two a
//   second, so there are holes in the seqs everywhere (orchestration/engine.rs);
// - a crash records nothing, and the next start skips to a new block of seqs;
// - the adapters' `agent_*` events carry no `causeSeq` and no `originWorker`;
// - payload keys are sorted, because the log stores `serde_json` maps.
//
// Times are written as the night's clock, in UTC.

import type { DomainEvent } from "#lib/event-bus";

/** The moments a test can ask for by name. */
export type NightMoment =
  | "chatStarted"
  | "spawnedByTool"
  | "claudeAsked"
  | "threeSubagents"
  | "failed"
  | "handoff"
  | "claudeInterrupted"
  | "goodCommit"
  | "shipped"
  | "cutOff"
  | "killed"
  | "shellExited"
  | "codexAsked"
  | "codexAnswered"
  | "lastBeforeCrash"
  | "firstAfterCrash"
  | "nobodyAnswered"
  | "deniedByTimeout"
  | "fourSubagents"
  | "codexInterrupted"
  | "badCommit"
  | "pushRejected"
  | "alreadyDenied"
  | "stillWaiting";

export interface RecordedNight {
  readonly events: readonly DomainEvent[];
  readonly seqOf: (moment: NightMoment) => number;
  /** Worker ids by name. */
  readonly workers: Readonly<Record<NightWorker, string>>;
}

export type NightWorker =
  | "Night Desk"
  | "API Pagination"
  | "Flaky Ledger Test"
  | "CSV Importer"
  | "Rate Limiter"
  | "Soak Test"
  | "Invoice PDF"
  | "Docs Sweep"
  | "Search Index";

const DAY_MS = 86_400_000;
const DUSK = Date.UTC(2026, 11, 23);
const METRICS_EVERY_MS = 500;
const SEQ_BLOCK = 1024;
const CRASH = "02:41:30";
const HOME = "/home/dev/.swarm/worktrees/harbor-5c1e90fa";

/** The time of a clock reading: before noon it is the next day's. */
export function nightTime(clock: string): number {
  const [hours = 0, minutes = 0, seconds = 0] = clock.split(":").map(Number);
  const day = hours < 12 ? DAY_MS : 0;
  return DUSK + day + (hours * 60 + minutes) * 60_000 + Math.round(seconds * 1000);
}

interface Draft {
  readonly ts: number;
  readonly type: string;
  /** A function where the payload cites other events' seqs, known only at the end. */
  readonly payload: object | ((seqOf: (draft: Draft) => number) => object);
  readonly cause: Draft | undefined;
  readonly origin: string | undefined;
}

type Provenance = Partial<Pick<Draft, "cause" | "origin">>;

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, inner]) => [key, sorted(inner)]),
  );
}

class NightLog {
  readonly #drafts: Draft[] = [];
  #ids = 0;

  /** A UUID no other call returns. */
  id(): string {
    this.#ids += 1;
    const hex = this.#ids.toString(16).padStart(8, "0");
    return `${hex}-0000-4000-8000-${hex.padStart(12, "0")}`;
  }

  add(clock: string, type: string, payload: Draft["payload"], from: Provenance = {}): Draft {
    const draft = { ts: nightTime(clock), type, payload, cause: from.cause, origin: from.origin };
    this.#drafts.push(draft);
    return draft;
  }

  /** Orders the events and issues seqs as the engine does, after those of earlier days. */
  finish(): { events: DomainEvent[]; seqOf: (draft: Draft) => number } {
    const drafts = this.#drafts.toSorted((a, b) => a.ts - b.ts);
    const seqs = new Map<Draft, number>();
    const crash = nightTime(CRASH);
    const head = 418_233;
    let seq = head;
    let last = drafts[0]?.ts ?? 0;
    for (const draft of drafts) {
      if (last < crash && draft.ts > crash) {
        seq = head + SEQ_BLOCK * Math.ceil((seq - head) / SEQ_BLOCK);
        last = draft.ts - 30_000;
      }
      const ticks = Math.floor((draft.ts - last) / METRICS_EVERY_MS);
      seq += ticks + 1;
      last += ticks * METRICS_EVERY_MS;
      seqs.set(draft, seq);
    }
    const seqOf = (draft: Draft) => {
      const found = seqs.get(draft);
      if (found === undefined) throw new Error(`no seq for ${draft.type}`);
      return found;
    };
    const events = drafts.map((draft): DomainEvent => {
      const { ts, type, payload, cause, origin } = draft;
      return {
        seq: seqOf(draft),
        ts,
        ...(origin !== undefined && { originWorker: origin }),
        ...(cause !== undefined && { causeSeq: seqOf(cause) }),
        type,
        payload: sorted(typeof payload === "function" ? payload(seqOf) : payload),
      };
    });
    return { events, seqOf };
  }
}

/** A clock reading `seconds` after another. */
function later(clock: string, seconds: number): string {
  return new Date(nightTime(clock) + seconds * 1000).toISOString().slice(11, 23);
}

class Worker {
  readonly log: NightLog;
  readonly id: string;
  readonly root: string;
  readonly worktree: Draft;
  readonly spawned: Draft;

  constructor(log: NightLog, name: NightWorker, clock: string, from: Provenance = {}) {
    this.log = log;
    this.id = log.id();
    this.root = `${HOME}/w-${this.id.slice(0, 8)}`;
    this.spawned = this.add(
      clock,
      "worker_spawned",
      { name, pid: 4242, isolation: "worktree" },
      from,
    );
    this.worktree = this.add(
      clock,
      "worktree_created",
      {
        sessionId: null,
        repoRoot: "/home/dev/src/harbor",
        worktreePath: this.root,
        branch: `swarm/${this.id.slice(0, 8)}`,
        baseCommit: "4be19c07",
      },
      from,
    );
  }

  add(clock: string, type: string, payload: object, from: Provenance = {}): Draft {
    return this.log.add(clock, type, { workerId: this.id, ...payload }, from);
  }

  ship(clock: string, sha: string, pushed: boolean): { commit: Draft; settled: Draft } {
    const shipId = this.log.id();
    const step = (at: string, name: string, status: string, detail: string | null = null) =>
      this.add(at, "ship_progress", { shipId, step: name, status, detail });
    const started = step(clock, "staging", "running");
    step(later(clock, 12), "commit", "ok", sha);
    const commit = this.log.add(later(clock, 12), "commit_created", (seqOf) => ({
      workerId: this.id,
      sha,
      branch: `swarm/${this.id.slice(0, 8)}`,
      seqFrom: seqOf(this.worktree),
      seqTo: seqOf(started),
    }));
    step(later(clock, 13), "push", "running");
    const settled = this.add(later(clock, 18), "ship_settled", {
      shipId,
      commitSha: pushed ? sha : null,
      pushedRef: pushed ? `origin/swarm/${this.id.slice(0, 8)}` : null,
      prUrl: pushed ? "https://github.com/example/harbor/compare/main" : null,
      status: pushed ? "ok" : "error",
      error: pushed
        ? null
        : {
            kind: "pushRejected",
            message: "`origin` Has Commits This Branch Doesn't.",
            remedy: "fetchAndRebase",
            output: " ! [rejected] (fetch first)",
          },
    });
    return { commit, settled };
  }
}

type Provider = "claude_code" | "codex";

class Agent extends Worker {
  readonly provider: Provider;
  /** Codex's running total over its thread. */
  #tokens = 0;
  #turn = "";
  #began = "";

  constructor(log: NightLog, name: NightWorker, provider: Provider, clock: string) {
    super(log, name, clock);
    this.provider = provider;
    this.add(later(clock, 3), "agent_session_started", {
      provider,
      sessionKey: log.id(),
      model: provider === "codex" ? "gpt-6-astra" : "claude-opus-5-6",
      cwd: this.root,
      capabilities: {
        partialDeltas: true,
        resume: true,
        nativeCost: provider === "claude_code",
        permissionModes: ["restricted", "standard", "write_enabled"],
        cancelGranularity: "graceful",
        interruptMidturn: false,
        worktreeAware: true,
        interactivePermissions: true,
      },
    });
  }

  /** Begins a turn. The log says nothing about it: the first event follows seconds later. */
  begin(clock: string): void {
    this.#turn = this.log.id();
    this.#began = clock;
  }

  step(clock: string, type: string, payload: object): Draft {
    return this.add(clock, type, { turnId: this.#turn, ...payload });
  }

  say(clock: string, words: string): void {
    const content = this.provider === "codex" ? { text: words } : { type: "text", text: words };
    this.step(clock, "agent_block", { blockIndex: 0, kind: "text", content });
  }

  call(clock: string, name: string, input: object): { id: string; draft: Draft } {
    const id = this.log.id();
    return { id, draft: this.step(clock, "agent_tool_call", { toolUseId: id, name, input }) };
  }

  result(clock: string, toolUseId: string, content: unknown, isError = false): Draft {
    return this.step(clock, "agent_tool_result", { toolUseId, isError, content });
  }

  run(clock: string, command: string, seconds: number): void {
    if (this.provider === "claude_code") {
      const { id } = this.call(clock, "Bash", { command, description: "Run it" });
      this.result(later(clock, seconds), id, "ok");
      return;
    }
    const typed = `/bin/bash -lc '${command}'`;
    const { id } = this.call(clock, "commandExecution", { command: typed, cwd: this.root });
    this.result(later(clock, seconds), id, {
      type: "commandExecution",
      command: typed,
      status: "completed",
      exitCode: 0,
    });
  }

  edit(clock: string, file: string): void {
    const path = `${this.root}/${file}`;
    const { id } =
      this.provider === "codex"
        ? this.call(clock, "fileChange", {
            changes: [{ path, kind: { type: "update" }, diff: "" }],
          })
        : this.call(clock, "Edit", { file_path: path, old_string: "a", new_string: "b" });
    this.result(later(clock, 1), id, "The file has been updated.");
  }

  fanOut(clock: string, tasks: readonly string[]): Draft {
    const calls = tasks.map((description, i) =>
      this.call(later(clock, i * 2), "Agent", { description, prompt: description }),
    );
    for (const [i, { id }] of calls.entries()) {
      this.result(later(clock, 60 + i * 40), id, [{ type: "text", text: "3 findings." }]);
    }
    const [first] = calls;
    if (first === undefined) throw new Error("a fan-out of nothing");
    return first.draft;
  }

  /** Codex cites the tool call it asks about; Claude Code repeats its input. */
  ask(clock: string, command: string, why: string): { id: string; request: Draft } {
    if (this.provider === "claude_code") {
      const input = { command, description: why };
      const { id } = this.call(clock, "Bash", input);
      const request = this.step(later(clock, 0.06), "agent_permission_request", {
        requestId: this.log.id(),
        tool: "Bash",
        input,
        message: why,
      });
      return { id, request };
    }
    const typed = `/bin/bash -lc '${command}'`;
    const { id } = this.call(clock, "commandExecution", { command: typed, cwd: this.root });
    const request = this.step(later(clock, 0.03), "agent_permission_request", {
      requestId: "0",
      tool: "commandExecution",
      input: { kind: "command", itemId: id, reason: why, command: typed, cwd: this.root },
    });
    return { id, request };
  }

  /** `dollars` is Claude Code's own price; a Codex settlement has none, only its thread's total. */
  settle(clock: string, error: string | null = null, dollars = 0.5): Draft {
    this.#tokens += 1000;
    const codex = this.provider === "codex";
    const total = { totalTokens: this.#tokens, inputTokens: this.#tokens - 100, outputTokens: 100 };
    return this.step(clock, "agent_turn_settled", {
      status: error === null ? "ok" : "error",
      error,
      costUsd: codex ? null : dollars,
      usage: codex
        ? { total, last: { totalTokens: 400 }, modelContextWindow: 400_000 }
        : { input_tokens: 10, cache_read_input_tokens: 800, output_tokens: 90 },
      durationMs: nightTime(clock) - nightTime(this.#began),
      numTurns: codex ? null : 3,
    });
  }

  /** What the adapter records when it kills the process: a settlement of its own when a turn ran. */
  stop(clock: string, mid: boolean): Draft | undefined {
    const settled = mid
      ? this.step(clock, "agent_turn_settled", {
          status: "error",
          error: "Process Exited Without A Receipt (No Stderr Output)",
          costUsd: null,
          usage: null,
          durationMs: 0,
          numTurns: null,
        })
      : undefined;
    const exit = mid ? { exitCode: null, signal: "SIGKILL" } : { exitCode: 0, signal: null };
    this.add(clock, "agent_session_exited", exit);
    return settled;
  }

  /** Ordinary turns of three minutes from `from`, the last one settled by `to`. */
  work(from: string, to: string, files: readonly string[]): void {
    const end = nightTime(to);
    for (
      let clock = from, i = 0;
      nightTime(clock) + 180_000 <= end;
      clock = later(clock, 200), i++
    ) {
      this.begin(clock);
      this.say(later(clock, 8), "Reading the callers first.");
      this.run(later(clock, 20), "git status --short", 2);
      this.edit(later(clock, 70), files[i % files.length] ?? "README.md");
      this.run(later(clock, 90), "pnpm vitest run", 60);
      this.say(later(clock, 170), "The tests pass.");
      this.settle(later(clock, 180));
    }
  }
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("the night's script skipped a scene");
  return value;
}

export function recordedNight(): RecordedNight {
  const log = new NightLog();
  const sessionId = log.id();
  log.add("22:08:00", "session_created", { sessionId, name: "Harbor Overnight" });

  // 22:08 to 00:31: a chat worker directs four agents and a plain terminal.
  const desk = new Worker(log, "Night Desk", "22:08:21");
  const pagination = new Agent(log, "API Pagination", "claude_code", "22:09:05");
  const flaky = new Agent(log, "Flaky Ledger Test", "claude_code", "22:09:50");
  const importer = new Agent(log, "CSV Importer", "codex", "22:10:40");
  const limiter = new Agent(log, "Rate Limiter", "codex", "22:11:30");
  for (const { id: workerId } of [desk, pagination, flaky, importer, limiter]) {
    log.add("22:11:40", "session_worker_added", { sessionId, workerId });
  }

  const chat = (clock: string) => {
    const model = "claude-opus-5-6";
    const cause = desk.add(clock, "agent_turn_started", { model, requestId: log.id() });
    return { cause, origin: desk.id };
  };
  const plan = (clock: string, from: Provenance) =>
    log.add(clock, "file_written", { path: `${desk.root}/NIGHT-PLAN.md`, bytes: 1846 }, from);
  const bus = (clock: string, from: Worker, to: Worker | null, topic: string, cause?: Draft) =>
    log.add(
      clock,
      "bus_message",
      {
        messageId: log.id(),
        fromWorker: from.id,
        toWorker: to?.id ?? null,
        topic,
        payload: { note: topic },
      },
      { origin: from.id, cause },
    );

  const opening = chat("22:13:10");
  plan("22:13:29", opening);
  const soak = new Worker(log, "Soak Test", "22:13:34", opening);
  for (const [clock, preview] of [
    ["22:13:40", "pnpm install --frozen-lockfile"],
    ["22:13:46", "pnpm soak --hours 2"],
  ] as const) {
    soak.add(
      clock,
      "worker_input",
      { bytes: preview.length + 1, source: "tool", preview },
      opening,
    );
  }
  bus("22:13:50", desk, null, "plan", opening.cause);

  pagination.work("22:12:00", "22:47:00", ["src/api/list.ts", "src/api/cursor.ts"]);
  pagination.begin("22:48:00");
  const threeSubagents = pagination.fanOut("22:49:29", [
    "Find callers that still pass an offset",
    "Check the cursor against deleted rows",
    "Compare the docs with the new parameters",
  ]);
  pagination.settle("22:55:00", null, 1.25);
  pagination.work("22:56:00", "00:02:00", ["src/api/router.ts", "docs/api.md"]);
  const good = pagination.ship("00:03:34", "535968a82c", true);
  bus("00:03:56", pagination, null, "shipped", good.settled);
  pagination.work("00:06:00", "00:20:00", ["src/api/list.ts"]);

  flaky.work("22:12:30", "22:32:00", ["src/ledger/post.ts"]);
  flaky.begin("22:34:00");
  const quick = flaky.ask("22:34:56", "pnpm migrate --database ledger_test", "Apply migrations");
  flaky.result("22:35:14", quick.id, "Applied 1 migration");
  flaky.settle("22:37:27");
  flaky.work("22:39:00", "23:06:00", ["src/ledger/clock.ts"]);
  flaky.begin("23:08:00");
  flaky.say("23:13:07", "API Error: 529 Overloaded.");
  const failed = flaky.settle(
    "23:13:08",
    "API Error: 529 Overloaded. (Stop Reason: stop_sequence)",
  );
  const handoff = bus("23:13:38", flaky, limiter, "handoff");
  flaky.work("23:17:00", "23:49:00", ["src/ledger/balance.ts"]);
  flaky.begin("23:51:14");
  flaky.run("23:51:30", "pnpm vitest run src/ledger", 40);
  const claudeInterrupted = flaky.settle("23:52:42", "Turn Cancelled");
  flaky.work("23:54:00", "00:24:00", ["src/ledger/post.ts"]);

  limiter.work("22:13:00", "00:04:00", ["src/http/rate-limit.ts", "src/http/middleware.ts"]);
  const progress = chat("23:17:00");
  plan("23:17:20", progress);
  bus("23:17:28", desk, importer, "priority", progress.cause);
  limiter.begin("00:05:00");
  limiter.run("00:05:10", "rg -n tokenBucket src", 2);
  limiter.call("00:12:12", "commandExecution", {
    command: "/bin/bash -lc 'pnpm vitest run src/http'",
    cwd: limiter.root,
  });
  const killing = chat("00:12:25");
  const cutOff = required(limiter.stop("00:12:39.500", true));
  limiter.add(
    "00:12:39.820",
    "worktree_removed",
    {
      worktreePath: limiter.root,
      branch: "swarm/rate-limiter",
      disposition: "preserved_dirty",
      headCommit: "b4defd1e",
      reason: "fatal: contains modified or untracked files",
    },
    killing,
  );
  const killed = limiter.add("00:12:39.820", "worker_killed", {}, killing);
  log.add("00:12:39.855", "session_worker_removed", { sessionId, workerId: limiter.id });
  plan("00:12:48", killing);
  const shellExited = soak.add("00:24:12", "worker_state", { state: "error" });

  // The importer asks last and holds the only wait of the first quiet; then the crash.
  importer.work("22:13:30", "00:24:00", ["src/import/csv.ts", "src/import/report.ts"]);
  importer.begin("00:26:44");
  importer.run("00:27:10", "rg -n iconv src", 3);
  const network = importer.ask("00:31:09", "pnpm add iconv-lite@0.7.2", "needs network access");
  const codexAnswered = importer.result("02:21:17", network.id, {
    type: "commandExecution",
    status: "completed",
    exitCode: 0,
    durationMs: 8400,
  });
  importer.edit("02:24:00", "src/import/csv.ts");
  importer.settle("02:27:19");
  importer.begin("02:27:37");
  for (const clock of ["02:28:00", "02:32:00", "02:36:00"])
    importer.run(clock, "pnpm typecheck", 9);
  const { draft: lastBeforeCrash } = importer.call("02:40:12", "commandExecution", {
    command: "/bin/bash -lc 'pnpm vitest run src/import'",
    cwd: importer.root,
  });

  // 05:12 to 07:00: three new agents after the restart.
  const invoice = new Agent(log, "Invoice PDF", "claude_code", "05:12:08");
  const docs = new Agent(log, "Docs Sweep", "claude_code", "05:13:02");
  const search = new Agent(log, "Search Index", "codex", "05:13:49");
  invoice.work("05:14:00", "05:38:00", ["src/invoices/render.ts"]);
  invoice.begin("05:40:00");
  const font = invoice.ask(
    "05:40:59",
    "curl -sSO https://fonts.example.com/sans.woff2",
    "Download",
  );
  const deniedByTimeout = invoice.result(
    "05:50:59.060",
    font.id,
    "No Decision Arrived In Time; Denied Automatically",
    true,
  );
  invoice.settle("05:52:17");
  invoice.work("05:54:00", "06:22:00", ["src/invoices/layout.ts"]);
  const bad = invoice.ship("06:24:04", "a310a480f6", false);
  invoice.work("06:26:00", "06:59:00", ["src/invoices/totals.ts"]);

  docs.work("05:15:00", "05:52:00", ["docs/configuration.md"]);
  docs.begin("05:54:59");
  const fourSubagents = docs.fanOut("05:56:53", [
    "Check every environment variable",
    "Check every command in the guides",
    "Check the webhook examples",
    "Check internal links",
  ]);
  docs.settle("06:06:00");
  docs.work("06:07:00", "06:28:00", ["README.md"]);
  docs.begin("06:29:41");
  const outside = { file_path: "/home/dev/.config/harbor/docs.json", content: "{}" };
  const refusedCall = docs.call("06:31:21", "Write", outside);
  const refusal = "Claude requested permissions to write, but you haven't granted it yet.";
  const alreadyDenied = docs.step("06:31:21.045", "agent_permission_request", {
    requestId: refusedCall.id,
    tool: "Write",
    input: outside,
    suggestedDecision: "deny",
    denialSubclass: "ungranted_write",
    message: refusal,
  });
  docs.result("06:31:21.050", refusedCall.id, refusal, true);
  docs.settle("06:33:00");
  bus("06:33:05", docs, search, "question");
  docs.work("06:34:00", "07:00:50", ["docs/webhooks.md"]);

  search.work("05:15:30", "05:50:00", ["src/search/index.ts"]);
  search.begin("05:52:00");
  search.run("05:52:20", "rg -n tokenize src", 2);
  const codexInterrupted = search.settle("05:59:03", "Turn Interrupted");
  search.work("06:00:30", "06:33:00", ["src/search/query.ts"]);
  search.begin("06:35:07");
  search.run("06:35:20", "pnpm typecheck", 12);
  const stillWaiting = search.ask(
    "06:41:17",
    "pnpm migrate --database harbor_dev",
    "writes outside",
  );

  const { events, seqOf } = log.finish();
  const drafts = {
    chatStarted: opening.cause,
    spawnedByTool: soak.spawned,
    claudeAsked: quick.request,
    threeSubagents,
    failed,
    handoff,
    claudeInterrupted,
    goodCommit: good.commit,
    shipped: good.settled,
    cutOff,
    killed,
    shellExited,
    codexAsked: network.request,
    codexAnswered,
    lastBeforeCrash,
    firstAfterCrash: invoice.spawned,
    nobodyAnswered: font.request,
    deniedByTimeout,
    fourSubagents,
    codexInterrupted,
    badCommit: bad.commit,
    pushRejected: bad.settled,
    alreadyDenied,
    stillWaiting: stillWaiting.request,
  } satisfies Record<NightMoment, Draft>;
  return {
    events,
    seqOf: (moment) => seqOf(drafts[moment]),
    workers: {
      "Night Desk": desk.id,
      "API Pagination": pagination.id,
      "Flaky Ledger Test": flaky.id,
      "CSV Importer": importer.id,
      "Rate Limiter": limiter.id,
      "Soak Test": soak.id,
      "Invoice PDF": invoice.id,
      "Docs Sweep": docs.id,
      "Search Index": search.id,
    },
  };
}
