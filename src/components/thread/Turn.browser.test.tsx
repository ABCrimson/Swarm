// What a fold does to the lines around it, in Chromium and WebKit: the
// transcript is `column-reverse`, so without help a fold grows upward and
// takes its own line away from under the pointer. And what stands beside a
// turn, which must move none of its lines.

import "#test/browser-styles";
import "#styles/shell.css";
import "#styles/spine.css";
import { Fragment } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Markdown } from "#components/thread/Markdown";
import { StepRow } from "#components/thread/StepRow";
import { NewSince, Quiet } from "#components/thread/Steps";
import { ThreadHeader } from "#components/thread/ThreadHeader";
import { Turn } from "#components/thread/Turn";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { turnsOf } from "#lib/thread/turns";
import { THREADS, threadRecording } from "#test/threads-fixture";

const turns = turnsOf(threadRecording(), THREADS.harmonics.id, null);
const row: ThreadRow = {
  id: THREADS.harmonics.id,
  title: "Harmonics",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "idle", since: 0 },
  unheard: false,
  family: "idle",
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: null,
  branch: null,
  inHome: false,
  baseCommit: null,
  provider: "claude_code",
  model: "claude-opus-5-6",
  tier: null,
  open: true,
  lastSeq: 0,
  lastAt: 0,
  facts: NO_FACTS,
};
let host: HTMLElement;
let root: Root;

beforeEach(async () => {
  document.documentElement.setAttribute("data-theme", "dark");
  host = document.createElement("div");
  host.className = "tile";
  host.style.cssText = "position: fixed; inset: 0; inline-size: 900px; block-size: 420px";
  document.body.append(host);
  root = createRoot(host);
  flushSync(() =>
    root.render(
      <div className="scroller" role="log" aria-label="Transcript">
        <div className="sheet">
          {turns.map((turn) => (
            <Turn
              key={turn.id}
              turn={turn}
              status={null}
              root={null}
              day={null}
              beside={false}
              partial={false}
              seen={null}
              picked={null}
              way={false}
              since={null}
              upTo={null}
            />
          ))}
        </div>
      </div>,
    ),
  );
  await document.fonts.ready;
});
afterEach(() => {
  root.unmount();
  host.remove();
  document.documentElement.removeAttribute("data-theme");
});

it("holds the fold's own line within 1.5 px while it opens and while it closes", async () => {
  const log = page.getByRole("log").element();
  expect(log.scrollHeight).toBeGreaterThan(log.clientHeight + 200);
  const fold = [...log.querySelectorAll<HTMLElement>(".fold[aria-expanded]")].at(-1);
  if (fold === undefined) throw new Error("No fold");
  for (const open of ["true", "false"]) {
    const { top } = fold.getBoundingClientRect();
    fold.click();
    await expect.poll(() => fold.getAttribute("aria-expanded")).toBe(open);
    // Every frame of the 160 ms, and a few after it.
    for (let frame = 0; frame < 20; frame++) {
      await new Promise(requestAnimationFrame);
      expect(Math.abs(fold.getBoundingClientRect().top - top)).toBeLessThanOrEqual(1.5);
    }
  }
});

it("keeps every line of text on a whole pixel", () => {
  const log = page.getByRole("log").element();
  for (const element of log.querySelectorAll(".prompt, .fold, .md p, .at")) {
    const { lineHeight } = getComputedStyle(element);
    expect(Number.parseFloat(lineHeight) % 1).toBe(0);
  }
});

