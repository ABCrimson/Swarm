// ResizeObserver (Git Output's tab stop) and scrollIntoView (the notice).
import "#test/top-layer-shim";
import { openUrl } from "@tauri-apps/plugin-opener";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ShipPanel } from "#components/ship/ShipPanel";
import { useShip } from "#hooks/useShip";
import type { DomainEvent } from "#lib/event-bus";
import { ShipCommandError } from "#lib/tauri";
import type { ShipContext, ShipError, ShipPreflight } from "#store/types";

// ── Mocks: the real useShip, driven through a fake event bus + IPC ──

type Handler = (e: DomainEvent) => void;
const handlers = new Map<string, Set<Handler>>();

function emit(type: string, payload: unknown): void {
  const e: DomainEvent = { seq: 1, ts: 0, type, payload };
  for (const h of handlers.get(type) ?? []) h(e);
}

vi.mock(import("#lib/event-bus"), () => ({
  onEvent: (type: string, handler: Handler) => {
    const set = handlers.get(type) ?? new Set<Handler>();
    handlers.set(type, set);
    set.add(handler);
    return () => {
      set.delete(handler);
    };
  },
}));

const mockGitShipPreflight = vi.fn<(workerId: string, mode?: string) => Promise<ShipPreflight>>();
const mockGitStageCommit = vi.fn();
const mockGitPush = vi.fn();
const mockShipCompareUrl = vi.fn();
const mockShipContext = vi.fn<(workerId: string) => Promise<ShipContext>>();

vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  gitShipPreflight: (...args) => mockGitShipPreflight(...args),
  gitStageCommit: (...args) => mockGitStageCommit(...args),
  gitPush: (...args) => mockGitPush(...args),
  shipCompareUrl: (...args) => mockShipCompareUrl(...args),
  shipContext: (...args) => mockShipContext(...args),
}));

// The real hook throughout; one case stubs it for a state it never produces.
vi.mock(import("#hooks/useShip"), { spy: true });

// ── Fixtures ──────────────────────────────────────────

// Leads the backend sends (crates/swarm-core/src/git/ship), one per kind.
const NO_WORKTREE_LEAD =
  "This Worker Runs Without Worktree Isolation, So There Is Nothing Ship Can Commit From — Spawn A New Worker With Worktree Isolation To Ship.";
const NOTHING_TO_COMMIT_LEAD =
  "The Working Tree Matches HEAD — Make A Change, Then Refresh Preflight.";
const NO_REMOTE_LEAD =
  "The Repository Has No `origin` Remote To Push To — Add One, Then Refresh Preflight.";
const IDENTITY_LEAD = "Git Has No `user.name` Or `user.email` For This Worktree.";

const HOOK_FAILED = {
  kind: "hookFailed",
  message: "Git Rejected The Commit — Fix What It Reports Below, Then Ship Again.",
  remedy: null,
  output: "husky - pre-commit hook exited with code 1 (error)",
} as const satisfies ShipError;

const PUSH_REJECTED = {
  kind: "pushRejected",
  message: "`origin` Has Commits This Branch Doesn't.",
  remedy: "fetchAndRebase",
  output:
    " ! [rejected]        swarm/agent-abcd1234 -> swarm/agent-abcd1234 (non-fast-forward)\nerror: failed to push some refs to 'https://github.com/example/repo.git'",
} as const satisfies ShipError;

