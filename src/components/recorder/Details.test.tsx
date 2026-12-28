// What the card of a moment says, and its chain when the recorded cause lies
// before what is loaded: that is read from the log, and where the walk ends
// without a root the card says so.

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Details, InsideTurn } from "#components/recorder/Details";
import { StepRow } from "#components/thread/StepRow";
import type { DomainEvent } from "#lib/event-bus";
import { turnStart } from "#lib/recorder/as-of";
import { Deck } from "#lib/recorder/deck";
import type { LogSource } from "#lib/recorder/feed";
import { foldLog, LogFold, type Moment, type Recording } from "#lib/recorder/recording";
import { momentAt } from "#lib/recorder/thread";
import { spoken, tell } from "#lib/recorder/words";
import { turnsOf } from "#lib/thread/turns";
import { DENIED_EDIT, DENIED_PATH, MOVED_AWAY, SHELL_LOST } from "#test/claude-refusals";
import { type NightMoment, nightTime, recordedNight } from "#test/recorded-night";

const DESK = "00000000-0000-4000-8000-00000000000a";
const OTHER = "00000000-0000-4000-8000-00000000000b";
const START = Date.UTC(2026, 11, 24, 12);
const row = (seq: number, type: string, causeSeq?: number): DomainEvent => ({
  seq,
  ts: START + seq * 1000,
  type,
  payload: { workerId: seq > 8 ? OTHER : DESK },
  ...(causeSeq !== undefined && { causeSeq }),
});
const EARLIER = [row(2, "agent_turn_started"), row(5, "tool_wished", 2)];
const LOADED = [row(9, "worker_killed", 5)];

function show(read: LogSource["read"]) {
  const recording = foldLog(LOADED);
  const deck = new Deck(
    { recording, now: recording.to, live: new Set(), left: null },
    { from: null },
  );
  const moment = momentAt(recording, 9);
  if (moment === null) throw new Error("not loaded");
  deck.pick(moment);
  const source: LogSource = { read, subscribe: () => () => undefined, head: () => 0 };
  render(
    <Details
      deck={deck}
      source={source}
      moment={moment}
      ref={null}
      inside={false}
      onOpenWorker={vi.fn()}
      onDone={vi.fn()}
    />,
  );
}

const readFrom =
  (events: readonly DomainEvent[]): LogSource["read"] =>
  async (after, limit) => ({
    events: events.filter(({ seq }) => seq > after).slice(0, limit),
    through: null,
  });
const chain = () => screen.getAllByRole("listitem").map((item) => item.textContent);

describe("inside a turn", () => {
  const REJECTED =
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
  const of = (seq: number, type: string, payload: object): DomainEvent => ({
    seq,
    ts: START + seq * 1000,
    type,
    payload: { workerId: DESK, turnId: "t", ...payload },
  });
  const call = (seq: number, name: string, input: object) =>
    of(seq, "agent_tool_call", { toolUseId: `c${seq}`, name, input });
  const back = (seq: number, id: number, content: string, isError = true) =>
    of(seq, "agent_tool_result", { toolUseId: `c${id}`, isError, content });
  const RM = { command: "rm -rf old" };
  const recorded = foldLog([
    of(1, "worker_spawned", { name: "Tides" }),
    of(2, "agent_turn_dispatched", {}),
    call(3, "Bash", { command: "ls" }),
    back(4, 3, "a.txt", false),
    call(5, "Bash", RM),
    of(6, "agent_permission_request", { requestId: "q", toolUseId: "c5", tool: "Bash", input: RM }),
    of(7, "agent_permission_resolved", { requestId: "q", by: "user", decision: "deny" }),
    back(8, 5, "Denied By The User"),
    call(9, "Write", { file_path: "/w/n.txt", content: "x" }),
    back(10, 9, REJECTED),
    of(11, "agent_permission_request", {
      requestId: "c12",
      tool: "WebFetch",
      input: {},
      suggestedDecision: "deny",
    }),
    call(12, "WebFetch", { url: "https://example.com" }),
    back(13, 12, "Not Allowed In This Mode"),
    call(14, "Bash", { command: "sleep 8" }),
    call(15, "Read", { file_path: "/w/a.txt" }),
  ]);
  const deck = new Deck(
    { recording: recorded, now: recorded.to, live: new Set([DESK]), left: null },
    { from: null },
  );

  it("says of each call only what the log says became of it", () => {
    const turn = recorded.turns.get("t");
    if (turn === undefined) throw new Error("no turn");
    render(<InsideTurn deck={deck} turn={turn} />);
    const said = [...document.querySelectorAll(".rec-inside li span")].map((one) =>
      one.textContent.trim(),
    );
    expect(said).toEqual([
      "Ran ls",
      "Not Run rm -rf old",
      "Not Run, To Edit /w/n.txt",
      "Not Run, To Fetch https://example.com",
      "Began sleep 8",
      "Requested, To Read /w/a.txt",
    ]);
  });

  it("says the same of a call and of its result where they stand alone", () => {
    const told = (seq: number) => {
      const moment = momentAt(recorded, seq);
      return moment && spoken(tell(recorded, moment));
    };
    expect([3, 4, 5, 8, 15].map(told)).toEqual([
      "Requested ls",
      "Ran ls",
      "Requested rm -rf old",
      "Not Run rm -rf old",
      "Requested, To Read /w/a.txt",
    ]);
  });
});

