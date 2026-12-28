// ResizeObserver (Git Output's tab stop) and the popover of the menu.
import "#test/top-layer-shim";
import { openUrl } from "@tauri-apps/plugin-opener";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShipFoot } from "#components/panel/ShipFoot";
import { keepInTab } from "#hooks/keepInTab";
import { ARMING_DELAY_MS } from "#hooks/useArmed";
import type { Changes as ThreadChanges } from "#hooks/useChanges";
import type { DomainEvent } from "#lib/event-bus";
import {
  agentSendTurn,
  gitPush,
  gitStageCommit,
  hasCapability,
  ShipCommandError,
  shipCompareUrl,
  shipContext,
} from "#lib/tauri";
import { RpcConnectionLostError } from "#lib/transport";
import { useCompose } from "#store/compose";
import { useLink } from "#store/link";
import { useOwnShips } from "#store/own-ships";
import type { ShipError } from "#store/types";
import {
  at,
  awaiting,
  CLEAN,
  COMPARE_URL,
  failedWith,
  file,
  ID,
  listOf,
  makeContext,
  PUSH_REJECTED,
  rejected,
  shippedAs,
  stopped,
  TIDES,
  unknown,
} from "#test/ship-fixture";

const handlers = vi.hoisted(() => new Map<string, Set<(e: DomainEvent) => void>>());
vi.mock(import("#lib/event-bus"), () => ({
  onEvent: (type: string, handler: (e: DomainEvent) => void) => {
    const set = handlers.get(type) ?? new Set();
    handlers.set(type, set.add(handler));
    return () => {
      set.delete(handler);
    };
  },
}));
const emit = (type: string, payload: unknown): void => {
  for (const handler of handlers.get(type) ?? []) handler({ seq: 1, ts: 0, type, payload });
};

vi.mock(import("#lib/tauri"), async (original) => ({
  ...(await original()),
  agentSendTurn: vi.fn<typeof agentSendTurn>(),
  gitStageCommit: vi.fn<typeof gitStageCommit>(),
  gitPush: vi.fn<typeof gitPush>(),
  shipCompareUrl: vi.fn<typeof shipCompareUrl>(),
  shipContext: vi.fn<typeof shipContext>(),
  hasCapability: vi.fn(() => true),
}));
const generate = vi.hoisted(() => vi.fn<() => Promise<string>>());
vi.mock(import("#lib/ship-causal"), async (original) => ({
  ...(await original()),
  generateCausalProse: generate,
}));

const SHA = "c0ffee1234567890";
const COMMITTED = {
  sha: SHA,
  filesChanged: 1,
  insertions: 15,
  deletions: 6,
  seqFrom: 0,
  seqTo: 1,
  skipped: [],
  asShown: true,
};
const LEFT = { ahead: 1, unpushed: [{ ...CLEAN, sha: "c0ffee" }] };
const WIP = {
  ...CLEAN,
  withheld: [{ path: ".env", reason: "Skipped \u2014 Looks Like A Credential" }],
};

type Props = React.ComponentProps<typeof ShipFoot> & { readonly key?: string };
const onDraft = vi.fn();
/** Of its own in every case: a ship that a case leaves open bars the next one of its thread. */
let id = "";
let cases = 0;
const tides = () => ({ ...TIDES, id });
const props = (over: Partial<Props> = {}): React.ReactElement => (
  <div ref={keepInTab}>
    <ShipFoot
      thread={tides()}
      changes={at("s1")}
      stand={{ kind: "none" }}
      busy={null}
      onDraft={onDraft}
      toShip={false}
      onShip={() => {}}
      lack={null}
      onReadLog={() => {}}
      {...over}
    />
  </div>
);
const foot = (over: Partial<Props> = {}) => render(props(over));
/** A foot of which `after` is what is read once its ship has ended. */
function footThen(after: ThreadChanges, over: Partial<Props> = {}): ReturnType<typeof foot> {
  const read = async (): Promise<void> => shown.rerender(props({ ...over, changes: after }));
  const shown = foot({ ...over, changes: { ...(over.changes ?? at("s1")), read } });
  return shown;
}
/** What is there once all of it went out. */
const SHIPPED = at("s2", { unstaged: [], headSha: SHA });

const ship = () => screen.getByRole("button", { name: /^(?:Commit|Push) / });
const noShip = () => expect(screen.queryByRole("button", { name: /Push|Commit/ })).toBeNull();
const more = () => screen.getByRole("button", { name: "More Ways To Ship" });
const entry = (name: string) => screen.getByRole("menuitem", { name });
const heading = () => screen.getByRole("heading", { level: 3 });
const part = (name: string): HTMLElement => {
  const text = screen.getByText(name, { selector: "dt" }).nextElementSibling;
  if (!(text instanceof HTMLElement)) throw new Error(`Nothing stands beside ${name}`);
  return text;
};
const holds = () => part("Holds");
const notice = (name: string) => screen.getByRole("group", { name });
const messageField = () => screen.getByLabelText<HTMLTextAreaElement>("Commit Message");
const armed = () =>
  waitFor(() => expect(ship()).toHaveAttribute("aria-disabled", "false"), { timeout: 3000 });
/** Everything that a press set going has ended. */
const settled = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
const press = async (): Promise<void> => {
  await armed();
  fireEvent.click(ship());
  await settled();
};
const arm = () => act(() => vi.advanceTimersByTime(ARMING_DELAY_MS + 100));
const fakeClock = () =>
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "performance",
    ],
  });
const chooses = async (name: string): Promise<void> => {
  fireEvent.click(more());
  await act(async () => void (await new Promise((done) => setTimeout(done, ARMING_DELAY_MS + 20))));
  fireEvent.click(entry(name));
  await settled();
};
/** A commit that nobody has answered yet. */
const heldCommit = () => {
  const { promise, reject, resolve } = Promise.withResolvers<typeof COMMITTED>();
  vi.mocked(gitStageCommit).mockReturnValue(promise);
  return { reject, resolve };
};

beforeEach(() => {
  vi.stubGlobal("isTauri", true);
  handlers.clear();
  cases += 1;
  id = `${ID}-${cases}`;
  useCompose.setState({ drafts: new Map() });
  useLink.setState({ up: true });
  generate.mockReset();
  vi.mocked(hasCapability).mockReturnValue(true);
  vi.mocked(shipContext).mockImplementation(async (worker) => makeContext(worker));
  vi.mocked(gitStageCommit).mockImplementation(async (workerId, shipId, _m, _mode, final) => {
    if (final) emit("ship_settled", { shipId, workerId, status: "ok" });
    return COMMITTED;
  });
  vi.mocked(gitPush).mockImplementation(async (workerId, shipId, final) => {
    if (final) emit("ship_settled", { shipId, workerId, status: "ok" });
    return { pushedRef: "origin/swarm/tides", sha: SHA };
  });
  vi.mocked(shipCompareUrl).mockImplementation(async (workerId, shipId) => {
    emit("ship_settled", { shipId, workerId, status: "ok" });
    return COMPARE_URL;
  });
});
afterEach(() => {
  cleanup();
  // jsdom waits for the frame it asked the clock of the test for, and asks the real one for none.
  if (vi.isFakeTimers()) vi.advanceTimersByTime(100);
  vi.useRealTimers();
});