/** One notice per kind: its heading, the error as sent, and the lead as shown (backticks dropped). */
const KIND_CASES: readonly {
  readonly heading: string;
  readonly error: ShipError;
  readonly shown: string;
}[] = [
  {
    heading: "Worker Not Found",
    error: {
      kind: "workerNotFound",
      message: "This Worker No Longer Exists — Select Another Worker To Ship.",
      remedy: null,
      output: null,
    },
    shown: "This Worker No Longer Exists — Select Another Worker To Ship.",
  },
  {
    heading: "No Worktree To Ship",
    error: { kind: "noWorktree", message: NO_WORKTREE_LEAD, remedy: null, output: null },
    shown: NO_WORKTREE_LEAD,
  },
  {
    heading: "Primary Checkout Is Protected",
    error: {
      kind: "primaryCheckout",
      message:
        "Ship Could Not Confirm This Path Is An Isolated Worktree, So It Changed Nothing — Refresh Preflight Once The Worktree Is Back.",
      remedy: null,
      output: "fatal: not a git repository (or any of the parent directories): .git",
    },
    shown:
      "Ship Could Not Confirm This Path Is An Isolated Worktree, So It Changed Nothing — Refresh Preflight Once The Worktree Is Back.",
  },
  {
    heading: "Branch Cannot Be Shipped",
    error: {
      kind: "invalidBranch",
      message:
        "Branch `main` Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
      remedy: null,
      output: null,
    },
    shown:
      "Branch main Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
  },
  {
    heading: "No Remote Configured",
    error: { kind: "noRemote", message: NO_REMOTE_LEAD, remedy: null, output: null },
    shown: "The Repository Has No origin Remote To Push To — Add One, Then Refresh Preflight.",
  },
  {
    heading: "Compare Links Need A GitHub Remote",
    error: {
      kind: "nonGitHubHost",
      message:
        "`gitlab.example.com` Is Not A GitHub Host, So No Compare Link Was Built. The Push Is Unaffected — Open The Compare Page On `gitlab.example.com`.",
      remedy: null,
      output: null,
    },
    shown:
      "gitlab.example.com Is Not A GitHub Host, So No Compare Link Was Built. The Push Is Unaffected — Open The Compare Page On gitlab.example.com.",
  },
  {
    heading: "Nothing To Commit",
    error: { kind: "nothingToCommit", message: NOTHING_TO_COMMIT_LEAD, remedy: null, output: null },
    shown: NOTHING_TO_COMMIT_LEAD,
  },
  {
    heading: "Git Identity Missing",
    error: {
      kind: "identityMissing",
      message: IDENTITY_LEAD,
      remedy: "configureIdentity",
      output: null,
    },
    shown: "Git Has No user.name Or user.email For This Worktree.",
  },
  { heading: "Commit Rejected", error: HOOK_FAILED, shown: HOOK_FAILED.message },
  {
    heading: "Push Rejected",
    error: PUSH_REJECTED,
    shown: "origin Has Commits This Branch Doesn't.",
  },
  {
    heading: "The Files Changed",
    error: {
      kind: "changed",
      message:
        "The Files Changed While You Read Them, So Nothing Was Committed — Read The Changes Again, Then Ship.",
      remedy: null,
      output: null,
    },
    shown:
      "The Files Changed While You Read Them, So Nothing Was Committed — Read The Changes Again, Then Ship.",
  },
  {
    heading: "Authentication Failed",
    error: {
      kind: "authExpired",
      message: "Git Could Not Authenticate With `origin`.",
      remedy: "reAuthenticate",
      output: "fatal: Authentication failed for 'https://github.com/example/repo.git/'",
    },
    shown: "Git Could Not Authenticate With origin.",
  },
  {
    heading: "Git Timed Out",
    error: {
      kind: "timeout",
      message:
        "`git push` Ran Longer Than 600 Seconds And Was Stopped — Refresh Preflight To See What Landed, Then Ship Again.",
      remedy: null,
      output: null,
    },
    shown:
      "git push Ran Longer Than 600 Seconds And Was Stopped — Refresh Preflight To See What Landed, Then Ship Again.",
  },
  {
    heading: "Ship Failed",
    error: {
      kind: "unknown",
      message: "Git Refused The Push — Fix What It Reports Below, Then Ship Again.",
      remedy: null,
      output: "remote: error: GH006: Protected branch update failed for refs/heads/main.",
    },
    shown: "Git Refused The Push — Fix What It Reports Below, Then Ship Again.",
  },
];

/** The notice's lead: the element right after its heading. */
function leadOf(alert: HTMLElement): HTMLElement {
  const lead = alert.querySelector("strong")?.nextElementSibling;
  if (!(lead instanceof HTMLElement)) throw new Error("the notice has no lead after its heading");
  return lead;
}

const WORKER_A = "aaaaaaaa-1111-4222-8333-444444444444";
const WORKER_B = "bbbbbbbb-1111-4222-8333-444444444444";
const COMPARE_URL = "https://github.com/example/repo/compare/main...swarm/agent-abcd1234";

function makePreflight(overrides: Partial<ShipPreflight> = {}): ShipPreflight {
  return {
    workerId: WORKER_A,
    branch: "swarm/agent-abcd1234",
    baseBranch: "main",
    remote: "https://github.com/example/repo.git",
    host: "github.com",
    hostSupportsCompare: true,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: ["src/main.ts"],
    untracked: [],
    skipped: [],
    diffStat: { filesChanged: 1, insertions: 5, deletions: 1 },
    canShip: true,
    blockers: [],
    ...overrides,
  };
}

function makeContext(workerId: string): ShipContext {
  return {
    workerId,
    seqFrom: 0,
    seqTo: 0,
    turns: [],
    commits: [],
    omittedTurnCount: 0,
    eventsTruncated: false,
    hasUncapturedWebviewActivity: false,
  };
}

// The opener plugin needs the Tauri bridge; the flag opts the suite into it.
beforeEach(() => {
  vi.stubGlobal("isTauri", true);
  handlers.clear();
  mockShipContext.mockImplementation(async (workerId) => makeContext(workerId));
});