describe("what is said of a request", () => {
  const input = { command: "rm -rf old", description: "Tidy Up" };
  const facts = (message?: string, more: object = { tool: "Bash", input }) => {
    const rows = [
      { ...row(1, "worker_spawned"), payload: { workerId: DESK, name: "Tides" } },
      {
        ...row(2, "agent_permission_request"),
        payload: { workerId: DESK, turnId: "t", requestId: "q", message, ...more },
      },
    ];
    const recording = foldLog(rows);
    const moment = momentAt(recording, 2);
    if (moment === null) throw new Error("not loaded");
    const deck = new Deck(
      { recording, now: recording.to, live: new Set(), left: null },
      { from: null },
    );
    const source: LogSource = {
      read: readFrom(rows),
      subscribe: () => () => undefined,
      head: () => 0,
    };
    const { container, unmount } = render(
      <Details
        deck={deck}
        source={source}
        moment={moment}
        ref={null}
        inside={false}
        onOpenWorker={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    const said = [...container.querySelectorAll("dt")].map((name) => [
      name.textContent,
      name.nextElementSibling?.textContent,
    ]);
    unmount();
    const names = new Set(["Reason", "Reason Given", "Whose Words", "Description"]);
    return said.filter(([name]) => names.has(name ?? ""));
  };

  it("keeps the agent's words on its command apart from the provider's reason", () => {
    expect(facts()).toEqual([["Description", "Tidy Up"]]);
    expect(facts("Outside The Worktree")).toEqual([
      ["Reason", "Outside The Worktree"],
      ["Description", "Tidy Up"],
    ]);
  });

  it("does not call the reason that Codex gives Codex's own", () => {
    const asked = { command: "ls", reason: "Needs The Network" };
    expect(facts(undefined, { tool: "commandExecution", input: asked })).toEqual([
      ["Reason Given", "Needs The Network"],
      ["Whose Words", "Codex Does Not Say Whose Words These Are"],
    ]);
  });

  it("shows a log that holds them as the reason once, as it is", () => {
    expect(facts("Tidy Up")).toEqual([["Reason", "Tidy Up"]]);
  });
});

describe("a call that was stopped while it ran", () => {
  const STOPPED =
    "The user doesn't want to proceed with this tool use. The tool use was rejected.\n\nCorrection to the text above: this call was stopped while running, not refused before it ran. It may have run in part or in full, and its changes may have been written.";
  const events = [
    ["worker_spawned", { name: "Tides" }],
    ["agent_tool_call", { toolUseId: "a", name: "Bash", input: { command: "sleep 8" } }],
    ["agent_tool_result", { toolUseId: "a", isError: true, content: STOPPED }],
    ["agent_tool_call", { toolUseId: "b", name: "Edit", input: { file_path: "/w/n.txt" } }],
    ["agent_tool_result", { toolUseId: "b", isError: true, content: STOPPED }],
    ["agent_tool_call", { toolUseId: "c", name: "Task", input: { description: "Look" } }],
    ["agent_tool_result", { toolUseId: "c", isError: true, content: STOPPED }],
    ["agent_tool_call", { toolUseId: "d", name: "Bash", input: { command: "false" } }],
    ["agent_tool_result", { toolUseId: "d", isError: true, content: "Exit code 1" }],
    ["agent_turn_settled", { status: "error", error: "Turn Cancelled", cancelled: true }],
  ] as const;
  const recorded = foldLog(
    events.map(([type, payload], index) => ({
      seq: index + 1,
      ts: START + index * 1000,
      type,
      payload: { workerId: DESK, turnId: "t", ...payload },
    })),
  );

  it("is said to have been by the Recorder and by the thread, of one log", () => {
    const deck = new Deck(
      { recording: recorded, now: recorded.to, live: new Set([DESK]), left: null },
      { from: null },
    );
    const [turn] = turnsOf(recorded, DESK, null);
    if (turn === undefined) throw new Error("no turn");
    render(<InsideTurn deck={deck} turn={turn.turn} />);
    const rows = [...document.querySelectorAll(".rec-inside li")];
    expect(rows.map((row) => row.querySelector("span")?.textContent.trim())).toEqual([
      "Stopped While Running sleep 8",
      "Stopped While Editing /w/n.txt",
      "Stopped While Asking A Subagent: Look",
      "Ran false",
    ]);
    // What was stopped is no failure.
    expect(rows.map((row) => row.hasAttribute("data-failed"))).toEqual([false, false, false, true]);
    const { container } = render(
      turn.items.map((item) => <StepRow key={item.seq} item={item} root={null} />),
    );
    expect([...container.querySelectorAll(".failed")].map((one) => one.textContent)).toEqual([
      "Stopped",
      "Stopped",
      "Stopped",
      "Failed",
    ]);
  });
});

describe("a call that Claude Code refused by itself", () => {
  const calls = [
    ["Read", { file_path: "/w/.env" }, DENIED_PATH],
    ["Write", { file_path: "/w/n.txt", content: "x" }, DENIED_PATH],
    ["Edit", { file_path: "/w/.env" }, DENIED_EDIT],
    ["Bash", { command: "rm -rf old" }, MOVED_AWAY],
    ["Bash", { command: "rm -rf old" }, SHELL_LOST],
  ] as const;
  const rows = calls.flatMap(([name, input, content], index) => [
    ["agent_tool_call", { toolUseId: `${index}`, name, input }] as const,
    ["agent_tool_result", { toolUseId: `${index}`, isError: true, content }] as const,
  ]);
  const denied = {
    requestId: "0",
    tool: "Read",
    input: { file_path: "/w/.env" },
    suggestedDecision: "deny",
  };
  it.each([
    ["while its turn runs", []],
    ["after a kill", [["worker_killed", {}]]],
    ["once the end of the turn names it", [["agent_permission_request", denied]]],
  ] as const)("is not said to have run: %s", (_, more) => {
    const recorded = foldLog(
      [["worker_spawned", { name: "Tides" }] as const, ...rows, ...more].map(
        ([type, payload], index) => ({
          seq: index + 1,
          ts: START + index * 1000,
          type,
          payload: { workerId: DESK, turnId: "t", ...payload },
        }),
      ),
    );
    const turn = recorded.turns.get("t");
    if (turn === undefined) throw new Error("no turn");
    const deck = new Deck(
      { recording: recorded, now: recorded.to, live: new Set([DESK]), left: null },
      { from: null },
    );
    render(<InsideTurn deck={deck} turn={turn} />);
    const said = [...document.querySelectorAll(".rec-inside li")];
    expect(said.map((one) => one.querySelector("span")?.textContent.trim())).toEqual([
      "Not Run, To Read /w/.env",
      "Not Run, To Edit /w/n.txt",
      "Not Run, To Edit /w/.env",
      "Not Run rm -rf old",
      "Not Run rm -rf old",
    ]);
    expect(said.filter((one) => one.hasAttribute("data-failed"))).toEqual([]);
  });
});

describe("a cause that is not loaded", () => {
  it("is read from the log, back to its root", async () => {
    show(readFrom([...EARLIER, ...LOADED]));
    expect(chain()[0]).toMatch(/^Reading Its Cause/);
    await screen.findByText("Agent Turn Started");
    expect(chain()).toEqual([
      expect.stringMatching(/^Agent Turn StartedWorker 00000000 Dec 24, .*Caused$/),
      expect.stringMatching(/^Tool WishedWorker 00000000 Dec 24, .*Caused$/),
      expect.stringMatching(/^Killed/),
    ]);
  });

  it("is said to be missing where the log no longer holds it", async () => {
    show(readFrom([...EARLIER.slice(1), ...LOADED]));
    expect(await screen.findByText("Not In The Log")).toBeInTheDocument();
    expect(chain()).toHaveLength(3);
  });

  it("is said to be unreadable when the read fails", async () => {
    show(() => Promise.reject(new Error("database is locked")));
    expect(await screen.findByText("Could Not Be Read")).toBeInTheDocument();
    expect(chain()).toHaveLength(2);
  });
});

describe("the card of a moment", () => {
  const night = recordedNight();
  const recording = foldLog(night.events);
  const named = (name: NightMoment) => {
    const moment = recording.moments.find(({ seq }) => seq === night.seqOf(name));
    if (moment === undefined) throw new Error(`no moment ${name}`);
    return moment;
  };

  /** Shows the card as a press on the strip would, with the playhead at `from` before it. */
  function card(
    moment: Moment,
    {
      live = null,
      from,
      of = recording,
    }: { live?: ReadonlySet<string> | null; from?: number; of?: Recording } = {},
  ) {
    const deck = new Deck({ recording: of, now: of.to, live, left: null }, { from: null });
    if (from !== undefined) deck.goTo(from);
    deck.pick(moment);
    const onOpenWorker = vi.fn();
    const onDone = vi.fn();
    const { unmount } = render(
      <Details
        deck={deck}
        source={{ read: readFrom([]), subscribe: () => () => undefined, head: () => 0 }}
        moment={moment}
        ref={null}
        inside={true}
        onOpenWorker={onOpenWorker}
        onDone={onDone}
      />,
    );
    const field = (term: string) => screen.queryByText(term)?.nextElementSibling?.textContent;
    return { deck, field, onOpenWorker, onDone, unmount };
  }

  it("says who refused, who allowed and who never answered", () => {
    const answers = (["codexAsked", "nobodyAnswered", "stillWaiting"] as const).map((name) => {
      const { field, unmount } = card(named(name), { live: new Set(Object.values(night.workers)) });
      const said = [field("Asked"), field("Answer")];
      unmount();
      return said;
    });
    expect(answers).toEqual([
      ["pnpm add iconv-lite@0.7.2", expect.stringMatching(/^Allowed\. The Answer Itself Is Not/)],
      [
        expect.any(String),
        expect.stringMatching(/^Nobody Answered, So It Was Denied After 10 min$/),
      ],
      ["pnpm migrate --database harbor_dev", "No Answer Is Recorded Yet"],
    ]);
  });

  it("says what stopped a ship and what to do, and leads back to its commit", () => {
    const { deck, field } = card(named("pushRejected"));
    expect(field("Error")).toMatch(/Has Commits This Branch Doesn't/);
    expect(field("To Fix")).toBe("Fetch And Rebase, Then Ship Again");
    const chain = screen.getByRole("list", { name: "Why It Happened" });
    fireEvent.click(within(chain).getByRole("button", { name: /^Commit/ }));
    expect(deck.store.getState().picked?.kind).toBe("commit");
  });

  it("names the branch a ship went to", () => {
    expect(card(named("shipped")).field("Branch")).toMatch(/\S/);
  });

  it("says that a killed worker's work is kept, and what a failed turn failed at", () => {
    const killed = card(named("killed"));
    expect(killed.field("Work")).toBe("Its Worktree Had Unsaved Changes And Was Kept");
    killed.unmount();
    expect(card(named("failed")).field("Error")).toMatch(/\S/);
  });

  it("says of a worktree that left its repository that it was kept", () => {
    const rows = [
      ["worktree_removed", { disposition: "preserved_astray" }],
      ["worker_killed", {}],
    ] as const;
    const log = foldLog(
      rows.map(([type, payload], i) => ({
        seq: i + 1,
        ts: START + i,
        type,
        payload: { workerId: DESK, ...payload },
      })),
    );
    const moment = momentAt(log, 2);
    if (moment === null) throw new Error("not loaded");
    expect(card(moment, { of: log }).field("Work")).toBe(
      "Its Worktree Was Not Safe For Git And Was Kept",
    );
  });

  it("lists both calls of a turn that share an id", () => {
    const complaint = vi.spyOn(console, "error").mockImplementation(() => {});
    const twice = foldLog(
      ["first", "second"].map((command, i) => ({
        seq: i + 1,
        ts: START + i * 1000,
        type: "agent_tool_call",
        payload: { workerId: DESK, turnId: "t", toolUseId: "c", name: "Bash", input: { command } },
      })),
    );
    const moment = momentAt(twice, 2);
    if (moment === null) throw new Error("not loaded");
    card(moment, { of: twice });
    const inside = screen.getByRole("region", { name: /^Inside This Turn/ });
    const rows = within(inside).getAllByRole("listitem");
    expect(rows.map((item) => item.querySelector("code")?.textContent)).toEqual([
      "first",
      "second",
    ]);
    // React names two rows of one key here.
    expect(complaint).not.toHaveBeenCalled();
  });

  it("says which model answered at that moment, and what a change of it was", () => {
    const worker = { workerId: DESK };
    const rows = [
      [
        "agent_session_started",
        { provider: "claude_code", model: "claude-fable-5-2", sessionKey: "s", capabilities: {} },
      ],
      ["agent_tool_call", { turnId: "t", toolUseId: "c", name: "Agent", input: {} }],
      [
        "agent_model_changed",
        {
          turnId: "t",
          from: "claude-fable-5-2",
          to: "claude-opus-5-6",
          scope: "session",
          reason: "cyber",
        },
      ],
    ] as const;
    const changed = foldLog(
      rows.map(([type, payload], i) => ({
        seq: i + 1,
        ts: START + i * 1000,
        type,
        payload: { ...worker, ...payload },
      })),
    );
    const [sentOut, model] = changed.moments;
    if (sentOut === undefined || model === undefined) throw new Error("two marks");
    const before = card(sentOut, { of: changed });
    expect(screen.getByText(/On claude-fable-5-2$/)).toBeInTheDocument();
    before.unmount();
    const { field } = card(model, { of: changed });
    expect(screen.getByText(/On claude-opus-5-6$/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /: Model Changed To$/ })).toBeInTheDocument();
    expect([field("Before"), field("Now"), field("Reason")]).toEqual([
      "claude-fable-5-2",
      "claude-opus-5-6",
      "cyber",
    ]);
  });

  it("shows what a message carried", () => {
    expect(card(named("handoff")).field("Message")).toMatch(/\S/);
  });

  it("holds what a person sent as far as it is recorded, and why it was not sent", () => {
    const own = { workerId: DESK };
    const sent = foldLog(
      [
        { requestId: "a", prompt: "Fix It\u202E", promptBytes: 9 },
        { requestId: "b" },
        { requestId: "c", prompt: "Fix", promptBytes: 300_000, truncated: true },
        { requestId: "c", turnId: "f", status: "error", error: "It Is Gone\u202E", durationMs: 0 },
      ].map((payload, i) => ({
        seq: i + 1,
        ts: START + i * 1000,
        type: i < 3 ? "agent_turn_requested" : "agent_turn_settled",
        payload: { ...own, ...payload },
      })),
    );
    const said = [1, 2, 3, 4].map((seq) => {
      const moment = momentAt(sent, seq);
      if (moment === null) throw new Error("not loaded");
      const { unmount } = card(moment, { of: sent });
      // The chain below names the message too.
      const fields = ["Message", "Recorded", "Reason"].map(
        (term) => screen.queryByText(term, { selector: "dt" })?.nextElementSibling?.textContent,
      );
      unmount();
      return fields;
    });
    expect(said).toEqual([
      ["Fix It\\u202E", undefined, undefined],
      ["Not Recorded", undefined, undefined],
      ["Fix", "The First 3 Bytes Of 293 KiB", undefined],
      [undefined, undefined, "It Is Gone\\u202E"],
    ]);
  });

  it("says that a chat's prompt is not in the log", () => {
    expect(card(named("chatStarted")).field("Prompt")).toBe("Prompts Are Not In The Log");
  });

  it("holds a finished turn's length, cost, files, last words and calls", () => {
    const turns = [...recording.turns.values()];
    const turn = turns.find(
      ({ outcome, dollars, said, calls, worker, start, end }) =>
        outcome === "finished" &&
        dollars !== null &&
        said.length > 0 &&
        calls.length > 1 &&
        recording.files.some(
          (file) => file.worker === worker && file.at >= start && end !== null && file.at <= end,
        ),
    );
    const moment = recording.moments.find(({ seq }) => seq === turn?.endSeq);
    if (turn === undefined || moment === undefined) throw new Error("the night has such a turn");
    const { field } = card(moment);
    expect(field("Turn")).toMatch(new RegExp(`, ${turn.calls.length} Tool Calls$`));
    expect(field("Cost")).toMatch(/^\$\d/);
    expect(field("Files")).toMatch(/\.\w+/);
    expect(screen.getByRole("heading", { name: "Last Thing It Said" })).toBeInTheDocument();
    const inside = screen.getByRole("region", { name: "Inside This Turn" });
    expect(within(inside).getAllByRole("listitem")).toHaveLength(turn.calls.length);
  });

  it("says that the last words were cut off", () => {
    const turnId = "t";
    const cut = foldLog(
      [
        { type: "agent_turn_dispatched" },
        {
          type: "agent_block",
          blockIndex: 0,
          kind: "text",
          content: { text: "Half a sen" },
          partial: true,
        },
        { type: "agent_turn_settled", status: "error", durationMs: 0, cancelled: true },
      ].map(({ type, ...payload }, i) => ({
        seq: i + 1,
        ts: i * 1000,
        type,
        payload: { workerId: "00000000-0000-4000-8000-00000000000a", turnId, ...payload },
      })),
    );
    const moment = cut.moments.at(-1);
    if (moment === undefined) throw new Error("the stop is a moment");
    card(moment, { of: cut });
    expect(screen.getByRole("heading", { name: "Last Thing It Said, Cut Off" })).toBeVisible();
    expect(screen.getByText("Half a sen")).toBeVisible();
  });

  it("says that the last words that are loaded were cut off", () => {
    const event = (seq: number, type: string, payload: object = {}): DomainEvent => ({
      seq,
      ts: seq * 1000,
      type,
      payload: { workerId: "00000000-0000-4000-8000-00000000000a", turnId: "t", ...payload },
    });
    const fold = new LogFold();
    fold.append([event(1, "agent_turn_dispatched")]);
    // What came between, in the middle of the turn, could not be read.
    fold.append(
      [
        event(7, "agent_block", {
          blockIndex: 0,
          kind: "text",
          content: { text: "Half a sen" },
          partial: true,
        }),
        event(8, "agent_turn_settled", { status: "error", durationMs: 0, cancelled: true }),
      ],
      true,
    );
    const cut = fold.snapshot();
    const moment = cut.moments.at(-1);
    if (moment === undefined) throw new Error("the stop is a moment");
    card(moment, { of: cut });
    expect(
      screen.getByRole("heading", { name: "Last Thing It Said That Is Loaded, Cut Off" }),
    ).toBeVisible();
  });

  it("tells only what was known of a turn that still ran at the playhead", () => {
    const turn = [...recording.turns.values()].find(
      ({ calls, end, start }) => end !== null && end - start > 120_000 && calls.length > 3,
    );
    const middle = turn?.calls[1]?.at;
    const moment = turn && turnStart(turn);
    if (moment === undefined || middle === undefined) throw new Error("no long turn");
    const { field } = card(moment, { from: middle });
    expect(screen.getByRole("heading", { level: 2, name: /Still Running At/ })).toBeInTheDocument();
    expect(field("Turn")).toMatch(/, 2 Tool Calls$/);
    expect(field("Cost")).toBeUndefined();
  });

  it("opens a worker that exists, and only that", () => {
    const rateLimiter = night.workers["Rate Limiter"];
    const gone = card(named("killed"), { live: new Set() });
    expect(screen.queryByRole("button", { name: "Open Rate Limiter" })).not.toBeInTheDocument();
    gone.unmount();
    const { onOpenWorker } = card(named("killed"), { live: new Set([rateLimiter]) });
    fireEvent.click(screen.getByRole("button", { name: "Open Rate Limiter" }));
    expect(onOpenWorker).toHaveBeenCalledWith(rateLimiter);
  });

  it("closes with Escape and with its button, and gives the focus back", () => {
    for (const close of [
      () => fireEvent.keyDown(screen.getByRole("region", { name: /^Rate/ }), { key: "Escape" }),
      () => fireEvent.click(screen.getByRole("button", { name: "Close The Details" })),
    ]) {
      const { deck, onDone, unmount } = card(named("killed"));
      close();
      expect(deck.store.getState().picked).toBeNull();
      expect(onDone).toHaveBeenCalledOnce();
      unmount();
    }
  });

  it("zooms to its thread", () => {
    const { deck } = card(named("pushRejected"), { from: nightTime("23:00:00") });
    fireEvent.click(screen.getByRole("button", { name: "Zoom To Thread" }));
    expect(deck.store.getState().said).toMatch(/In View, The Whole Thread$/);
  });
});
