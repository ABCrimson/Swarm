// The card and the rail may say a thing in different places, and neither may
// leave it out: whatever the card of a request says of it, its block in the rail
// says too, as a line or in words that are seen. The card is asked what that is,
// so that something it says one day is asked of the rail as well.

import { act, render } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { RailRequest } from "#components/shell/RailRequest";
import { RequestCard } from "#components/thread/RequestCard";
import { fields } from "#lib/recorder/payload";
import type { PermissionRequest, Recording } from "#lib/recorder/recording";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { useAnswers } from "#store/answers";
import { installIntersectionObserver } from "#test/intersection-observer";
import { NOW, threadRecording } from "#test/threads-fixture";

const feed = vi.hoisted(() => ({ recording: null as Recording | null }));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => ({ state: feed }) }));

const recording = threadRecording();
const PLACE = "/w";
const WHY = "/srv is outside the allowed folders";
const LOCAL = { availableDecisions: ["accept"], environmentId: "local" };
const CHANGES = [{ path: "src/tides.ts", diff: "-a\n+b", kind: { type: "update" } }];

function threadOf(request: PermissionRequest, provider: string): ThreadRow {
  return {
    id: request.worker,
    title: "Tides",
    titleFrom: "worker",
    kind: "agent",
    status: { kind: "needs_you", since: request.at, request, deadline: request.expires },
    unheard: false,
    family: "needs_you",
    parent: null,
    children: [],
    repoRoot: null,
    worktreePath: PLACE,
    branch: null,
    inHome: false,
    baseCommit: null,
    provider,
    model: null,
    tier: "standard",
    open: true,
    lastSeq: request.seq,
    lastAt: request.at,
    facts: NO_FACTS,
  };
}

const wordsOf = (elements: Iterable<Element>): string[] =>
  Array.from(elements, ({ textContent }) => textContent.replace(/\n$/, ""));

/**
 * What the card has a name for and the block has not. The tier stands in the
 * thread's header. The worktree is what the block's silence means: any other
 * folder is a line, and one that nobody stated is "Folder Not Stated". When it
 * was asked is the age of the row above, and the time of day is left out on
 * purpose. "Also Sent" is asked for below. One that the card gets one day
 * belongs here only after somebody decided so.
 */
const NOT_NAMED = ["Trust Tier", "Worktree", "Asked", "Also Sent"];

/** What the card says of the request beside its lines. The title a row and the lines say in their own words. */
function remarksIn(card: Element): string[] {
  return [
    // On its one line the card spells a line break.
    ...wordsOf(card.querySelectorAll(".ask-says bdi")).map((said) => said.replaceAll("\\n", "\n")),
    ...wordsOf(card.querySelectorAll(".ask-more")),
    ...wordsOf(card.querySelectorAll(".ask-hold")).filter((words) => words.startsWith("It Does")),
  ];
}

const linesIn = (block: Element): string[] => wordsOf(block.querySelectorAll(".exact-line"));

/** The words of the block that are seen, but for its lines: what is only heard may stand at any depth. */
function seenIn(block: Element): string {
  const seen = document.createElement("div");
  seen.append(block.cloneNode(true));
  for (const one of seen.querySelectorAll(".sr-only, .rail-exact")) one.remove();
  return wordsOf(seen.querySelectorAll("p, button")).join("\n");
}

/** When it is denied by itself. Nothing counts down in a block that waits until it is answered, and it says no more of that. */
const deadlineIn = (block: Element): string =>
  block.querySelector(".rail-ask-expiry > .sr-only")?.textContent ?? "Waits Until You Answer";

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  installIntersectionObserver({ intersecting: false });
  useAnswers.setState({ answers: new Map(), reasons: new Map() });
});

