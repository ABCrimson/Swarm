// The question under its row in Chromium and WebKit, in a rail of 264 px with
// the shell's own styles: what is cut off cannot be allowed, and what moves
// answers nothing. Time is read from the page's own events (RequestCard.browser.test.tsx).

import "#test/browser-styles";
import "#styles/shell.css";
import "#styles/rail.css";
// Its types give `cdp()` a `send`.
import type {} from "@vitest/browser-playwright";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cdp, page, server, userEvent } from "vitest/browser";
import { RailRequest } from "#components/shell/RailRequest";
import { Menu } from "#components/ui/Menu";
import type { PermissionRequest } from "#lib/recorder/recording";
import { agentPermissionRespond } from "#lib/tauri";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { useAnswers } from "#store/answers";
import { withFingers } from "#test/finger.browser";
import { threadRecording } from "#test/threads-fixture";

const recording = threadRecording();
let log = recording;
vi.mock("#hooks/useRecorderFeed", () => ({
  useRecorderFeed: () => ({ state: { recording: log } }),
}));
vi.mock(import("#lib/tauri"), { spy: true });

const found = recording.requests.get(494_568);
if (found === undefined) throw new Error("The fixture has no request");
const known = { ...found, expires: null };

let host: HTMLElement;
let root: Root;
let presses: number[];

