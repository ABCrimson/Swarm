// What the recorder says about moments, workers and needs.

import { describe, expect, it } from "vitest";
import { asOf } from "#lib/recorder/as-of";
import { momentAt } from "#lib/recorder/chain";
import { clock, day, elapsed } from "#lib/recorder/clock";
import { needs } from "#lib/recorder/digest";
import { keyOf, markOf } from "#lib/recorder/marks";
import { foldLog } from "#lib/recorder/recording";
import {
  answerWords,
  callRow,
  callTold,
  costOf,
  cutWords,
  needLine,
  remedyWords,
  runsOn,
  since,
  spoken,
  stamp,
  stateLine,
  tell,
  workerName,
} from "#lib/recorder/words";
import { DECLINED, PATCH, retryOf } from "#test/codex-retry";
import { within } from "#test/quick";
import { type NightMoment, nightTime, recordedNight } from "#test/recorded-night";

const night = recordedNight();
const recording = foldLog(night.events);
const at = (name: NightMoment) => {
  const moment = recording.moments.find(({ seq }) => seq === night.seqOf(name));
  if (moment === undefined) throw new Error(`no moment ${name}`);
  return moment;
};

describe("a command on one line", () => {
  const said = (command: string, name = "Bash") => {
    const { quote, more } = callRow(name, { command }, null);
    return [quote, more];
  };

  it.each([
    ["git status", "git status", 0],
    ["git status\n", "git status", 0],
    ["\n  ls -la\n\nrm -rf old", "  ls -la", 3],
    ["ls\r\nrm -rf old\r\n", "ls", 1],
    // What only prepares the shell, and a remark, are not what is run.
    [
      "set -euo pipefail\nexport DB=staging\n\n# Oldest first\ncargo run -- \\\n  --apply",
      "cargo run --",
      5,
    ],
    ["#!/bin/sh\nset -o errexit\nmake", "make", 2],
    // A backslash that goes on on no next line belongs to the command.
    ["dir \\", "dir \\\\", 0],
    ["cd C:\\\ndir", "cd C:\\\\", 1],
    // A line that may run something is never passed over.
    ["set -e; rm -rf old\nls", "set -e; rm -rf old", 1],
    ["set $(rm -rf old)\nls", "set $(rm -rf old)", 1],
    ["export A=$(rm -rf old)\nls", "export A=$(rm -rf old)", 1],
    ["export A=1 && rm -rf old\nls", "export A=1 && rm -rf old", 1],
    ["# Look\rrm -rf old\nls", "# Look\\rrm -rf old", 1],
    ["set -e\u2028rm\nls", "set -e\\u2028rm", 1],
    // Nothing else is there.
    ["# Look\nset -e", "# Look", 1],
  ])(
    "says of %j the first line that runs something, and how many others there are",
    (command, quote, more) => {
      expect(said(command)).toEqual([quote, more]);
    },
  );

  // An agent writes it, and its row is drawn again and again: no length of blanks may hold the page.
  it.each([
    ["before it", (blanks: string) => `${blanks}ls\nmake`],
    ["in it", (blanks: string) => `ls${blanks}x \\\nmake`],
    ["behind it", (blanks: string) => `ls${blanks};\nmake`],
    ["in a remark with a break", (blanks: string) => `#${blanks}\rls\nmake`],
    ["in an option", (blanks: string) => `set${blanks}-e${blanks};\nmake`],
    ["in a value", (blanks: string) => `export${blanks}A=1${blanks};\nmake`],
  ])("is quick with a hundred thousand blanks %s", (_, command) => {
    expect(within(500, () => said(command(" ".repeat(100_000))))[1]).toBe(1);
  });

  it("finds it inside the shell that Codex names", () => {
    expect(said("/bin/bash -lc 'set -e\nmake all'", "commandExecution")).toEqual(["make all", 1]);
  });

  it("leaves what is no command as it is", () => {
    expect(callRow("Grep", { pattern: "a\nb" }, null)).toEqual({
      words: "Searching For",
      quote: "a\\nb",
      code: true,
      more: 0,
    });
  });
});

describe("elapsed", () => {
  it.each([
    [400, "Under 1 s"],
    [41_000, "41 s"],
    [19 * 60_000, "19 min"],
    [110 * 60_000, "1 h 50 min"],
    [120 * 60_000, "2 h"],
    [48 * 3_600_000, "2 d"],
    [51 * 3_600_000, "2 d 3 h"],
  ])("%i ms is %s", (ms, words) => expect(elapsed(ms)).toBe(words));
});

