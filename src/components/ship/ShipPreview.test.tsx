import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShipPreview } from "#components/ship/ShipPreview";

/** `true` makes the active transport report no webview AI chat (the `build:web` page). */
const web = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  hasCapability: () => !web.on,
}));

import type { CausalTurn, ShipContext, ShipPreflight } from "#store/types";

function makePreflight(overrides: Partial<ShipPreflight> = {}): ShipPreflight {
  return {
    workerId: "11111111-2222-3333-8444-555555555555",
    branch: "swarm/agent-abcd1234",
    baseBranch: "main",
    remote: "https://github.com/example/repo.git",
    host: "github.com",
    hostSupportsCompare: true,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: ["src/main.rs"],
    untracked: ["notes.env"],
    skipped: [{ path: "notes.env", reason: "Skipped — Looks Like A Credential" }],
    diffStat: { filesChanged: 2, insertions: 10, deletions: 3 },
    canShip: true,
    blockers: [],
    ...overrides,
  };
}

function makeTurn(overrides: Partial<CausalTurn> = {}): CausalTurn {
  return {
    turnId: "t1",
    status: "ok",
    toolCalls: [{ seq: 11, name: "Write", target: "src/lib.rs", ok: true }],
    ...overrides,
  };
}

function makeContext(overrides: Partial<ShipContext> = {}): ShipContext {
  return {
    workerId: "11111111-2222-3333-8444-555555555555",
    seqFrom: 9,
    seqTo: 14,
    turns: [makeTurn()],
    commits: [],
    omittedTurnCount: 0,
    eventsTruncated: false,
    hasUncapturedWebviewActivity: false,
    ...overrides,
  };
}

function renderPreview(overrides: Partial<React.ComponentProps<typeof ShipPreview>> = {}) {
  const props: React.ComponentProps<typeof ShipPreview> = {
    preflight: makePreflight(),
    message: "feat: add feature",
    onMessageChange: vi.fn(),
    mode: "all",
    onModeChange: vi.fn(),
    onCommitOnly: vi.fn(),
    onCommitAndPush: vi.fn(),
    onCommitPushAndOpenCompare: vi.fn(),
    context: makeContext(),
    contextState: "ready",
    onRetryContext: vi.fn(),
    aiProse: null,
    onAiProseChange: vi.fn(),
    aiProseState: "idle",
    aiProseError: null,
    onRegenerateProse: vi.fn(),
    ...overrides,
  };
  render(<ShipPreview {...props} />);
  return props;
}

describe("ShipPreview — Branch row", () => {
  it("carries the comma on the base branch before the remote host", () => {
    renderPreview();
    expect(screen.getByText("main,")).toBeInTheDocument();
    expect(screen.getByText("github.com")).toHaveAttribute(
      "title",
      "https://github.com/example/repo.git",
    );
  });

  it("moves the arrow, the base branch and the host as one unit", () => {
    renderPreview();
    const target = screen.getByText("→").parentElement;
    expect(target).toHaveClass("whitespace-nowrap", "shrink-0");
    expect(screen.getByText("main,").parentElement).toBe(target);
    expect(screen.getByText("github.com").parentElement).toBe(target);
  });

  it("lets the branch name give way while the state pills keep their width", () => {
    renderPreview({ preflight: makePreflight({ ahead: 1, behind: 2 }) });
    // The visible label may ellipsize; the title keeps the whole name.
    const branch = screen.getByText("swarm/agent-abcd1234").closest(".swarm-pill");
    expect(branch).toHaveAttribute("title", "swarm/agent-abcd1234");
    expect(branch).toHaveClass("min-w-0");
    expect(branch?.parentElement).toHaveClass("flex-wrap");
    for (const state of ["1 Unpushed Commit", "2 Commits Behind"]) {
      expect(screen.getByText(state).closest(".swarm-pill")).toHaveClass("shrink-0");
    }
  });

  it("drops the comma when there is no remote", () => {
    renderPreview({ preflight: makePreflight({ remote: null, host: null }) });
    expect(screen.getByText("main")).toBeInTheDocument();
    expect(screen.queryByText("github.com")).not.toBeInTheDocument();
  });
});