it("says the day beside the column from 1,120 px on, under the time where a panel is, under the request before, and never cuts it", () => {
  const [turn] = turns;
  if (turn === undefined) throw new Error("No turn");
  const at = (width: number, day: string | null, beside = true) => {
    host.style.inlineSize = `${width}px`;
    flushSync(() =>
      root.render(
        <>
          <ThreadHeader
            panelOpen={false}
            onPanel={() => {}}
            onChanges={() => {}}
            thread={row}
            rows={new Map()}
            onBack={() => {}}
            onAct={() => {}}
          />
          <div className="scroller">
            <div className="turn-row">
              <Turn
                {...{ turn, day, beside, status: null, root: null, partial: false }}
                {...{ seen: null, picked: null, way: false, since: null, upTo: null }}
              />
            </div>
          </div>
        </>,
      ),
    );
    const box = (selector: string) => {
      const found = host.querySelector(selector);
      if (found === null) throw new Error(`No ${selector}`);
      return found.getBoundingClientRect();
    };
    const words = day === null ? null : box(".turn-margin p");
    return { words, turn: box(".turn"), prompt: box(".prompt"), below: box(".fold").top, box };
  };

  for (const [width, end] of [
    [1120, 1096],
    [1176, 1152],
    [1656, 1372],
  ] as const) {
    const { words, turn: column, prompt, below, box } = at(width, "Dec 23");
    expect(words?.left).toBe(column.right + 56);
    expect(words?.right).toBe(end);
    // On the first line of the request, and in the row, which cuts what leaves it.
    expect(Math.abs((words?.top ?? 0) - prompt.top)).toBeLessThanOrEqual(4);
    expect(box(".turn-row").right).toBeGreaterThanOrEqual(end);
    expect(box(".tile-runs").left).toBe(words?.left);
    expect(box(".tile-head > :last-child").right).toBe(end);
    expect(at(width, null).below).toBe(below);
  }
  // A panel has the room beside it: the day stands under the time, clear of both, and moves nothing.
  for (const width of [1120, 1656]) {
    const { below } = at(width, null, false);
    const { words, prompt, below: now, box } = at(width, "Sep 30", false);
    expect(now).toBe(below);
    expect(words?.left).toBe(box(".at").left);
    expect(words?.top).toBeGreaterThanOrEqual(box(".at").bottom - 4);
    const day = document.createRange();
    day.selectNodeContents(host.querySelector(".turn-margin p") ?? host);
    expect(day.getBoundingClientRect().right).toBeLessThanOrEqual(prompt.left - 4);
  }
  for (const [width, beside] of [
    [1119, true],
    [1119, false],
    [600, true],
  ] as const) {
    const { words, prompt, below } = at(width, "Dec 23", beside);
    expect(words?.left).toBe(prompt.left);
    expect(words?.top).toBeGreaterThanOrEqual(prompt.bottom);
    expect(words?.bottom).toBeLessThanOrEqual(below);
  }
  // On a phone the day stands before the time, over the request.
  for (const width of [390, 599]) {
    const { prompt, words, box } = at(width, "Dec 23");
    const time = host.querySelector(".at");
    expect(time?.textContent).toMatch(/^Dec 23, \d\d:\d\d$/);
    expect(box(".at-day").width).toBeGreaterThan(20);
    expect(time?.getBoundingClientRect().height).toBe(20);
    expect(time?.getBoundingClientRect().bottom).toBeLessThanOrEqual(prompt.top);
    expect(words?.height).toBe(0);
  }
  expect(at(1440, "Dec 23").box(".at-day").width).toBe(0);
});

/** The turn that wrote, `count` times over in other folders, drawn alone. */
const wrote = turns.find(({ files }) => files.length > 0);
if (wrote === undefined) throw new Error("No turn wrote");
const wroteMore = (count: number): typeof wrote => ({
  ...wrote,
  items: Array.from({ length: count }, (_, at) =>
    wrote.items.flatMap((item) => {
      if (item.kind !== "step" || item.step !== "edit") return [];
      const input = {
        file_path: `folder_${at}/of_it/fit.py`,
        old_string: "a\n",
        new_string: "b\n",
      };
      return { ...item, seq: item.seq + at, call: { ...item.call, name: "Edit", input } };
    }),
  ).flatMap((made) => made.slice(0, 1)),
});
/** Draws `turn` in a tile `width` wide, and at least `height` high where one is given. */
const drawAlone = (turn: typeof wrote, width: number, beside: boolean, height = 0): void => {
  host.style.inlineSize = `${width}px`;
  host.style.blockSize = "900px";
  flushSync(() =>
    root.render(
      <div className="scroller">
        <div className="turn-row">
          <div style={{ display: "grid", minBlockSize: height }}>
            <Turn
              {...{ turn, beside, day: null, status: null, partial: false, hasWorktree: true }}
              {...{ seen: null, picked: null, way: false, since: null, upTo: null }}
              root={null}
            />
          </div>
        </div>
      </div>,
    ),
  );
};
const isDrawn = (element: Element): boolean => element.getClientRects().length > 0;