async function renderShipped(
  user: ReturnType<typeof userEvent.setup>,
  pushedRef = "swarm/agent-abcd1234",
) {
  mockGitShipPreflight.mockResolvedValue(makePreflight());
  mockGitStageCommit.mockResolvedValue({
    sha: "deadbeefcafe0123",
    filesChanged: 1,
    insertions: 5,
    deletions: 1,
    seqFrom: 0,
    seqTo: 1,
    skipped: [],
  });
  mockGitPush.mockResolvedValue({ pushedRef, sha: "deadbeefcafe0123" });
  mockShipCompareUrl.mockImplementation(async (workerId: string, shipId: string) => {
    emit("ship_settled", { shipId, workerId });
    return COMPARE_URL;
  });

  render(<ShipPanel workerId={WORKER_A} />);
  await user.click(
    await screen.findByRole("button", { name: "Commit + Push + Open Compare Page" }),
  );
  return screen.findByRole("status");
}

describe("ShipPanel", () => {
  it("runs preflight on mount and shows the preview", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    render(<ShipPanel workerId={WORKER_A} />);

    expect(screen.getByText("Running Ship Preflight…")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Commit Only" })).toBeEnabled();
    expect(mockGitShipPreflight).toHaveBeenCalledExactlyOnceWith(WORKER_A, "all");
  });

  it("marks the panel's own scroller as a house scroller with scroll-area", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    const { container } = render(<ShipPanel workerId={WORKER_A} />);
    await screen.findByRole("button", { name: "Commit Only" });

    expect(container.firstElementChild).toHaveClass("scroll-area", "overflow-y-auto");
  });

  it("never lets a late preflight for the previous worker land in the newly selected worker's preview", async () => {
    const lateA = Promise.withResolvers<ShipPreflight>();
    mockGitShipPreflight.mockImplementation((workerId) =>
      workerId === WORKER_A
        ? lateA.promise
        : Promise.resolve(
            makePreflight({ workerId: WORKER_B, branch: "swarm/agent-bbbb", unstaged: ["b.ts"] }),
          ),
    );

    const { rerender } = render(<ShipPanel workerId={WORKER_A} />);
    rerender(<ShipPanel workerId={WORKER_B} />);
    expect(await screen.findByText("swarm/agent-bbbb")).toBeInTheDocument();
    const message = screen.getByLabelText<HTMLTextAreaElement>("Commit Message");
    expect(message.value).toContain("update b.ts");

    await act(async () => {
      lateA.resolve(makePreflight({ unstaged: ["a.ts"] }));
    });

    expect(screen.getByText("swarm/agent-bbbb")).toBeInTheDocument();
    expect(screen.queryByText("swarm/agent-abcd1234")).not.toBeInTheDocument();
    expect(message.value).toContain("update b.ts");
    expect(message.value).not.toContain("a.ts");
  });

  it("shows a failed action's kind, lead and remedy command, and refreshes the preview on request", async () => {
    const user = userEvent.setup();
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue({
      sha: "deadbeefcafe0123",
      filesChanged: 1,
      insertions: 5,
      deletions: 1,
      seqFrom: 0,
      seqTo: 1,
      skipped: [],
    });
    mockGitPush.mockRejectedValue(new ShipCommandError(PUSH_REJECTED));

    render(<ShipPanel workerId={WORKER_A} />);
    await user.click(await screen.findByRole("button", { name: "Commit + Push" }));

    const alert = await screen.findByRole("alert");
    // Focus lands on the failure once the progress section is gone, not on the document.
    expect(alert).toHaveFocus();
    expect(within(alert).getByText("Push Rejected")).toBeInTheDocument();
    expect(leadOf(alert).textContent).toBe("origin Has Commits This Branch Doesn't.");
    expect(
      within(alert).getByText("git pull --rebase origin swarm/agent-abcd1234"),
    ).toBeInTheDocument();
    // The preview stays visible for a retry.
    expect(screen.getByRole("button", { name: "Commit Only" })).toBeInTheDocument();

    const callsBefore = mockGitShipPreflight.mock.calls.length;
    await user.click(within(alert).getByRole("button", { name: "Refresh Preflight" }));
    expect(mockGitShipPreflight.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it("offers a fresh preflight, and no command to run, when the files changed", async () => {
    const user = userEvent.setup();
    const changed = KIND_CASES.find(({ error }) => error.kind === "changed");
    if (changed === undefined) throw new Error("no case for a change");
    mockGitStageCommit.mockRejectedValue(new ShipCommandError(changed.error));

    render(<ShipPanel workerId={WORKER_A} />);
    await user.click(await screen.findByRole("button", { name: "Commit Only" }));

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(changed.heading, { selector: "strong" })).toBeInTheDocument();
    expect(alert.querySelector("code")).toBeNull();
    const callsBefore = mockGitShipPreflight.mock.calls.length;
    await user.click(within(alert).getByRole("button", { name: "Refresh Preflight" }));
    expect(mockGitShipPreflight.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it("moves focus from Refresh Preflight to the spinner step, then to the preview", async () => {
    const user = userEvent.setup();
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockRejectedValue(new ShipCommandError(HOOK_FAILED));

    render(<ShipPanel workerId={WORKER_A} />);
    await user.click(await screen.findByRole("button", { name: "Commit Only" }));
    const refresh = await screen.findByRole("button", { name: "Refresh Preflight" });

    const next = Promise.withResolvers<ShipPreflight>();
    mockGitShipPreflight.mockReturnValue(next.promise);
    await user.click(refresh);
    expect(screen.getByRole("region", { name: "Ship Preflight" })).toHaveFocus();

    await act(async () => next.resolve(makePreflight()));
    expect(screen.getByRole("region", { name: "Ship Preview" })).toHaveFocus();
  });

  it("moves focus from Retry Preflight to the spinner step, then to the preview", async () => {
    const user = userEvent.setup();
    mockGitShipPreflight.mockRejectedValueOnce(new Error("task 7 panicked"));

    render(<ShipPanel workerId={WORKER_A} />);
    const retry = await screen.findByRole("button", { name: "Retry Preflight" });

    const next = Promise.withResolvers<ShipPreflight>();
    mockGitShipPreflight.mockReturnValue(next.promise);
    await user.click(retry);
    expect(screen.getByRole("region", { name: "Ship Preflight" })).toHaveFocus();

    await act(async () => next.resolve(makePreflight()));
    expect(screen.getByRole("region", { name: "Ship Preview" })).toHaveFocus();
  });

  it("moves focus from Ship Again to the spinner step, then to the preview", async () => {
    const user = userEvent.setup();
    await renderShipped(user);

    const next = Promise.withResolvers<ShipPreflight>();
    mockGitShipPreflight.mockReturnValue(next.promise);
    await user.click(await screen.findByRole("button", { name: "Ship Again" }));
    expect(screen.getByRole("region", { name: "Ship Preflight" })).toHaveFocus();

    await act(async () => next.resolve(makePreflight()));
    expect(screen.getByRole("region", { name: "Ship Preview" })).toHaveFocus();
  });

  it("leaves focus on a control outside the panel while the preview loads", async () => {
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    const outside = document.createElement("button");
    document.body.append(outside);
    onTestFinished(() => outside.remove());
    outside.focus();

    render(<ShipPanel workerId={WORKER_A} />);
    expect(await screen.findByRole("region", { name: "Ship Preview" })).toBeInTheDocument();
    expect(outside).toHaveFocus();
  });

  it("moves focus from Commit Only to the running step", async () => {
    const user = userEvent.setup();
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    const commit = Promise.withResolvers<never>();
    mockGitStageCommit.mockReturnValue(commit.promise);

    render(<ShipPanel workerId={WORKER_A} />);
    await user.click(await screen.findByRole("button", { name: "Commit Only" }));
    expect(await screen.findByRole("region", { name: "Ship In Progress" })).toHaveFocus();

    // An unsettled ship would block the next test's ship for the same worker.
    await act(async () => commit.reject(new ShipCommandError(HOOK_FAILED)));
  });

  it("gives Git Output and the remedy command a border under forced colours only", async () => {
    const user = userEvent.setup();
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue({
      sha: "deadbeefcafe0123",
      filesChanged: 1,
      insertions: 5,
      deletions: 1,
      seqFrom: 0,
      seqTo: 1,
      skipped: [],
    });
    mockGitPush.mockRejectedValue(new ShipCommandError(PUSH_REJECTED));

    render(<ShipPanel workerId={WORKER_A} />);
    await user.click(await screen.findByRole("button", { name: "Commit + Push" }));

    const alert = await screen.findByRole("alert");
    // Forced colours paint both grounds in the page colour, so the border is
    // their only edge there; the normal theme draws none.
    for (const box of [
      within(alert).getByRole("region", { name: "Git Output" }),
      within(alert).getByText("git pull --rebase origin swarm/agent-abcd1234"),
    ]) {
      expect(box).toHaveClass("forced-colors:border");
      expect(box.className.split(" ")).not.toContain("border");
    }
  });

  it("renders the <branch> placeholder for a branch name carrying shell metacharacters", async () => {
    const user = userEvent.setup();
    mockGitShipPreflight.mockResolvedValue(makePreflight({ branch: "w$(id);x" }));
    mockGitStageCommit.mockResolvedValue({
      sha: "deadbeefcafe0123",
      filesChanged: 1,
      insertions: 5,
      deletions: 1,
      seqFrom: 0,
      seqTo: 1,
      skipped: [],
    });
    mockGitPush.mockRejectedValue(new ShipCommandError(PUSH_REJECTED));

    render(<ShipPanel workerId={WORKER_A} />);
    await user.click(await screen.findByRole("button", { name: "Commit + Push" }));

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("git pull --rebase origin <branch>")).toBeInTheDocument();
  });

  // Git's or a hook's own text arrives in `output`, never in the lead: a bidi
  // control or an ANSI escape in it shows as a visible escape, never raw, and
  // each line keeps its own line, in monospace so its columns line up.
  // Tabs and newlines stay raw (TSV columns line up on 8-column stops), a
  // backslash stays single, and every invisible character is spelled and
  // marked, so nothing reorders or hides the text around it.
  it("shows the lead in body type and the output as code: raw tabs, single backslashes, invisibles spelled and marked", async () => {
    const user = userEvent.setup();
    const esc = String.fromCodePoint(0x1b);
    const rlo = String.fromCodePoint(0x202e);
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockRejectedValue(
      new ShipCommandError({
        ...HOOK_FAILED,
        output: `pre-commit: ${esc}[31mok${rlo} C:\\repo\npath\tline 2`,
      }),
    );

    render(<ShipPanel workerId={WORKER_A} />);
    await user.click(await screen.findByRole("button", { name: "Commit Only" }));

    const alert = await screen.findByRole("alert");
    expect(leadOf(alert)).toHaveClass("wrap-anywhere");
    expect(leadOf(alert).textContent).toBe(HOOK_FAILED.message);
    const output = within(alert).getByRole("region", { name: "Git Output" });
    expect(output.textContent).toBe(
      `${String.raw`pre-commit: \u001B[31mok\u202E C:\repo`}\npath\tline 2`,
    );
    expect(
      [...output.querySelectorAll("[data-escape]")].map((run) => run.getAttribute("title")),
    ).toEqual(["Invisible Character U+001B", "Invisible Character U+202E"]);
    expect(output.querySelector("pre")).toHaveClass(
      "font-mono",
      "[tab-size:8]",
      "whitespace-pre-wrap",
      "wrap-anywhere",
      "[text-indent:2ch_hanging_each-line]",
    );
    // Marked as a scroller; the house scrollbar itself is global (tokens.css).
    expect(output).toHaveClass("overflow-auto", "scroll-area");
  });

  // Each kind with a lead the backend really sends: the heading names the
  // kind, the lead shows as sent (its backticked runs as code, the backticks
  // dropped), and the Git Output region exists exactly when `output` does.
  it.each(KIND_CASES)(
    "shows $error.kind under its heading with its lead and output",
    async ({ heading, error, shown }) => {
      mockGitShipPreflight.mockRejectedValue(new ShipCommandError(error));

      render(<ShipPanel workerId={WORKER_A} />);

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveAttribute("data-kind", error.kind);
      expect(within(alert).getByText(heading, { selector: "strong" })).toBeInTheDocument();
      expect(leadOf(alert).textContent).toBe(shown);
      const region = within(alert).queryByRole("region", { name: "Git Output" });
      if (error.output === null) {
        expect(region).not.toBeInTheDocument();
      } else {
        expect(region?.textContent).toBe(error.output);
      }
    },
  );

  // The lead keeps commands, remotes and branches between backticks so the
  // wire text stays plain; the notice draws each run as code instead. Git
  // allows a backtick inside a branch name, so a run closes only at a
  // backtick followed by an ASCII space, the end, or a full stop or comma that
  // an ASCII space or the end follows.
  it.each([
    ["no run", NOTHING_TO_COMMIT_LEAD, [], NOTHING_TO_COMMIT_LEAD],
    ["one run", NO_REMOTE_LEAD, ["origin"], NO_REMOTE_LEAD.replaceAll("`", "")],
    ["two runs", IDENTITY_LEAD, ["user.name", "user.email"], IDENTITY_LEAD.replaceAll("`", "")],
    [
      "a branch holding a backtick",
      "Branch `release/v1`rc` Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
      ["release/v1`rc"],
      "Branch release/v1`rc Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
    ],
    // A full stop or comma inside the name does not close the run: one closes
    // it only when whitespace or the end follows.
    [
      "a branch holding a backtick and a full stop",
      "Branch `release/fix`.v2` Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
      ["release/fix`.v2"],
      "Branch release/fix`.v2 Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
    ],
    [
      "a branch holding a backtick and a comma",
      "Branch `feat`,x` Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
      ["feat`,x"],
      "Branch feat`,x Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.",
    ],
  ] as const)(
    "draws a lead with %s as text and code, without its backticks",
    async (_name, lead, runs, text) => {
      mockGitShipPreflight.mockRejectedValue(
        new ShipCommandError({ kind: "unknown", message: lead, remedy: null, output: null }),
      );

      render(<ShipPanel workerId={WORKER_A} />);

      const shown = leadOf(await screen.findByRole("alert"));
      expect([...shown.querySelectorAll("code")].map((code) => code.textContent)).toEqual(runs);
      expect(shown.textContent).toBe(text);
    },
  );

  it("shows a backtick without a partner as typed", async () => {
    // The authentication lead with its closing backtick removed: no lead the backend
    // sends has an unmatched one, so this pins the splitter itself.
    const lead = "Git Could Not Authenticate With `origin.";
    mockGitShipPreflight.mockRejectedValue(
      new ShipCommandError({ kind: "authExpired", message: lead, remedy: null, output: null }),
    );

    render(<ShipPanel workerId={WORKER_A} />);

    const shown = leadOf(await screen.findByRole("alert"));
    expect(shown.querySelector("code")).toBeNull();
    expect(shown.textContent).toBe(lead);
  });

  it("escapes an invisible character inside a lead's code run", async () => {
    const rlo = String.fromCodePoint(0x202e);
    mockGitShipPreflight.mockRejectedValue(
      new ShipCommandError({
        kind: "invalidBranch",
        message: `Branch \`ma${rlo}in\` Is Protected, And Ship Never Pushes To It Directly — Check Out A Worker Branch, Then Refresh Preflight.`,
        remedy: null,
        output: null,
      }),
    );

    render(<ShipPanel workerId={WORKER_A} />);

    const shown = leadOf(await screen.findByRole("alert"));
    expect(shown.querySelector("code")?.textContent).toBe(String.raw`ma\u202Ein`);
    expect(shown.textContent).not.toContain(rlo);
  });

  // A failure that is not a typed ShipError.
  it("shows an untyped failure under Ship Failed with the request-failed lead and its text as Git Output", async () => {
    mockGitShipPreflight.mockRejectedValue(new Error("task 7 panicked"));

    render(<ShipPanel workerId={WORKER_A} />);

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Ship Failed", { selector: "strong" })).toBeInTheDocument();
    expect(leadOf(alert).textContent).toBe(
      "The Ship Request Failed, And Ship Cannot Tell Whether Git Ran — Refresh Preflight To See What Landed, Then Ship Again.",
    );
    expect(within(alert).getByRole("region", { name: "Git Output" }).textContent).toBe(
      "task 7 panicked",
    );
  });

  // The daemon's receipt says the ship failed but carries no error.
  it("shows a receipt that failed without an error under Ship Failed with the daemon's no-reason lead", async () => {
    const user = userEvent.setup();
    const { RpcConnectionLostError } = await import("#lib/transport");
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockResolvedValue({
      sha: "deadbeefcafe0123",
      filesChanged: 1,
      insertions: 5,
      deletions: 1,
      seqFrom: 0,
      seqTo: 1,
      skipped: [],
    });
    mockGitPush.mockImplementation(async (workerId: string, shipId: string) => {
      emit("ship_settled", { shipId, workerId, status: "error", error: null });
      throw new RpcConnectionLostError("git_push");
    });

    render(<ShipPanel workerId={WORKER_A} />);
    await user.click(await screen.findByRole("button", { name: "Commit + Push" }));

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Ship Failed", { selector: "strong" })).toBeInTheDocument();
    expect(leadOf(alert).textContent).toBe(
      "The Daemon Reported The Ship Failed Without Saying Why — Refresh Preflight To See What Landed.",
    );
    expect(within(alert).queryByRole("region", { name: "Git Output" })).not.toBeInTheDocument();
  });

  // A failed flow with no error at all (useShip never produces one,
  // so the hook is stubbed for this case).
  it("shows a failure with no error under Ship Failed with the panel's own lead and no output", async () => {
    const actual = await vi.importActual<typeof import("#hooks/useShip")>("#hooks/useShip");
    using _ = vi.mocked(useShip).mockImplementation((workerId) => ({
      ...actual.useShip(workerId),
      state: "failed",
      error: null,
    }));

    render(<ShipPanel workerId={WORKER_A} />);

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Ship Failed", { selector: "strong" })).toBeInTheDocument();
    expect(leadOf(alert).textContent).toBe(
      "The Ship Failed Without Saying Why — Refresh Preflight To See What Landed.",
    );
    expect(within(alert).queryByRole("region", { name: "Git Output" })).not.toBeInTheDocument();
  });

  // A hook that prints thousands of short lines must not push the heading and
  // Refresh Preflight thousands of rows apart: the output scrolls on its own.
  it("bounds a long output's height, leaving its tab stop to the overflow observer", async () => {
    const user = userEvent.setup();
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockRejectedValue(
      new ShipCommandError({ ...HOOK_FAILED, output: "x\n".repeat(4096).trim() }),
    );

    render(<ShipPanel workerId={WORKER_A} />);
    await user.click(await screen.findByRole("button", { name: "Commit Only" }));

    const alert = await screen.findByRole("alert");
    const output = within(alert).getByRole("region", { name: "Git Output" });
    expect(output).toHaveClass("max-h-60", "overflow-auto", "-outline-offset-2");
    // React sets no tabindex: the ResizeObserver makes the block a tab stop
    // only while it scrolls (jsdom lays nothing out; the browser suite measures it).
    expect(output).not.toHaveAttribute("tabindex");
  });

  it("keeps a CRLF line ending of the output as one line break", async () => {
    const user = userEvent.setup();
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockRejectedValue(
      new ShipCommandError({ ...HOOK_FAILED, output: "one\r\ntwo\rthree" }),
    );

    render(<ShipPanel workerId={WORKER_A} />);
    await user.click(await screen.findByRole("button", { name: "Commit Only" }));

    const alert = await screen.findByRole("alert");
    const output = within(alert).getByRole("region", { name: "Git Output" });
    // The CRLF stays raw; only the lone carriage return is spelled.
    expect(output.textContent).toBe(`one\r\ntwo${String.raw`\r`}three`);
    expect(output.querySelector("[data-escape]")).toHaveAttribute(
      "title",
      "Carriage Return U+000D",
    );
  });

  // The notice scrolls into view whatever holds focus, and takes focus
  // only when focus was lost (the browser suite measures where it lands).
  it("scrolls a failure into view without taking focus from a control outside the panel", async () => {
    const user = userEvent.setup();
    const commit = Promise.withResolvers<never>();
    mockGitShipPreflight.mockResolvedValue(makePreflight());
    mockGitStageCommit.mockReturnValue(commit.promise);
    using scroll = vi.spyOn(Element.prototype, "scrollIntoView");

    render(
      <>
        <button type="button">Outside</button>
        <ShipPanel workerId={WORKER_A} />
      </>,
    );
    await user.click(await screen.findByRole("button", { name: "Commit Only" }));
    const outside = screen.getByRole("button", { name: "Outside" });
    outside.focus();
    await act(async () => {
      commit.reject(new ShipCommandError(HOOK_FAILED));
    });

    const alert = await screen.findByRole("alert");
    expect(outside).toHaveFocus();
    expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
    expect(scroll.mock.contexts[0]).toBe(alert);
    expect(alert).toHaveClass("scroll-mb-4");
  });

  // Both notice pills draw in the --color-fg tone instead of fg-dim.
  it("puts Refresh Preflight and Copy Git Output side by side in the --color-fg tone", async () => {
    mockGitShipPreflight.mockRejectedValue(new ShipCommandError(HOOK_FAILED));

    render(<ShipPanel workerId={WORKER_A} />);

    const alert = await screen.findByRole("alert");
    const refresh = within(alert).getByRole("button", { name: "Retry Preflight" });
    const copy = within(alert).getByText("Copy Git Output").closest("button");
    expect(copy?.parentElement).toBe(refresh.parentElement);
    expect(alert.lastElementChild).toBe(refresh.parentElement);
    for (const pill of [refresh, copy]) {
      expect(pill).toHaveClass("[--pill-tone:var(--color-fg)]");
      expect(pill).toHaveAttribute("data-size", "md");
    }
  });

  it("offers Copy Git Output only when there is output", async () => {
    mockGitShipPreflight.mockRejectedValue(
      new ShipCommandError({
        kind: "noRemote",
        message: NO_REMOTE_LEAD,
        remedy: null,
        output: null,
      }),
    );

    render(<ShipPanel workerId={WORKER_A} />);

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("button", { name: "Retry Preflight" })).toHaveClass(
      "[--pill-tone:var(--color-fg)]",
    );
    expect(within(alert).queryByText("Copy Git Output")).not.toBeInTheDocument();
  });

  /**
   * Renders a failure whose output is `output`, then hands the timeouts to a
   * clock that moves only when the test moves it (the notice is found on the
   * real one). Returns the notice, the status region and a click that lets
   * the clipboard write settle. The clicks are `fireEvent`'s: user-event's
   * async wrapper waits on a real 0 ms timeout that this clock never fires.
   */
  async function renderCopyable(output: string) {
    // Installs user-event's clipboard stub on `navigator`.
    userEvent.setup();
    mockGitShipPreflight.mockRejectedValue(new ShipCommandError({ ...HOOK_FAILED, output }));
    render(<ShipPanel workerId={WORKER_A} />);
    const alert = await screen.findByRole("alert");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const click = async (label: string): Promise<void> => {
      fireEvent.click(within(alert).getByText(label));
      await act(async () => {});
    };
    return { alert, status: screen.getByRole("status"), click };
  }

  /** Whether the Copy Git Output pill reads Copied, and the status region says so. */
  function expectCopied(alert: HTMLElement, status: HTMLElement, copied: boolean): void {
    expect(within(alert).getByText("Copied").classList.contains("invisible")).toBe(!copied);
    expect(within(alert).getByText("Copy Git Output").classList.contains("invisible")).toBe(copied);
    expect(status.textContent).toBe(copied ? "Git Output Copied." : "");
  }

  // The output exactly as received, not the spelled text the block shows.
  it("copies the output as received, says Copied for 2 s, then reverts", async () => {
    const rlo = String.fromCodePoint(0x202e);
    const output = `C:\\Users\\dev\tline 1\n${rlo}txt.exe`;
    const { alert, status, click } = await renderCopyable(output);
    // The live region exists, empty, outside the alert before anything is copied.
    expect(alert).not.toContainElement(status);
    expectCopied(alert, status, false);

    await click("Copy Git Output");

    expect(await navigator.clipboard.readText()).toBe(output);
    expectCopied(alert, status, true);
    act(() => vi.advanceTimersByTime(1999));
    expectCopied(alert, status, true);
    act(() => vi.advanceTimersByTime(1));
    expectCopied(alert, status, false);
  });

  it("restarts the 2 s on a second copy inside them", async () => {
    const { alert, status, click } = await renderCopyable("pre-commit: lint failed");

    await click("Copy Git Output");
    act(() => vi.advanceTimersByTime(1500));
    expectCopied(alert, status, true);
    await click("Copied");

    // 3499 ms after the first copy, 1999 ms after the second.
    act(() => vi.advanceTimersByTime(1999));
    expectCopied(alert, status, true);
    act(() => vi.advanceTimersByTime(1));
    expectCopied(alert, status, false);
  });

  it("says so in an error toast when the clipboard refuses the copy", async () => {
    const user = userEvent.setup();
    mockGitShipPreflight.mockRejectedValue(new ShipCommandError(HOOK_FAILED));
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));

    render(<ShipPanel workerId={WORKER_A} />);
    const alert = await screen.findByRole("alert");
    await user.click(within(alert).getByText("Copy Git Output"));

    await vi.waitFor(() => {
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        "Could Not Copy The Git Output — Select It In The Notice And Copy It.",
      );
    });
    expect(within(alert).getByText("Copied")).toHaveClass("invisible");
    expect(screen.getByRole("status")).toHaveTextContent("");
  });

  it("offers Retry Preflight when preflight itself failed", async () => {
    const user = userEvent.setup();
    mockGitShipPreflight
      .mockRejectedValueOnce(
        new ShipCommandError({
          kind: "noWorktree",
          message: NO_WORKTREE_LEAD,
          remedy: null,
          output: null,
        }),
      )
      .mockResolvedValueOnce(makePreflight());

    render(<ShipPanel workerId={WORKER_A} />);
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("No Worktree To Ship")).toBeInTheDocument();

    await user.click(within(alert).getByRole("button", { name: "Retry Preflight" }));
    expect(await screen.findByRole("button", { name: "Commit Only" })).toBeInTheDocument();
  });

  it("shows the receipt and re-opens the compare page through the opener plugin", async () => {
    const user = userEvent.setup();
    const receipt = await renderShipped(user);

    expect(within(receipt).getByText("Shipped")).toBeInTheDocument();
    expect(within(receipt).getByText("deadbeefcafe")).toBeInTheDocument();
    // The auto-open after settling.
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(COMPARE_URL);

    await user.click(within(receipt).getByRole("button", { name: "Open Compare Page" }));
    expect(openUrl).toHaveBeenCalledTimes(2);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("shows a pushed ref carrying a bidi control as escaped data", async () => {
    const user = userEvent.setup();
    const receipt = await renderShipped(user, "origin/swarm/a\u202Eb\u200B");

    expect(within(receipt).getByText(String.raw`origin/swarm/a\u202Eb\u200B`)).toBeInTheDocument();
  });

  it("opens the compare page in a browser tab, not the opener plugin, without the Tauri bridge", async () => {
    vi.unstubAllGlobals();
    using open = vi.spyOn(window, "open").mockReturnValue(null);
    const user = userEvent.setup();
    const receipt = await renderShipped(user);
    await user.click(within(receipt).getByRole("button", { name: "Open Compare Page" }));

    expect(open).toHaveBeenCalledWith(COMPARE_URL, "_blank", "noopener,noreferrer");
    // Without the bridge useShip never auto-opens, so the plugin stays uncalled.
    expect(openUrl).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("moves focus to the receipt when the ship button that started the flow unmounts", async () => {
    const user = userEvent.setup();
    const receipt = await renderShipped(user);

    expect(receipt).toHaveFocus();
  });

  it("surfaces a receipt opener rejection as a Title Case error toast instead of an unhandled rejection", async () => {
    const user = userEvent.setup();
    const receipt = await renderShipped(user);
    vi.mocked(openUrl).mockRejectedValueOnce(new Error("no default browser configured"));

    await user.click(within(receipt).getByRole("button", { name: "Open Compare Page" }));

    await vi.waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        "Could Not Open The Compare Page: no default browser configured",
      );
    });
  });

  it("escapes the opener's error in the receipt's error toast", async () => {
    const user = userEvent.setup();
    const receipt = await renderShipped(user);
    vi.mocked(openUrl).mockRejectedValueOnce(new Error("no\u202E\nbrowser"));

    await user.click(within(receipt).getByRole("button", { name: "Open Compare Page" }));

    await vi.waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        String.raw`Could Not Open The Compare Page: no\u202E\nbrowser`,
      );
    });
  });
});