describe("ShipPreview — Causal Record section", () => {
  it("renders the seq range, turn count, and a tool-call row for a populated context", () => {
    renderPreview();

    expect(screen.getByText("9..14,")).toBeInTheDocument();
    expect(screen.getByText("1 Turn")).toBeInTheDocument();
    expect(screen.getByText("Write")).toBeInTheDocument();
    expect(screen.getByText("src/lib.rs")).toBeInTheDocument();
    expect(screen.getByText("OK")).toBeInTheDocument();
  });

  it("renders a distinct loading state while context is null, never an empty table", () => {
    renderPreview({ context: null, contextState: "loading" });

    expect(screen.getByText("Loading Causal Record…")).toBeInTheDocument();
    expect(screen.queryByText("Causal Record Unavailable For This Range")).not.toBeInTheDocument();
  });

  // ── DIRECTIVE: the empty-range honest degradation ───────────────────
  it("renders the honest unavailable message for a genuinely empty range, distinct from the loading state", () => {
    renderPreview({ context: makeContext({ turns: [] }) });

    expect(
      screen.getByText(/Causal Record Unavailable For This Range — No Recorded Agent Turns\./),
    ).toBeInTheDocument();
    expect(screen.queryByText("Loading Causal Record…")).not.toBeInTheDocument();
  });

  it("escapes bidi controls in an agent-supplied target", () => {
    renderPreview({
      context: makeContext({
        turns: [
          makeTurn({
            toolCalls: [{ seq: 5, name: "Bash", target: "echo \u202Etxt.exe", ok: true }],
          }),
        ],
      }),
    });

    expect(screen.getByText("echo \\u202Etxt.exe")).toHaveAttribute("title", "echo \\u202Etxt.exe");
  });

  it("surfaces an omitted-turn-count warning honestly rather than silently truncating", () => {
    renderPreview({ context: makeContext({ omittedTurnCount: 5 }) });

    expect(
      screen.getByText("Showing The Most Recent 1 Turn In This Range — Older Turns Omitted."),
    ).toBeInTheDocument();
  });

  // ── DIRECTIVE: the SQL-level truncation disclosure ──
  it("surfaces the same truncation disclosure when the fetch itself was capped, not just when turns were", () => {
    renderPreview({ context: makeContext({ omittedTurnCount: 0, eventsTruncated: true }) });

    expect(
      screen.getByText("Showing The Most Recent 1 Turn In This Range — Older Turns Omitted."),
    ).toBeInTheDocument();
  });

  // ── DIRECTIVE: "did nothing" vs. "structurally invisible" ──
  it("renders the webview-chat-path message instead of 'did nothing' when the worker had uncaptured webview activity", () => {
    renderPreview({
      context: makeContext({ turns: [], hasUncapturedWebviewActivity: true }),
    });

    expect(
      screen.getByText(
        "This Worker's Activity Is Not Captured In The Causal Record (Webview Chat Path).",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No Recorded Agent Turns/)).not.toBeInTheDocument();
  });

  it("renders an Error badge and an em-dash target for a failed, target-less tool call", () => {
    renderPreview({
      context: makeContext({
        turns: [makeTurn({ toolCalls: [{ seq: 5, name: "Read", target: null, ok: false }] })],
      }),
    });

    expect(screen.getByText("Read")).toBeInTheDocument();
    expect(screen.getByText("Error")).toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();
  });

  it("does not call a turn that a person stopped a failure", () => {
    renderPreview({
      context: makeContext({
        turns: [
          makeTurn({ status: "error", cancelled: true }),
          makeTurn({ turnId: "t2", status: "error" }),
        ],
      }),
    });
    expect(screen.getByText("1 (Stopped)")).toBeInTheDocument();
    expect(screen.getByText("2 (Failed)")).toBeInTheDocument();
  });

  it("renders a Pending badge for a tool call with no observed result yet", () => {
    renderPreview({
      context: makeContext({
        turns: [makeTurn({ toolCalls: [{ seq: 5, name: "Bash", target: "pnpm test", ok: null }] })],
      }),
    });

    expect(screen.getByText("Pending")).toBeInTheDocument();
  });
});