it.each([700, 1120, 1440])(
  "no line of a turn moves when its margin gets edits, or the panel opens, at %i px",
  (width) => {
    const lines = () =>
      [...host.querySelectorAll(".prompt, .fold, .md > *, .said, .turn, .turn-row")].map((one) => {
        const { x, y, width: across, height } = one.getBoundingClientRect();
        return [one.className, x, y, across, height];
      });
    drawAlone({ ...wrote, items: wrote.items.filter(({ kind }) => kind !== "step") }, width, true);
    const heights = (): number =>
      host.querySelector(".turn")?.getBoundingClientRect().height ?? Number.NaN;
    expect(host.querySelector(".turn-edits")).toBeNull();
    drawAlone(wrote, width, true);
    expect(host.querySelector(".turn-edits")).not.toBeNull();
    const beside = lines();
    const height = heights();
    drawAlone(wrote, width, false);
    expect(host.querySelector(".turn-edits")).toBeNull();
    expect(lines()).toEqual(beside);
    expect(heights()).toBe(height);
  },
);

it("at 1440 px a low turn shows whole files only, and more of them when it is higher", async () => {
  let before = -1;
  for (const height of [40, 60, 100, 150, 220, 260, 420, 600]) {
    drawAlone(wroteMore(11), 1440, true, height);
    // What is lower than the turn is cut by its row.
    const end = host.querySelector(".turn")?.getBoundingClientRect().bottom ?? 0;
    const files = [...host.querySelectorAll(".turn-file")].filter(isDrawn);
    expect(files.length).toBeGreaterThanOrEqual(before);
    before = files.length;
    const shown = [...files, ...[...host.querySelectorAll(".turn-last figure")].filter(isDrawn)];
    for (const one of shown) {
      expect(one.getBoundingClientRect().bottom).toBeLessThanOrEqual(end);
    }
  }
  expect(before).toBe(9);
  expect([...host.querySelectorAll(".turn-file")].at(-1)?.textContent).toBe("3 More Files");
  await expect.poll(() => host.querySelectorAll(".turn-last .diff-line").length).toBe(2);
  expect([...host.querySelectorAll(".turn-last figure")].filter(isDrawn)).toHaveLength(1);
});

it("names beside a turn the first files, as many as have room, and none half", async () => {
  drawAlone(wroteMore(11), 1440, true);
  const edits = host.querySelector<HTMLElement>(".turn-edits");
  if (edits === null) throw new Error("No files");
  const files = [...edits.querySelectorAll(".turn-file")];
  for (let room = 0; room <= 240; room += 12) {
    edits.style.flex = `0 0 ${room}px`;
    const count = Math.min(9, Math.floor(room / 24));
    // WebKit answers a box that grew from nothing some frames later.
    await expect
      .poll(() => files.map(isDrawn), { message: `${room} px` })
      .toEqual(files.map((_, at) => at < count));
  }
});