describe("what may be sent", () => {
  it.each([
    ["a push on its way elsewhere", awaiting("push"), "Awaiting Confirmation"],
    ["a commit without a push", stopped, "Committed, Not Pushed"],
    [
      "a push that nobody ended",
      unknown,
      "Nobody Recorded How The Last Push Ended. What Stands Below Was Read Just Now.",
    ],
  ])("%s is not a failure", (_, stand, words) => {
    foot({ stand, changes: at("s1", LEFT) });
    expect(screen.getByText(words)).toBeInTheDocument();
    expect(screen.queryByText(/Failed|Rejected/)).toBeNull();
  });

  it("offers no button while a push may still run", () => {
    foot({ stand: awaiting("push") });
    noShip();
    expect(screen.getByText("The Push Began At 07:41.")).toBeInTheDocument();
    expect(
      screen.getByText("The Push Was Sent And Nobody Has Said How It Ended. It May Have Arrived."),
    ).toBeInTheDocument();
    // As long as this page waits for an answer to a push.
    expect(
      screen.getByText("If Nobody Says It Until 07:53, What Stands Here Can Be Shipped."),
    ).toBeInTheDocument();
  });

  it("says of a commit elsewhere no more than is known", () => {
    const { rerender } = foot({ stand: awaiting("commit") });
    expect(screen.getByText(/^The Commit Was Asked For/)).toBeInTheDocument();
    rerender(props({ stand: awaiting("commit", "ok") }));
    expect(screen.getByText("The Commit Was Made At 07:41.")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("It May Have Been Made");
    noShip();
  });

  it("holds the button for a moment whenever what it would send has changed", () => {
    fakeClock();
    const { rerender } = foot({ changes: at("s1") });
    arm();
    expect(ship()).toBeEnabled();

    rerender(props({ changes: at("s2") }));
    fireEvent.click(ship());
    expect(gitStageCommit).not.toHaveBeenCalled();
    arm();
    fireEvent.click(ship());
    expect(gitStageCommit).toHaveBeenCalledTimes(1);
  });

  it("closes the menu when the files change, and an entry pressed at once sends nothing", () => {
    fakeClock();
    const { rerender } = foot({ changes: at("s1") });
    arm();
    fireEvent.click(more());
    fireEvent.click(screen.getByRole("menuitem", { name: "Commit 1 File" }));
    expect(gitStageCommit).not.toHaveBeenCalled();

    fireEvent.click(more());
    arm();
    rerender(props({ changes: at("s2") }));
    expect(screen.queryByRole("menu")).toBeNull();
    arm();
    fireEvent.click(more());
    arm();
    fireEvent.click(screen.getByRole("menuitem", { name: "Commit 1 File" }));
    expect(gitStageCommit).toHaveBeenCalledTimes(1);
    expect(gitPush).not.toHaveBeenCalled();
  });

  it("says what it would do by what is there, not by what the last ship left", () => {
    const { rerender } = foot({
      stand: stopped,
      changes: at("s1", { ...LEFT, unstaged: ["fit.py"] }),
    });
    expect(screen.getByRole("button", { name: "Commit 1 File And Push" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Push/ })).toBeNull();

    // Two of them are ahead of the upstream, three are not at `origin`.
    const three = [CLEAN, { ...CLEAN, sha: "c1" }, { ...CLEAN, sha: "c2" }];
    rerender(props({ changes: at("s1", { unstaged: [], ahead: 2, unpushed: three }) }));
    expect(screen.getByRole("button", { name: "Push 3 Commits" })).toBeInTheDocument();
    expect(heading()).toHaveTextContent("3 Commits Wait");
    expect(screen.queryByLabelText("Commit Message")).toBeNull();
  });

  it("does not call a commit unpushed that somebody pushed by hand", () => {
    foot({ stand: stopped, changes: at("s1", { unpushed: [] }) });
    expect(screen.queryByText("Committed, Not Pushed")).toBeNull();
  });

  it("tells an error that reached no log, and keeps the button", async () => {
    vi.mocked(gitStageCommit).mockRejectedValue(new Error("The task panicked"));
    foot({ changes: at("s1") });
    await press();
    expect(screen.getByText("Ship Failed")).toBeInTheDocument();
    expect(ship()).toBeInTheDocument();
  });

  it("does not say that it reads what could not be read", () => {
    const read = vi.fn<() => Promise<void>>();
    foot({ changes: { ...at("s1"), error: "Git Timed Out", read } });
    expect(ship()).toHaveAccessibleDescription(
      "What Would Be Sent Could Not Be Read. Read It Again.",
    );
    expect(screen.getByText("Git Timed Out")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Read Again" }));
    expect(read).toHaveBeenCalledOnce();
  });

  it("says that it reads the changes again only while something does", () => {
    const read = vi.fn<() => Promise<void>>();
    const old = { ...at("s2"), seal: "s1", read };
    const { rerender } = foot({ changes: { ...old, reading: true } });
    expect(ship()).toHaveAccessibleDescription("Reading The Changes Again");
    expect(screen.queryByRole("button", { name: "Read Again" })).toBeNull();
    rerender(props({ changes: old }));
    expect(ship()).toHaveAccessibleDescription(
      "The Changes Above Are Not What Would Be Sent Now. Read Them Again.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Read Again" }));
    expect(read).toHaveBeenCalledOnce();
    // The lines of one file are on their way.
    const open = new Map([["fit.py", { patch: null, error: null, seal: "s1" }]]);
    rerender(props({ changes: { ...at("s1"), open } }));
    expect(ship()).toBeEnabled();
    rerender(props({ changes: { ...at("s2"), open } }));
    expect(ship()).toHaveAccessibleDescription("Reading The Changes Again");
  });

  it("offers nothing where nothing was ever read, and says why", () => {
    const preflightError = { ...PUSH_REJECTED, message: "Git Has No `origin`.", output: null };
    const { rerender } = foot({ changes: { ...at("s1"), preflight: null, preflightError } });
    expect(heading()).toHaveTextContent("Not Ready To Ship");
    expect(screen.getByText("origin")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Read Again" })).toBeInTheDocument();
    noShip();
    // The list above says it already, with a button of its own.
    rerender(
      props({ changes: { ...at("s1"), preflight: null, preflightError, error: "Git Timed Out" } }),
    );
    expect(document.body).toHaveTextContent("");
  });

  it("a press that began on what is gone sends nothing where it ends", () => {
    fakeClock();
    foot({ changes: at("s1") });
    arm();
    // The window comes back under it: what stands there is armed anew before the finger lifts.
    fireEvent.pointerDown(ship());
    act(() => void window.dispatchEvent(new Event("focus")));
    arm();
    fireEvent.click(ship(), { detail: 1 });
    expect(gitStageCommit).not.toHaveBeenCalled();
    fireEvent.pointerDown(ship());
    fireEvent.click(ship(), { detail: 1 });
    expect(gitStageCommit).toHaveBeenCalledOnce();
  });

  it("one press sends once, however often it is pressed", async () => {
    foot({ changes: at("s1") });
    await armed();
    const button = ship();
    for (let i = 0; i < 5; i += 1) fireEvent.click(button);
    await settled();
    expect(gitStageCommit).toHaveBeenCalledTimes(1);
    expect(gitPush).toHaveBeenCalledTimes(1);
  });

  it("hands back the seal that is on the screen", async () => {
    foot();
    await press();
    expect(vi.mocked(gitStageCommit).mock.lastCall?.slice(2)).toEqual([
      expect.stringMatching(/fit\.py/),
      "all",
      false,
      "s1",
    ]);
  });

  it("sends nothing while a turn runs or a question is open, and says when it can", () => {
    const { rerender } = foot({ busy: "turn" });
    expect(screen.getByText("It Can Be Shipped Once This Turn Has Ended")).toBeInTheDocument();
    noShip();
    expect(screen.queryByRole("textbox")).toBeNull();
    rerender(props({ busy: "question" }));
    expect(screen.getByText("It Can Be Shipped Once You Have Answered")).toBeInTheDocument();
    noShip();
    // Nothing has changed yet, so there is no "it".
    rerender(props({ busy: "turn", changes: at("s1", { unstaged: [] }) }));
    expect(document.body).toHaveTextContent("");
  });

  it("holds until all that the last ship left was read again", async () => {
    vi.mocked(gitStageCommit).mockRejectedValue(new ShipCommandError(HOOK_FAILED));
    const { promise, resolve } = Promise.withResolvers<void>();
    foot({ changes: { ...at("s1"), read: () => promise } });
    await press();
    expect(ship()).toBeDisabled();
    expect(ship()).toHaveAccessibleDescription("Reading The Changes Again");
    await act(async () => resolve());
    expect(ship()).toBeEnabled();
  });

  it("neither commits nor pushes again by itself", async () => {
    vi.mocked(gitPush).mockRejectedValue(new ShipCommandError(PUSH_REJECTED));
    const { rerender } = foot();
    await press();
    expect(notice("Push Rejected")).toBeInTheDocument();
    rerender(props({ changes: at("s2", LEFT) }));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("online"));
    await armed();
    await settled();
    expect(gitStageCommit).toHaveBeenCalledTimes(1);
    expect(gitPush).toHaveBeenCalledTimes(1);
  });

  it("offers no second push when the answer to the first was lost", async () => {
    vi.mocked(gitPush).mockRejectedValue(new RpcConnectionLostError("git_push"));
    footThen(SHIPPED);
    await press();
    expect(heading()).toHaveTextContent("Awaiting Confirmation");
    expect(
      screen.getByText("The Push Was Sent And Nobody Has Said How It Ended. It May Have Arrived."),
    ).toBeInTheDocument();
    noShip();
    await act(async () => {
      const [, shipId] = vi.mocked(gitPush).mock.lastCall ?? [];
      emit("ship_settled", { shipId, workerId: id, status: "ok", pushedRef: "origin/swarm/tides" });
    });
    expect(heading()).toHaveTextContent("Shipped");
  });
});

