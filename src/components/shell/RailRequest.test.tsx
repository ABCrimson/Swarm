import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RailRequest } from "#components/shell/RailRequest";
import { appLog } from "#lib/recorder/feed";
import type { PermissionRequest, Recording } from "#lib/recorder/recording";
import { agentPermissionRespond } from "#lib/tauri";
import { NO_FACTS, type ThreadRow } from "#lib/thread/threads";
import { RpcConnectionLostError } from "#lib/transport";
import { useAnswers } from "#store/answers";
import { installIntersectionObserver, setIntersecting } from "#test/intersection-observer";
import { loseServer } from "#test/server-link";
import { NOW, threadRecording } from "#test/threads-fixture";

const feed = vi.hoisted(() => ({ recording: null as Recording | null }));
vi.mock("#hooks/useRecorderFeed", () => ({ useRecorderFeed: () => ({ state: feed }) }));
vi.mock("#lib/tauri", async (original) => ({
  ...(await original<typeof import("#lib/tauri")>()),
  agentPermissionRespond: vi.fn(),
}));

const respond = vi.mocked(agentPermissionRespond);
const recording = threadRecording();
const PLACE = "/home/dev/.swarm/worktrees/tern/w-1";

function requestWith(input: unknown, more: Partial<PermissionRequest> = {}): PermissionRequest {
  const known = recording.requests.get(494_568);
  if (known === undefined) throw new Error("The fixture has no such request");
  const request = { ...known, seq: 1, input, reason: null, ...more };
  feed.recording = { ...recording, requests: new Map([[1, request]]) };
  return request;
}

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
    worktreePath: PLACE,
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

function show(input: unknown, over = false, more: Partial<PermissionRequest> = {}) {
  return draw(requestWith(input, more), over);
}
function draw(request: PermissionRequest, over = false) {
  return render(
    <ul>
      <li>
        <button type="button" data-thread={request.worker}>
          Backfill
        </button>
        <RailRequest thread={rowFor(request)} request={request} over={over} />
      </li>
    </ul>,
  );
}
const button = (name: string) => screen.getByRole("button", { name });
const press = (name: string, detail = 0) => fireEvent.click(button(name), { detail });
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const answers = () => respond.mock.calls.map(([, , decision]) => decision);
/** Two frames, then half a second. */
const ARMED = 16 * 2 + 500;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  installIntersectionObserver({ intersecting: false });
  Element.prototype.scrollIntoView = vi.fn();
  useAnswers.setState({ answers: new Map(), reasons: new Map() });
  respond.mockReset().mockResolvedValue({ applied: true });
});