it("draws five rows of the last edit, however long its lines are, and all of its way on", async () => {
  const long = Array.from({ length: 9 }, (_, at) => `${"word ".repeat(60)}${at}\n`).join("");
  const turn = wroteMore(1);
  const [item] = turn.items;
  if (item?.kind !== "step") throw new Error("No step");
  const input = { file_path: "a.py", old_string: "x\n", new_string: long };
  const call = { ...item.call, input };
  drawAlone({ ...turn, items: [{ ...item, call }] }, 1440, true, 400);
  await expect.poll(() => host.querySelectorAll(".turn-last .diff-line").length).toBe(5);
  const box = (selector: string) => host.querySelector(selector)?.getBoundingClientRect();
  await expect.poll(() => box(".turn-last .diff")?.height).toBe(100);
  expect(box(".turn-more")?.top).toBe(box(".turn-last .diff")?.bottom);
  expect(host.querySelector(".turn-more")?.textContent).toBe("5 More Lines");
});

it("Tab beside a low turn with many files stays in sight", async () => {
  drawAlone(wroteMore(11), 1440, true, 100);
  // A Tab may scroll.
  const end = (): number => host.querySelector(".turn")?.getBoundingClientRect().bottom ?? 0;
  const stops = [...host.querySelectorAll<HTMLElement>(".turn-edits button")];
  expect(stops.length).toBeGreaterThan(9);
  const reached = new Set<Element>();
  host.querySelector<HTMLElement>(".fold")?.focus();
  for (let press = 0; press < 16; press++) {
    await userEvent.tab();
    const now = document.activeElement;
    if (now?.closest(".turn-edits") == null) continue;
    reached.add(now);
    expect(now.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(now.getBoundingClientRect().bottom).toBeLessThanOrEqual(end());
  }
  expect(reached.size).toBeGreaterThan(0);
  expect(reached.size).toBeLessThan(9);
});

it("shows the whole command of a call that has no result, with what is not known of it underneath", () => {
  const [turn] = turns;
  const step = turn?.items.find((item) => item.kind === "step");
  if (turn === undefined || step?.kind !== "step") throw new Error("No step");
  const command = "python3 tools/tables/build.py --station gull-point --all";
  const call = { ...step.call, name: "Bash", input: { command }, end: null };
  const item = { ...step, call, step: "command" as const, ran: null, result: () => null };
  flushSync(() =>
    root.render(
      <div className="scroller">
        <div style={{ inlineSize: 600 }}>
          <StepRow item={item} root={null} />
        </div>
      </div>,
    ),
  );
  const target = host.querySelector(".target");
  const lost = host.querySelector(".lost");
  if (target === null || lost === null) throw new Error("No line");
  expect(target.textContent).toContain(command);
  expect(target.scrollWidth).toBeLessThanOrEqual(target.clientWidth);
  expect(lost.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    target.getBoundingClientRect().bottom - 1,
  );
  expect(lost.getBoundingClientRect().left).toBe(target.getBoundingClientRect().left);
});

it("shows the reason of a denial on its own lines, and breaks a word that is longer than one", () => {
  const recording = threadRecording();
  const asked = recording.requests.get(494_568);
  if (asked === undefined) throw new Error("The fixture has no request");
  const note = `Not Today.\nUse https://staging.example.com/${"segments/".repeat(20)}`;
  const request = { ...asked, by: "user", outcome: "denied", end: asked.at, note } as const;
  host.style.inlineSize = "390px";
  const { seq, at } = asked;
  const item = { kind: "ask", seq, at, request, answer: "deny", untold: false } as const;
  flushSync(() => root.render(<StepRow item={item} root={null} />));
  const line = host.querySelector<HTMLElement>(".step-line");
  if (line === null) throw new Error("No step");
  flushSync(() => line.click());
  const said = host.querySelector<HTMLElement>(".said");
  const text = said?.firstChild;
  if (said === null || !(text instanceof Text)) throw new Error("No ending");
  const topOf = (word: string): number => {
    const range = document.createRange();
    range.setStart(text, text.data.indexOf(word));
    range.setEnd(text, text.data.indexOf(word) + word.length);
    return range.getBoundingClientRect().top;
  };
  expect(topOf("Use")).toBeGreaterThan(topOf("Today."));
  expect(said.scrollWidth).toBeLessThanOrEqual(said.clientWidth);
});

it.each([390, 640])("shows the reason of a denial beside a long command, %i px wide", (width) => {
  const recording = threadRecording();
  const asked = recording.requests.get(494_568);
  if (asked === undefined) throw new Error("The fixture has no request");
  const note = "Not on staging today.\nUse the copy.";
  const request = { ...asked, by: "user", outcome: "denied", end: asked.at, note } as const;
  host.style.inlineSize = `${width}px`;
  const { seq, at } = asked;
  const item = { kind: "ask", seq, at, request, answer: "deny", untold: false } as const;
  flushSync(() => root.render(<StepRow item={item} root={null} />));
  const [command, reason] = [".target", ".note"].map((part) => host.querySelector(part));
  if (!command || !reason) throw new Error("No line");
  // Of both as much is there as one can tell them by.
  expect(command.clientWidth).toBeGreaterThan(80);
  expect(reason.clientWidth).toBeGreaterThan(120);
  const line = command.parentElement;
  // And how much of the command is not there is said whole.
  const [well, rest] = [line, host.querySelector(".rest")].map((part) =>
    part?.getBoundingClientRect(),
  );
  expect(rest?.width).toBeGreaterThan(60);
  expect(rest?.right).toBeLessThanOrEqual(well?.right ?? 0);
  expect(line?.scrollWidth).toBe(line?.clientWidth);
});

it("begins every title on one axis, and the facts beside it on another, whoever runs the thread", () => {
  const facts = (width: number, more: Partial<ThreadRow>) => {
    host.style.inlineSize = `${width}px`;
    flushSync(() =>
      root.render(
        <ThreadHeader
          panelOpen={false}
          onPanel={() => {}}
          onChanges={() => {}}
          thread={{ ...row, ...more }}
          rows={new Map()}
          onBack={() => {}}
          onAct={() => {}}
        />,
      ),
    );
    const title = host.querySelector("h1");
    const [first] = host.querySelectorAll(".tile-line > span");
    if (!title || !first) throw new Error("No header");
    const words = document.createRange();
    words.selectNodeContents(title);
    const line = host.querySelector(".tile-line")?.getBoundingClientRect();
    return {
      title: words.getBoundingClientRect().left,
      first: first.getBoundingClientRect(),
      line,
    };
  };
  const bare = { provider: null, model: null, branch: "swarm/tides" };
  for (const width of [900, 1120, 1440]) {
    const ours = facts(width, { branch: "swarm/tides" });
    const terminal = facts(width, bare);
    if (width < 1120) expect(terminal.first.right).toBe(terminal.line?.right);
    else expect(terminal.first.left).toBe(ours.first.left);
    expect(
      facts(width, { title: "\u05DE\u05E4\u05EA \u05D2\u05D0\u05D5\u05EA" }).title,
    ).toBeCloseTo(ours.title, 0);
  }
});

it.each([390, 1440])(
  "paints the ground of a word of code that is longer than its line on every line, at %s",
  async (width) => {
    await page.viewport(width, 800);
    for (const word of [
      "apps/web/src/features/tide-tables/__fixtures__/gull-point-high-water-2026-11-04T06-12.snapshot.json-x",
      "a".repeat(100),
    ]) {
      // Beside text and in a narrow place, where no window has the room for it.
      for (const inline of [width - 32, 300]) {
        flushSync(() =>
          root.render(
            <div className="answer" style={{ inlineSize: Math.min(inline, 680) }}>
              <Markdown text={`The fixture is \`${word}\` and it is new.`} />
            </div>,
          ),
        );
        const code = host.querySelector("code");
        if (code === null) throw new Error("No code");
        const range = document.createRange();
        range.selectNodeContents(code);
        const ground = [...code.getClientRects()];
        const lines = Map.groupBy(range.getClientRects(), ({ top }) => Math.round(top));
        expect(lines.size).toBe(ground.length);
        for (const boxes of lines.values()) {
          const [first] = boxes;
          if (first === undefined) throw new Error("No line");
          const left = Math.min(...boxes.map((box) => box.left));
          const right = Math.max(...boxes.map((box) => box.right));
          const under = ground.find(
            ({ top, bottom }) => top <= first.top + 1 && bottom >= first.bottom - 1,
          );
          // Padded by 4 px at the two ends of the word, and no wider than that anywhere.
          for (const pad of [left - (under?.left ?? -99), (under?.right ?? 9999) - right]) {
            expect(pad).toBeGreaterThanOrEqual(-0.5);
            expect(pad).toBeLessThanOrEqual(4.5);
          }
        }
      }
    }
  },
);

it("keeps the spaces of inline code, and breaks it at spaces only", () => {
  const command = "python tools/build.py  --station gull-point --out=dist/tides.json ?a|b";
  const long = "x-".repeat(120);
  const at = (width: number) => {
    flushSync(() =>
      root.render(
        <div className="answer" style={{ inlineSize: width }}>
          <Markdown text={`Run \`${command}\` and \`${long}\`.\n\n    a   b`} />
        </div>,
      ),
    );
    return [...host.querySelectorAll<HTMLElement>("code")];
  };
  for (let width = 200; width <= 640; width += 20) {
    const [code, chain] = at(width);
    if (!code || !chain) throw new Error("No code");
    expect(code.textContent).toBe(command);
    // What a copy of it holds.
    getSelection()?.selectAllChildren(code);
    expect(getSelection()?.toString()).toBe(command);
    // Every word that is no longer than the line stands on one line.
    const letters = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    const tops = new Map<number, Set<number>>();
    let word = 0;
    while (letters.nextNode()) {
      const { currentNode: node } = letters;
      const text = node.textContent ?? "";
      for (let index = 0; index < text.length; index += 1) {
        if (text[index] === " ") {
          word += 1;
          continue;
        }
        const letter = document.createRange();
        letter.setStart(node, index);
        letter.setEnd(node, index + 1);
        const { top } = letter.getBoundingClientRect();
        tops.set(word, (tops.get(word) ?? new Set()).add(Math.round(top)));
      }
    }
    if (width >= 300) for (const lines of tops.values()) expect(lines.size).toBe(1);
    expect(chain.getBoundingClientRect().right).toBeLessThanOrEqual(
      (host.querySelector(".answer")?.getBoundingClientRect().right ?? 0) + 1,
    );
  }
  expect(getComputedStyle(at(600)[2] ?? host).whiteSpaceCollapse).toBe("preserve");
});

it("does not hold the page for inline code of thousands of words", () => {
  const code = "a-b ".repeat(20_000);
  const draw = (key: number) => {
    const began = performance.now();
    flushSync(() => root.render(<Markdown key={key} text={`\`${code}\``} />));
    expect(host.getBoundingClientRect().height).toBeGreaterThan(0);
    return performance.now() - began;
  };
  // A busy machine can hold up one of them, and not each of three.
  const isQuick = [1, 2, 3].some((key) => draw(key) < 1500);
  expect(host.querySelector("code")?.textContent?.trim()).toBe(code.trim());
  expect(isQuick).toBe(true);
});

it("scrolls a wide block of code and a wide table inside themselves", () => {
  const wide = "wide_".repeat(80);
  flushSync(() =>
    root.render(
      <div className="answer" style={{ inlineSize: 600 }}>
        <Markdown text={`\`\`\`ts\n${wide}\n\`\`\`\n\n| a |\n| - |\n| ${wide} |\n\n${wide}`} />
      </div>,
    ),
  );
  expect(host.scrollWidth).toBe(host.clientWidth);
  const scrollers = host.querySelectorAll<HTMLElement>("[role='group']");
  expect(scrollers).toHaveLength(2);
  for (const scroller of scrollers) {
    expect(scroller.clientWidth).toBe(600);
    expect(scroller.scrollWidth).toBeGreaterThan(1000);
    scroller.focus();
    expect(document.activeElement).toBe(scroller);
  }
});

it("draws each mark in its own tone, also while it is new", () => {
  const tones = [
    ["failure", "--color-rose"],
    ["wait", "--color-amber"],
    ["you", "--color-fg-bright"],
    ["edit", "--color-spine-new"],
    ["call", "--color-spine-new"],
  ] as const;
  flushSync(() =>
    root.render(
      <div className="turn">
        {tones.map(([kind, token]) => (
          <Fragment key={kind}>
            <p data-mark={kind} data-new="" />
            <i style={{ background: `var(${token})` }} />
          </Fragment>
        ))}
      </div>,
    ),
  );
  for (const row of host.querySelectorAll("[data-mark]")) {
    const tone = row.nextElementSibling;
    if (tone === null) throw new Error("No tone");
    const drawn = getComputedStyle(row, "::before").backgroundColor;
    expect(drawn, row.getAttribute("data-mark") ?? "").toBe(getComputedStyle(tone).backgroundColor);
  }
});

it("draws the marks of a closed fold on the line, each at its own height", () => {
  const folds = [...host.querySelectorAll(".packed")].filter(({ children }) => children.length > 1);
  expect(folds.length).toBeGreaterThan(0);
  for (const { children } of folds) {
    const lines = [...children].map((line) => getComputedStyle(line, "::before"));
    for (const { left } of lines) expect(left).toBe("0px");
    expect(new Set(lines.map(({ marginTop }) => marginTop)).size).toBe(lines.length);
  }
});

it("draws the mark of a message on the line, whichever way its words run", () => {
  const [turn] = turns;
  if (turn === undefined) throw new Error("No turn");
  const prompt = (text: string) => {
    const asked = {
      ...turn,
      prompt: { text, seq: turn.turn.seq, at: null, cutFrom: null, own: null },
    };
    flushSync(() =>
      root.render(
        <div className="scroller">
          <Turn
            {...{ turn: asked, status: null, root: null, day: null, beside: false, partial: false }}
            {...{ seen: null, picked: null, way: false, since: null, upTo: null }}
          />
        </div>,
      ),
    );
    const words = host.querySelector(".prompt");
    if (words === null) throw new Error("No message");
    return [getComputedStyle(words).direction, getComputedStyle(words, "::before").left];
  };
  expect(prompt("Move The Gauge")).toEqual(["ltr", "-72px"]);
  expect(prompt("\u05D4\u05D6\u05D6 \u05D0\u05EA \u05D4\u05DE\u05D3")).toEqual(["rtl", "-72px"]);
});

it("says since when it is new on the line of the quiet, right after its words, and moves none", () => {
  const [turn] = turns;
  if (turn === undefined) throw new Error("No turn");
  const at = (width: number, quiet: number | null, news: React.ReactNode) => {
    host.style.inlineSize = `${width}px`;
    flushSync(() =>
      root.render(
        <div className="scroller">
          <div className="sheet">
            <div className="turn-row" />
            <div className="turn-row">
              {quiet !== null && <Quiet from={0} to={quiet} />}
              {news}
              <div className="turn">
                <p className="prompt">Next</p>
              </div>
            </div>
          </div>
        </div>,
      ),
    );
    const box = (selector: string) => host.querySelector(selector)?.getBoundingClientRect();
    return { hush: box(".hush"), line: box(".new-since"), prompt: box(".prompt") };
  };
  // With the day, and the longest words that a quiet of under two days has.
  const news = <NewSince at={0} of={3 * 86_400_000} />;
  const long = (47 * 60 + 59) * 60_000;
  for (const width of [900, 390, 320]) {
    for (const quiet of [6 * 60_000, long]) {
      const { hush, line, prompt } = at(width, quiet, news);
      expect(line?.top).toBe(hush?.top);
      expect((line?.left ?? 0) - (hush?.right ?? 0)).toBeCloseTo(12, 0);
      expect(line?.right).toBeLessThanOrEqual(width - 8);
      expect(prompt?.top).toBe(at(width, null, null).prompt?.top);
    }
    const { line, prompt } = at(width, null, news);
    expect(line?.left).toBe(prompt?.left);
  }
});

it("hatches a wait from the top of its row, whatever the row holds", () => {
  // Where a box without a `top` stands after the row's words: the `::after` stands there too.
  const probe = <i style={{ position: "absolute" }} />;
  flushSync(() =>
    root.render(
      <div className="turn">
        <div className="step" data-mark="read" data-waits="">
          <button type="button" className="step-line">
            Closed
          </button>
          {probe}
        </div>
        <div className="step" data-waits="">
          <button type="button" className="step-line">
            Open
          </button>
          <div style={{ height: 300 }} />
          {probe}
        </div>
        <div className="says" data-waits="">
          <Markdown text={"One\n\nTwo"} />
          {probe}
        </div>
      </div>,
    ),
  );
  const rows = [...host.querySelectorAll("[data-waits]")];
  expect(rows).toHaveLength(3);
  // Over the hatching, which is wider than the shortest mark is long.
  expect(getComputedStyle(rows[0] ?? host, "::before").zIndex).toBe("1");
  for (const row of rows) {
    const { top } = row.querySelector(":scope > i")?.getBoundingClientRect() ?? {};
    const shift = Number.parseFloat(getComputedStyle(row, "::after").marginTop);
    expect(Math.abs((top ?? 0) + shift - row.getBoundingClientRect().top)).toBeLessThanOrEqual(1.5);
  }
});

/** How far under the middle of its row's first line the mark of each row is drawn. */
function offBy(rows: readonly Element[]): readonly number[] {
  // A pseudo element has no box to ask for. One that stands where it stands without a `top` does.
  // All of them first: one after the other would lay out the page anew for each row.
  const probes = rows.map((row) => {
    const probe = document.createElement("i");
    probe.style.position = "absolute";
    row.prepend(probe);
    return probe;
  });
  const by = rows.map((row, index) => {
    const { top } = probes[index]?.getBoundingClientRect() ?? {};
    const { marginTop, height } = getComputedStyle(row, "::before");
    const letters = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    while (letters.nextNode()?.textContent?.trim() === "");
    const words = document.createRange();
    words.selectNodeContents(letters.currentNode);
    const [line] = words.getClientRects();
    if (top === undefined || line === undefined) throw new Error("No words");
    const middle = (line.top + line.bottom) / 2;
    return top + Number.parseFloat(marginTop) + Number.parseFloat(height) / 2 - middle;
  });
  for (const probe of probes) probe.remove();
  return by;
}

it.each([900, 390])(
  "draws the mark of every row beside its first line, at %i px, with every fold open",
  async (width) => {
    await page.viewport(width, 800);
    host.style.inlineSize = `${width}px`;
    const recording = threadRecording();
    const all = Object.values(THREADS).flatMap(({ id }) => turnsOf(recording, id, null));
    flushSync(() =>
      root.render(
        <div className="scroller">
          <div className="sheet">
            {all.map((turn) => (
              <Turn
                key={turn.id}
                {...{ turn, status: null, root: null, day: null, beside: false, partial: false }}
                {...{ seen: null, picked: null, way: false, since: null, upTo: null }}
              />
            ))}
          </div>
        </div>,
      ),
    );
    flushSync(() => {
      for (const fold of host.querySelectorAll<HTMLElement>("button.fold")) fold.click();
    });
    // Where a block of code or a table comes first its own room stands over it.
    const rows = [...host.querySelectorAll("[data-seq][data-mark], .prompt")].filter(
      (row) => !row.querySelector("[role='group'], pre")?.closest(".md > :first-child"),
    );
    const kinds = new Set(rows.map((row) => row.classList[0]));
    expect([...kinds].toSorted()).toEqual(["ending", "md", "prompt", "says", "step"]);
    for (const [index, by] of offBy(rows).entries()) {
      expect(Math.abs(by), rows[index]?.outerHTML.slice(0, 200)).toBeLessThanOrEqual(1.5);
    }
  },
);
