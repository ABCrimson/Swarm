import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { afterEach, describe, expect, it } from "vitest";
import { TopBar } from "#components/layout/TopBar";
import { DEFAULT_KEYBINDINGS } from "#lib/keybindings";
import { publishToolApprovals } from "#lib/tool-approvals";
import {
  commandPaletteOpenAtom,
  currentPageAtom,
  detailPanelOpenAtom,
  detailTabAtom,
  keybindingsAtom,
  selectedWorkerIdAtom,
} from "#store/ui";

function renderBar(store = createStore()) {
  render(
    <Provider store={store}>
      <TopBar />
    </Provider>,
  );
  return store;
}

const askApproval = (...workerIds: string[]) =>
  publishToolApprovals(
    workerIds.map((workerId) => ({
      id: workerId,
      tool: "run_command",
      input: {},
      sessionAllowed: true,
      workerId,
    })),
  );

describe("TopBar", () => {
  afterEach(() => act(() => publishToolApprovals([])));

  // The visible wordmark lives in the sidebar (aria-hidden); the banner
  // still names the product for assistive tech.
  it("names the product without a heading", () => {
    renderBar();

    const banner = screen.getByRole("banner");
    expect(banner).toHaveTextContent(/^SWARM Orchestrator/);
    expect(screen.queryByRole("heading")).not.toBeInTheDocument();
  });

  it("shows the command palette shortcut from the keybindings", () => {
    const store = createStore();
    store.set(keybindingsAtom, { ...DEFAULT_KEYBINDINGS, commandPalette: "ctrl+shift+p" });
    renderBar(store);

    expect(screen.getByText("Ctrl+Shift+P", { selector: "kbd" })).toBeInTheDocument();
  });

  it("opens the command palette on a click", async () => {
    const store = renderBar();
    const button = screen.getByRole("button", { name: /^Search Or Run A Command/ });
    expect(button).toHaveAttribute("aria-expanded", "false");

    await userEvent.click(button);

    expect(store.get(commandPaletteOpenAtom)).toBe(true);
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

  it("announces waiting approvals and shows their button only while there are some", () => {
    renderBar();
    // Mounted before the first approval, or the first one is never announced.
    const status = screen.getByRole("status");
    expect(status).toBeEmptyDOMElement();
    expect(screen.queryByRole("button", { name: /Approval/ })).not.toBeInTheDocument();

    act(() => askApproval("a", "b"));
    expect(status).toHaveTextContent("2 Workers Need Approval");
    expect(screen.getByRole("button", { name: "2 Workers Need Approval" })).toBeVisible();

    act(() => askApproval());
    expect(status).toBeEmptyDOMElement();
    expect(screen.queryByRole("button", { name: /Approval/ })).not.toBeInTheDocument();
  });

  it("opens the first waiting worker on its chat", async () => {
    const store = renderBar();
    act(() => askApproval("a", "b"));

    await userEvent.click(screen.getByRole("button", { name: "2 Workers Need Approval" }));

    expect(store.get(currentPageAtom)).toBe("workers");
    expect(store.get(selectedWorkerIdAtom)).toBe("a");
    expect(store.get(detailPanelOpenAtom)).toBe(true);
    expect(store.get(detailTabAtom)).toBe("ai");
  });
});
