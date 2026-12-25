import "#test/top-layer-shim";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionCard } from "#components/session/SessionCard";
import type { Session } from "#store/types";
import { useWorkerStore } from "#store/workers";

const SESSION_ID = "0f0e0d0c-0b0a-4908-8706-050403020100";

function createSession(overrides?: Partial<Session>): Session {
  return {
    id: SESSION_ID,
    name: "Test Session",
    workerIds: [],
    createdAt: "2026-01-15T10:30:00.000Z",
    updatedAt: "2026-01-15T10:30:00.000Z",
    ...overrides,
  };
}

function renderCard(overrides: Partial<React.ComponentProps<typeof SessionCard>> = {}) {
  const props: React.ComponentProps<typeof SessionCard> = {
    session: createSession(),
    isActive: false,
    now: Date.parse("2026-01-15T10:30:00.000Z"),
    onActivate: vi.fn(),
    onExport: vi.fn(),
    onCreateTemplate: vi.fn(),
    onDelete: vi.fn(),
    ...overrides,
  };
  render(<SessionCard {...props} />);
  return props;
}

function resetWorkerStore(): void {
  for (const [id] of useWorkerStore.getState().workers) useWorkerStore.getState().removeWorker(id);
}

/** `true` makes the active transport report no capabilities (the `build:web` page). */
const web = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  hasCapability: () => !web.on,
}));

