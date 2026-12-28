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
    onActivate: vi.fn(),
    onSnapshot: vi.fn(),
    onExportMarkdown: vi.fn(),
    onExportJson: vi.fn(),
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

  it.each([
    ["Take A Snapshot", "onSnapshot"],
    ["Export As Markdown", "onExportMarkdown"],
    ["Export As JSON", "onExportJson"],
    ["Save As Template", "onCreateTemplate"],
  ] as const)(
    "keeps %s in the menu, with the reason, where the build cannot do it",
    async (name, act) => {
      web.on = true;
      const user = userEvent.setup();
      const props = renderCard();

      await user.click(screen.getByRole("button", { name: 'Actions For Session "Test Session"' }));
      const item = screen.getByRole("menuitem", { name: new RegExp(`^${name}`) });

      expect(item).toHaveAttribute("aria-disabled", "true");
      expect(item).toHaveTextContent("Available In The Desktop App Only");
      await user.click(item);
      expect(props[act]).not.toHaveBeenCalled();
    },
  );

  it("says in the menu of the session in use why it cannot be used again", async () => {
    const user = userEvent.setup();
    const props = renderCard({ isActive: true });

    await user.click(screen.getByRole("button", { name: /^Actions For Session/ }));
    const item = screen.getByRole("menuitem", { name: /^Use This Session/ });

    expect(item).toHaveTextContent("New Threads Join It Already");
    await user.click(item);
    expect(props.onActivate).not.toHaveBeenCalled();
  });

  // ── live threads ──
  // `session.workerIds` can name threads that are gone: pruning via
  // `session_remove_worker` is asynchronous and best-effort. The line
  // counts only what is still in the live worker store.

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

    expect(screen.getByText("1 Thread")).toBeInTheDocument();
    expect(screen.queryByText("3 Threads")).not.toBeInTheDocument();
  });

  it("shows zero when every worker in the session has since been killed", () => {
    renderCard({
      session: createSession({
        workerIds: ["11111111-2222-4333-8444-555555555555", "22222222-3333-4444-8555-666666666666"],
      }),
    });

    expect(screen.getByText("0 Threads")).toBeInTheDocument();
  });

  // ── activation ──

  it("uses the session on a press and marks the active one with aria-current", async () => {
    const user = userEvent.setup();
    const props = renderCard({ isActive: true });

    const card = screen.getByRole("button", { name: /^\d\d:\d\d ?Test Session/ });
    expect(card).toHaveAttribute("aria-current", "true");
    await user.click(card);
    expect(props.onActivate).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
  });

  it("does not mark an inactive session as current", () => {
    renderCard();
    expect(screen.queryByText("In Use")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^\d\d:\d\d ?Test Session/ })).not.toHaveAttribute(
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
    expect(within(menu).getByRole("menuitem", { name: "Use This Session" })).toHaveFocus();
  });

  it("moves focus with the arrow keys (wrapping), Home and End", async () => {
    const user = userEvent.setup();
    renderCard();
    await user.click(screen.getByRole("button", { name: /^Actions For Session/ }));
    const item = (name: string) => screen.getByRole("menuitem", { name });

    for (const name of [
      "Take A Snapshot",
      "Export As Markdown",
      "Export As JSON",
      "Save As Template",
      "Delete This Session",
      "Use This Session",
    ]) {
      await user.keyboard("{ArrowDown}");
      expect(item(name)).toHaveFocus();
    }
    await user.keyboard("{ArrowUp}");
    expect(item("Delete This Session")).toHaveFocus();
    await user.keyboard("{Home}");
    expect(item("Use This Session")).toHaveFocus();
    await user.keyboard("{End}");
    expect(item("Delete This Session")).toHaveFocus();
  });

  it("runs the chosen action for this session and closes the menu", async () => {
    const user = userEvent.setup();
    const props = renderCard();
    await user.click(screen.getByRole("button", { name: /^Actions For Session/ }));

    await user.keyboard("{End}{Enter}");

    expect(props.onDelete).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
    // The focus was back before the entry ran, so what it opens can hand it back.
    expect(screen.getByRole("button", { name: /^Actions For Session/ })).toHaveFocus();
    expect(props.onExportJson).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("menu", { hidden: true })).toBeNull());
  });

  it("closes the menu on Tab", async () => {
    const user = userEvent.setup();
    renderCard();
    await user.click(screen.getByRole("button", { name: /^Actions For Session/ }));

    await user.keyboard("{Tab}");

    await waitFor(() => expect(screen.queryByRole("menu", { hidden: true })).toBeNull());
  });

  it("opens the same menu at once on a contextmenu with no button held (the menu key, Shift+F10, a release-time right-click)", async () => {
    const user = userEvent.setup();
    const props = renderCard();

    fireEvent.contextMenu(screen.getByRole("button", { name: /^\d\d:\d\d ?Test Session/ }), {
      buttons: 0,
    });
    const menu = screen.getByRole("menu");
    expect(menu.matches(":popover-open")).toBe(true);
    await waitFor(() =>
      expect(within(menu).getByRole("menuitem", { name: "Use This Session" })).toHaveFocus(),
    );

    await user.click(within(menu).getByRole("menuitem", { name: "Save As Template" }));
    expect(props.onCreateTemplate).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
  });

  it("opens the menu only after the release on a contextmenu raised by a held right button", async () => {
    renderCard();

    fireEvent.contextMenu(screen.getByRole("button", { name: /^\d\d:\d\d ?Test Session/ }), {
      buttons: 2,
    });
    const menu = screen.getByRole("menu", { hidden: true });
    expect(menu.matches(":popover-open")).toBe(false);

    fireEvent.pointerUp(window);
    expect(menu.matches(":popover-open")).toBe(false);
    await act(() => new Promise((resolve) => setTimeout(resolve)));

    expect(menu.matches(":popover-open")).toBe(true);
    await waitFor(() =>
      expect(within(menu).getByRole("menuitem", { name: "Use This Session" })).toHaveFocus(),
    );
  });

  it("opens nothing on a later release once the held right-click's gesture was cancelled", async () => {
    renderCard();

    fireEvent.contextMenu(screen.getByRole("button", { name: /^\d\d:\d\d ?Test Session/ }), {
      buttons: 2,
    });
    fireEvent.pointerCancel(window);
    fireEvent.pointerUp(window);
    await act(() => new Promise((resolve) => setTimeout(resolve)));

    await waitFor(() => expect(screen.queryByRole("menu", { hidden: true })).toBeNull());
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