describe("an answer that was lost", () => {
  const row = async (step: string, status: string, detail: string | null = null) => {
    const [, shipId] = vi.mocked(gitStageCommit).mock.lastCall ?? [];
    await act(async () => emit("ship_progress", { shipId, workerId: id, step, status, detail }));
  };
  const loseCommit = async (over: Partial<Props> = {}) => {
    vi.mocked(gitStageCommit).mockRejectedValue(new RpcConnectionLostError("git_stage_commit"));
    const shown = foot(over);
    await press();
    return shown;
  };

  it("to the commit is told by what the log brings after it, and no push is claimed", async () => {
    await loseCommit();
    expect(heading()).toHaveTextContent("Awaiting Confirmation");
    expect(
      screen.getByText(
        "The Commit Was Asked For And Nobody Has Said How It Ended. It May Have Been Made. No Push Was Sent.",
      ),
    ).toBeInTheDocument();
    await row("staging", "ok");
    await row("commit", "ok", SHA);
    expect(heading()).toHaveTextContent("Awaiting Confirmation");
    expect(screen.getByText("The Commit Was Made. No Push Was Sent.")).toBeInTheDocument();
    expect(screen.queryByText(/Pushing/)).toBeNull();
    noShip();
  });

  it("to a push that runs is waited for until a time, after which it can be shipped again", async () => {
    const pressed = new Date(2026, 11, 28, 11, 22).getTime();
    vi.useFakeTimers({ toFake: ["Date"], now: pressed });
    vi.mocked(gitPush).mockImplementation(async (workerId, shipId) => {
      emit("ship_progress", { shipId, workerId, step: "push", status: "running", detail: null });
      throw new RpcConnectionLostError("git_push");
    });
    foot();
    await press();
    expect(heading()).toHaveTextContent("Awaiting Confirmation");
    expect(screen.getByText(/^The Push Was Sent And Nobody Has Said/)).toBeInTheDocument();
    // As long as the push may take, and what a receipt has after it.
    expect(
      screen.getByText("If Nobody Says It Until 11:34, What Stands Here Can Be Shipped."),
    ).toBeInTheDocument();
    noShip();
  });

  it("leaves a way out where nobody heard of the ship", async () => {
    const read = vi.fn(async () => {});
    await loseCommit({ changes: { ...at("s1"), read } });
    expect(screen.getByText(/^Nothing Was Heard Of It/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Read Again" }));
    await settled();
    expect(read).toHaveBeenCalledOnce();
    expect(heading()).toHaveTextContent("Ready To Ship");
    expect(gitPush).not.toHaveBeenCalled();
  });

  it("offers no way out while the server is away, or once a row of it came", async () => {
    useLink.setState({ up: false });
    const { rerender } = await loseCommit();
    const readAgain = () => screen.queryByRole("button", { name: "Read Again" });
    expect(readAgain()).toBeNull();
    act(() => useLink.setState({ up: true }));
    expect(readAgain()).not.toBeNull();
    // Whoever comes back to the thread has the log alone.
    rerender(props({ key: "back", stand: awaiting("commit") }));
    expect(readAgain()).toBeNull();
    rerender(props({ key: "back" }));
    await row("staging", "running");
    expect(readAgain()).toBeNull();
  });

  it("says of its own ship that it runs also to who comes back to the thread", async () => {
    heldCommit();
    const { rerender } = foot();
    await press();
    const ship = useOwnShips.getState().ships.get(id);
    if (ship === undefined) throw new Error("Nobody knows of it");
    const stand = awaiting("commit", "error");
    if (!("ship" in stand)) throw new Error("No ship");
    const mine = { ...stand, ship: { ...stand.ship, id: ship.id } };
    rerender(props({ key: "back", stand: mine }));
    expect(heading()).toHaveTextContent("Shipping");
    expect(screen.getByText("The Commit Was Refused At 07:41.")).toBeInTheDocument();
    noShip();
  });
});

describe("a log that does not say whether a ship runs", () => {
  it("holds the button while it is read, and leads to it when that failed", () => {
    const onReadLog = vi.fn();
    const { rerender } = foot({ lack: "reading", onReadLog });
    expect(heading()).toHaveTextContent("Ready To Ship");
    expect(ship()).toBeDisabled();
    expect(ship()).toHaveAccessibleDescription("Reading Whether A Ship Still Runs");
    expect(screen.queryByRole("button", { name: "Read The Log Again" })).toBeNull();
    fireEvent.click(more());
    for (const one of screen.getAllByRole("menuitem"))
      expect(one).toHaveAttribute("aria-disabled", "true");

    rerender(props({ lack: "failed", onReadLog }));
    expect(heading()).toHaveTextContent("Not Ready To Ship");
    expect(ship()).toHaveAccessibleDescription(
      "The Log Could Not Be Read, So Nobody Knows Whether A Ship Still Runs.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Read The Log Again" }));
    expect(onReadLog).toHaveBeenCalledOnce();
    rerender(props());
    expect(ship()).toBeEnabled();
  });

  it("does not say that it reads what nobody loads, and has the way to it", () => {
    const onReadLog = vi.fn();
    foot({ lack: "short", onReadLog });
    expect(heading()).toHaveTextContent("Not Ready To Ship");
    expect(ship()).toHaveAccessibleDescription(
      "The Log Is Not Loaded Far Enough Back To Tell Whether A Ship Still Runs.",
    );
    expect(document.body).not.toHaveTextContent(/Reading/);
    fireEvent.click(screen.getByRole("button", { name: "Load Earlier Turns" }));
    expect(onReadLog).toHaveBeenCalledOnce();
  });
});