describe("ShipPreview — AI prose section", () => {
  afterEach(() => {
    web.on = false;
  });

  it("disables Generate with the reason when the transport has no webview AI chat", async () => {
    web.on = true;
    const user = userEvent.setup();
    const props = renderPreview({ aiProse: null, aiProseState: "idle" });

    const button = screen.getByRole("button", { name: "Generate" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("Available In The Desktop App Only");
    expect(
      screen.getByLabelText("What Changed / Why (AI-Generated, Editable)"),
    ).not.toHaveAttribute("placeholder", expect.stringContaining("Click Generate"));
    await user.click(button);
    expect(props.onRegenerateProse).not.toHaveBeenCalled();
  });

  it("ends a failure reason that already ends in a period with a single period", () => {
    renderPreview({
      aiProseState: "failed",
      aiProseError: "Remote Access To Secret-Shaped Config Keys Is Denied.",
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/Is Denied\.$/);
    expect(screen.getByRole("alert")).not.toHaveTextContent("..");
  });

  it("shows a Generate label before any prose has been produced", () => {
    renderPreview({ aiProse: null, aiProseState: "idle" });
    expect(screen.getByText("Generate")).toBeInTheDocument();
  });

  it("shows a Regenerate label once prose exists and regenerates on click", async () => {
    const user = userEvent.setup();
    const props = renderPreview({ aiProse: "This change adds a helper.", aiProseState: "ready" });
    expect(screen.getByText("Regenerate")).toBeInTheDocument();
    expect(screen.getByDisplayValue("This change adds a helper.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Regenerate" }));
    expect(props.onRegenerateProse).toHaveBeenCalledOnce();
  });

  it("marks the generate button busy, keeps it focusable and ignores clicks while in flight", async () => {
    const user = userEvent.setup();
    const props = renderPreview({ aiProseState: "generating" });
    const button = screen.getByRole("button", { name: "Generating…" });
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("Generating Summary…")).toHaveAttribute("role", "status");

    await user.click(button);
    expect(props.onRegenerateProse).not.toHaveBeenCalled();
  });

  it("appends the reason a generation failed", () => {
    renderPreview({
      aiProseState: "failed",
      aiProseError: "API Key Not Configured — Add It In Settings",
    });
    expect(
      screen.getByText(/Still Works\. API Key Not Configured — Add It In Settings\./),
    ).toBeInTheDocument();
  });

  it("escapes a bidi override in the reason a generation failed", () => {
    renderPreview({ aiProseState: "failed", aiProseError: "x\u202Ey" });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(String.raw`Still Works. x\u202Ey.`);
    expect(alert.textContent).not.toContain("\u202E");
  });

  it("surfaces a failure message without blocking the rest of the preview from rendering", () => {
    renderPreview({ aiProseState: "failed" });
    expect(
      screen.getByText(/Generation Failed — Shipping With The Causal Record Alone Still Works\./),
    ).toBeInTheDocument();
    // The rest of the preview (actions) is still present — a prose
    // failure never disables shipping.
    expect(screen.getByText("Commit Only")).toBeInTheDocument();
  });

  it("disables the generate button while context hasn't loaded yet", () => {
    renderPreview({ context: null, contextState: "loading", aiProseState: "idle" });
    expect(screen.getByText("Generate").closest("button")).toBeDisabled();
  });
});

describe("ShipPreview — Causal Record load failure", () => {
  it("says the record could not be loaded (never an endless loading state) and offers a retry", async () => {
    const user = userEvent.setup();
    const props = renderPreview({ context: null, contextState: "failed" });

    expect(screen.getByText("Causal Record Could Not Be Loaded.")).toBeInTheDocument();
    expect(screen.queryByText("Loading Causal Record…")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(props.onRetryContext).toHaveBeenCalledOnce();
  });
});

describe("ShipPreview — ship action gating", () => {
  const actionNames = ["Commit Only", "Commit + Push", "Commit + Push + Open Compare Page"];

  it("enables all three actions for a shippable preflight and a non-empty message, each wired to its own handler", async () => {
    const user = userEvent.setup();
    const props = renderPreview();

    for (const name of actionNames) {
      expect(screen.getByRole("button", { name })).toBeEnabled();
    }
    await user.click(screen.getByRole("button", { name: "Commit Only" }));
    await user.click(screen.getByRole("button", { name: "Commit + Push" }));
    await user.click(screen.getByRole("button", { name: "Commit + Push + Open Compare Page" }));
    expect(props.onCommitOnly).toHaveBeenCalledOnce();
    expect(props.onCommitAndPush).toHaveBeenCalledOnce();
    expect(props.onCommitPushAndOpenCompare).toHaveBeenCalledOnce();
  });

  it("renders blockers as an alert and disables every action when preflight says it can't ship", () => {
    renderPreview({
      preflight: makePreflight({
        canShip: false,
        blockers: ["Worker Is On The Primary Checkout."],
      }),
    });

    expect(
      within(screen.getByRole("alert")).getByText("Worker Is On The Primary Checkout."),
    ).toBeInTheDocument();
    for (const name of actionNames) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
  });

  it("disables every action while the commit message is blank", () => {
    renderPreview({ message: "   \n " });
    for (const name of actionNames) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
  });

  it("disables only the compare action for a non-GitHub remote, and says why", () => {
    renderPreview({ preflight: makePreflight({ hostSupportsCompare: false }) });

    expect(screen.getByRole("button", { name: "Commit Only" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Commit + Push" })).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Commit + Push + Open Compare Page" }),
    ).toBeDisabled();
    expect(screen.getByText("Compare Links Require A GitHub Remote")).toBeInTheDocument();
  });

  it("labels each action with only the commands that action runs", () => {
    renderPreview();
    const commit = "Will Run: git add (Every File Not Skipped), git commit";
    const push = `${commit}, git push origin <commit>:refs/heads/<branch>, git branch --set-upstream-to=origin/<branch>`;
    expect(screen.getByText(commit)).toBeInTheDocument();
    expect(screen.getByText(push)).toBeInTheDocument();
    expect(screen.getByText(`${push}, Open Compare Page`)).toBeInTheDocument();
  });
});

describe("ShipPreview — preview details and editing", () => {
  it("lists each changed file once, with its skip reason, and pluralizes the counts", () => {
    renderPreview({
      preflight: makePreflight({ ahead: 1, behind: 2, staged: ["src/main.rs"] }),
    });

    const files = within(screen.getByRole("list", { name: "Changed Files" })).getAllByRole(
      "listitem",
    );
    expect(files.map((item) => item.textContent)).toEqual([
      "src/main.rs",
      "notes.envSkipped — Looks Like A Credential",
    ]);
    expect(screen.getByText("2 Files")).toBeInTheDocument();
    expect(screen.getByText("1 Unpushed Commit")).toBeInTheDocument();
    expect(screen.getByText("2 Commits Behind")).toBeInTheDocument();
  });

  it("lists only the staged files in staged mode", () => {
    renderPreview({
      mode: "staged",
      preflight: makePreflight({
        staged: ["src/lib.rs"],
        unstaged: ["src/main.rs"],
        untracked: [".env"],
        skipped: [],
      }),
    });
    const files = within(screen.getByRole("list", { name: "Changed Files" })).getAllByRole(
      "listitem",
    );
    expect(files.map((item) => item.textContent)).toEqual(["src/lib.rs"]);
  });

  it("shows a changed file's path as a path, and the branch as free text", () => {
    renderPreview({
      preflight: makePreflight({
        branch: String.raw`swarm\agent`,
        unstaged: ["src\\lib\\a\u202Eb.rs"],
        untracked: [],
        skipped: [],
      }),
    });

    const shown = String.raw`src\lib\a\u202Eb.rs`;
    expect(screen.getByText(shown)).toHaveAttribute("title", shown);
    const branch = screen.getByText(String.raw`swarm\\agent`);
    expect(branch.closest("[title]")).toHaveAttribute("title", String.raw`swarm\\agent`);
  });

  it("offers the staging-mode toggle only when files are pre-staged, reporting the choice", async () => {
    const user = userEvent.setup();
    const props = renderPreview({ preflight: makePreflight({ staged: ["src/main.rs"] }) });

    expect(screen.getByRole("radio", { name: "All Changes" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Already Staged" })).not.toBeChecked();
    await user.click(screen.getByRole("radio", { name: "Already Staged" }));
    expect(props.onModeChange).toHaveBeenCalledExactlyOnceWith("staged");
  });

  // Each pill shows one inline SVG mark in the pill's own colour between the
  // radio and its label: a check in the selected pill, a ring in the other.
  it("shows a hidden SVG mark in both staging pills, a check in the selected one and a ring in the other", () => {
    renderPreview({ preflight: makePreflight({ staged: ["src/main.rs"] }) });

    const mark = (name: string): SVGSVGElement => {
      const radio = screen.getByRole("radio", { name });
      const svg = radio.nextElementSibling;
      if (!(svg instanceof SVGSVGElement))
        throw new Error(`${name} has no SVG mark after its radio`);
      expect(svg.nextElementSibling).toHaveClass("swarm-pill-label");
      expect(svg.nextElementSibling).toHaveTextContent(name);
      return svg;
    };
    const all = mark("All Changes");
    const staged = mark("Already Staged");
    for (const svg of [all, staged]) {
      expect(svg).toHaveAttribute("aria-hidden", "true");
      expect(svg).toHaveAttribute("viewBox", "0 0 10 10");
      expect(svg).toHaveAttribute("stroke", "currentColor");
    }
    expect(all.querySelector("path")).toHaveAttribute("d", "M1.75 5.25 4 7.5 8.25 2.75");
    expect(all.querySelector("circle")).toBeNull();
    expect(staged.querySelector("circle")).toHaveAttribute("r", "3");
    expect(staged.querySelector("path")).toBeNull();
  });

  it("moves the staging mode with the arrow keys", async () => {
    const user = userEvent.setup();
    const props = renderPreview({ preflight: makePreflight({ staged: ["src/main.rs"] }) });

    screen.getByRole("radio", { name: "All Changes" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(props.onModeChange).toHaveBeenCalledExactlyOnceWith("staged");
  });

  it("keeps the staging-mode toggle in staged mode once the index is empty, so All Changes can be picked", async () => {
    const user = userEvent.setup();
    const props = renderPreview({ mode: "staged", preflight: makePreflight({ staged: [] }) });
    expect(screen.getByRole("radio", { name: "Already Staged" })).toBeChecked();
    await user.click(screen.getByRole("radio", { name: "All Changes" }));
    expect(props.onModeChange).toHaveBeenCalledExactlyOnceWith("all");
  });

  it("hides the staging-mode toggle in all mode when nothing is pre-staged", () => {
    renderPreview();
    expect(screen.queryByRole("radio", { name: "Already Staged" })).not.toBeInTheDocument();
  });

  it("gives both text areas a visible label and reports edits", async () => {
    const user = userEvent.setup();
    const props = renderPreview({ message: "" });

    await user.type(screen.getByLabelText("Commit Message"), "x");
    expect(props.onMessageChange).toHaveBeenLastCalledWith("x");

    await user.type(screen.getByLabelText("What Changed / Why (AI-Generated, Editable)"), "y");
    expect(props.onAiProseChange).toHaveBeenLastCalledWith("y");
  });

  it("marks every scroller as a house scroller with scroll-area", () => {
    renderPreview();

    for (const scroller of [
      screen.getByRole("list", { name: "Changed Files" }),
      screen.getByLabelText("Commit Message"),
      screen.getByLabelText("What Changed / Why (AI-Generated, Editable)"),
      screen.getByRole("region", { name: "Causal Record Tool Calls" }),
    ]) {
      expect(scroller).toHaveClass("scroll-area");
    }
  });
});

describe("ShipPreview — agent-controlled names", () => {
  it("escapes bidi controls and newlines in paths and the branch", () => {
    renderPreview({
      preflight: makePreflight({
        branch: "swarm/agent-\u202Efdp",
        staged: ["notes\u202Efdp.sh"],
        unstaged: ["a\nb.rs"],
        untracked: [],
        skipped: [],
      }),
    });
    const files = screen.getByRole("list", { name: "Changed Files" });
    expect(files).toHaveTextContent("notes\\u202Efdp.sh");
    expect(within(files).getByTitle("notes\\u202Efdp.sh")).toBeInTheDocument();
    expect(files).toHaveTextContent("a\\nb.rs");
    expect(files.textContent).not.toContain("\u202E");
    expect(screen.getByText("swarm/agent-\\u202Efdp")).toBeInTheDocument();
  });

  it("names the staging-mode group by its heading", () => {
    renderPreview({ preflight: makePreflight({ staged: ["src/main.rs"] }) });
    const group = screen.getByRole("group", { name: "Staging Mode" });
    expect(within(group).getByRole("radio", { name: /All Changes/ })).toBeInTheDocument();
    expect(within(group).getByRole("radio", { name: /Already Staged/ })).toBeInTheDocument();
  });

  it("escapes control characters in a blocker, inside its code run too", () => {
    const rlo = String.fromCodePoint(0x202e);
    renderPreview({
      preflight: makePreflight({ canShip: false, blockers: [`Branch \`a${rlo}b\` Is Protected`] }),
    });
    const blocker = screen.getByRole("alert").firstElementChild;
    expect(blocker?.querySelector("code")?.textContent).toBe(String.raw`a\u202Eb`);
    expect(blocker?.textContent).toBe(String.raw`Branch a\u202Eb Is Protected`);
  });

  // The backend's preflight blockers (git/ship/preflight.rs, mod.rs) name a
  // branch or remote between backticks; the list draws each as code and
  // drops the backticks, as the failure notice does.
  it.each([
    [
      "Branch `main` Is Protected \u2014 Ship Refuses To Push Directly To It.",
      ["main"],
      "Branch main Is Protected \u2014 Ship Refuses To Push Directly To It.",
    ],
    [
      "Branch `x` Is The Same As The Base Branch \u2014 Nothing To Compare.",
      ["x"],
      "Branch x Is The Same As The Base Branch \u2014 Nothing To Compare.",
    ],
    [
      "No `origin` Remote Configured \u2014 Add One Before Shipping.",
      ["origin"],
      "No origin Remote Configured \u2014 Add One Before Shipping.",
    ],
    [
      "Remote `origin` Has 2 Push URLs \u2014 Git Pushes To All Of Them.",
      ["origin"],
      "Remote origin Has 2 Push URLs \u2014 Git Pushes To All Of Them.",
    ],
  ])("draws a blocker's backticked run as code: %s", (sent, runs, shown) => {
    renderPreview({ preflight: makePreflight({ canShip: false, blockers: [sent] }) });
    const blocker = screen.getByRole("alert").firstElementChild;
    expect([...(blocker?.querySelectorAll("code") ?? [])].map((code) => code.textContent)).toEqual(
      runs,
    );
    expect(blocker?.textContent).toBe(shown);
  });
});

describe("ShipPreview — tool-call names", () => {
  it("escapes bidi controls in an agent-supplied tool name", () => {
    renderPreview({
      context: makeContext({
        turns: [makeTurn({ toolCalls: [{ seq: 5, name: "Ba\u202Esh", target: "x", ok: true }] })],
      }),
    });

    expect(screen.getByText(String.raw`Ba\u202Esh`)).toBeInTheDocument();
  });
});
