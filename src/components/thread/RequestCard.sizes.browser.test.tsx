// The card at every size of the window and over every draft, in the shell's
// own frame and styles: what `docs/threads.md` promises of its layout. Nothing
// here waits for the arming (RequestCard.browser.test.tsx), so that hundreds of
// cases take seconds.

import "#test/browser-styles";
import "#styles/shell.css";
import "#styles/spine.css";
import "#styles/rail.css";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ThreadTile } from "#components/thread/ThreadTile";
import type { PermissionRequest } from "#lib/recorder/recording";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { useAnswers } from "#store/answers";
import { useCompose } from "#store/compose";
import { threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
const found = recording.requests.get(494_568);
if (found === undefined) throw new Error("The fixture has no request");
const lines = (count: number) =>
  Array.from({ length: count }, (_, line) => `echo ${line + 1}`).join("\n");
const cwd = "/home/dev/.swarm/worktrees/tern-71e3f6c3/w-e6ca609c";
const reason = "Rewrite November's segments on staging, then compare the fingerprints";
/** A tool that no title names, with so many fields. */
const deletes = (count: number) => ({
  tool: "mcp__github-admin__delete_repository",
  input: Object.fromEntries(Array.from({ length: count }, (_, at) => [`field${at}`, "main"])),
});
/**
 * Commands of so many lines, one whose answer was not sent, for a long reason, one of Codex's
 * with a line for what it sends to programs, one that runs elsewhere, and tools that are no shell. In a window lower than `roomy` the thread's own lines
 * give way.
 */
const asked = [
  { name: "1 line", command: lines(1), reason: null, roomy: 420 },
  { name: "6 lines", command: lines(6), reason, roomy: 420 },
  { name: "40 lines", command: lines(40), reason, roomy: 420 },
  { name: "6 lines, not sent", command: lines(6), reason, roomy: 480 },
  { name: "1 line, with fields for programs", command: lines(1), reason: null, roomy: 420 },
  {
    name: "1 line, elsewhere",
    command: lines(1),
    reason,
    roomy: 420,
    more: { cwd: "/srv/production" },
  },
  { name: "a tool with 2 fields", command: "", reason: null, roomy: 420, asks: deletes(2) },
  { name: "a tool with 12 fields", command: "", reason, roomy: 420, asks: deletes(12) },
].map(({ name, command, reason, roomy, more, asks }, index) => {
  const fields = { availableDecisions: ["accept", "cancel"], environmentId: "local" };
  const codex = name.endsWith("programs") && { tool: "commandExecution", expires: null };
  const input = { command, cwd, ...(codex && fields), ...more };
  const request: PermissionRequest = {
    ...found,
    seq: 900_000 + index,
    expires: Temporal.Now.instant().epochMilliseconds + 600_000,
    input,
    reason,
    ...codex,
    ...asks,
  };
  return { name, request, roomy };
});
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => ({ state: feed }) }));
const feed = {
  recording: {
    ...recording,
    requests: new Map(asked.map(({ request }) => [request.seq, request])),
  },
};

const threadOf = (request: PermissionRequest): ThreadRow => ({
  id: request.worker,
  title: "Backfill Old Segments",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "needs_you", since: request.at, request, deadline: null },
  unheard: false,
  family: "needs_you",
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: cwd,
  branch: null,
  inHome: false,
  baseCommit: null,
  provider: "claude_code",
  model: null,
  tier: "standard",
  open: true,
  lastSeq: request.seq,
  lastAt: request.at,
  facts: NO_FACTS,
});

/** Both sides of the sizes at which the card changes its layout, and what people have. */
const WIDTHS = [320, 375, 499, 559, 560, 759, 760, 1024, 1440];
const HEIGHTS = [360, 420, 480, 499, 500, 549, 550, 659, 660, 699, 700, 844];
const DRAFTS = [0, 2, 12];

const one = (selector: string): HTMLElement => {
  const element = document.querySelector(selector);
  if (!(element instanceof HTMLElement)) throw new Error(`No ${selector}`);
  return element;
};
const button = (name: string): HTMLElement => {
  const all = [...document.querySelectorAll<HTMLElement>("[data-ask] button")];
  const named = all.find(({ textContent }) => textContent === name);
  if (named === undefined) throw new Error(`No ${name}`);
  return named;
};
const hits = (element: Element, x: number, y: number): boolean =>
  element.contains(document.elementFromPoint(x, y));

/** Writes `text` into the box of the reason, as a person does. */
function write(text: string): void {
  const box = one(".ask-why");
  if (!(box instanceof HTMLTextAreaElement)) throw new Error("No box");
  Reflect.set(HTMLTextAreaElement.prototype, "value", text, box);
  flushSync(() => box.dispatchEvent(new Event("input", { bubbles: true })));
}

