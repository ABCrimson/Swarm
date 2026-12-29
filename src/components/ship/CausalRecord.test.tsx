import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CausalRecord } from "#components/ship/CausalRecord";
import type { CausalTurn, ShipContext } from "#store/types";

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

function renderRecord(overrides: Partial<React.ComponentProps<typeof CausalRecord>> = {}) {
  const props: React.ComponentProps<typeof CausalRecord> = {
    context: makeContext(),
    contextState: "ready",
    onRetry: vi.fn(),
    ...overrides,
  };
  render(<CausalRecord {...props} />);
  return props;
}

describe("CausalRecord", () => {
  it("renders the seq range, turn count, and a tool-call row for a populated context", () => {
    renderRecord();

    expect(screen.getByText("9..14,")).toBeInTheDocument();
    expect(screen.getByText("1 Turn")).toBeInTheDocument();
    expect(screen.getByText("Write")).toBeInTheDocument();
    expect(screen.getByText("src/lib.rs")).toBeInTheDocument();
    expect(screen.getByText("OK")).toBeInTheDocument();
  });

  it("renders a distinct loading state while context is null, never an empty table", () => {
    renderRecord({ context: null, contextState: "loading" });

    expect(screen.getByText("Loading Causal Record…")).toBeInTheDocument();
    expect(screen.queryByText("Causal Record Unavailable For This Range")).not.toBeInTheDocument();
  });

  // ── DIRECTIVE: the empty-range honest degradation ───────────────────
  it("renders the honest unavailable message for a genuinely empty range, distinct from the loading state", () => {
    renderRecord({ context: makeContext({ turns: [] }) });

    expect(
      screen.getByText(/Causal Record Unavailable For This Range — No Recorded Agent Turns\./),
    ).toBeInTheDocument();
    expect(screen.queryByText("Loading Causal Record…")).not.toBeInTheDocument();
  });

  it("escapes bidi controls in an agent-supplied target", () => {
    renderRecord({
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
    renderRecord({ context: makeContext({ omittedTurnCount: 5 }) });

    expect(
      screen.getByText("Showing The Most Recent 1 Turn In This Range — Older Turns Omitted."),
    ).toBeInTheDocument();
  });

  // ── DIRECTIVE: the SQL-level truncation disclosure ──
  it("surfaces the same truncation disclosure when the fetch itself was capped, not just when turns were", () => {
    renderRecord({ context: makeContext({ omittedTurnCount: 0, eventsTruncated: true }) });

    expect(
      screen.getByText("Showing The Most Recent 1 Turn In This Range — Older Turns Omitted."),
    ).toBeInTheDocument();
  });

  // ── DIRECTIVE: "did nothing" vs. "structurally invisible" ──
  it("renders the webview-chat-path message instead of 'did nothing' when the worker had uncaptured webview activity", () => {
    renderRecord({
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
    renderRecord({
      context: makeContext({
        turns: [makeTurn({ toolCalls: [{ seq: 5, name: "Read", target: null, ok: false }] })],
      }),
    });

    expect(screen.getByText("Read")).toBeInTheDocument();
    expect(screen.getByText("Error")).toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();
  });

  it("does not call a turn that a person stopped a failure", () => {
    renderRecord({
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
    renderRecord({
      context: makeContext({
        turns: [makeTurn({ toolCalls: [{ seq: 5, name: "Bash", target: "pnpm test", ok: null }] })],
      }),
    });

    expect(screen.getByText("Pending")).toBeInTheDocument();
  });
});

describe("CausalRecord that could not be loaded", () => {
  it("says the record could not be loaded (never an endless loading state) and offers a retry", async () => {
    const user = userEvent.setup();
    const props = renderRecord({ context: null, contextState: "failed" });

    expect(screen.getByText("Causal Record Could Not Be Loaded.")).toBeInTheDocument();
    expect(screen.queryByText("Loading Causal Record…")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(props.onRetry).toHaveBeenCalledOnce();
  });
});

describe("CausalRecord tool names", () => {
  it("escapes bidi controls in an agent-supplied tool name", () => {
    renderRecord({
      context: makeContext({
        turns: [makeTurn({ toolCalls: [{ seq: 5, name: "Ba\u202Esh", target: "x", ok: true }] })],
      }),
    });

    expect(screen.getByText(String.raw`Ba\u202Esh`)).toBeInTheDocument();
  });
});