describe("times", () => {
  it("carry their date once more than a day is in view", () => {
    const time = nightTime("06:41:00");
    expect(stamp(time, 3_600_000)).toBe(clock(time));
    expect(stamp(time, 90_000_000)).toBe(`${day(time)}, ${clock(time)}`);
    expect(since(time, time + 3_600_000)).toBe(clock(time));
    expect(since(time, time + 90_000_000)).toBe(`${day(time)}, ${clock(time)}`);
  });
});

describe("tell", () => {
  it.each([
    ["session", "Model Changed To gpt-6-nova"],
    ["turn", "Model Changed For This Turn To gpt-6-nova"],
  ])("says how long a change of model by the %s lasts", (scope, words) => {
    const moved = foldLog([
      {
        seq: 1,
        ts: 0,
        type: "agent_model_changed",
        payload: { workerId: "w", turnId: "t", from: "gpt-6-astra", to: "gpt-6-nova", scope },
      },
    ]);
    const [moment] = moved.moments;
    if (moment === undefined) throw new Error("not marked");
    expect(spoken(tell(moved, moment))).toBe(words);
    const present = { now: 0, waiting: new Set<number>() };
    expect(markOf(moved, moment, present).label).toBe("Model Changed");
  });

  it("keeps a command, a path and an error apart from the words", () => {
    expect(tell(recording, at("codexAsked"))).toMatchObject({ quote: "pnpm add iconv-lite@0.7.2" });
    expect(spoken(tell(recording, at("stillWaiting")))).toBe(
      "Asked You To Run pnpm migrate --database harbor_dev",
    );
  });

  it("says what a question of Codex's about files would change, where the question holds it", () => {
    const asks = (input: object) => {
      const asked = foldLog([
        {
          seq: 1,
          ts: 0,
          type: "agent_permission_request",
          payload: { workerId: "w", turnId: "t", requestId: "0", tool: "fileChange", input },
        },
      ]);
      const [moment] = asked.moments;
      if (moment === undefined) throw new Error("not marked");
      return spoken(tell(asked, moment));
    };
    const changes = [{ path: "/w/a.ts" }, { path: "/w/b.ts" }];
    expect(asks({ itemId: "c", changes })).toBe("Asked You To Edit /w/a.ts, /w/b.ts");
    expect(asks({ itemId: "c" })).toBe("Asked You To Use fileChange");
  });

  it("says of a patch that Codex asked to try again outside its sandbox that it failed", () => {
    const rows: readonly (readonly [string, object])[] = [
      ["agent_session_started", { provider: "codex", sessionKey: "s", cwd: "/w" }],
      ["agent_turn_dispatched", {}],
      ["agent_tool_call", { name: "fileChange", input: PATCH }],
      [
        "agent_permission_request",
        { requestId: "0", tool: "fileChange", input: retryOf("s", "t") },
      ],
      ["agent_permission_resolved", { requestId: "0", by: "user", decision: "deny" }],
      ["agent_tool_result", { isError: true, content: DECLINED }],
    ];
    const night = foldLog(
      rows.map(([type, payload], seq) => ({
        seq,
        ts: seq * 1000,
        type,
        payload: { workerId: "w", turnId: "t", toolUseId: "call_0", ...payload },
      })),
    );
    const moment = momentAt(night, 5);
    expect(moment && spoken(tell(night, moment))).toBe("Failed To Edit a.txt, d/old.txt");
  });

  it("has words for every moment of the night, and a mark", () => {
    const present = { now: recording.to, waiting: new Set<number>() };
    for (const moment of recording.moments) {
      expect(tell(recording, moment).words, keyOf(moment)).toMatch(/^[A-Z0-9]/);
      const { label } = markOf(recording, moment, present);
      expect(label.split(" ").length, label).toBeLessThanOrEqual(6);
    }
  });
});

describe("callTold", () => {
  it.each([
    ["ran", "Ran ls", "Edited n.txt"],
    ["stopped", "Stopped While Running ls", "Stopped While Editing n.txt"],
    ["notRun", "Not Run ls", "Not Run, To Edit n.txt"],
    ["began", "Began ls", "Began, To Edit n.txt"],
    ["requested", "Requested ls", "Requested, To Edit n.txt"],
    // Its question is open: nobody allowed it yet.
    ["held", "Requested ls", "Requested, To Edit n.txt"],
  ] as const)("says of a call that is %s: %s", (state, command, file) => {
    const told = (name: string, input: object) =>
      spoken(callTold({ name, input, failed: false }, state, "/w"));
    expect(told("Bash", { command: "ls" })).toBe(command);
    expect(told("Write", { file_path: "/w/n.txt", content: "x" })).toBe(file);
  });
});