describe("what goes is named", () => {
  it("shows another place on the same host as another place", () => {
    const { rerender } = foot();
    const before = part("To").textContent;
    expect(before).toContain("https://github.com/example/repo.git");
    rerender(props({ changes: at("s2", { remote: "https://github.com/other/repo.git" }) }));
    expect(part("To").textContent).not.toBe(before);
    expect(part("To")).toHaveTextContent("https://github.com/other/repo.git");
  });

  it("names the new place when origin leads elsewhere than what was pressed", async () => {
    const message =
      "The `origin` Push URL Changed After The Preview, So Nothing Was Pushed \u2014 Refresh Preflight To Review The New Destination.";
    vi.mocked(gitPush).mockRejectedValue(
      new ShipCommandError({ kind: "unknown", message, remedy: null, output: null }),
    );
    const { rerender } = foot();
    await press();
    rerender(
      props({ changes: at("s2", { ...LEFT, remote: "https://github.com/other/repo.git" }) }),
    );
    expect(notice("Ship Failed")).toHaveTextContent(
      "So Nothing Was Pushed \u2014 Read Again To Review The New Destination.",
    );
    expect(notice("Ship Failed")).toHaveTextContent(
      "origin Leads To https://github.com/other/repo.git Now.",
    );
    expect(document.body).not.toHaveTextContent("Refresh Preflight");
  });

  it("counts the files of each commit that goes along", () => {
    foot({ changes: at("s1", { unpushed: [CLEAN, { ...CLEAN, sha: "f00d", files: 12 }] }) });
    const rows = within(holds()).getAllByRole("listitem");
    expect(rows.map(({ textContent }) => textContent)).toEqual([
      expect.stringMatching(/^wipbeef1 File/),
      expect.stringMatching(/^wipf00d12 Files/),
    ]);
  });

  it("does not say of a file behind a link that it is back where it began", () => {
    foot({ changes: at("s1", { unstaged: ["shared/a.py"] }, listOf("shared")) });
    expect(holds()).toHaveTextContent("shared/a.pyNot Shown Above: Behind A Link");
    expect(holds()).not.toHaveTextContent("Back To Where It Began");
  });

  it("is not ready where nothing may leave however long one waits", () => {
    const { rerender } = foot({ changes: at("s1", { unpushed: [WIP] }) });
    expect(heading()).toHaveTextContent("Not Ready To Ship");
    rerender(props({ changes: at("s1", { unstaged: [], ...LEFT, unpushed: [WIP] }) }));
    expect(heading()).toHaveTextContent("Not Ready To Ship");
    // What a moment or a word mends is no lack.
    rerender(props({ changes: { ...at("s1"), seal: null } }));
    expect(heading()).toHaveTextContent(/^Ready To Ship$/);
    fireEvent.change(messageField(), { target: { value: " " } });
    expect(heading()).toHaveTextContent(/^Ready To Ship$/);
  });

  it("offers no push from a branch without a commit", () => {
    foot({ changes: at("s1", { headSha: null }) });
    expect(heading()).toHaveTextContent("Not Ready To Ship");
    expect(ship()).toBeDisabled();
    expect(ship()).toHaveAccessibleDescription("This Branch Has No Commit To Stand On.");
  });

  it("names a file that the commit takes away and leaves on the disk", () => {
    const skipped = [{ path: ".env", reason: "Skipped \u2014 Looks Like A Credential" }];
    foot({ changes: at("s1", { staged: [".env"], unstaged: [], skipped, gone: [".env"] }) });
    expect(holds()).toHaveTextContent(".envDeleted");
    expect(part("Left Out")).toHaveTextContent(".envSkipped \u2014 Looks Like A Credential");
    expect(screen.getByRole("button", { name: "Commit 1 File And Push" })).toBeInTheDocument();
  });

  it("names the commits that would go along, and stops at one that holds a credential", () => {
    foot({ changes: at("s1", { unpushed: [WIP] }) });
    expect(screen.getByText("wip")).toBeInTheDocument();
    expect(screen.getByText(".env")).toBeInTheDocument();
    expect(holds()).toHaveTextContent("And 1 Earlier Commit:");
    expect(ship()).toBeDisabled();
    expect(ship()).toHaveAccessibleDescription(
      "An Earlier Commit Holds A File That Looks Like A Credential. If It May Go Out, Push It By Hand.",
    );
  });

  it("opens the whole message of a commit that goes along", () => {
    foot({ changes: at("s1", { unpushed: [CLEAN, { ...CLEAN, sha: "f00d", files: null }] }) });
    expect(holds()).toHaveTextContent("And 2 Earlier Commits:");
    expect(screen.queryByText(/more of it/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Whole Message Of beef" }));
    expect(screen.getByText(/more of it/)).toBeInTheDocument();
    expect(screen.getByText("Its Files Are Not In This Clone")).toBeInTheDocument();
    expect(ship()).toBeDisabled();
  });

  it("names and counts the commits that another branch of origin has", () => {
    const unpushedElsewhere = {
      branches: [{ branch: "origin/develop", commits: 2 }],
      moreBranches: 0,
      waiting: 2,
      withheld: [
        { sha: "bad0123", subject: "keys", branch: "origin/develop", files: WIP.withheld },
      ],
      allRead: true,
    };
    foot({ changes: at("s1", { unstaged: [], ahead: 3, unpushed: [CLEAN], unpushedElsewhere }) });
    expect(holds()).toHaveTextContent("By What This Clone Says Of origin");
    expect(holds()).toHaveTextContent("2 Commits That origin/develop Has");
    expect(screen.getByText(".env").closest(".ship-bad")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Push 3 Commits" })).toBeInTheDocument();
  });

  it("names a file of the commit that the list above does not have", () => {
    foot({ changes: at("s1", { unstaged: ["fit.py", "undone.py"] }, listOf("fit.py")) });
    expect(screen.getByText("undone.py")).toBeInTheDocument();
    expect(screen.getByText("Back To Where It Began")).toBeInTheDocument();
  });

  it("names what goes and cannot be read on this page, each with why", () => {
    const paths = ["a.png", "big.sql", "lib/sub/x", "old.py", "new.py", "keys.crypt"];
    const list = {
      ...listOf(),
      files: [
        file("a.png", { binary: true }),
        file("big.sql"),
        file("new.py", { previousPath: "old.py", status: "renamed" }),
        file("keys.crypt", { withheld: "Kept By A Git Filter, Which Is Not Run Here" }),
      ],
      notCompared: [{ path: "lib/sub", why: "A Submodule, With A History Of Its Own" }],
    };
    const patch = { text: "", truncated: true };
    foot({
      changes: {
        ...at("s1", { unstaged: paths }, list),
        open: new Map([["big.sql", { patch, error: null, seal: "s1" }]]),
      },
    });
    expect(holds()).toHaveTextContent("4 Of Them Cannot Be Read Here");
    const rows = within(holds()).getAllByRole("listitem");
    expect(rows.map(({ textContent }) => textContent)).toEqual([
      "a.pngNot Shown Above: Binary",
      "big.sqlNot Shown Above: Cut After Its First Lines",
      "lib/sub/xNot Shown Above: A Submodule, With A History Of Its Own",
      "keys.cryptNot Shown Above: Kept By A Git Filter, Which Is Not Run Here",
    ]);
    expect(holds()).not.toHaveTextContent("Back To Where It Began");
  });

  it("sends nothing from a list that was cut", () => {
    foot({ changes: at("s1", {}, { ...listOf("fit.py"), truncated: true }) });
    expect(screen.queryByRole("button", { name: /Push|Commit/ })).toBeNull();
    expect(
      screen.getByText(/^Not Every File Could Be Listed, So Nothing Can Be Sent/),
    ).toBeInTheDocument();
    expect(heading()).toHaveTextContent("Not Ready To Ship");
    // The reason stands under the heading, and there is nothing to fill in.
    expect(heading().nextElementSibling).toHaveTextContent(/^Not Every File Could Be Listed/);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("list", { name: "Steps" })).toBeNull();
  });

  it("says why there is nothing to send", () => {
    const { rerender } = foot({ changes: at("s1", { unstaged: [] }) });
    expect(heading()).toHaveTextContent("Nothing To Ship");
    expect(screen.getByText(/^Nothing Changed Since The Last Commit/)).toBeInTheDocument();
    noShip();
    const skipped = [{ path: "fit.py", reason: "Skipped \u2014 Over 10 MB" }];
    rerender(props({ changes: at("s1", { skipped }) }));
    expect(screen.getByText("Every File That Changed Is Left Out.")).toBeInTheDocument();
    expect(part("Left Out")).toHaveTextContent("fit.pySkipped \u2014 Over 10 MB");
    rerender(props({ changes: { ...at("s1", { unstaged: [] }), mode: "staged" } }));
    expect(screen.getByText("Nothing Is Staged.")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Everything" })).toBeInTheDocument();
    rerender(props({ changes: at("s1", { unstaged: [] }, listOf()) }));
    expect(document.body).toHaveTextContent("");
  });

  it("names where it comes from and where it goes", () => {
    const { rerender } = foot();
    expect(part("From")).toHaveTextContent("swarm/tides0123456");
    expect(part("To")).toHaveTextContent(
      "origin, github.comswarm/tidesNew Therehttps://github.com/example/repo.git",
    );
    rerender(props({ changes: at("s1", { upstream: "origin/swarm/tides" }) }));
    expect(part("To")).not.toHaveTextContent("New There");
    rerender(props({ changes: at("s1", { remote: "../mirror", host: null }) }));
    expect(part("To")).toHaveTextContent(/^originswarm\/tides/);
  });

  it("names no place where there is none, and sends nothing", () => {
    const blockers = ["No `origin` Remote Configured \u2014 Add One Before Shipping."];
    foot({ changes: at("s1", { remote: null, host: null, blockers, canShip: false }) });
    expect(part("To")).toHaveTextContent("No Remote");
    expect(ship()).toHaveAccessibleDescription(
      "No origin Remote Configured \u2014 Add One Before Shipping.",
    );
    expect(heading()).toHaveTextContent("Not Ready To Ship");
  });

  it("warns of a push that will be refused, and leaves it to git", () => {
    foot({ changes: at("s1", { behind: 3, upstream: "origin/swarm/tides" }) });
    expect(part("To")).toHaveTextContent(
      "3 Commits Behind Origin Has Commits This Branch Does Not Have. The Push Will Be Refused.",
    );
    expect(ship()).toBeEnabled();
  });

  it("names what Swarm itself adds to the message", () => {
    foot();
    expect(messageField()).toHaveAccessibleDescription(
      "Swarm Adds Swarm-Seq-Range (When Determinable) And Co-Authored-By (When Configured).",
    );
  });

  it("names the commands of its steps", () => {
    const { rerender } = foot();
    const commands = () =>
      [...screen.getByRole("list", { name: "Steps" }).querySelectorAll("code")].map(
        ({ textContent }) => textContent,
      );
    const push = "git branch --set-upstream-to=origin/swarm/tides";
    expect(screen.getByText(/^Four Steps, In This Order\. Nothing Is Forced/)).toBeInTheDocument();
    expect(commands()).toEqual([
      "git add (Every File Not Skipped)",
      "git commit",
      "git push origin <commit>:refs/heads/swarm/tides",
      push,
    ]);
    rerender(props({ changes: { ...at("s1", { staged: ["fit.py"] }), mode: "staged" } }));
    expect(commands()[0]).toBe("git commit (Already-Staged Index)");
    rerender(props({ changes: at("s1", { ...LEFT, unstaged: [] }) }));
    expect(commands()).toEqual(["git push origin 0123456:refs/heads/swarm/tides", push]);
    expect(screen.getByText(/^Two Steps/)).toBeInTheDocument();
  });

  it("spells what turns the words round, in a branch, a path, a reason and a subject", () => {
    const rlo = String.fromCodePoint(0x202e);
    foot({
      changes: at("s1", {
        branch: `swarm/a${rlo}b`,
        remote: `https://x${rlo}y/r.git`,
        host: `x${rlo}y`,
        unstaged: ["fit.py", `back${rlo}fdp.sh`],
        skipped: [{ path: `a\n${rlo}.env`, reason: `Skipped \u2014 ${rlo}` }],
        unpushed: [{ ...CLEAN, subject: `wip${rlo}`, message: `wip${rlo}\n\nmore` }],
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: /Whole Message/ }));
    expect(part("From")).toHaveTextContent(String.raw`swarm/a\u202Eb`);
    expect(holds()).toHaveTextContent(String.raw`back\u202Efdp.sh`);
    expect(part("Left Out")).toHaveTextContent(String.raw`a\n\u202E.env`);
    // The field holds the message as it would be committed.
    for (const field of document.querySelectorAll("textarea")) field.remove();
    expect(document.body.innerHTML).not.toContain(rlo);
  });

  it("draws the runs of a blocker as code, and spells them", () => {
    const rlo = String.fromCodePoint(0x202e);
    const blockers = [
      `Branch \`a${rlo}b\` Is Protected \u2014 Ship Refuses To Push Directly To It.`,
    ];
    foot({ changes: at("s1", { blockers, canShip: false }) });
    const why = screen.getByText(/Is Protected/);
    expect(why.querySelector("code")).toHaveTextContent(String.raw`a\u202Eb`);
    expect(why).not.toHaveTextContent("`");
    fireEvent.click(more());
    const [commit] = screen.getAllByRole("menuitem");
    expect(commit).toHaveTextContent(
      String.raw`Branch a\u202Eb Is Protected — Ship Refuses To Push Directly To It.`,
    );
  });
});

describe("the message and the mode", () => {
  it("holds without a message, and says so", () => {
    foot();
    expect(messageField().value).toMatch(/fit\.py/);
    fireEvent.change(messageField(), { target: { value: "  \n " } });
    expect(ship()).toBeDisabled();
    expect(ship()).toHaveAccessibleDescription("The Commit Needs A Message.");
    fireEvent.change(messageField(), { target: { value: "fix: tides" } });
    expect(ship()).toBeEnabled();
  });

  it("counts a first line that is long, and forbids nothing", () => {
    foot();
    fireEvent.change(messageField(), { target: { value: `${"\u{1F30A}".repeat(78)}\n\nmore` } });
    expect(screen.getByText("78 Letters In The First Line")).toBeInTheDocument();
    expect(ship()).toBeEnabled();
    fireEvent.change(messageField(), { target: { value: "x".repeat(72) } });
    expect(screen.queryByText(/Letters In The First Line/)).toBeNull();
  });

  it("keeps what was typed while a turn runs", async () => {
    const { rerender } = foot();
    fireEvent.change(messageField(), { target: { value: "fix: tides" } });
    messageField().focus();
    rerender(props({ busy: "turn" }));
    await waitFor(() => expect(heading()).toHaveFocus());
    rerender(props());
    expect(messageField()).toHaveValue("fix: tides");
  });

  it("offers the mode only while something is staged, and reports the choice", async () => {
    const setMode = vi.fn();
    const { rerender } = foot();
    expect(screen.queryByRole("radio")).toBeNull();
    rerender(props({ changes: { ...at("s1", { staged: ["fit.py"] }), setMode } }));
    const group = screen.getByRole("group", { name: "What Goes In" });
    expect(within(group).getByRole("radio", { name: "Everything" })).toBeChecked();
    await userEvent
      .setup()
      .click(within(group).getByRole("radio", { name: "Only What Is Staged" }));
    expect(setMode).toHaveBeenCalledExactlyOnceWith("staged");
  });

  it("moves the mode with the arrow keys", async () => {
    const setMode = vi.fn();
    foot({ changes: { ...at("s1", { staged: ["fit.py"] }), setMode } });
    screen.getByRole("radio", { name: "Everything" }).focus();
    await userEvent.setup().keyboard("{ArrowRight}");
    expect(setMode).toHaveBeenCalledExactlyOnceWith("staged");
  });
});

describe("the other ways", () => {
  it("commits, and pushes nothing", async () => {
    foot();
    await chooses("Commit 1 File");
    expect(gitStageCommit).toHaveBeenCalledOnce();
    expect(gitPush).not.toHaveBeenCalled();
    expect(heading()).not.toHaveTextContent("Shipped");
  });

  it("may still commit beside a commit that must not go out", async () => {
    foot({ changes: at("s1", { unpushed: [WIP] }) });
    await chooses("Commit 1 File");
    expect(gitStageCommit).toHaveBeenCalledOnce();
  });

  it("commits, pushes and opens the compare page", async () => {
    footThen(SHIPPED);
    await chooses("Commit 1 File, Push And Open Compare Page");
    expect(gitPush).toHaveBeenCalledOnce();
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(COMPARE_URL);
    expect(heading()).toHaveTextContent("Shipped");
  });

  it("offers no compare page on another host, and says why", async () => {
    foot({ changes: at("s1", { hostSupportsCompare: false, host: "gitlab.com" }) });
    fireEvent.click(more());
    const compare = screen.getByRole("menuitem", { name: /Open Compare Page/ });
    expect(compare).toHaveAttribute("aria-disabled", "true");
    expect(compare).toHaveTextContent("Compare Links Require A GitHub Remote");
    expect(screen.queryByText("Summary For The Compare Page")).toBeNull();
  });

  it("with only commits it pushes, and commits nothing in words", () => {
    foot({ changes: at("s1", { ...LEFT, unstaged: [] }) });
    fireEvent.click(more());
    expect(screen.getAllByRole("menuitem").map(({ textContent }) => textContent)).toEqual([
      "Push 1 Commit And Open Compare Page",
    ]);
  });
});

const HOOK_FAILED: ShipError = {
  kind: "hookFailed",
  message: "Git Rejected The Commit \u2014 Fix What It Reports Below, Then Ship Again.",
  remedy: null,
  output: "husky - pre-commit hook exited with code 1 (error)",
};

/** One of each kind: its title, a lead the server sends, and how that is shown. */
const KINDS: readonly [title: string, error: ShipError, shown: string][] = [
  [
    "Thread Not Found",
    {
      kind: "workerNotFound",
      message: "This Worker No Longer Exists \u2014 Select Another Worker To Ship.",
      remedy: null,
      output: null,
    },
    "This Thread No Longer Exists \u2014 Select Another Thread To Ship.",
  ],
  [
    "No Worktree To Ship",
    {
      kind: "noWorktree",
      message:
        "This Worker Runs Without Worktree Isolation, So There Is Nothing Ship Can Commit From \u2014 Spawn A New Worker With Worktree Isolation To Ship.",
      remedy: null,
      output: null,
    },
    "This Thread Runs Without Worktree Isolation, So There Is Nothing Ship Can Commit From \u2014 Spawn A New Thread With Worktree Isolation To Ship.",
  ],
  [
    "Primary Checkout Is Protected",
    {
      kind: "primaryCheckout",
      message: "Ship Could Not Confirm This Path Is An Isolated Worktree, So It Changed Nothing.",
      remedy: null,
      output: "fatal: not a git repository (or any of the parent directories): .git",
    },
    "Ship Could Not Confirm This Path Is An Isolated Worktree, So It Changed Nothing.",
  ],
  [
    "Branch Cannot Be Shipped",
    {
      kind: "invalidBranch",
      message: "Branch `release/fix`.v2` Is Protected, And Ship Never Pushes To It Directly.",
      remedy: null,
      output: null,
    },
    "Branch release/fix`.v2 Is Protected, And Ship Never Pushes To It Directly.",
  ],
  [
    "No Remote Configured",
    {
      kind: "noRemote",
      message: "The Repository Has No `origin` Remote To Push To \u2014 Add One.",
      remedy: null,
      output: null,
    },
    "The Repository Has No origin Remote To Push To \u2014 Add One.",
  ],
  [
    "Compare Links Need A GitHub Remote",
    {
      kind: "nonGitHubHost",
      message: "`gitlab.example.com` Is Not A GitHub Host, So No Compare Link Was Built.",
      remedy: null,
      output: null,
    },
    "gitlab.example.com Is Not A GitHub Host, So No Compare Link Was Built.",
  ],
  [
    "Nothing To Commit",
    {
      kind: "nothingToCommit",
      message: "The Working Tree Matches HEAD \u2014 Make A Change, Then Refresh Preflight.",
      remedy: null,
      output: null,
    },
    "The Working Tree Matches HEAD \u2014 Make A Change, Then Read Again.",
  ],
  [
    "Git Identity Missing",
    {
      kind: "identityMissing",
      message: "Git Has No `user.name` Or `user.email` For This Worktree.",
      remedy: "configureIdentity",
      output: null,
    },
    "Git Has No user.name Or user.email For This Worktree.",
  ],
  ["Commit Rejected", HOOK_FAILED, HOOK_FAILED.message],
  ["Push Rejected", PUSH_REJECTED, "origin Has Commits This Branch Doesn't."],
  [
    "The Files Changed",
    {
      kind: "changed",
      message:
        "The Files Changed While You Read Them, So Nothing Was Committed \u2014 Read The Changes Again, Then Ship.",
      remedy: null,
      output: null,
    },
    "The Files Changed While You Read Them, So Nothing Was Committed \u2014 Read The Changes Again, Then Ship.",
  ],
  [
    "Authentication Failed",
    {
      kind: "authExpired",
      message: "Git Could Not Authenticate With `origin.",
      remedy: "reAuthenticate",
      output: "fatal: Authentication failed for 'https://github.com/example/repo.git/'",
    },
    // A backtick without a partner stays as it was typed.
    "Git Could Not Authenticate With `origin.",
  ],
  [
    "Git Timed Out",
    {
      kind: "timeout",
      message: "`git push` Ran Longer Than 600 Seconds And Was Stopped.",
      remedy: null,
      output: null,
    },
    "git push Ran Longer Than 600 Seconds And Was Stopped.",
  ],
  [
    "Ship Failed",
    {
      kind: "unknown",
      message: "Git Refused The Push \u2014 Fix What It Reports Below, Then Ship Again.",
      remedy: null,
      output: "remote: error: GH006: Protected branch update failed for refs/heads/main.",
    },
    "Git Refused The Push \u2014 Fix What It Reports Below, Then Ship Again.",
  ],
];

const leadOf = (title: string) => notice(title).querySelector(".ship-lead");
const outputOf = (title: string) =>
  within(notice(title)).queryByRole("region", { name: "Git Output" });

describe("what the last ship left", () => {
  it.each(KINDS)("%s, with its lead, its output and the button below it", (title, error, shown) => {
    foot({ stand: failedWith(error), changes: at("s1", LEFT) });
    expect(within(notice(title)).getByText(title, { selector: "strong" })).toBeInTheDocument();
    expect(leadOf(title)?.textContent).toBe(shown);
    expect(outputOf(title)?.textContent ?? null).toBe(error.output);
    expect(within(notice(title)).queryByText("Copy Git Output") === null).toBe(
      error.output === null,
    );
    expect(ship()).toBeEnabled();
  });

  it("a kind that this build does not know, or none, and a lead or none", () => {
    const { rerender } = foot({
      stand: failedWith({ kind: "constructor", message: "New.", remedy: "toString", output: null }),
    });
    expect(leadOf("Ship Failed")).toHaveTextContent("New.");
    expect(document.querySelector(".ship-command")).toBeNull();
    rerender(
      props({ stand: failedWith({ kind: null, message: null, remedy: null, output: null }) }),
    );
    expect(leadOf("Ship Failed")).toHaveTextContent(/^The Ship Failed Without Saying Why/);
  });

  it.each([
    ["fetchAndRebase", "swarm/tides", "git pull --rebase origin swarm/tides"],
    ["fetchAndRebase", "w$(id);x", "git pull --rebase origin <branch>"],
    ["reAuthenticate", "swarm/tides", "gh auth login"],
    [
      "configureIdentity",
      "swarm/tides",
      'git config user.name "Your Name"\ngit config user.email "you@example.com"',
    ],
  ])("the command of %s on %s", (remedy, branch, command) => {
    foot({ stand: rejected(remedy), changes: at("s1", { ...LEFT, branch }) });
    expect(document.querySelector(".ship-command")?.textContent).toBe(command);
    expect(document.body).not.toHaveTextContent(/Worker/);
  });

  it("puts the way out into the message box and does not send it", () => {
    foot({ stand: rejected("fetchAndRebase"), changes: at("s1", LEFT) });
    expect(ship()).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Put This In The Message Box" }));
    expect(useCompose.getState().drafts.get(`thread:${id}`)).toMatch(/Do not push\.$/);
    expect(agentSendTurn).not.toHaveBeenCalled();
    expect(onDraft).toHaveBeenCalledOnce();
  });

  it("adds the way out once to what is written there, and takes no command from a branch", () => {
    useCompose.getState().setDraft(`thread:${id}`, "And the docs.\n");
    const branch = "x;rm -rf";
    foot({ stand: rejected("fetchAndRebase"), changes: at("s1", { ...LEFT, branch }) });
    const button = screen.getByRole("button", { name: "Put This In The Message Box" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(useCompose.getState().drafts.get(`thread:${id}`)).toBe(
      "And the docs.\n\nThe push was rejected because origin has commits this branch does not have. Fetch, rebase this branch onto origin/<branch>, run the tests, and tell me when it is ready. Do not push.",
    );
  });

  it("offers no message box where the thread has none, and none for another failure", () => {
    const { rerender } = foot({
      thread: { ...tides(), open: false },
      stand: rejected("fetchAndRebase"),
      changes: at("s1", LEFT),
    });
    const button = () => screen.queryByRole("button", { name: "Put This In The Message Box" });
    expect(button()).toBeNull();
    rerender(props({ stand: rejected("reAuthenticate"), changes: at("s1", LEFT) }));
    expect(button()).toBeNull();
  });

  it("reads all of it again", () => {
    const read = vi.fn(async () => {});
    foot({ stand: rejected(null), changes: { ...at("s1", LEFT), read } });
    fireEvent.click(screen.getByRole("button", { name: "Read Again" }));
    expect(read).toHaveBeenCalledOnce();
  });

  it("goes when nothing is left to send", async () => {
    vi.mocked(gitStageCommit).mockRejectedValue(new ShipCommandError(HOOK_FAILED));
    const { rerender } = foot();
    await press();
    expect(notice("Commit Rejected")).toBeInTheDocument();
    rerender(props({ changes: at("s2", { unstaged: [] }) }));
    expect(screen.queryByText("Commit Rejected")).toBeNull();
  });

  it("goes with the next press", async () => {
    vi.mocked(gitStageCommit).mockRejectedValueOnce(new ShipCommandError(HOOK_FAILED));
    foot();
    await press();
    heldCommit();
    await press();
    expect(screen.queryByText("Commit Rejected")).toBeNull();
    expect(heading()).toHaveTextContent("Staging 1 File");
  });

  it("a commit that a hook changed is not pushed, and says so", async () => {
    vi.mocked(gitStageCommit).mockResolvedValue({ ...COMMITTED, asShown: false });
    const { rerender } = foot();
    await press();
    expect(gitPush).not.toHaveBeenCalled();
    rerender(
      props({ changes: at("s2", { ...LEFT, unstaged: [], unpushed: [{ ...CLEAN, sha: SHA }] }) }),
    );
    expect(notice("Committed, Not Pushed")).toHaveTextContent(
      "c0ffee1A Commit Hook Changed The Files Or The Message. Read Them Again Before You Push.",
    );
    expect(notice("Committed, Not Pushed")).toHaveFocus();
    expect(screen.getByRole("button", { name: "Push 1 Commit" })).toBeInTheDocument();
  });

  it("spells what git printed, and keeps its lines", () => {
    const esc = String.fromCodePoint(0x1b);
    const output = `pre-commit: ${esc}[31mok C:\\repo\r\npath\tline 2\rthree`;
    foot({ stand: failedWith({ ...HOOK_FAILED, output }) });
    const region = outputOf("Commit Rejected");
    expect(region?.textContent).toBe(
      `${String.raw`pre-commit: \u001B[31mok C:\repo`}\r\npath\tline 2${String.raw`\r`}three`,
    );
    expect(region?.querySelectorAll("[data-escape]")).toHaveLength(2);
    // The browser suite measures when it becomes a stop.
    expect(region).not.toHaveAttribute("tabindex");
  });
});

describe("Copy Git Output", () => {
  const output = `C:\\Users\\dev\tline 1\n${String.fromCodePoint(0x202e)}txt.exe`;
  const shows = (copied: boolean): void => {
    const [copy, done] = [screen.getByText("Copy Git Output"), screen.getByText("Copied")];
    expect([copy, done].map((one) => one.hasAttribute("data-off"))).toEqual([copied, !copied]);
    expect(screen.queryByText("Git Output Copied.") !== null).toBe(copied);
  };
  const copies = async (): Promise<void> => {
    fireEvent.click(screen.getByText("Copy Git Output"));
    await act(async () => {});
  };

  it("copies it as it came, says so for 2 s, and begins again with the next", async () => {
    // It puts its clipboard on `navigator`.
    userEvent.setup();
    foot({ stand: failedWith({ ...HOOK_FAILED, output }) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    shows(false);
    await copies();
    expect(await navigator.clipboard.readText()).toBe(output);
    act(() => vi.advanceTimersByTime(1500));
    await copies();
    act(() => vi.advanceTimersByTime(1999));
    shows(true);
    act(() => vi.advanceTimersByTime(1));
    shows(false);
  });

  it("says when the clipboard refuses", async () => {
    userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    foot({ stand: failedWith(HOOK_FAILED) });
    await copies();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Could Not Copy The Git Output \u2014 Select It In The Notice And Copy It.",
    );
    shows(false);
  });
});

describe("while it runs", () => {
  const says = async (step: string, status: string, detail: string | null = null) => {
    const [, shipId] = vi.mocked(gitStageCommit).mock.lastCall ?? [];
    await act(async () => emit("ship_progress", { shipId, workerId: id, step, status, detail }));
  };
  const rows = () =>
    within(screen.getByRole("list", { name: "Steps" }))
      .getAllByRole("listitem")
      .map(({ textContent }) => textContent);

  it("tells its four steps, and the words of the one that runs", async () => {
    const { reject } = heldCommit();
    foot();
    await press();
    expect(heading()).toHaveTextContent("Staging 1 File");
    noShip();
    await says("staging", "running");
    await says("staging", "ok", "0 File(s) Skipped");
    await says("commit", "running");
    expect(heading()).toHaveTextContent("Committing 1 File");
    expect(rows()[0]).toBe("Stage \u2014 Donegit add (Every File Not Skipped)0 File(s) Skipped");
    expect(rows()[1]).toBe("Commit \u2014 In Progressgit commit");
    expect(rows()[2]).toBe("Pushgit push origin <commit>:refs/heads/swarm/tides");
    await says("commit", "ok", SHA);
    await says("push", "running");
    expect(heading()).toHaveTextContent("Pushing To github.com");
    expect(rows()[1]).toMatch(/c0ffee1$/);
    expect(rows()[2]).toContain("git push origin c0ffee1:refs/heads/swarm/tides");
    expect(rows()[3]).toMatch(/^Trackgit branch/);
    expect(screen.getByText("Shipping: Pushing To github.com")).toHaveAttribute("role", "status");
    await act(async () => reject(HOOK_FAILED));
  });

  it("tells a failed step in its words, an unknown one by its name, and spells both", async () => {
    const { reject } = heldCommit();
    foot();
    await press();
    await says("commit", "error", "`origin` Said \u202E");
    await says("verify", "ok", "feat`x`");
    const [, commit, , , verify] = rows();
    expect(commit).toBe(String.raw`Commit — Failedgit commitorigin Said \u202E`);
    expect(verify).toBe("verify \u2014 Donefeat`x`");
    await act(async () => reject(HOOK_FAILED));
  });

  it("names the link of the compare page, which it only makes", async () => {
    const { resolve } = Promise.withResolvers<string>();
    vi.mocked(shipCompareUrl).mockReturnValue(new Promise(() => {}));
    const { unmount } = foot();
    await chooses("Commit 1 File, Push And Open Compare Page");
    expect(rows().at(-1)).toBe("Compare Page Link");
    unmount();
    resolve("");
  });
});

describe("Shipped", () => {
  it("stands until something else can be sent", async () => {
    const { rerender } = footThen(SHIPPED);
    await armed();
    ship().focus();
    await press();
    expect(heading()).toHaveTextContent("Shipped");
    expect(heading()).toHaveFocus();
    expect(part("Commit")).toHaveTextContent("c0ffee1");
    expect(part("Pushed")).toHaveTextContent("origin/swarm/tides");
    noShip();
    rerender(props({ changes: at("s3", { headSha: SHA }) }));
    expect(heading()).toHaveTextContent("Ready To Ship");
    // Until the next press, or the next commit.
    expect(within(wentOut()).getByText("c0ffee1")).toBeInTheDocument();
    rerender(props({ changes: at("s4", { headSha: "f00d" }) }));
    expect(screen.queryByRole("group", { name: "What Went Out" })).toBeNull();
  });

  it("is told by the log as well, with a ref that is spelled", () => {
    const stand = shippedAs({ sha: SHA, pushedRef: "origin/a\u202Eb" });
    foot({ stand, changes: SHIPPED });
    expect(heading()).toHaveTextContent("Shipped");
    expect(part("Pushed")).toHaveTextContent(String.raw`origin/a\u202Eb`);
    expect(screen.queryByRole("button", { name: "Open Compare Page" })).toBeNull();
  });

  it("shows the message as git kept it when a hook added lines, and not for Swarm's own", async () => {
    let added = "\n\nSwarm-Seq-Range: 0..1\nCo-Authored-By: C <c@example.com>";
    vi.mocked(gitStageCommit).mockImplementation(async (_w, _s, message) => ({
      ...COMMITTED,
      message: `${message}${added}`,
    }));
    const { rerender } = foot();
    await press();
    expect(screen.queryByText(/A Hook Of Git Added/)).toBeNull();
    added += "\nTicket: 42";
    rerender(props({ changes: at("s3") }));
    await press();
    expect(screen.getByText(/A Hook Of Git Added/).nextElementSibling).toHaveTextContent(
      "Ticket: 42",
    );
  });

  it.each([
    ["a space at the end of a line", "fix  \n\nmore", "fix\n\nmore", null],
    ["two blank lines", "fix\n\n\nmore\n\n", "fix\n\nmore", null],
    ["a line that git dropped", "fix\n\n# note", "fix", "Git Kept It As:"],
    ["a line before it", "fix", "[T-42] fix", "Git Kept It As:"],
    [
      "a line under it",
      "fix",
      "fix\n\nTicket: 42",
      "A Hook Of Git Added To Its Message. It Reads:",
    ],
  ])("tells how git kept the message: %s", async (_, typed, kept, words) => {
    vi.mocked(gitStageCommit).mockResolvedValue({
      ...COMMITTED,
      message: `${kept}\n\nSwarm-Seq-Range: 0..1\n`,
    });
    footThen(SHIPPED);
    fireEvent.change(messageField(), { target: { value: typed } });
    await press();
    expect(heading()).toHaveTextContent("Shipped");
    expect(document.querySelector(".ship-words")?.previousElementSibling?.textContent ?? null).toBe(
      words,
    );
  });

  const wentOut = () => notice("What Went Out");

  it("is not said once only what was staged went out: what did is there, over the way to the rest", async () => {
    const setMode = vi.fn();
    const staged = (over: Parameters<typeof at>[1]) =>
      ({ ...at("s1", { unstaged: ["late.py"], ...over }), mode: "staged", setMode }) as const;
    vi.stubGlobal("isTauri", false);
    using _open = vi.spyOn(window, "open").mockReturnValue(null);
    const left = staged({ staged: [], headSha: SHA });
    const { rerender } = footThen(left, { changes: staged({ staged: ["fit.py"] }) });
    await chooses("Commit 1 File, Push And Open Compare Page");
    expect(heading()).toHaveTextContent("Nothing Is Staged");
    expect(
      screen.getByText("1 File Not Committed. Stage What Should Go, Or Send Everything."),
    ).toBeInTheDocument();
    const out = within(wentOut());
    expect(out.getByText("c0ffee1")).toBeInTheDocument();
    expect(out.getByText("Only What Was Staged Went Out.")).toBeInTheDocument();
    expect(out.getByRole("button", { name: "Open Compare Page" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Everything" }));
    expect(setMode).toHaveBeenCalledExactlyOnceWith("all");
    rerender(props({ changes: { ...staged({ headSha: SHA }), mode: "all" } }));
    expect(heading()).toHaveTextContent("Ready To Ship");
    expect(wentOut()).toBeInTheDocument();
  });

  describe.each(["all", "staged"] as const)(
    "by %s, is said only while all is as it was",
    (mode) => {
      const stand = shippedAs({ sha: SHA, url: COMPARE_URL });
      const later = (over: Parameters<typeof at>[1], more: Partial<ThreadChanges> = {}) => ({
        ...at("s9", { unstaged: [], headSha: SHA, ...over }),
        mode,
        ...more,
      });
      /** Its commit and its page can still be read, and nobody says Shipped. */
      const isOut = () => {
        expect(heading()).not.toHaveTextContent("Shipped");
        expect(wentOut()).toHaveTextContent("c0ffee1");
        expect(
          within(wentOut()).getByRole("button", { name: "Open Compare Page" }),
        ).toBeInTheDocument();
      };

      it.each([
        ["a file that is staged", { staged: ["a"] }],
        ["a file that is not", { unstaged: ["a"] }],
        ["a new file", { untracked: ["a"] }],
        // Nobody can say of it whether it is what it was.
        [
          "a file that is left out",
          { untracked: [".env"], skipped: [{ path: ".env", reason: "Credentials" }] },
        ],
      ])("not with %s", (_, over) => {
        const { rerender } = foot({ stand, changes: later({}) });
        expect(heading()).toHaveTextContent("Shipped");
        rerender(props({ stand, changes: later(over) }));
        isOut();
        // Whoever does not see it hears what stands there now, too.
        expect(screen.getByText(`Shipping: ${heading().textContent}`)).toBeInTheDocument();
      });

      it("not while a turn runs, nor before what it left was read", () => {
        const changes = later({}, { isCurrent: false });
        const { rerender } = foot({ stand, changes, busy: "turn" });
        isOut();
        expect(screen.getByText("It Can Be Shipped Once This Turn Has Ended")).toBeInTheDocument();
        rerender(props({ stand, changes: { ...changes, reading: true } }));
        isOut();
        expect(screen.getByText("Reading The Changes Again")).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("Nothing Changed");
        // The window was left, or the server is away: neither lasts, and nothing is said to be read.
        rerender(props({ stand, changes }));
        isOut();
        expect(
          screen.getByText("What Stands There Now Is Read Once You Come Back To This Window."),
        ).toBeInTheDocument();
        act(() => useLink.setState({ up: false }));
        isOut();
        expect(
          screen.getByText("What Stands There Now Is Read Once The Server Is Back."),
        ).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(/Reading|Nothing Changed/);
        act(() => useLink.setState({ up: true }));
        const read = vi.fn<() => Promise<void>>();
        rerender(props({ stand, changes: { ...changes, read, preflightError: HOOK_FAILED } }));
        isOut();
        expect(document.body).not.toHaveTextContent(/Reading|Nothing Changed/);
        fireEvent.click(screen.getByRole("button", { name: "Read Again" }));
        expect(read).toHaveBeenCalledOnce();
        rerender(props({ stand, changes: later({}) }));
        expect(heading()).toHaveTextContent("Shipped");
      });
    },
  );

  describe("while what the ship left is still read", () => {
    const never = new Promise<never>(() => {});
    /** A ship by `mode` of what `over` tells, whose page is read for as long as the case runs. */
    const shipOf = async (
      over: Parameters<typeof at>[1] = {},
      mode: ThreadChanges["mode"] = "all",
    ) => {
      const { rerender } = foot({ changes: { ...at("s1", over), mode, read: () => never } });
      await press();
      return (more: Partial<ThreadChanges>, busy: Props["busy"] = null) =>
        rerender(
          props({
            busy,
            changes: { ...at("s1", over), mode, reading: true, read: () => never, ...more },
          }),
        );
    };

    it("is said by git's own answer, and by nothing else that is known", async () => {
      const be = await shipOf();
      be({});
      expect(heading()).toHaveTextContent("Shipped");
      be({ ...SHIPPED, reading: true });
      expect(heading()).toHaveTextContent("Shipped");
      // The files are told first, and the lines of the open ones long after them.
      be({ ...at("s2", { unstaged: ["late.py"], headSha: SHA }), reading: true });
      expect(heading()).toHaveTextContent("Ready To Ship");
      expect(wentOut()).toHaveTextContent("c0ffee1");
    });

    it("is not said once a turn begins or the window is left", async () => {
      const be = await shipOf();
      be({ isCurrent: false }, "turn");
      expect(heading()).toHaveTextContent("Not Ready To Ship");
      expect(wentOut()).toHaveTextContent("c0ffee1");
      expect(screen.getByText("It Can Be Shipped Once This Turn Has Ended")).toBeInTheDocument();
      be({ isCurrent: false });
      expect(heading()).not.toHaveTextContent("Shipped");
      noShip();
    });

    it.each<[string, Parameters<typeof at>[1], ThreadChanges["mode"]]>([
      ["what nobody staged", { staged: ["fit.py"], unstaged: ["late.py"] }, "staged"],
      [
        "what is left out of every commit",
        { untracked: [".env"], skipped: [{ path: ".env", reason: "Credentials" }] },
        "all",
      ],
    ])("is not said over %s", async (_, over, mode) => {
      const be = await shipOf(over, mode);
      be({});
      expect(heading()).not.toHaveTextContent("Shipped");
      expect(wentOut()).toHaveTextContent("c0ffee1");
      expect(screen.getByText("Reading The Changes Again")).toBeInTheDocument();
      noShip();
    });
  });

  it("holds nothing for the record of the ship, which may take long", async () => {
    vi.mocked(shipContext).mockReturnValue(new Promise(() => {}));
    footThen(at("s2", { unstaged: ["late.py"], headSha: SHA }));
    await press();
    expect(heading()).toHaveTextContent("Ready To Ship");
    expect(wentOut()).toHaveTextContent("c0ffee1");
    expect(document.body).not.toHaveTextContent("Reading The Changes Again");
    vi.mocked(gitStageCommit).mockClear();
    await press();
    expect(gitStageCommit).toHaveBeenCalledOnce();
  });

  it("is not said when nothing could be read after the ship", async () => {
    foot();
    await press();
    expect(heading()).toHaveTextContent("Not Ready To Ship");
    expect(wentOut()).toHaveTextContent("c0ffee1");
    // What stands there by the last reading is what was just sent.
    noShip();
    expect(screen.getByRole("button", { name: "Read Again" })).toBeInTheDocument();
  });

  it("opens the compare page by the opener, and in a tab without one", async () => {
    const user = userEvent.setup();
    const { rerender } = foot({
      stand: shippedAs({ sha: SHA, url: COMPARE_URL }),
      changes: SHIPPED,
    });
    const button = () => screen.getByRole("button", { name: "Open Compare Page" });
    await user.click(button());
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(COMPARE_URL);
    vi.mocked(openUrl).mockRejectedValueOnce(new Error("no\u202E\nbrowser"));
    await user.click(button());
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        String.raw`Could Not Open The Compare Page: no\u202E\nbrowser`,
      ),
    );
    vi.unstubAllGlobals();
    using open = vi.spyOn(window, "open").mockReturnValue(null);
    rerender(props({ stand: shippedAs({ sha: SHA, url: COMPARE_URL }), changes: SHIPPED }));
    await user.click(button());
    expect(open).toHaveBeenCalledWith(COMPARE_URL, "_blank", "noopener,noreferrer");
  });

  it("stands although the compare page failed, with the error under it", async () => {
    const error = KINDS.find(([, { kind }]) => kind === "nonGitHubHost")?.[1];
    if (error === undefined) throw new Error("No such kind");
    vi.mocked(shipCompareUrl).mockRejectedValue(new ShipCommandError(error));
    vi.mocked(gitPush).mockImplementation(async (workerId, shipId) => {
      const row = { shipId, workerId, status: "ok" };
      emit("ship_progress", { ...row, step: "commit", detail: SHA });
      emit("ship_progress", { ...row, step: "push", detail: "origin/swarm/tides" });
      return { pushedRef: "origin/swarm/tides", sha: SHA };
    });
    footThen(SHIPPED);
    await chooses("Commit 1 File, Push And Open Compare Page");
    expect(heading()).toHaveTextContent("Shipped");
    expect(screen.getByText("Compare Links Need A GitHub Remote")).toBeInTheDocument();
    noShip();
  });
});

describe("the focus", () => {
  it("goes from the button to the heading, and to the notice when it fails", async () => {
    const { reject } = heldCommit();
    foot();
    await armed();
    ship().focus();
    await userEvent.setup().keyboard("{Enter}");
    expect(heading()).toHaveFocus();
    await act(async () => reject(new ShipCommandError(HOOK_FAILED)));
    expect(notice("Commit Rejected")).toHaveFocus();
  });

  it("goes from a menu entry to the heading", async () => {
    heldCommit();
    const { unmount } = foot();
    await chooses("Commit 1 File");
    expect(heading()).toHaveFocus();
    unmount();
  });

  it("goes to the heading when the button under it means something else", async () => {
    const { rerender } = foot();
    await armed();
    ship().focus();
    rerender(props({ changes: at("s2") }));
    await waitFor(() => expect(heading()).toHaveFocus());
    await armed();
    ship().focus();
    // Held, and not another button.
    rerender(props({ changes: { ...at("s2"), seal: null } }));
    await waitFor(() => expect(heading()).toHaveFocus());
  });

  it("stays where somebody went meanwhile, and the notice comes into view", async () => {
    const { reject } = heldCommit();
    using scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    render(
      <>
        <button type="button">Outside</button>
        {props()}
      </>,
    );
    await press();
    const outside = screen.getByRole("button", { name: "Outside" });
    outside.focus();
    await act(async () => reject(new ShipCommandError(HOOK_FAILED)));
    expect(outside).toHaveFocus();
    expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
    expect(scroll.mock.contexts[0]).toBe(notice("Commit Rejected"));
  });

  it("is not taken by what the log tells", () => {
    using scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    foot({ stand: rejected(null), changes: at("s1", LEFT) });
    expect(document.body).toHaveFocus();
    expect(scroll).not.toHaveBeenCalled();
  });
});

describe("Summary For The Compare Page", () => {
  const write = () => screen.getByRole("button", { name: /With Claude|^Writing/, hidden: true });
  const open = async (): Promise<void> => {
    foot();
    fireEvent.click(screen.getByText("Summary For The Compare Page"));
    await act(async () => {});
  };

  it("says that there is no record in two sentences, as quiet as the rest", async () => {
    await open();
    const words = "No Turn Is Recorded For This Range. The Summary Is Written Without One.";
    expect(screen.getByText(words)).toHaveClass("said", { exact: true });
  });

  it("speaks of a thread where its record holds nothing of it", async () => {
    const context = { ...makeContext(id), hasUncapturedWebviewActivity: true };
    vi.mocked(shipContext).mockResolvedValue(context);
    await open();
    expect(screen.getByText(/^This Thread's Activity Is Not Captured/)).toHaveClass("said");
  });

  it("cannot be written where the page may not ask, and says why", async () => {
    vi.mocked(hasCapability).mockReturnValue(false);
    await open();
    expect(write()).toBeDisabled();
    expect(write()).toHaveAccessibleDescription("Available In The Desktop App Only");
  });

  it("waits for the record", async () => {
    vi.mocked(shipContext).mockReturnValue(new Promise(() => {}));
    await open();
    expect(write()).toBeDisabled();
    expect(ship()).toBeEnabled();
  });

  it("is written, and written again", async () => {
    const { promise, resolve } = Promise.withResolvers<string>();
    generate.mockReturnValueOnce(promise);
    await open();
    expect(write()).toHaveTextContent("Write The Summary With Claude");
    fireEvent.click(write());
    expect(write()).toHaveTextContent("Writing The Summary");
    expect(write()).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(write());
    await act(async () => resolve("It fits the node."));
    expect(generate).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("What Changed And Why")).toHaveValue("It fits the node.");
    expect(screen.getByText("The Summary Is Written")).toBeInTheDocument();
    expect(write()).toHaveTextContent("Write It Again With Claude");
  });

  it("can be typed, and goes with the push", async () => {
    await open();
    fireEvent.change(screen.getByLabelText("What Changed And Why"), {
      target: { value: "By hand." },
    });
    await chooses("Commit 1 File, Push And Open Compare Page");
    expect(vi.mocked(shipCompareUrl).mock.lastCall?.[3]).toContain("By hand.");
  });

  it.each([
    [
      "API Key Not Configured \u2014 Add It In Settings",
      "API Key Not Configured \u2014 Add It In Settings.",
    ],
    ["It Is Denied.", "It Is Denied."],
    ["x\u202Ey", String.raw`x\u202Ey.`],
  ])("tells why it could not be written, and ships without it: %s", async (reason, shown) => {
    generate.mockRejectedValue(new Error(reason));
    await open();
    fireEvent.click(write());
    await act(async () => {});
    expect(screen.getByRole("alert").textContent).toBe(
      `The Summary Could Not Be Written. The Record Goes Without It. ${shown}`,
    );
    expect(ship()).toBeEnabled();
  });
});
