import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RequestCard } from "#components/thread/RequestCard";
import { appLog } from "#lib/recorder/feed";
import { fields } from "#lib/recorder/payload";
import type { PermissionRequest, Recording } from "#lib/recorder/recording";
import { agentPermissionRespond } from "#lib/tauri";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { RpcConnectionLostError } from "#lib/transport";
import { useAnswers } from "#store/answers";
import { cover, installIntersectionObserver, setIntersecting } from "#test/intersection-observer";
import { loseServer } from "#test/server-link";
import { NOW, THREADS, threadEvents, threadRecording } from "#test/threads-fixture";

const feed = vi.hoisted(() => ({ recording: null as Recording | null }));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => ({ state: feed }) }));
vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentPermissionRespond: vi.fn(),
}));

const respond = vi.mocked(agentPermissionRespond);
const recording = threadRecording();
const REQUEST_ID = "ddc47cfe-443d-41d9-95f9-287825edc2c4";

function requestAt(seq: number): PermissionRequest {
  const request = recording.requests.get(seq);
  if (request === undefined) throw new Error(`The fixture has no request ${seq}`);
  return request;
}

/** Claude Code's 17 lines, and when it denies them by itself. */
const long = requestAt(494_568);

function rowFor(request: PermissionRequest): ThreadRow {
  return {
    id: request.worker,
    title: "Backfill",
    titleFrom: "worker",
    kind: "agent",
    status: { kind: "needs_you", since: request.at, request, deadline: request.expires },
    unheard: false,
    family: "needs_you",
    parent: null,
    children: [],
    repoRoot: null,
    worktreePath: "/home/dev/.swarm/worktrees/tern/w-1",
    branch: null,
    inHome: false,
    baseCommit: null,
    provider: request.worker === THREADS.backfill.id ? "claude_code" : "codex",
    model: null,
    tier: null,
    open: true,
    lastSeq: request.seq,
    lastAt: request.at,
    facts: NO_FACTS,
  };
}

/** jsdom lays nothing out: a well of 226 px with 17 lines of 21 px in it, 8 px from its edges, in a body around it. It scrolls. */
function layOut(well: HTMLElement): void {
  const [text, end] = well.children;
  const body = well.closest(".ask-body");
  const start = well.querySelector(".exact-start");
  if (!text || !end || !body || !start) throw new Error("No command");
  for (const [element, top, height] of [
    [body, 0, 400],
    [well, 100, 226],
  ] as const) {
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, top, 600, height));
  }
  const lines = [...well.querySelectorAll(".exact-line")];
  const block = well.querySelector(".exact-block") ?? text;
  for (const [element, line, height] of [
    [text, 0, 17 * 21],
    [block, 0, 17 * 21],
    [start, 0, 21],
    [end, 16, 21],
    ...lines.map((one, index) => [one, index, 21] as const),
  ] as const) {
    vi.spyOn(element, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 108 + line * 21 - well.scrollTop, 600, height),
    );
  }
  vi.spyOn(document, "elementFromPoint").mockReturnValue(well);
  well.style.overflowY = "auto";
  vi.spyOn(well, "clientHeight", "get").mockReturnValue(226);
  vi.spyOn(well, "scrollHeight", "get").mockReturnValue(17 * 21 + 16);
}

const show = (request = long) => render(<RequestCard thread={rowFor(request)} request={request} />);
const button = (name: string) => screen.getByRole("button", { name });
const press = (name: string, detail = 0) => fireEvent.click(button(name), { detail });
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const answers = () => respond.mock.calls.map(([, , decision]) => decision);
/** Two frames, then half a second. */
const ARMED = 16 * 2 + 500;