describe("cutWords", () => {
  const { prompts } = foldLog([
    {
      seq: 1,
      ts: 0,
      type: "agent_turn_requested",
      payload: { workerId: "w", requestId: "a", prompt: "\u00e9".repeat(131_072), promptBytes: 1 },
    },
  ]);
  const [prompt] = prompts.values();
  if (prompt === undefined) throw new Error("no message");

  it.each([
    [{ truncated: true, bytes: 1_258_291 }, "The First 256 KiB Of 1.2 MiB"],
    [{ truncated: true, bytes: 300_000 }, "The First 256 KiB Of 293 KiB"],
    [{ truncated: true, bytes: null }, "The First 256 KiB Only"],
    [{ truncated: true, text: "Fix", bytes: 5 }, "The First 3 Bytes Of 5 Bytes"],
    [{ truncated: false, bytes: 262_144 }, null],
    [{ truncated: true, text: null, bytes: null }, null],
  ])("says how much of a message is recorded: %j", (more, words) => {
    expect(cutWords({ ...prompt, ...more })).toBe(words);
  });
});

describe("tell, for events the night does not have", () => {
  const DESK = "00000000-0000-4000-8000-00000000000a";
  const log = (...rows: (readonly [string, Record<string, unknown>])[]) =>
    foldLog(
      rows.map(([type, payload], i) => ({
        seq: i + 1,
        ts: nightTime("22:00:00") + i * 1000,
        type,
        payload: { workerId: DESK, ...payload },
      })),
    );
  const lines = (...rows: Parameters<typeof log>) => {
    const recorded = log(["worker_spawned", { name: "Desk" }], ...rows);
    return recorded.moments.map((moment) => spoken(tell(recorded, moment))).slice(1);
  };

  it("names an event type this build does not know", () => {
    expect(lines(["worker_teleported", {}])).toEqual(["Recorded worker_teleported"]);
  });

  it("says a kill without naming a person, because the log names none", () => {
    expect(lines(["worker_killed", {}])).toEqual(["Killed"]);
  });

  it("says which part of a worker exited: an agent outlives its shell", () => {
    const exit = ["worker_state", { state: "error" }] as const;
    expect(lines(exit)).toEqual(["Stopped By Itself"]);
    const started = { provider: "codex", sessionKey: "s", capabilities: {} };
    const agent = log(["agent_session_started", started], exit);
    const [moment] = agent.moments;
    if (moment === undefined) throw new Error("no exit");
    expect(spoken(tell(agent, moment))).toBe("Its Shell Exited");
    const present = { now: agent.to, waiting: new Set<number>() };
    expect(markOf(agent, moment, present).label).toBe("Shell Exited");
  });

  it("keeps a failure that names no reason whole", () => {
    expect(
      lines(
        ["ship_settled", { shipId: "a", status: "error" }],
        ["agent_turn_settled", { turnId: "t", status: "error" }],
      ),
    ).toEqual(["Could Not Ship", "Turn Failed"]);
  });

  it("says a limit where a limit ended the turn", () => {
    const error = "You've hit your session limit · resets 3pm";
    expect(lines(["agent_turn_settled", { turnId: "t", status: "error", error }])).toEqual([
      `Limit Reached ${error}`,
    ]);
  });

  it("tells the steps of a chain that the strip does not mark", () => {
    const { calls } = [...recording.turns.values()].find((turn) => turn.calls.length > 1) ?? {};
    const [call] = calls ?? [];
    const called = call && momentAt(recording, call.seq);
    const result = call?.endSeq != null ? momentAt(recording, call.endSeq) : null;
    if (!(called && result)) throw new Error("the night has a call with a result");
    expect(tell(recording, called).words).toMatch(/^Requested/);
    expect(tell(recording, result).words).not.toMatch(/^(?:Requested|Began)/);
    expect(tell(recording, result).quote).toBe(tell(recording, called).quote);
    const ship = [...recording.ships.values()][0];
    const started = ship && momentAt(recording, ship.seq);
    expect(started && tell(recording, started).words).toBe("Started To Ship");
  });

  it("does not say that a message was not sent which an agent may have had", () => {
    const error = "Turn Rejected: AI Error: codex did not acknowledge turn/start within 30s";
    const end = { requestId: "a", turnId: "u", status: "error", error };
    for (const cancelled of [undefined, true]) {
      const rows = lines(
        ["agent_turn_requested", { requestId: "a", prompt: "Deploy It" }],
        ["agent_turn_settled", { ...end, cancelled }],
      );
      expect(rows.at(-1)).toBe(`What Became Of A Message Is Not Known ${error}`);
    }
  });

  it("shows a control character from the log as an escape", () => {
    const said = lines(["worker_input", { text: "ls\u001b[2J" }]).join();
    expect(said).not.toContain("\u001b");
  });
});