describe("RailRequest", () => {
  it("allows a command that stands there whole, once it has stood for half a second", async () => {
    installIntersectionObserver({ intersecting: true });
    show({ command: "pnpm test", cwd: PLACE, description: "Runs the tests" });
    expect(screen.getByRole("region", { name: "The Exact Command, 1 Line" })).toHaveTextContent(
      /^pnpm test$/,
    );
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();
    await wait(ARMED + 500);
    press("Allow Once");
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
    expect(button("Backfill")).toHaveFocus();
  });

  it.each([
    ["another folder", { command: "ls", cwd: "/etc" }, "cwd: /etc"],
    ["a limit", { command: "ls", timeout: 9 }, "timeout: 9"],
    ["a description that is no text", { command: "ls", description: { a: 1 } }, "description:"],
    ["a second line", { command: "ls\nrm -rf /" }, "rm -rf /"],
  ])("says %s in the lines, so that one line does not pass for all", (_, input, line) => {
    show(input);
    expect(
      screen.getByRole("region", { name: /^The Exact Command, [2-9] Lines$/ }),
    ).toHaveTextContent(line);
  });

  it("opens the whole text at the first press on a held Allow, and allows it once it was read", async () => {
    show({ command: "one\ntwo\nthree" });
    await wait(ARMED);
    expect(button("Allow Once")).toHaveAccessibleDescription(
      "Folder Not Stated Read 3 Lines To Allow",
    );
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();
    expect(button("Close")).toHaveAttribute("aria-expanded", "true");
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

  it("says beside the buttons that Claude Code's shell states no folder, and holds nothing for it", async () => {
    installIntersectionObserver({ intersecting: true });
    show({ command: "ls" });
    await wait(ARMED + 500);
    expect(screen.getByText("Folder Not Stated")).not.toHaveClass("sr-only");
    expect(button("Allow Once")).toHaveAccessibleDescription(/^Folder Not Stated/);
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  it("says in a line why Claude Code asks, so that the text has to be opened", async () => {
    const reason = "/srv Is Outside The Allowed Folders";
    show({ command: "ls /srv", cwd: PLACE }, false, { reason });
    await wait(ARMED);
    expect(screen.getByRole("region", { name: "The Exact Command, 2 Lines" })).toHaveTextContent(
      `Why It Asks: ${reason}`,
    );
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();
    expect(button("Close")).toBeVisible();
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
    const labels = (input: object, reason: string | null) => {
      const { unmount } = show(input, false, { reason });
      const all = screen.getAllByRole("term").map(({ textContent }) => textContent);
      unmount();
      return all;
    };
    expect(labels({ command: sly }, "Outside")).toEqual(["Why It Asks: "]);
    expect(labels({ command: sly, ...named }, `${sly}.`)).toEqual([...own, "Why It Asks: "]);
  });

  it("says all of why it is asked, of which the server's list holds the start alone", async () => {
    installIntersectionObserver({ intersecting: true });
    const input = { command: "ls /srv", cwd: PLACE };
    const reason = "/srv Is Outside The Allowed Folders";
    const request = requestWith(input, { reason: reason.slice(0, 15) });
    feed.recording = null;
    const payload = {
      workerId: request.worker,
      requestId: request.requestId,
      tool: "Bash",
      input,
      message: reason,
    };
    const event = { seq: 1, ts: NOW, type: "agent_permission_request", payload };
    vi.spyOn(appLog, "read").mockResolvedValue({ events: [event], through: null });
    draw(request);
    await wait(0);
    expect(screen.getByRole("region", { name: "The Exact Command, 2 Lines" })).toHaveTextContent(
      `Why It Asks: ${reason}`,
    );
  });

  it("sends the reason with Deny that was written in the thread, and holds Allow while it stands", async () => {
    installIntersectionObserver({ intersecting: true });
    show({ command: "ls" });
    const request = feed.recording?.requests.get(1);
    if (request === undefined) throw new Error("No request");
    act(() => useAnswers.getState().write(request, "Not on this machine"));
    await wait(ARMED + 500);
    press("Allow Once");
    expect(respond).not.toHaveBeenCalled();
    expect(
      screen.getByText("Deny Sends The Reason You Wrote. Empty It In The Thread To Allow"),
    ).toBeVisible();
    await wait(500);
    press("Deny");
    expect(respond.mock.calls[0]?.slice(2)).toEqual(["deny", "Not on this machine"]);
  });

  it("answers nothing for the click of a pointer that it never saw go down", async () => {
    installIntersectionObserver({ intersecting: true });
    show({ command: "ls", cwd: PLACE });
    await wait(ARMED + 500);
    for (const name of ["Deny", "Allow Once"]) press(name, 1);
    expect(respond).not.toHaveBeenCalled();
    // A click that no pointer made begins and ends at once: a script's, or assistive technology's.
    await wait(500);
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  it("says that a question is over whose answer came too late", async () => {
    installIntersectionObserver({ intersecting: true });
    respond.mockResolvedValueOnce({ applied: false });
    show({ command: "ls" });
    await wait(ARMED + 500);
    press("Allow Once");
    await wait(0);
    expect(screen.getByText("This Request Is Over")).toBeVisible();
    press("Deny");
    expect(answers()).toEqual(["allow"]);
  });

  it("gives the focus to the text when a button that reads the log again goes", async () => {
    const request = requestWith({ command: "ls" });
    feed.recording = null;
    const read = vi
      .spyOn(appLog, "read")
      .mockRejectedValueOnce(new Error("Socket Closed"))
      .mockResolvedValue({ events: [], through: null });
    draw(request);
    await wait(0);
    expect(screen.getByText("Socket Closed")).toBeVisible();
    button("Read It Again").focus();
    press("Read It Again");
    expect(screen.queryByRole("button", { name: "Read It Again" })).toBeNull();
    expect(screen.getByRole("region", { name: /^The Exact/ })).toHaveFocus();
    await wait(0);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("can deny what nobody has read", async () => {
    show({ command: "one\ntwo" });
    await wait(ARMED);
    press("Deny");
    expect(answers()).toEqual(["deny"]);
  });

  it("answers nothing for a thread that asks it no more, and says so", async () => {
    installIntersectionObserver({ intersecting: true });
    show({ command: "ls" }, true);
    await wait(ARMED + 500);
    for (const name of ["Deny", "Allow Once"]) {
      expect(button(name)).toHaveAttribute("aria-disabled", "true");
      press(name);
    }
    expect(respond).not.toHaveBeenCalled();
    expect(screen.getByText("This Request Is Over")).toBeVisible();
  });

  it("says that an answer was not sent, and offers both again", async () => {
    installIntersectionObserver({ intersecting: true });
    respond.mockRejectedValueOnce(new Error("No Connection"));
    show({ command: "ls" });
    await wait(ARMED + 500);
    press("Allow Once");
    await wait(0);
    expect(screen.getByRole("alert")).toHaveTextContent("Your Answer Was Not Sent. No Connection");
    await wait(500);
    press("Deny");
    expect(answers()).toEqual(["allow", "deny"]);
  });

  it("says that nobody knows of an answer whose reply was lost, and offers neither", async () => {
    installIntersectionObserver({ intersecting: true });
    respond.mockRejectedValueOnce(new RpcConnectionLostError("agent_permission_respond"));
    show({ command: "ls" });
    await wait(ARMED + 500);
    press("Allow Once");
    await wait(ARMED + 500);
    expect(screen.getByRole("alert")).toHaveTextContent(
      /^You Pressed Allow Once. No Answer Came. It May Have Gone Out Already$/,
    );
    expect(screen.getByText("Held Until The Server Says What Arrived")).toBeVisible();
    press("Deny");
    press("Allow Once");
    expect(answers()).toEqual(["allow"]);
  });

  it("names the tool of a request that is no command, and says when it is denied by itself", async () => {
    show({ url: "https://example.org" });
    await wait(0);
    expect(screen.getByRole("region", { name: "The Exact Request, 2 Lines" })).toHaveTextContent(
      "Bash",
    );
    expect(screen.getByText("Auto-Denies In 4 min 09 s")).toBeInTheDocument();
    expect(screen.getByText("4:09")).toHaveAttribute("title", "Auto-Denies In 4 min 09 s");
    loseServer(NOW - 60_000);
    const at = screen.getByText(/^Set To Auto-Deny At \d\d:\d\d$/).textContent.slice(-5);
    expect(screen.queryByText(/^Auto-Denies/)).toBeNull();
    expect(screen.getByText(`At ${at}`)).toBeVisible();
  });
});