/** All that is wrong with the card as it stands. */
function faults(height: number, roomy: number): string[] {
  const wrong: string[] = [];
  const well = one(".exact");
  const row = Number.parseFloat(getComputedStyle(well).lineHeight);
  const text = one(".exact pre");
  for (const name of ["Say Why", "Deny", "Allow Once"]) {
    const { left, right, top, bottom } = button(name).getBoundingClientRect();
    if (top < 0 || bottom > height) wrong.push(`${name} is out of the window`);
    if (!hits(button(name), (left + right) / 2, (top + bottom) / 2)) wrong.push(`${name} is under`);
  }
  const thread = one(".scroller").clientHeight;
  if (height >= roomy && thread < 100) wrong.push(`${thread} px of the thread`);

  // Before anybody scrolls: the first line, the second, and a part of the third.
  const { top, left, height: all } = text.getBoundingClientRect();
  const hidden = [1, row - 1, row + 1, 2 * row - 1, 2 * row + 4].find(
    (down) => down < all && !hits(well, left + 40, top + down),
  );
  if (height >= roomy && hidden !== undefined) {
    wrong.push(`line ${Math.ceil(hidden / row)} of the command is out of sight`);
  }
  // What the agent says and why an answer was not sent scroll by themselves when they are long.
  const scrollers = [...document.querySelectorAll(".ask, .ask *")].filter(
    (el) =>
      !el.matches(":is(.ask-words, .ask-failed, .ask-why), :is(.ask-words, .ask-failed) *") &&
      el.scrollHeight - el.clientHeight >= 4 &&
      /auto|scroll/.test(getComputedStyle(el).overflowY),
  );
  if (scrollers.length > 1) wrong.push(`${scrollers.length} scrollers`);
  const dock = one(".dock");
  if (dock.scrollHeight > dock.clientHeight) wrong.push("the dock scrolls");

  well.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
  const last = [...well.querySelectorAll(".exact-line")].at(-1)?.getBoundingClientRect();
  if (last === undefined) return [...wrong, "no command"];
  const points = [last.left + 1, (last.left + last.right) / 2, last.right - 1].flatMap((x) => [
    [x, last.bottom - row + 1] as const,
    [x, last.bottom - 1] as const,
  ]);
  if (points.some(([x, y]) => !hits(well, x, y))) wrong.push("the last line is not on the glass");
  well.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }),
  );
  return wrong;
}

/** Two messages that wait for the turn that asks. */
const waiting = {
  held: null,
  why: null,
  sender: "here",
  messages: ["Then the port of Lorient", "Then the release notes"].map((text) => ({
    ...{ id: text, text, at: 0, sending: false, now: false },
  })),
} as const;

describe.each([0, 2])("The card at every size, over a queue of %s", (queued) => {
  let host: HTMLElement;
  let root: Root;
  beforeAll(async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const message = "The provider's process ended before it read the answer. ".repeat(6);
    const failed = asked.filter(({ name }) => name.endsWith("not sent"));
    useAnswers.setState({
      answers: new Map(failed.map(({ request }) => [request.seq, { state: "failed", message }])),
    });
    const queues = new Map(queued === 0 ? [] : [[found.worker, waiting]]);
    useCompose.setState({ queues });
    await document.fonts.ready;
  });
  afterAll(async () => {
    useCompose.setState({ queues: new Map() });
    // A draft is kept in the browser's storage, which the next suite shares.
    useCompose.getState().setDraft(`thread:${found.worker}`, "");
    root.unmount();
    host.remove();
    await page.viewport(1280, 800);
  });

  it.for(WIDTHS)("keeps the command and both answers in sight, %s px wide", async (width) => {
    const wrong: string[] = [];
    for (const height of HEIGHTS) {
      await page.viewport(width, height);
      for (const { name, request, roomy } of asked) {
        flushSync(() =>
          root.render(
            <div data-frame="threads" data-depth="thread" className="shell">
              <ThreadTile
                panel={{ open: false, tab: "why" }}
                onPanel={() => {}}
                onGo={() => {}}
                thread={threadOf(request)}
                rows={new Map()}
                onBack={() => {}}
                onAct={() => {}}
                onGoOn={() => {}}
                onWorkers={() => {}}
              />
            </div>,
          ),
        );
        for (const draft of DRAFTS) {
          flushSync(() => useCompose.getState().setDraft(`thread:${request.worker}`, lines(draft)));
          const found = faults(height, roomy);
          const more = document.querySelector<HTMLElement>(".ask-more");
          if (more !== null) {
            flushSync(() => more.click());
            // What is unfolded scrolls, too, and takes its room from the lines, not from the answers.
            const open = faults(height, 0).filter((fault) => /window|under|glass/.test(fault));
            found.push(...open.map((fault) => `unfolded, ${fault}`));
            flushSync(() => more.click());
          }
          if (draft === 0) {
            flushSync(() => button("Say Why").click());
            // A window with 84 px more has room for the box as well.
            const open = faults(height, roomy + 84);
            write(lines(12));
            const long = faults(height, Number.POSITIVE_INFINITY);
            found.push(...[...open, ...long].map((fault) => `with a reason, ${fault}`));
            flushSync(() => button("Say Why").click());
          }
          if (found.length > 0) {
            wrong.push(
              `${width} x ${height}, ${name}, draft of ${draft} lines: ${found.join("; ")}`,
            );
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});