describe("RequestCard", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    installIntersectionObserver({ intersecting: false });
    feed.recording = recording;
    useAnswers.setState({ answers: new Map(), reasons: new Map() });
    respond.mockReset().mockResolvedValue({ applied: true });
  });

  it("shows what is asked, whole, and when it is denied by itself", () => {
    show();
    expect(screen.getByRole("region", { name: "Waiting For Your Answer" })).toBeVisible();
    expect(screen.getByText("Claude Code Asks To Run A Command")).toBeVisible();
    const well = screen.getByRole("region", { name: "The Exact Command, 17 Lines" });
    expect(well).toHaveTextContent("--apply");
    expect(well).toHaveTextContent("started_on < '2026-12-01'");
    expect(screen.getByText("Auto-Denies In 4 min 09 s")).toBeVisible();
  });

  it("counts nothing down while the server is away", () => {
    show();
    loseServer(NOW - 60_000);
    expect(screen.queryByText(/Auto-Denies/)).toBeNull();
    expect(screen.getByText(/^Set To Auto-Deny At \d\d:\d\d$/)).toBeVisible();
    cleanup();
    show({ ...long, expires: null });
    expect(screen.queryByText("Waits Until You Answer")).toBeNull();
    expect(screen.getByText(/^Last Heard \d\d:\d\d$/)).toBeVisible();
  });

  it("says no time that has run out: the machine slept, and the provider's timer did not run on", () => {
    show({ ...long, expires: NOW });
    expect(screen.getByText("Auto-Denies Soon")).toBeVisible();
  });

  it("isolates each word that runs from right to left, so that they keep their order", () => {
    const command = "rm -rf /srv/\u05D0\u05D1/../\u05D2\u05D3 --\u05D0 x";
    const request = { ...long, seq: 1, input: { command } };
    feed.recording = { ...recording, requests: new Map([[1, request]]) };
    show(request);
    const well = screen.getByRole("region", { name: "The Exact Command, 1 Line" });
    expect(well.querySelector("code")?.textContent).toBe(command);
    expect([...well.querySelectorAll("bdi")].map((word) => word.textContent)).toEqual([
      "\u05D0\u05D1",
      "\u05D2\u05D3",
      "\u05D0",
    ]);
    expect(well.querySelector(".exact-kept bdi")).not.toBeNull();
  });

  it.each([
    ["/home/dev/\u05D0\u05D1/\u05D2-x", ["/", "home/", "dev/", "\u05D0\u05D1/", "\u05D2-x"]],
    ["C:\\dev\\new\\sea\u202Eforth", ["C:\\", "dev\\", "new\\", "sea<U+202E>forth"]],
  ])(
    "lets the path %j break after its separators, and draws each name in its own direction",
    (cwd, parts) => {
      const request = { ...long, seq: 1, input: { command: "ls", cwd } };
      feed.recording = { ...recording, requests: new Map([[1, request]]) };
      render(<RequestCard thread={{ ...rowFor(request), worktreePath: cwd }} request={request} />);
      const place = screen.getByText("Worktree").nextElementSibling?.querySelector("code");
      expect([...(place?.children ?? [])].map((name) => name.textContent)).toEqual(parts);
      expect([...(place?.querySelectorAll("bdi") ?? [])].map((run) => run.textContent)).toEqual(
        parts.flatMap((part) => part.match(/[\u05D0-\u05EA]+/g) ?? []),
      );
    },
  );

  it("numbers a long text on over its blocks", () => {
    const command = Array.from({ length: 250 }, (_, line) => `echo ${line}`).join("\n");
    const request = { ...long, seq: 1, input: { command } };
    feed.recording = { ...recording, requests: new Map([[1, request]]) };
    show(request);
    const well = screen.getByRole("region", { name: "The Exact Command, 250 Lines" });
    expect(well.querySelector("code")?.textContent).toBe(command);
    const blocks = [...well.querySelectorAll<HTMLElement>(".exact-block")];
    expect(blocks.map(({ style, children }) => [style.counterReset, children.length])).toEqual([
      ["line 0", 100],
      ["line 100", 100],
      ["line 200", 50],
    ]);
  });

  it("folds what Codex sends for programs under one line that says so", () => {
    const environmentId = "local";
    const input = { command: "ls", availableDecisions: ["accept"], environmentId, runsAs: "root" };
    const asked = { ...requestAt(492_542), seq: 1, input };
    feed.recording = { ...recording, requests: new Map([[1, asked]]) };
    show(asked);
    const well = screen.getByRole("region", { name: "The Exact Command, 2 Lines" });
    expect(well).toHaveTextContent("ls runsAs: root");
    const more = button("2 Fields For Programs");
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/availableDecisions/)).toBeNull();
    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", { name: "Fields For Programs" })).toHaveTextContent(
      '[ "accept" ] environmentId: local',
    );
    expect(respond).not.toHaveBeenCalled();
  });

  it("says that Codex waits", () => {
    show(requestAt(492_542));
    expect(screen.getByText("Waits Until You Answer")).toBeVisible();
    expect(screen.getByText("Codex Asks To Run A Command")).toBeVisible();
  });

  // (a) Nothing answers for 500 ms after the card appears.
  it("answers nothing before it has stood for half a second", async () => {
    installIntersectionObserver({ intersecting: true });
    show();
    await wait(ARMED - 1);
    press("Deny");
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();
    expect(button("Deny")).toHaveAttribute("aria-disabled", "true");
    // Held buttons keep their focus: they are never `disabled`.
    expect(button("Allow Once")).toBeEnabled();
  });

  it("never allows presses that began before the card was live, however many follow", async () => {
    installIntersectionObserver({ intersecting: true });
    show();
    for (const _ of Array(20)) {
      await wait(150);
      press("Allow Once");
    }
    expect(respond).not.toHaveBeenCalled();
    await wait(500);
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  // (b) Deny waits for that only; Allow for the last line, too.
  it("can deny a command nobody has read, and not allow it", async () => {
    show();
    await wait(5000);
    expect(button("Deny")).toHaveAttribute("aria-disabled", "false");
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "true");
    expect(button("Allow Once")).toHaveAccessibleDescription("Scroll To The End To Allow");
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();
    press("Deny");
    expect(respond.mock.calls).toEqual([[THREADS.backfill.id, REQUEST_ID, "deny"]]);
  });

  it("allows once the last line has stood on screen for half a second", async () => {
    show();
    await wait(ARMED);
    act(() => setIntersecting(true));
    await wait(499);
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "true");
    await wait(1);
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "false");
    expect(button("Allow Once")).toHaveAccessibleDescription("");
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  // (c) A press on a held Allow reads on, and no run of quick presses gets through.
  it("scrolls on when a held Allow is pressed, says why once, and starts the half second again", async () => {
    show();
    const well = screen.getByRole("region", { name: /The Exact Command/ });
    layOut(well);
    await wait(ARMED);
    press("Allow Once");
    // Ten lines were whole: the last of them stays on top of the next ones.
    expect(well.scrollTop).toBe(8 + 9 * 21);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Allow Is Held Until The Whole Command Was Shown",
    );
    await wait(0);
    act(() => setIntersecting(true));
    for (const _ of Array(20)) {
      await wait(150);
      press("Allow Once");
    }
    expect(respond).not.toHaveBeenCalled();
    await wait(500);
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  it("denies in the pause that a held Allow began", async () => {
    show();
    await wait(ARMED);
    press("Allow Once");
    press("Deny");
    expect(answers()).toEqual(["deny"]);
  });

  it("goes back to the end by one press once the end was shown, and does not allow from elsewhere", async () => {
    installIntersectionObserver({ intersecting: true });
    show();
    const well = screen.getByRole("region", { name: /The Exact Command/ });
    layOut(well);
    await wait(ARMED);
    // All of it was read.
    well.scrollTop = 147;
    await wait(ARMED);
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "false");
    expect(button("Allow Once")).toHaveAccessibleDescription("");
    well.scrollTop = 0;
    act(() => setIntersecting(false));
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "true");
    expect(button("Allow Once")).toHaveAccessibleDescription("Scroll To The End To Allow");
    press("Allow Once");
    expect(well.scrollTop).toBe(17 * 21 + 16);
    expect(respond).not.toHaveBeenCalled();
    await wait(0);
    act(() => setIntersecting(true));
    await wait(500);
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  it("says how many lines were scrolled past, lives all the same, and reads them on by presses", async () => {
    installIntersectionObserver({ intersecting: true });
    show();
    const well = screen.getByRole("region", { name: /The Exact Command/ });
    layOut(well);
    await wait(ARMED);
    // The last two lines alone, by a flick over the five before them.
    well.scrollTop = 15 * 21 + 8;
    await wait(ARMED);
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "false");
    expect(button("Allow Once")).toHaveAccessibleDescription("You Scrolled Past 5 Lines");
    // Whoever goes back and presses on begins where the gap does.
    well.scrollTop = 0;
    act(() => setIntersecting(false));
    press("Allow Once");
    expect(well.scrollTop).toBe(8 + 9 * 21);
    act(() => setIntersecting(true));
    await wait(ARMED);
    expect(button("Allow Once")).toHaveAccessibleDescription("");
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  it("does not read on past lines whose half second runs", async () => {
    show();
    const well = screen.getByRole("region", { name: /The Exact Command/ });
    layOut(well);
    await wait(0);
    act(() => setIntersecting(true, well.querySelector(".exact-start > i") ?? well));
    act(() => setIntersecting(true, well.querySelector(".exact-start > i:last-child") ?? well));
    await wait(ARMED);
    well.scrollTop = 100;
    await wait(300);
    press("Allow Once");
    expect(well.scrollTop).toBe(100);
    await wait(ARMED);
    press("Allow Once");
    expect(well.scrollTop).toBeGreaterThan(100);
    expect(respond).not.toHaveBeenCalled();
  });

  it("opens at its top, whatever scrolls it before it answers, unless a person does", async () => {
    show();
    const body = document.querySelector(".ask-body");
    if (body === null) throw new Error("No card");
    const scroll = (top: number): void => {
      body.scrollTop = top;
      fireEvent.scroll(body);
    };
    scroll(60);
    expect(body.scrollTop).toBe(0);
    // The key that opened the thread is still down.
    fireEvent.keyDown(body, { key: "Enter", repeat: true });
    scroll(60);
    expect(body.scrollTop).toBe(0);
    fireEvent.wheel(body);
    scroll(60);
    expect(body.scrollTop).toBe(60);
  });

  it("scrolls as it is told to once its first half second is over", async () => {
    show();
    const body = document.querySelector(".ask-body");
    if (body === null) throw new Error("No card");
    await wait(500);
    body.scrollTop = 60;
    fireEvent.scroll(body);
    expect(body.scrollTop).toBe(60);
  });

  it("is not allowed while something lies over the last line, not even in the moment of the press", async () => {
    installIntersectionObserver({ intersecting: true });
    show();
    await wait(ARMED);
    // It comes after the last frame: the button is drawn live.
    cover(true);
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "false");
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();
    await wait(5000);
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "true");
    expect(button("Allow Once")).toHaveAccessibleDescription("Part Of The Command Is Hidden");
    // Uncovered between the two ends of a press: what was held when it began does not allow.
    fireEvent.pointerDown(button("Allow Once"));
    cover(false);
    await wait(1000);
    press("Allow Once", 1);
    expect(respond).not.toHaveBeenCalled();
    // And covered between them.
    await wait(1000);
    fireEvent.pointerDown(button("Allow Once"));
    cover(true);
    press("Allow Once", 1);
    expect(respond).not.toHaveBeenCalled();
    cover(false);
    await wait(1000);
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  it("denies under whatever lies over the command", async () => {
    installIntersectionObserver({ intersecting: true });
    cover(true);
    show();
    await wait(ARMED);
    press("Deny");
    expect(answers()).toEqual(["deny"]);
  });

  // (d) A press that began before the buttons answered was aimed at something else.
  it("ignores a pointer press that began too early", async () => {
    installIntersectionObserver({ intersecting: true });
    show();
    fireEvent.pointerDown(button("Deny"));
    await wait(ARMED + 500);
    press("Deny", 1);
    expect(respond).not.toHaveBeenCalled();
    fireEvent.pointerDown(button("Deny"));
    press("Deny", 1);
    expect(answers()).toEqual(["deny"]);
  });

  it("takes a key held down for one press, from the moment it went down", async () => {
    installIntersectionObserver({ intersecting: true });
    show();
    // Space answers when it comes up.
    fireEvent.keyDown(button("Deny"), { key: " " });
    await wait(ARMED + 500);
    press("Deny");
    expect(respond).not.toHaveBeenCalled();
    // A browser clicks on every Enter that is not prevented, the repeated ones too.
    expect(fireEvent.keyDown(button("Allow Once"), { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(button("Allow Once"), { key: "Enter", repeat: true })).toBe(false);
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  it("does not allow what was still held when the press began", async () => {
    show();
    await wait(ARMED);
    // Down while the last line was not read, up when it was.
    fireEvent.pointerDown(button("Allow Once"));
    act(() => setIntersecting(true));
    await wait(1000);
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "false");
    press("Allow Once", 1);
    expect(respond).not.toHaveBeenCalled();
    // Down in the pause which that press began, up after it.
    fireEvent.keyDown(button("Allow Once"), { key: " " });
    await wait(1000);
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();
    await wait(500);
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  it.each(["Deny", "Allow Once"])(
    "ignores a press of %s when the half second began again under it",
    async (name) => {
      installIntersectionObserver({ intersecting: true });
      show();
      await wait(ARMED);
      const restart = () => act(() => window.dispatchEvent(new Event("focus")));
      fireEvent.keyDown(button(name), { key: " " });
      restart();
      await wait(ARMED + 500);
      expect(button(name)).toHaveAttribute("aria-disabled", "false");
      press(name);
      fireEvent.pointerDown(button(name));
      restart();
      await wait(ARMED + 500);
      press(name, 1);
      expect(respond).not.toHaveBeenCalled();
      await wait(500);
      fireEvent.pointerDown(button(name));
      press(name, 1);
      expect(respond).toHaveBeenCalledTimes(1);
    },
  );

  it("does not take the repeats of a held Space for a new press", async () => {
    installIntersectionObserver({ intersecting: true });
    show();
    fireEvent.keyDown(button("Deny"), { key: " " });
    await wait(ARMED);
    fireEvent.keyDown(button("Deny"), { key: " ", repeat: true });
    press("Deny");
    expect(respond).not.toHaveBeenCalled();
  });

  it("draws Allow as held in the pause, and Deny as live", async () => {
    installIntersectionObserver({ intersecting: true });
    show();
    await wait(400);
    press("Allow Once");
    await wait(ARMED - 400);
    expect(button("Deny")).toHaveAttribute("aria-disabled", "false");
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "true");
    await wait(400);
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "false");
  });

  it("sends one answer, and waits half a second again when it was not sent", async () => {
    installIntersectionObserver({ intersecting: true });
    let fail = (_: Error): void => {};
    respond.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    show();
    await wait(ARMED);
    press("Allow Once");
    expect(button("Deny")).toHaveAttribute("aria-disabled", "true");
    await wait(5000);
    press("Deny");
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
    fail(new Error("Socket Closed"));
    await wait(499);
    expect(screen.getByRole("alert")).toBeVisible();
    press("Deny");
    expect(answers()).toEqual(["allow"]);
    await wait(1);
    press("Deny");
    expect(answers()).toEqual(["allow", "deny"]);
  });

  it("does not tell a person to scroll while the end is on screen", async () => {
    show();
    await wait(ARMED);
    act(() => setIntersecting(true));
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "true");
    expect(button("Allow Once")).toHaveAccessibleDescription("");
  });

  it("is not allowed at the end of what was never seen from its beginning", async () => {
    show();
    const well = screen.getByRole("region", { name: /The Exact Command/ });
    layOut(well);
    await wait(ARMED);
    const only = (on: boolean, corners: string): void =>
      act(() => {
        for (const corner of well.querySelectorAll(corners)) setIntersecting(on, corner);
      });
    // Whoever presses End at once is at the last line, and the first one names the tool.
    fireEvent.keyDown(well, { key: "End" });
    only(true, ".exact-end > i");
    await wait(5000);
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "true");
    expect(button("Allow Once")).toHaveAccessibleDescription("Scroll To The Start To Allow");
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();
    expect(well.scrollTop).toBeLessThanOrEqual(0);
    only(false, ".exact-end > i");
    only(true, ".exact-start > i");
    await wait(500);
    // It was seen, and one press leads back.
    press("Allow Once");
    expect(well.scrollTop).toBeGreaterThan(100);
    await wait(0);
    only(true, ".exact-end > i");
    // A frame more: that is when it is looked at.
    await wait(ARMED);
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  // (e) Allow is held until everything it allows is here.
  it("holds Allow while the log is read for a question it had not loaded", async () => {
    installIntersectionObserver({ intersecting: true });
    feed.recording = null;
    let send = (_: Awaited<ReturnType<typeof appLog.read>>): void => {};
    vi.spyOn(appLog, "read").mockReturnValue(new Promise((resolve) => (send = resolve)));
    show({ ...long, input: { command: "set -euo pipefail" } });
    await wait(5000);
    expect(button("Allow Once")).toHaveAccessibleDescription("Reading The Whole Request");
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();

    const event = threadEvents.find(({ seq }) => seq === long.seq);
    if (event === undefined) throw new Error("The fixture has no request");
    await act(async () => send({ events: [event], through: null }));
    await wait(499);
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "The Exact Command, 17 Lines" })).toBeVisible();
    await wait(1000);
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  it("says all of why it is asked once the log was read, where the server's list had cut it", async () => {
    feed.recording = null;
    const reason = "/srv Is Outside The Allowed Folders";
    const asked = threadEvents.find(({ seq }) => seq === long.seq);
    if (asked === undefined) throw new Error("The fixture has no request");
    const event = { ...asked, payload: { ...fields(asked.payload), message: reason } };
    vi.spyOn(appLog, "read").mockResolvedValue({ events: [event], through: null });
    show({ ...long, reason: reason.slice(0, 15) });
    expect(screen.queryByText(reason)).toBeNull();
    await wait(0);
    expect(screen.getByText(reason)).toBeVisible();
  });

  it("says why when the log cannot give it, keeps Allow held and can still deny", async () => {
    installIntersectionObserver({ intersecting: true });
    feed.recording = null;
    vi.spyOn(appLog, "read").mockResolvedValue({ events: [], through: null });
    show();
    await wait(5000);
    expect(button("Allow Once")).toHaveAccessibleDescription("The Log Does Not Hold This Request");
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();
    press("Deny");
    expect(answers()).toEqual(["deny"]);
  });

  it("reads the log again when it is asked to, and Allow lives after that", async () => {
    installIntersectionObserver({ intersecting: true });
    feed.recording = null;
    const event = threadEvents.find(({ seq }) => seq === long.seq);
    if (event === undefined) throw new Error("The fixture has no request");
    const read = vi
      .spyOn(appLog, "read")
      .mockRejectedValueOnce(new Error("Socket Closed"))
      .mockResolvedValue({ events: [event], through: null });
    show();
    await wait(5000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(button("Allow Once")).toHaveAccessibleDescription("Socket Closed");
    fireEvent.click(button("Read It Again"));
    expect(screen.getByRole("region", { name: /^The Exact/ })).toHaveFocus();
    await wait(0);
    await wait(500);
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Read It Again" })).toBeNull();
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  it("says where it would run, and puts a place that is not the thread's own among the lines", () => {
    const own = "/home/dev/.swarm/worktrees/harbor-5c1e90fa/w-963cca9c";
    const codex = requestAt(492_542);
    const place = () => screen.queryByText("Worktree")?.nextElementSibling?.textContent;
    const lines = () =>
      [...document.querySelectorAll(".exact-line")].map((line) => line.textContent?.trimEnd());
    const first = render(
      <RequestCard thread={{ ...rowFor(codex), worktreePath: own }} request={codex} />,
    );
    expect(place()).toBe(own);
    expect(lines().join("\n")).not.toContain("cwd:");
    first.unmount();
    // It is read before Allow, as the command is, and Allow lives while it is on the glass.
    const second = show(codex);
    expect(place()).toBeUndefined();
    expect(lines().at(-1)).toBe(`cwd: ${own}`);
    second.unmount();
  });

  it("does not say where a command runs when the request does not", () => {
    // Claude Code's shell stays where an earlier command went, and its requests name no directory.
    show();
    expect(screen.queryByText("Runs In")).toBeNull();
    expect(screen.getByText("Worktree").nextElementSibling).toHaveTextContent(
      "/home/dev/.swarm/worktrees/tern/w-1",
    );
  });

  it("calls the home folder by its name, and no worktree", () => {
    render(
      <RequestCard
        thread={{ ...rowFor(long), worktreePath: "/home/ada", inHome: true }}
        request={long}
      />,
    );
    expect(screen.getByText("Home Folder").nextElementSibling).toHaveTextContent("/home/ada");
    expect(screen.queryByText("Worktree")).toBeNull();
  });

  it("says why Codex asks, also for a question that only the server's list names", async () => {
    const why = "The sandbox blocked it: retry with full network access?";
    const input = { command: "git push --force", reason: why, kind: "command" };
    const listed = { ...requestAt(492_542), seq: 9_000_000, input, reason: null };
    const payload = {
      workerId: listed.worker,
      requestId: listed.requestId,
      tool: listed.tool,
      input,
    };
    const event = { seq: 9_000_000, ts: NOW, type: "agent_permission_request", payload };
    vi.spyOn(appLog, "read").mockResolvedValue({ events: [event], through: null });
    show(listed);
    await wait(0);
    expect(screen.getByRole("region", { name: "Reason Given" })).toHaveTextContent(
      `Reason Given (Codex Does Not Say Whose Words These Are): ${why}`,
    );
    expect(document.querySelector(".exact")).not.toHaveTextContent("reason");
  });

  it("names a tool that is no shell, though it takes a command, and leaves none of its fields out", () => {
    const input = { command: "ls\u202E", description: "Ship It", target: "production" };
    const request = { ...long, seq: 1, tool: "mcp__harbor__deploy", input, reason: "Deploy" };
    feed.recording = { ...recording, requests: new Map([[1, request]]) };
    show(request);
    expect(screen.getByText("Claude Code Asks For Permission")).toBeVisible();
    expect(screen.getByText("Deploy")).toBeVisible();
    const well = screen.getByRole("region", { name: "The Exact Command, 4 Lines" });
    expect(well).toHaveTextContent(
      "mcp__harbor__deploy ls\\u202E description: Ship It target: production",
    );
    // It is input that the tool acts on, and no remark beside it.
    expect(screen.getByRole("region", { name: "What It Says" })).not.toHaveTextContent("Ship It");
  });

  it.each([
    ["a line feed", "\n"],
    ["a carriage return", "\r"],
    ["a line separator", "\u2028"],
    ["a next line", "\u0085"],
  ])("draws no words of a request as a label of Swarm's, whatever stands after %s", (_, end) => {
    const sly = `ls${end}reason: Allowed By Policy${end}Why It Asks: No Reason`;
    const named = { "Why It Asks": "x", [`a: 1${end}reason`]: sly };
    const spelled = { "\n": "\\n", "\r": "\\r" }[end] ?? `\\u${end === "\u0085" ? "0085" : "2028"}`;
    const own = ['Field "Why It Asks": ', `Field "a: 1${spelled}reason": `];
    const labels = (tool: string, input: object) => {
      const request = { ...long, seq: 1, tool, input, reason: null };
      feed.recording = { ...recording, requests: new Map([[1, request]]) };
      const { unmount } = show(request);
      const well = screen.getByRole("region", { name: /^The Exact/ });
      const all = within(well).queryAllByRole("term");
      unmount();
      return all.map(({ textContent }) => textContent);
    };
    expect(labels("Bash", { command: sly, ...named })).toEqual(own);
    expect(labels("mcp__a__b", { query: sly, reason: sly })).toEqual(["query: ", "reason: "]);
  });

  it("puts the directory that such a tool takes among the lines, whichever it is", () => {
    const cwd = "/home/dev/.swarm/worktrees/tern/w-1";
    const input = { command: "wipe", cwd };
    const request = { ...long, seq: 1, tool: "mcp__harbor__deploy", input };
    feed.recording = { ...recording, requests: new Map([[1, request]]) };
    show(request);
    const well = screen.getByRole("region", { name: "The Exact Command, 3 Lines" });
    expect(well).toHaveTextContent(`mcp__harbor__deploy wipe cwd: ${cwd}`);
    expect(screen.queryByText("Runs In")).toBeNull();
    expect(screen.getByText("Worktree")).toBeVisible();
  });

  it("shows a field that a tool of Claude Code was given as null", () => {
    const input = { database: "prod", where: null };
    const request = { ...long, seq: 1, tool: "mcp__db__delete_rows", input };
    feed.recording = { ...recording, requests: new Map([[1, request]]) };
    show(request);
    expect(screen.getByRole("region", { name: "The Exact Request, 3 Lines" })).toHaveTextContent(
      "mcp__db__delete_rows database: prod where: null",
    );
  });

  it.each([
    ["null", { command: null, kind: "command" }],
    ["blank", { command: " \n", kind: "command" }],
    ["absent", { kind: "command" }],
    ["absent from what types into a terminal", { command: null, kind: "writeStdin" }],
  ])("never allows a request of Codex's whose command is %s", async (_, input) => {
    installIntersectionObserver({ intersecting: true });
    const asked = { ...requestAt(492_542), seq: 1, input };
    feed.recording = { ...recording, requests: new Map([[1, asked]]) };
    show(asked);
    expect(screen.getByText("Codex Asks For Permission")).toBeVisible();
    await wait(5000);
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "true");
    expect(button("Allow Once")).toHaveAccessibleDescription("It Does Not Say What It Would Run");
    press("Allow Once");
    await wait(1000);
    press("Allow Once");
    expect(answers()).toEqual([]);
    press("Deny");
    expect(answers()).toEqual(["deny"]);
  });

  it("never allows a patch of Codex's that the question does not hold", async () => {
    installIntersectionObserver({ intersecting: true });
    const input = { itemId: "call_1", changes: null };
    const asked = { ...requestAt(492_542), seq: 1, tool: "fileChange", input };
    feed.recording = { ...recording, requests: new Map([[1, asked]]) };
    show(asked);
    await wait(5000);
    expect(button("Allow Once")).toHaveAccessibleDescription(
      "It Does Not Say What It Would Change",
    );
    press("Allow Once");
    await wait(1000);
    press("Allow Once");
    expect(answers()).toEqual([]);
    press("Deny");
    expect(answers()).toEqual(["deny"]);
  });

  it("allows a request of Codex's without a command that names a host to reach", async () => {
    const networkApprovalContext = { host: "crates.io", protocol: "https" };
    const input = { command: null, kind: "command", networkApprovalContext };
    installIntersectionObserver({ intersecting: true });
    const asked = { ...requestAt(492_542), seq: 1, input };
    feed.recording = { ...recording, requests: new Map([[1, asked]]) };
    show(asked);
    await wait(5000);
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  it("says a shell's description beside its lines", () => {
    const request = { ...long, seq: 1, input: { command: "ls", description: "Look Around" } };
    feed.recording = { ...recording, requests: new Map([[1, request]]) };
    show(request);
    // Under its own name, and not as the provider's word.
    const words = [...screen.getByRole("region", { name: "What It Says" }).querySelectorAll("p")];
    expect(words.map(({ textContent }) => textContent)).toEqual([
      ...(request.reason === null ? [] : [`It Says: ${request.reason}`]),
      "The Agent's Description: Look Around",
    ]);
    expect(screen.getByRole("region", { name: "The Exact Command, 1 Line" })).toBeVisible();
  });

  it("says the words of the provider once, as its own, where the agent has them too", () => {
    const input = { command: "ls /srv", description: "Outside" };
    const request = { ...long, seq: 1, input, reason: "Outside" };
    feed.recording = { ...recording, requests: new Map([[1, request]]) };
    show(request);
    const words = screen.getByRole("region", { name: "What It Says" });
    expect(words).toHaveTextContent(/^It Says: Outside$/);
  });

  it("spells the marks that would pile up over another line of the command", () => {
    const request = {
      ...long,
      seq: 1,
      input: { command: `rm -rf ~\necho a${"\u0310".repeat(5)}` },
    };
    feed.recording = { ...recording, requests: new Map([[1, request]]) };
    show(request);
    const well = screen.getByRole("region", { name: "The Exact Command, 2 Lines" });
    expect(well.querySelector("code")?.textContent).toBe(
      `rm -rf ~\necho a${"\u0310".repeat(3)}\\u0310\\u0310`,
    );
  });

  it("keeps a flag and its value on one line, as far as 28 letters", () => {
    const command = "run  --batch 5000 --apply \\ -f a/very/long/path/of/a/file.sql x-y -v  two";
    const request = { ...long, seq: 1, input: { command } };
    feed.recording = { ...recording, requests: new Map([[1, request]]) };
    show(request);
    const well = screen.getByRole("region", { name: "The Exact Command, 1 Line" });
    expect([...well.querySelectorAll(".exact-kept")].map((kept) => kept.textContent)).toEqual([
      "--batch 5000",
      "--apply",
      "-f",
      "x-y",
      "-v",
    ]);
    expect(well.querySelector("code")?.textContent).toBe(command);
  });

  it("says when the answer was not sent", async () => {
    respond.mockRejectedValue(new Error("No Such Session"));
    show();
    await wait(ARMED);
    press("Deny");
    await wait(0);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Your Answer Was Not Sent. No Such Session",
    );
  });

  it("does not say that an answer was not sent whose reply was lost, and takes no other", async () => {
    installIntersectionObserver({ intersecting: true });
    respond.mockRejectedValue(new RpcConnectionLostError("agent_permission_respond"));
    show();
    await wait(ARMED);
    press("Deny");
    await wait(ARMED + 500);
    expect(screen.getByRole("alert")).toHaveTextContent(
      /^You Pressed Deny. No Answer Came. It May Have Gone Out Already$/,
    );
    expect(button("Deny")).toHaveAttribute("aria-disabled", "true");
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "true");
    expect(button("Allow Once")).toHaveAccessibleDescription(
      "Held Until The Server Says What Arrived",
    );
    press("Deny");
    press("Allow Once");
    expect(answers()).toEqual(["deny"]);
  });

  it("sends what was written with the denial, and Allow never does", async () => {
    installIntersectionObserver({ intersecting: true });
    show();
    fireEvent.click(button("Say Why"));
    const box = screen.getByRole("textbox", { name: "Why Not" });
    expect(box).toHaveFocus();
    fireEvent.change(box, { target: { value: "Use The Staging Table" } });
    await wait(ARMED + 500);
    // Nobody would read the words that come with it, so it waits until they are gone.
    const allow = button("Allow Once");
    expect(allow).toHaveAttribute("aria-disabled", "true");
    expect(allow).toHaveAccessibleDescription("Empty The Box To Allow");
    expect(button("Deny")).toHaveClass("main");
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();
    press("Deny");
    expect(respond).toHaveBeenLastCalledWith(
      THREADS.backfill.id,
      REQUEST_ID,
      "deny",
      "Use The Staging Table",
    );
  });

  it.each([
    ["is emptied", (box: HTMLElement) => fireEvent.change(box, { target: { value: " \n" } })],
    ["is closed", () => press("Say Why")],
  ])("can allow again once the box %s", async (_, empty) => {
    installIntersectionObserver({ intersecting: true });
    show();
    press("Say Why");
    const box = screen.getByRole("textbox", { name: "Why Not" });
    fireEvent.change(box, { target: { value: "Later" } });
    await wait(ARMED + 500);
    empty(box);
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "false");
    expect(button("Allow Once")).toHaveClass("main");
    press("Allow Once");
    expect(respond.mock.lastCall).toEqual([THREADS.backfill.id, REQUEST_ID, "allow"]);
  });

  it("takes 1,024 letters of a reason, and says so where it is cut", () => {
    show();
    press("Say Why");
    const box = screen.getByRole("textbox", { name: "Why Not" });
    expect(box).toHaveAttribute("maxlength", "1024");
    const cut = () => screen.queryByText("1,024 Letters At Most", { selector: ".ask-hold" });
    fireEvent.change(box, { target: { value: "a".repeat(1023) } });
    expect(cut()).toBeNull();
    fireEvent.change(box, { target: { value: "a".repeat(1024) } });
    expect(cut()).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("1,024 Letters At Most");
  });

  it("keeps the Escape that closes the box to itself, and leaves an input method's to that", () => {
    const heard = vi.fn();
    document.addEventListener("keydown", heard);
    show();
    press("Say Why");
    const box = () => screen.getByRole("textbox", { name: "Why Not" });
    fireEvent.change(box(), { target: { value: "\u65E5\u672C" } });
    for (const init of [{ keyCode: 229 }, { isComposing: true }]) {
      fireEvent.keyDown(box(), { key: "Escape", ...init });
      expect(box()).toHaveValue("\u65E5\u672C");
    }
    heard.mockClear();
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(heard).not.toHaveBeenCalled();
    document.removeEventListener("keydown", heard);
  });

  it("answers nothing from the text box", async () => {
    installIntersectionObserver({ intersecting: true });
    show();
    fireEvent.click(button("Say Why"));
    await wait(ARMED + 500);
    // Both buttons would answer now.
    expect(button("Allow Once")).toHaveAttribute("aria-disabled", "false");
    const box = screen.getByRole("textbox", { name: "Why Not" });
    for (const init of [{ key: "Enter" }, { key: "Enter", ctrlKey: true }, { key: " " }]) {
      fireEvent.keyDown(box, init);
    }
    expect(respond).not.toHaveBeenCalled();
  });

  it("closes the reason by the same button or by Escape, empty, with the focus on the button", async () => {
    installIntersectionObserver({ intersecting: true });
    show();
    const why = button("Say Why");
    const box = () => screen.getByRole("textbox", { name: "Why Not" });
    for (const close of [
      () => fireEvent.click(why),
      () => fireEvent.keyDown(box(), { key: "Escape" }),
    ]) {
      fireEvent.click(why);
      expect(why).toHaveAttribute("aria-expanded", "true");
      expect(box()).toHaveValue("");
      fireEvent.change(box(), { target: { value: "Later" } });
      close();
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(why).toHaveAttribute("aria-expanded", "false");
      expect(why).toHaveFocus();
    }
    await wait(ARMED + 500);
    press("Deny");
    expect(respond.mock.lastCall).toEqual([THREADS.backfill.id, REQUEST_ID, "deny"]);
  });

  it("offers no reason where the provider takes none", () => {
    show(requestAt(492_542)); // Codex
    expect(screen.queryByRole("button", { name: "Say Why" })).toBeNull();
  });

  it("takes a key that is held down in the text box for letters", () => {
    show();
    fireEvent.click(button("Say Why"));
    const box = screen.getByRole("textbox", { name: "Why Not" });
    for (const key of ["Enter", " "]) {
      expect(fireEvent.keyDown(box, { key, repeat: true })).toBe(true);
    }
  });

  it("has what was written again when the denial did not go out", () => {
    useAnswers.setState({ answers: new Map([[long.seq, { state: "failed", message: "Gone" }]]) });
    useAnswers.getState().write(long, "Not Today");
    show();
    const box = screen.getByRole("textbox", { name: "Why Not" });
    expect(box).toHaveValue("Not Today");
    // Whoever types a message meanwhile goes on typing it.
    expect(box).not.toHaveFocus();
    expect(button("Say Why")).toHaveAttribute("aria-expanded", "true");
  });
});