function rowFor(request: PermissionRequest): ThreadRow {
  return {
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
    worktreePath: "/w",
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
}

function mount(
  command: string,
  cwd: string | undefined = "/w",
  width = 264,
  seq = known.seq,
  expires: number | null = null,
): void {
  const input = cwd === "" ? { command } : { command, cwd };
  const request = { ...known, seq, input, reason: null, expires };
  log = { ...recording, requests: new Map([[request.seq, request]]) };
  flushSync(() =>
    root.render(
      <div className="shell" style={{ inlineSize: width }}>
        <nav className="rail">
          <div className="rail-list">
            <div data-above="" />
            <ul>
              <li>
                <button type="button" className="row" data-thread={request.worker}>
                  Backfill
                </button>
                <RailRequest key={seq} thread={rowFor(request)} request={request} />
              </li>
            </ul>
          </div>
        </nav>
      </div>,
    ),
  );
}

const allow = page.getByRole("button", { name: "Allow Once" });
const deny = page.getByRole("button", { name: "Deny" });
const well = page.getByRole("region", { name: /^The Exact Command/ });
const live = "false";
/** The line under the buttons. */
const HOLD = ".rail-ask-acts + p";
const answers = () =>
  vi.mocked(agentPermissionRespond).mock.calls.map(([, , decision]) => decision);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const note = (event: Event): void => {
  presses.push(event.timeStamp);
};
const LONG = `rm -rf ./build ${"--exclude ./keep/this/folder ".repeat(12)}; rm -rf ~`;

beforeEach(async () => {
  vi.mocked(agentPermissionRespond).mockReset().mockResolvedValue({ applied: true });
  useAnswers.setState({ answers: new Map(), reasons: new Map() });
  presses = [];
  document.documentElement.setAttribute("data-theme", "dark");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  window.addEventListener("click", note, true);
  window.focus();
  await document.fonts.ready;
});
afterEach(() => {
  window.removeEventListener("click", note, true);
  root.unmount();
  host.remove();
  document.documentElement.removeAttribute("data-theme");
});

it("allows a command that stands there whole, once", async () => {
  mount("pnpm test");
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
  await allow.click();
  expect(answers()).toEqual(["allow"]);
  expect(document.activeElement?.getAttribute("data-thread")).toBe(known.worker);
});

it("holds one line whose end is cut off, opens it, and allows it at its end", async () => {
  mount("pnpm test");
  // It fades out only where it goes on.
  const mask = () => getComputedStyle(well.element()).maskImage;
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
  expect(mask()).toBe("none");
  mount(LONG, "/w", 264, known.seq + 1);
  await expect.element(page.getByRole("button", { name: "Read 1 Line" })).toBeVisible();
  expect(mask()).toContain("linear-gradient");
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  await pause(700);
  await expect.element(allow).toHaveAttribute("aria-disabled", "true");
  await allow.click({ force: true });
  expect(answers()).toEqual([]);
  await expect.element(page.getByRole("button", { name: "Close" })).toBeVisible();
  const box = well.element();
  expect(mask()).toBe("none");
  expect(box.clientHeight).toBeLessThanOrEqual(124);
  // Whoever jumps to the end at once has not seen what it is the end of.
  await pause(700);
  await expect.element(allow).toHaveAttribute("aria-disabled", "true");
  box.scrollTop = box.scrollHeight;
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
  await allow.click();
  expect(answers()).toEqual(["allow"]);
});

it("reads on by presses alone, each after the one before was read", async () => {
  mount(LONG);
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  const button = allow.element();
  for (let i = 0; i < 8 && answers().length === 0; i++) {
    await pause(1200);
    if (button instanceof HTMLElement) button.click();
  }
  expect(answers()).toEqual(["allow"]);
});

it("is not read to its end while it is closed, by a key or by a script", async () => {
  mount(`echo tides\n${"echo more\n".repeat(3)}rm -rf ~`);
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  const box = well.element();
  if (box instanceof HTMLElement) box.focus();
  await userEvent.keyboard("{End}");
  box.scrollTop = box.scrollHeight;
  await pause(1300);
  expect(box.scrollTop).toBe(0);
  await expect.element(allow).toHaveAttribute("aria-disabled", "true");
  await expect.element(page.getByRole("button", { name: "Read 5 Lines" })).toBeVisible();
});

it("tells a new line of an opened text from a row that is only wrapped", async () => {
  mount("pnpm test # the build is clean after that, so a\nrm -rf ~/work is not needed any more");
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  const lines = [...host.querySelectorAll(".exact-line")];
  /** Where the text of a line stands in it, and whether its number stands before that. */
  const drawn = () =>
    lines.map((line) => {
      const range = document.createRange();
      if (line.firstChild !== null) range.selectNode(line.firstChild);
      const { content, width } = getComputedStyle(line, "::before");
      return {
        isNumbered: content === "counter(line)" && Number.parseFloat(width) > 0,
        aside: Math.round(range.getBoundingClientRect().left - line.getBoundingClientRect().left),
        rows: Math.round(line.getBoundingClientRect().height / 20),
      };
    });
  // One line of it stands there, and has all of the room.
  expect(drawn()).toEqual([1, 1].map((rows) => ({ isNumbered: false, aside: 0, rows })));
  await page.getByRole("button", { name: "Read 2 Lines" }).click();
  expect(drawn()).toEqual([2, 2].map((rows) => ({ isNumbered: true, aside: 32, rows })));
});

it("is held again when it is closed after it was read", async () => {
  mount(LONG);
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  await allow.click({ force: true });
  await pause(700);
  const box = well.element();
  box.scrollTop = box.scrollHeight;
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
  await page.getByRole("button", { name: "Close" }).click();
  await pause(1300);
  expect(box.scrollTop).toBe(0);
  await expect.element(allow).toHaveAttribute("aria-disabled", "true");
  expect(answers()).toEqual([]);
});

it.for([
  ["under the edge of the list", 4],
  ["in the fade at that edge", 60],
] as const)(
  "brings what is said of a command back when that is %s, before it allows",
  async ([, room]) => {
    mount("pnpm test", "");
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    const list = host.querySelector(".rail-list");
    const [above, words] = [
      host.querySelector<HTMLElement>("[data-above]"),
      page.getByText("Folder Not Stated").element(),
    ];
    if (list === null || above === null) throw new Error("The rail has no list");
    // The command stands whole on the glass, and the words under it do not.
    const down =
      list.getBoundingClientRect().bottom - well.element().getBoundingClientRect().bottom;
    above.style.blockSize = `${down - room}px`;
    list.insertAdjacentHTML("beforeend", '<div style="block-size: 900px"></div>');
    await pause(1300);
    expect(list.scrollTop).toBe(0);
    await expect.element(allow).toHaveAttribute("aria-disabled", "true");
    const button = allow.element();
    if (button instanceof HTMLElement) button.click();
    expect(answers()).toEqual([]);
    expect(list.scrollTop).toBeGreaterThan(0);
    expect(isOnTheGlass(words)).toBe(true);
    await pause(1300);
    if (button instanceof HTMLElement) button.click();
    expect(answers()).toEqual(["allow"]);
  },
);

it("waits half a second for what is said of a command too, and holds Allow until then", async () => {
  mount("pnpm test", "");
  const { left, top, width } = page
    .getByText("Folder Not Stated")
    .element()
    .getBoundingClientRect();
  const over = document.createElement("div");
  over.style.cssText = `position: fixed; left: ${left}px; top: ${top}px; width: ${width}px; height: 20px`;
  host.append(over);
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  await pause(700);
  await expect.element(allow).toHaveAttribute("aria-disabled", "true");
  await expect.element(page.getByText("Part Of The Request Is Hidden")).toBeVisible();
  const button = allow.element();
  const pressNow = (): void => {
    if (button instanceof HTMLElement) button.click();
  };
  pressNow();
  expect(answers()).toEqual([]);
  await pause(700);
  over.remove();
  // Pressed in the same task: nobody has read the words.
  pressNow();
  expect(answers()).toEqual([]);
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
  // It waited, and did not open a text that stands there whole.
  await expect.element(page.getByRole("button", { name: "Close" })).not.toBeInTheDocument();
  pressNow();
  expect(answers()).toEqual(["allow"]);
});

it("has one row for its answers, and moves nothing under it for a menu that lies over its text", async () => {
  const soon = Date.now() + 590_000;
  mount(Array.from({ length: 18 }, (_, n) => `echo ${n}`).join("\n"), "", 264, known.seq, soon);
  const middle = (found: Element): number => {
    const { top, bottom } = found.getBoundingClientRect();
    return Math.round((top + bottom) / 2);
  };
  const read = page.getByRole("button", { name: "Read 18 Lines" }).element();
  expect(middle(read)).toBe(middle(deny.element()));
  const limit = host.querySelector(".rail-ask-expiry");
  if (limit === null) throw new Error("It says no limit");
  expect(middle(limit)).toBe(middle(page.getByText("Folder Not Stated").element()));

  mount("pnpm test", "", 264, known.seq + 1, soon);
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
  const block = host.querySelector<HTMLElement>("[data-rail-ask]");
  const height = block?.offsetHeight;
  const { right, top } = well.element().getBoundingClientRect();
  const over = document.createElement("div");
  over.style.cssText = `position: fixed; left: ${right - 20}px; top: ${top}px; width: 200px; height: 200px`;
  host.append(over);
  await expect.element(allow).toHaveAttribute("aria-disabled", "true");
  await pause(100);
  expect(block?.offsetHeight).toBe(height);
  // All of the line stands there: nothing of it is left to be opened.
  expect(page.getByRole("button", { name: "Read 1 Line" }).elements()).toEqual([]);
});

it("allows nothing while something lies over what is said of it", async () => {
  mount("pnpm test", "");
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
  const { left, top, width } = page
    .getByText("Folder Not Stated")
    .element()
    .getBoundingClientRect();
  const over = document.createElement("div");
  over.style.cssText = `position: fixed; left: ${left}px; top: ${top}px; width: ${width}px; height: 20px`;
  host.append(over);
  const button = allow.element();
  if (button instanceof HTMLElement) button.click();
  expect(answers()).toEqual([]);
});

/** Whether a pointer would hit `words` at both ends of each of its rows. */
function isOnTheGlass(words: Element): boolean {
  const range = document.createRange();
  range.selectNodeContents(words);
  const rows = [...range.getClientRects()];
  return (
    rows.length > 0 &&
    rows.every(({ left, right, top, bottom }) =>
      [left + 1, right - 1].every((x) =>
        words.contains(document.elementFromPoint(x, (top + bottom) / 2)),
      ),
    )
  );
}

/** Makes the list so low that the line under the buttons lies in the fade at its edge, and the buttons do not. */
function putHoldInFade(): Element {
  const [list, hold] = [host.querySelector<HTMLElement>(".rail-list"), host.querySelector(HOLD)];
  if (list === null || hold === null) throw new Error("The rail has no list");
  const down = hold.getBoundingClientRect().bottom - list.getBoundingClientRect().top;
  list.insertAdjacentHTML("beforeend", '<div style="block-size: 900px"></div>');
  const fade = Number.parseFloat(getComputedStyle(list).scrollPaddingBottom);
  list.style.cssText = `block-size: ${Math.round(down + fade - 8)}px; flex: none`;
  return hold;
}
/** Each change of that line in half a second. */
async function changesOf(hold: Element): Promise<readonly string[]> {
  const seen: string[] = [];
  const watch = new MutationObserver((all) => {
    for (const { type } of all) seen.push(`${type}: ${hold.textContent}`);
  });
  watch.observe(hold, { attributes: true, childList: true, characterData: true, subtree: true });
  await pause(500);
  watch.disconnect();
  return seen;
}

it("allows an opened text whose line under the buttons lies in the fade and says nothing", async () => {
  mount("echo a\necho b");
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  await page.getByRole("button", { name: "Read 2 Lines" }).click();
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
  const hold = putHoldInFade();
  await pause(700);
  expect(await changesOf(hold)).toEqual([]);
  expect(hold.textContent).toBe("");
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
});

it("holds Allow while the line that says how many were scrolled past lies in the fade, and brings it back", async () => {
  mount(Array.from({ length: 30 }, (_, line) => `echo ${line}`).join("\n"));
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  await page.getByRole("button", { name: "Read 30 Lines" }).click();
  await pause(1300);
  well.element().scrollTop = well.element().scrollHeight;
  await expect.element(page.getByText(/^You Scrolled Past \d+ Lines$/)).toBeVisible();
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
  const hold = putHoldInFade();
  await pause(700);
  expect(await changesOf(hold)).toEqual([]);
  expect(hold).toHaveTextContent("Part Of The Request Is Hidden");
  await expect.element(allow).toHaveAttribute("aria-disabled", "true");
  const button = allow.element();
  if (button instanceof HTMLElement) button.focus({ preventScroll: true });
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText(/^You Scrolled Past \d+ Lines$/)).toBeVisible();
  expect(isOnTheGlass(hold)).toBe(true);
  expect(answers()).toEqual([]);
});