describe("SessionCard", () => {
  // Unmount before the store reset, so the reset never re-renders a
  // still-mounted card outside act().
  afterEach(() => {
    cleanup();
    resetWorkerStore();
    web.on = false;
  });

  it("marks Save As Template unavailable, with the reason, in the browser build", async () => {
    web.on = true;
    const user = userEvent.setup();
    const props = renderCard();

    await user.click(screen.getByRole("button", { name: 'Actions For Session "Test Session"' }));
    const item = screen.getByRole("menuitem", { name: "Save As Template" });

    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription("Available In The Desktop App Only");
    await user.click(item);
    expect(props.onCreateTemplate).not.toHaveBeenCalled();
  });

  it("marks Export As JSON unavailable, with the reason, when the transport cannot browse files", async () => {
    web.on = true;
    const user = userEvent.setup();
    const props = renderCard();

    await user.click(screen.getByRole("button", { name: 'Actions For Session "Test Session"' }));
    const item = screen.getByRole("menuitem", { name: "Export As JSON" });

    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription("Available In The Desktop App Only");
    expect(item).toHaveFocus();
    await user.click(item);
    expect(props.onExport).not.toHaveBeenCalled();
  });

  // ── live worker count ──
  // `session.workerIds` can name workers that are gone: pruning via
  // `session_remove_worker` is asynchronous and best-effort, and sessions
  // restored at startup list the previous run's workers. The card counts
  // only workers still in the live worker store.

  it("counts only the workerIds that still exist in the live worker store", () => {
    const liveId = "11111111-2222-4333-8444-555555555555";
    useWorkerStore.getState().addWorker({
      id: liveId,
      state: "running",
      name: "Still Running",
      startedAt: new Date().toISOString(),
    });

    renderCard({
      session: createSession({
        workerIds: [
          liveId,
          "22222222-3333-4444-8555-666666666666",
          "33333333-4444-4555-8666-777777777777",
        ],
      }),
    });

    expect(screen.getByText("1 Worker")).toBeInTheDocument();
    expect(screen.queryByText("3 Workers")).not.toBeInTheDocument();
  });

  it("shows zero when every worker in the session has since been killed", () => {
    renderCard({
      session: createSession({
        workerIds: ["11111111-2222-4333-8444-555555555555", "22222222-3333-4444-8555-666666666666"],
      }),
    });

    expect(screen.getByText("0 Workers")).toBeInTheDocument();
  });

  // ── activation ──

  it("activates the session on click and marks the active one with aria-current", async () => {
    const user = userEvent.setup();
    const props = renderCard({ isActive: true });

    const card = screen.getByRole("button", { name: /^Test Session/ });
    expect(card).toHaveAttribute("aria-current", "true");
    await user.click(card);
    expect(props.onActivate).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
  });

  it("does not mark an inactive session as current", () => {
    renderCard();
    expect(screen.getByRole("button", { name: /^Test Session/ })).not.toHaveAttribute(
      "aria-current",
    );
  });

  // ── actions menu ──

  it("opens the actions menu from a keyboard-reachable button, focusing its first item", async () => {
    const user = userEvent.setup();
    renderCard();

    const trigger = screen.getByRole("button", { name: 'Actions For Session "Test Session"' });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    await user.click(trigger);

    const menu = screen.getByRole("menu", { name: 'Actions For Session "Test Session"' });
    expect(menu.matches(":popover-open")).toBe(true);
    expect(within(menu).getByRole("menuitem", { name: "Export As JSON" })).toHaveFocus();
  });

  it("moves focus with the arrow keys (wrapping), Home and End", async () => {
    const user = userEvent.setup();
    renderCard();
    await user.click(screen.getByRole("button", { name: /^Actions For Session/ }));
    const item = (name: string) => screen.getByRole("menuitem", { name });

    await user.keyboard("{ArrowDown}");
    expect(item("Save As Template")).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(item("Delete Session")).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(item("Export As JSON")).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(item("Delete Session")).toHaveFocus();
    await user.keyboard("{Home}");
    expect(item("Export As JSON")).toHaveFocus();
    await user.keyboard("{End}");
    expect(item("Delete Session")).toHaveFocus();
  });

  it("runs the chosen action for this session and closes the menu", async () => {
    const user = userEvent.setup();
    const props = renderCard();
    await user.click(screen.getByRole("button", { name: /^Actions For Session/ }));

    await user.keyboard("{End}{Enter}");

    expect(props.onDelete).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
    expect(props.onExport).not.toHaveBeenCalled();
    expect(screen.getByRole("menu", { hidden: true }).matches(":popover-open")).toBe(false);
  });

  it("closes the menu on Tab", async () => {
    const user = userEvent.setup();
    renderCard();
    await user.click(screen.getByRole("button", { name: /^Actions For Session/ }));

    await user.keyboard("{Tab}");

    expect(screen.getByRole("menu", { hidden: true }).matches(":popover-open")).toBe(false);
  });

  it("opens the same menu at once on a contextmenu with no button held (the menu key, Shift+F10, a release-time right-click)", async () => {
    const user = userEvent.setup();
    const props = renderCard();

    fireEvent.contextMenu(screen.getByRole("button", { name: /^Test Session/ }), { buttons: 0 });
    const menu = screen.getByRole("menu");
    expect(menu.matches(":popover-open")).toBe(true);
    await waitFor(() =>
      expect(within(menu).getByRole("menuitem", { name: "Export As JSON" })).toHaveFocus(),
    );

    await user.click(within(menu).getByRole("menuitem", { name: "Save As Template" }));
    expect(props.onCreateTemplate).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
  });

  it("opens the menu only after the release on a contextmenu raised by a held right button", async () => {
    renderCard();

    fireEvent.contextMenu(screen.getByRole("button", { name: /^Test Session/ }), { buttons: 2 });
    const menu = screen.getByRole("menu", { hidden: true });
    expect(menu.matches(":popover-open")).toBe(false);

    fireEvent.pointerUp(window);
    expect(menu.matches(":popover-open")).toBe(false);
    await act(() => new Promise((resolve) => setTimeout(resolve)));

    expect(menu.matches(":popover-open")).toBe(true);
    await waitFor(() =>
      expect(within(menu).getByRole("menuitem", { name: "Export As JSON" })).toHaveFocus(),
    );
  });

  it("opens nothing on a later release once the held right-click's gesture was cancelled", async () => {
    renderCard();

    fireEvent.contextMenu(screen.getByRole("button", { name: /^Test Session/ }), { buttons: 2 });
    fireEvent.pointerCancel(window);
    fireEvent.pointerUp(window);
    await act(() => new Promise((resolve) => setTimeout(resolve)));

    expect(screen.getByRole("menu", { hidden: true }).matches(":popover-open")).toBe(false);
  });
});

describe("SessionCard — Trojan Source", () => {
  afterEach(() => {
    cleanup();
    resetWorkerStore();
    web.on = false;
  });

  it("shows the session name with a bidi override as escaped data, also in the menu's accessible name", () => {
    renderCard({ session: createSession({ name: "a\u202Eb" }) });

    expect(screen.getByText(String.raw`a\u202Eb`)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: String.raw`Actions For Session "a\u202Eb"` }),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("\u202E");
  });
});