describe("answerWords", () => {
  const [request] = recording.requests.values();
  if (request === undefined) throw new Error("the night has a request");
  const ended = { ...request, end: request.at + 5000 };

  it.each([
    ["allowed", /^Allowed\. .* Its Result Arrived 5 s Later$/],
    ["denied", /^You Denied It Within 5 s$/],
    ["timedOut", /^Auto-Denied After 5 s, Nobody Answered$/],
    ["abandoned", /^The Turn Ended Before/],
    ["unanswered", /^No Answer Is Recorded\. A Subagent Asked/],
    ["unclear", /After 5 s; The Log Does Not Say Who Decided$/],
    ["waiting", /^No Answer Is Recorded, And It No Longer Waits$/],
  ] as const)("says how a request ended: %s", (outcome, words) => {
    expect(answerWords(recording, { ...ended, outcome }, false)).toMatch(words);
  });

  it("says that a request still waits", () => {
    expect(answerWords(recording, { ...request, outcome: "waiting", end: null }, true)).toBe(
      "No Answer Is Recorded Yet",
    );
  });
});

describe("remedyWords", () => {
  it("knows this build's remedies and spells out any other", () => {
    expect(remedyWords("reAuthenticate")).toBe("Sign In To The Git Host Again, Then Ship Again");
    expect(remedyWords("openPullRequest")).toBe("Open Pull Request");
  });
});

describe("runsOn and costOf", () => {
  const laneOf = (worker: keyof typeof night.workers) => {
    const lane = asOf(recording, { at: recording.to }, null).lanes.find(
      ({ lane: { id } }) => id === night.workers[worker],
    );
    if (lane === undefined) throw new Error(`no lane ${worker}`);
    return lane;
  };

  it("name the program, and the unit its provider reports", () => {
    expect(runsOn(laneOf("Invoice PDF").lane)).toBe("Claude Code");
    expect(costOf(laneOf("Invoice PDF"))).toMatch(/^\$\d+\.\d\d$/);
    expect(runsOn(laneOf("CSV Importer").lane)).toBe("Codex");
    expect(costOf(laneOf("CSV Importer"))).toMatch(/ Tokens$/);
    expect(runsOn(laneOf("Soak Test").lane)).toBe("Plain Terminal");
    expect(costOf(laneOf("Soak Test"))).toBeNull();
    expect(runsOn(laneOf("Night Desk").lane)).toBe("Chat");
    expect(runsOn({ ...laneOf("Invoice PDF").lane, provider: null })).toBe("An Unnamed Agent");
    expect(runsOn({ ...laneOf("Invoice PDF").lane, provider: "open_code" })).toBe("Open Code");
  });
});

