import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import { afterEach, describe, expect, it } from "vitest";
import { Sidebar } from "#components/layout/Sidebar";
import type { PageId } from "#hooks/useNavigate";
import { publishToolApprovals } from "#lib/tool-approvals";
import { currentPageAtom, narrowWindowAtom, sidebarCollapsedAtom } from "#store/ui";

const PAGES = [
  "Dashboard",
  "Workers",
  "Recorder",
  "Sessions",
  "Metrics",
  "Logs",
  "Tools",
  "Workspace",
  "Settings",
  "Threads",
] as const;

function renderSidebar(page: PageId = "dashboard") {
  const store = createStore();
  store.set(currentPageAtom, page);
  render(
    <Provider store={store}>
      <Sidebar />
    </Provider>,
  );
  const nav = screen.getByRole("navigation", { name: "Page Navigation" });
  return { store, nav, buttons: () => within(nav).getAllByRole("button") };
}

describe("Sidebar", () => {
  afterEach(() => act(() => publishToolApprovals([])));

  it("counts the workers that need approval on the Workers button, collapsed or not", () => {
    const { store } = renderSidebar();
    const ask = (workerId: string) => ({
      id: workerId,
      tool: "run_command",
      input: {},
      sessionAllowed: true,
      workerId,
    });
    act(() => publishToolApprovals([ask("a")]));
    const button = screen.getByRole("button", { name: "Workers, 1 Needs Approval" });
    expect(button).toHaveTextContent("Workers1");

    act(() => {
      publishToolApprovals([ask("a"), ask("b")]);
      store.set(sidebarCollapsedAtom, true);
    });
    expect(button).toHaveAccessibleName("Workers, 2 Need Approval");
    expect(button).toHaveTextContent("2");
  });

  it("lists every page, in order", () => {
    const { buttons } = renderSidebar();

    expect(buttons().map((b) => b.textContent)).toEqual([...PAGES]);
  });

  it("marks the current page with aria-current", () => {
    renderSidebar("metrics");

    expect(screen.getByRole("button", { name: "Metrics" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Dashboard" })).not.toHaveAttribute("aria-current");
  });

  // The nav is exactly one Tab stop, on the current page's button,
  // whichever page is current.
  it.for(["logs", "tools", "workspace", "dashboard"] as const)(
    "has exactly one Tab stop, on the current page (%s)",
    (page) => {
      const { buttons } = renderSidebar(page);

      const stops = buttons().filter((b) => b.tabIndex === 0);
      expect(stops).toHaveLength(1);
      expect(stops[0]).toHaveAttribute("aria-current", "page");
    },
  );

  it("navigates when a button is clicked", async () => {
    const user = userEvent.setup();
    const { store } = renderSidebar();

    await user.click(screen.getByRole("button", { name: "Workspace" }));

    expect(store.get(currentPageAtom)).toBe("workspace");
    expect(screen.getByRole("button", { name: "Workspace" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("takes the focus along when the page changes elsewhere, and only from the page that is left", () => {
    const { store } = renderSidebar("logs");
    const button = (name: string) => screen.getByRole("button", { name });

    act(() => button("Logs").focus());
    act(() => store.set(currentPageAtom, "metrics"));
    expect(button("Metrics")).toHaveFocus();

    act(() => button("Tools").focus());
    act(() => store.set(currentPageAtom, "workers"));
    expect(button("Tools")).toHaveFocus();
  });

  it("moves focus with Arrow keys, Home and End, wrapping at the ends", async () => {
    const user = userEvent.setup();
    const { buttons } = renderSidebar();
    const all = buttons();

    act(() => all[0]?.focus());
    await user.keyboard("{ArrowDown}");
    expect(all[1]).toHaveFocus();
    await user.keyboard("{End}");
    expect(all.at(-1)).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(all[0]).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(all.at(-1)).toHaveFocus();
    await user.keyboard("{Home}");
    expect(all[0]).toHaveFocus();
  });

  it("collapses and expands from the footer button, outside the nav's Tab stop", async () => {
    const user = userEvent.setup();
    const { store, nav } = renderSidebar();
    const toggle = screen.getByRole("button", { name: "Collapse Sidebar" });
    expect(nav).not.toContainElement(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    await user.click(toggle);

    expect(store.get(sidebarCollapsedAtom)).toBe(true);
    expect(toggle).toHaveAccessibleName("Expand Sidebar");
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await user.click(toggle);
    expect(store.get(sidebarCollapsedAtom)).toBe(false);
  });

  it("is icons only in a narrow window, and keeps the choice made for a wide one", () => {
    const { store, buttons } = renderSidebar();
    act(() => store.set(narrowWindowAtom, true));
    expect(buttons().map((button) => button.textContent)).toEqual(PAGES.map(() => ""));
    // It could change nothing here.
    expect(screen.queryByRole("button", { name: /Sidebar$/ })).toBeNull();
    expect(store.get(sidebarCollapsedAtom)).toBe(false);

    act(() => store.set(narrowWindowAtom, false));
    expect(buttons().map((button) => button.textContent)).toEqual([...PAGES]);
    expect(screen.getByRole("button", { name: "Collapse Sidebar" })).toBeVisible();
  });

  it("keeps an accessible name on every button when collapsed to icons", () => {
    const store = createStore();
    store.set(sidebarCollapsedAtom, true);
    render(
      <Provider store={store}>
        <Sidebar />
      </Provider>,
    );

    // Collapsed buttons show only the icon, so the name must come from aria-label.
    for (const name of PAGES) {
      const button = screen.getByRole("button", { name });
      expect(button).toHaveAttribute("aria-label", name);
      expect(button).not.toHaveTextContent(name);
    }
  });
});