it("keeps the line still that says what a written reason does, while it lies in the fade", async () => {
  const words = "Deny Sends The Reason You Wrote. Empty It In The Thread To Allow";
  useAnswers.getState().write(known, "Not on this machine");
  mount("pnpm test");
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  const hold = putHoldInFade();
  await pause(700);
  expect(await changesOf(hold)).toEqual([]);
  expect(hold).toHaveTextContent(words);
});

it.for([
  ["the rail", 264, 1],
  ["a phone", 320, 1],
  ["letters of twice the size", 264, 2],
] as const)("says that no folder is stated, whole, in %s", async ([, width, zoom], context) => {
  if (width * zoom > window.innerWidth) context.skip("The window has no room for it");
  mount("pnpm test", "", width);
  host.style.setProperty("zoom", `${zoom}`);
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
  expect(isOnTheGlass(page.getByText("Folder Not Stated").element())).toBe(true);
  expect(isOnTheGlass(allow.element())).toBe(true);
});

it("allows one line with forced colours, and says there what it does not state", async (context) => {
  if (server.browser !== "chromium") context.skip("Only Chromium can be told to force them");
  const features = [{ name: "forced-colors", value: "active" }];
  await cdp().send("Emulation.setEmulatedMedia", { features });
  try {
    mount("pnpm test", "");
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    const words = page.getByText("Folder Not Stated").element();
    expect(isOnTheGlass(words)).toBe(true);
    expect(getComputedStyle(words).color).toBe(getComputedStyle(document.body).color);
  } finally {
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

it("keeps its size while an opened text is read to its end", async () => {
  mount(LONG);
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  await allow.click({ force: true });
  await pause(700);
  const block = host.querySelector("[data-rail-ask]");
  const before = block?.getBoundingClientRect().height;
  const box = well.element();
  for (const at of [40, 80, box.scrollHeight]) {
    box.scrollTop = at;
    await pause(600);
    expect(block?.getBoundingClientRect().height).toBe(before);
  }
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
});

it("answers nothing for a double click, on a held Allow or on one that opens the text", async (context) => {
  mount(LONG);
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  await allow.dblClick({ force: true });
  const [first = 0, second = 0] = presses.slice(-2);
  if (second - first >= 480) context.skip("The two presses arrived half a second apart");
  expect(answers()).toEqual([]);
});

it.for([
  ["Allow", allow],
  ["Deny", deny],
] as const)(
  "answers nothing for a double click on a menu entry that lay over %s",
  async ([, under], context) => {
    mount("pnpm test");
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    const run = vi.fn();
    const over = createRoot(host.appendChild(document.createElement("div")));
    const groups = [[{ label: "Settle", run }]];
    over.render(<Menu label="Menu" source={host} groups={groups} onClose={() => over.unmount()} />);
    const entry = page.getByRole("menuitem", { name: "Settle" });
    await expect.element(entry).toBeVisible();
    const menu = entry.element().closest<HTMLElement>('[role="menu"]');
    if (menu === null) throw new Error("No menu");
    // As wide as the button, so that the middle of the entry is on the glass wherever the button is.
    const { left, top, width } = under.element().getBoundingClientRect();
    const place = { inset: "auto", margin: "0", left: `${left}px`, top: `${top}px` };
    const size = { minWidth: "0", width: `${width}px`, padding: "0" };
    Object.assign(menu.style, { positionTryFallbacks: "none", ...place, ...size });
    let hit: EventTarget | null = null;
    host.addEventListener("click", ({ target }) => (hit = target), true);
    await entry.dblClick();
    const [first = 0, second = 0] = presses.slice(-2);
    if (second - first >= 480) context.skip("The two presses arrived half a second apart");
    expect(run).toHaveBeenCalledOnce();
    // The second press did reach the button.
    expect(under.element()).toBe(hit);
    expect(answers()).toEqual([]);
  },
);

it("allows by a finger what it was put on, and not what took its place", async (context) => {
  if (server.browser !== "chromium") context.skip("Only Chromium can be told to feel a finger");
  let hit: EventTarget | null = null;
  host.addEventListener("click", ({ target }) => (hit = target), true);
  await withFingers(async (down) => {
    mount("ls");
    await expect.element(allow).toHaveAttribute("aria-disabled", live);
    const lift = await down(allow.element());
    mount("rm -rf ~", "/w", 264, known.seq + 1);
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

it("answers nothing for an Enter that is held down", async () => {
  mount(LONG);
  await expect.element(deny).toHaveAttribute("aria-disabled", live);
  const button = allow.element();
  if (button instanceof HTMLElement) button.focus();
  // Down once and repeated: a second `{Enter>}` would be a press of its own.
  await userEvent.keyboard("{Enter>20}");
  await pause(700);
  await userEvent.keyboard("{/Enter}");
  expect(answers()).toEqual([]);
});

it("waits again when a row comes in above it", async () => {
  mount("pnpm test");
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
  const above = host.querySelector<HTMLElement>("[data-above]");
  if (above) above.style.blockSize = "32px";
  // Pressed in the same task: no frame has seen the move.
  const button = allow.element();
  if (button instanceof HTMLElement) button.click();
  expect(answers()).toEqual([]);
  await expect.element(allow).toHaveAttribute("aria-disabled", "true");
  await expect.element(allow).toHaveAttribute("aria-disabled", live);
});