describe("stateLine", () => {
  const says = (worker: keyof typeof night.workers, clockTime: string, short = false) => {
    const time = nightTime(clockTime);
    const lane = asOf(recording, { at: time }, null).lanes.find(
      ({ lane: { id } }) => id === night.workers[worker],
    );
    if (lane === undefined) throw new Error(`no lane ${worker}`);
    return spoken(stateLine(recording, lane, time, { short }));
  };

  it("is true as of the playhead and not of the present", () => {
    expect(says("Search Index", "01:30:00")).toBe("Not Started Yet");
    expect(says("CSV Importer", "01:30:00")).toMatch(/^Waiting On You 5\d min$/);
    expect(says("CSV Importer", "07:00:00")).toMatch(/^Silent Mid-Turn Since /);
    expect(says("Rate Limiter", "02:00:00")).toMatch(/^Killed At .* By Night Desk$/);
    expect(says("Soak Test", "23:00:00")).toBe("Terminal Open");
  });

  it("is shorter where name and state share a line, and says the same", () => {
    expect(says("Search Index", "01:30:00", true)).toBe("Not Yet");
    expect(says("CSV Importer", "01:30:00", true)).toMatch(/^Waiting 5\d min$/);
    expect(says("CSV Importer", "07:00:00", true)).toMatch(/^Silent Since /);
    expect(says("Rate Limiter", "02:00:00", true)).toMatch(/^Killed \d\d:\d\d$/);
    expect(says("API Pagination", "07:00:00", true)).toMatch(/^Heard /);
  });

  it("gives a past day alone where it is short, and its time as well where there is room", () => {
    const now = recording.to + 25 * 3_600_000;
    const { lanes } = asOf(recording, { at: now }, null);
    const both = (worker: keyof typeof night.workers) => {
      const lane = lanes.find(({ lane: { id } }) => id === night.workers[worker]);
      if (lane === undefined || !("since" in lane)) throw new Error(`no lane ${worker}`);
      const [time, date] = [clock(lane.since), day(lane.since)];
      return [true, false].map((short) =>
        spoken(stateLine(recording, lane, now, { short }))
          .replace(date, "DAY")
          .replace(time, "TIME"),
      );
    };
    expect(both("API Pagination")).toEqual(["Heard DAY", "Last Heard DAY, TIME"]);
    expect(both("CSV Importer")).toEqual(["Silent Since DAY", "Silent Mid-Turn Since DAY, TIME"]);
    expect(both("Rate Limiter")).toEqual(["Killed DAY", "Killed At DAY, TIME By Night Desk"]);
    expect(both("Soak Test")).toEqual(["Exited DAY", "Exited At DAY, TIME"]);
  });

  it("names the action of a worker at work, and only its time where that is short", () => {
    const turn = [...recording.turns.values()].find(({ calls }) => calls.length > 2);
    const call = turn?.calls[1];
    if (turn === undefined || call === undefined) throw new Error("no turn with calls");
    const lane = asOf(recording, { seq: call.seq }, null).lanes.find(
      ({ lane: { id } }) => id === turn.worker,
    );
    if (lane === undefined) throw new Error("no lane");
    expect(spoken(stateLine(recording, lane, call.at))).toMatch(
      /^(Running|Reading|Editing|Searching For|Fetching|Using) \S/,
    );
    expect(spoken(stateLine(recording, lane, call.at, { short: true }))).toMatch(/^Working /);
  });
});

describe("needLine", () => {
  it("has words for each kind of need", () => {
    const moment = at("killed");
    const said = (["silent", "exited", "killedWithWork", "turnFailed", "shipFailed"] as const).map(
      (kind) => needLine(recording, { kind, moment, older: false }, recording.to),
    );
    expect(said).toEqual([
      "Rate Limiter Went Silent Mid-Turn",
      "Rate Limiter Stopped By Itself",
      "Rate Limiter Was Killed, Its Work Is Kept",
      "Rate Limiter Stopped At A Failed Turn",
      "Rate Limiter Could Not Ship",
    ]);
  });

  it("gives an older one its day, which tells two of one name apart", () => {
    const moment = at("pushRejected");
    expect(needLine(recording, { kind: "shipFailed", moment, older: true }, recording.to)).toBe(
      `Invoice PDF Could Not Push Its Branch, ${day(moment.at)}`,
    );
  });

  it("gives one from over a day ago its day, also when the person was away for longer", () => {
    const HOUR = 3_600_000;
    const now = nightTime("12:00:00");
    const failed = (seq: number, workerId: string, ago: number) => [
      {
        seq,
        ts: now - ago * HOUR,
        type: "worker_spawned",
        payload: { workerId, name: "Invoice PDF" },
      },
      {
        seq: seq + 1,
        ts: now - ago * HOUR,
        type: "ship_settled",
        payload: { workerId, shipId: workerId, status: "error" },
      },
    ];
    const log = foldLog([...failed(1, "a", 25), ...failed(3, "b", 1)]);
    const { others } = needs(log, { at: now, since: now - 48 * HOUR });
    expect(others.map((need) => needLine(log, need, now))).toEqual([
      "Invoice PDF Could Not Ship",
      `Invoice PDF Could Not Ship, ${day(now - 25 * HOUR)}`,
    ]);
  });

  it("names the worker and what is wrong", () => {
    const { others } = needs(recording, { at: recording.to, live: null });
    expect(others.map((need) => needLine(recording, need, recording.to))).toEqual(
      expect.arrayContaining([
        "Invoice PDF Could Not Push Its Branch",
        "CSV Importer Went Silent Mid-Turn",
      ]),
    );
  });
});

describe("workerName", () => {
  it("falls back to the id and shows no control characters", () => {
    expect(workerName(recording, "443b0807-aaaa")).toBe("Thread 443b0807");
    expect(workerName(recording, null)).toBe("Swarm");
  });
});