it.each<[string, string, Record<string, unknown>, string | null]>([
  ["a command of Claude Code's", "Bash", { command: "ls" }, null],
  ["one with a reason of its own", "Bash", { command: "ls /srv", description: "Lists" }, WHY],
  ["one whose reason is its description", "Bash", { command: "ls", description: "Lists" }, "Lists"],
  ["one whose reason has two lines", "Bash", { command: "ls" }, `${WHY}\nand is not a repository`],
  ["one in another folder, with a limit", "Bash", { command: "ls", cwd: "/etc", timeout: 9 }, WHY],
  ["one in the thread's own folder", "Bash", { command: "ls", cwd: PLACE }, null],
  ["one with a field that is null", "Bash", { command: "ls", timeout: null, cwd: null }, null],
  ["one that runs behind the turn", "Bash", { command: "ls", run_in_background: true }, null],
  ["one outside the sandbox", "Bash", { command: "ls", dangerouslyDisableSandbox: true }, null],
  ["one of many lines", "PowerShell", { command: "a\nb\n\nc" }, WHY],
  ["one that is blank", "Bash", { command: " " }, null],
  ["a file that is written", "Write", { file_path: "/w/a", content: "x\ny" }, WHY],
  [
    "a file whose name is all the reason there is",
    "Write",
    { file_path: "/w/a", content: "x" },
    "a",
  ],
  ["another tool", "mcp__a__b", { command: "ls", cwd: null, description: "d", reason: "r" }, "r"],
  ["another tool, for which the provider gives no reason", "mcp__a__b", { reason: "r" }, null],
  ["one whose agent says why", "Bash", { command: "ls", reason: "r", description: "d" }, null],
  ["one whose agent says so in the provider's words", "Bash", { command: "ls", reason: WHY }, WHY],
  ["another tool, with a reason beside its own", "mcp__a__b", { reason: "Routine" }, WHY],
  ["a command of Codex's", "commandExecution", { command: "ls", cwd: PLACE, ...LOCAL }, null],
  ["one that says why", "commandExecution", { command: "ls", cwd: PLACE, reason: WHY }, WHY],
  ["one in another folder", "commandExecution", { command: "ls", cwd: "/etc", kind: null }, null],
  ["one without a folder", "commandExecution", { command: "ls", cwd: null, reason: WHY }, WHY],
  ["one with a limit", "commandExecution", { command: "ls", cwd: PLACE, timeoutMs: 9 }, null],
  ["one that is typed into a terminal", "commandExecution", { command: "y", kind: "stdin" }, null],
  ["one that is left out", "commandExecution", { cwd: PLACE }, null],
  ["a host", "commandExecution", { networkApprovalContext: { host: "example.org" } }, WHY],
  ["a patch", "fileChange", { changes: CHANGES, reason: WHY, grantRoot: "/srv" }, WHY],
  ["a patch that nobody knows", "fileChange", { itemId: "i", reason: WHY }, WHY],
  ["more rights", "permissions", { permissions: { network: true }, cwd: "/w", reason: WHY }, WHY],
])("leaves out nothing that the card says of %s", async (_, tool, input, reason) => {
  const known = recording.requests.values().next().value;
  if (known === undefined) throw new Error("The fixture has no request");
  const isCodex = ["commandExecution", "fileChange", "permissions"].includes(tool);
  // Codex denies nothing by itself.
  const expires = isCodex ? null : NOW + 90_000;
  const request: PermissionRequest = { ...known, seq: 1, tool, input, reason, expires };
  feed.recording = { ...recording, requests: new Map([[1, request]]) };
  const thread = threadOf(request, isCodex ? "codex" : "claude_code");
  const card = render(<RequestCard thread={thread} request={request} />).container;
  const { container } = render(<RailRequest thread={thread} request={request} />);
  await act(() => vi.advanceTimersByTimeAsync(100));
  const block = container.querySelector("[data-rail-ask]") ?? container;

  expect(linesIn(card).length).toBeGreaterThan(0);
  const lines = linesIn(block);
  // The rail has why it is asked among them, last. Codex has it in the input, where it is a field to the card.
  const label = isCodex
    ? "Reason Given (Codex Does Not Say Whose Words These Are): "
    : "Why It Asks: ";
  const drawn = isCodex ? lines.map((line) => line.replace(label, "reason: ")) : lines;
  expect(linesIn(card).filter((line) => !drawn.includes(line))).toEqual([]);
  expect(lines.some((line) => line.startsWith(label))).toBe(reason !== null);
  // Every word of a label is Swarm's, and is drawn as one.
  const labelled = wordsOf(block.querySelectorAll(".exact-label"));
  expect(labelled.includes(label)).toBe(reason !== null);
  const { description } = fields(input);
  const all = `${lines.join("\n")}\n${seenIn(block)}`;
  // The agent's own remark is left out, and never what the provider says in the same words.
  const isSaid = (words: string): boolean =>
    (words === description && words !== reason) ||
    lines.includes(words) ||
    all.includes(`: ${words}`);
  const holds = (words: string): boolean => words.startsWith("It Does") && all.includes(words);
  expect(remarksIn(card).filter((words) => !isSaid(words) && !holds(words))).toEqual([]);
  expect(wordsOf(card.querySelectorAll(".ask-expiry"))).toEqual([deadlineIn(block)]);
  const names = wordsOf(card.querySelectorAll(".ask-facts dt"));
  expect(names.filter((name) => !NOT_NAMED.includes(name))).toEqual([]);
  // Where more than one line is asked for, the one that stands there says that it is not all.
  if (lines.length > 1) expect(seenIn(block)).toContain(`Read ${lines.length} Lines`);
  // A shell says its folder, or that nobody said it; silence means the thread's own.
  const isShell = ["Bash", "PowerShell", "commandExecution"].includes(tool);
  if (isShell && fields(input).cwd !== PLACE) expect(all).toMatch(/^cwd: |Folder Not Stated/m);
  else if (isShell && "command" in input) expect(all).not.toMatch(/cwd|Folder/);
  else expect(all).not.toContain("Folder Not Stated");
});
