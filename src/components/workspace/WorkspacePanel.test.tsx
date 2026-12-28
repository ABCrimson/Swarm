import { open } from "@tauri-apps/plugin-dialog";
import { readDir, readTextFile, stat } from "@tauri-apps/plugin-fs";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspacePanel } from "#components/workspace/WorkspacePanel";
import { oneColumnAtom } from "#store/ui";

/** `true` makes the active transport report no workspace browsing (the `build:web` page). */
const web = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  hasCapability: () => !web.on,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({
  readDir: vi.fn(),
  readTextFile: vi.fn(),
  stat: vi.fn(),
}));

beforeEach(() => {
  web.on = false;
  getDefaultStore().set(oneColumnAtom, false);
  vi.mocked(open).mockResolvedValue("D:\\code\\app");
  vi.mocked(readDir).mockResolvedValue([
    { name: "README.md", isFile: true, isDirectory: false, isSymlink: false },
  ]);
  vi.mocked(stat).mockRejectedValue("stat not allowed");
  vi.mocked(readTextFile).mockResolvedValue("# App\n");
  HTMLElement.prototype.setPointerCapture = vi.fn();
  // jsdom has no ResizeObserver; the tree only needs one to exist here.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
});

async function openProject(): Promise<void> {
  const user = userEvent.setup();
  render(<WorkspacePanel />);
  await user.click(screen.getByRole("button", { name: "Open Project" }));
  await screen.findByRole("tree", { name: "Project Files" });
}

describe("WorkspacePanel", () => {
  it("says in a browser where the files of a project can be read, and offers nothing", () => {
    web.on = true;
    render(<WorkspacePanel />);

    expect(
      screen.getByText("Files Of A Project Can Be Read In The Desktop App Only"),
    ).toBeVisible();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("names the page, and says what a project is opened for", () => {
    render(<WorkspacePanel />);

    expect(screen.getByRole("heading", { level: 1, name: "Workspace" })).toBeVisible();
    expect(screen.getByText("No Project Open")).toBeVisible();
    expect(screen.getByText("Open A Folder To Read Its Files")).toBeVisible();
  });

  // Regression: without `recursive`, only the picked folder entered the fs
  // scope, so subfolders of a project outside $HOME could not be listed.
  it("opens the project directory recursively", async () => {
    await openProject();

    expect(open).toHaveBeenCalledExactlyOnceWith({
      title: "Open Project Directory",
      directory: true,
      multiple: false,
      recursive: true,
    });
    expect(readDir).toHaveBeenCalledWith("D:\\code\\app");
  });

  it("hands the focus on when Open Project leaves with the empty page", async () => {
    await openProject();
    expect(screen.getByRole("button", { name: "Change Project Directory" })).toHaveFocus();
  });

  it("shows a file after it is opened from the tree", async () => {
    await openProject();

    // The read suspends the viewer (use()); an awaited act lets it resolve.
    await act(async () => fireEvent.click(screen.getByRole("treeitem", { name: /README\.md/ })));

    expect(await screen.findByText("# App")).toBeInTheDocument();
    expect(readTextFile).toHaveBeenCalledWith("D:\\code\\app\\README.md");
    expect(screen.getByRole("treeitem", { name: /README\.md/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it.for(["Refresh Files", "Change Project Directory"])(
    "lists the same root again on %s",
    async (name) => {
      await openProject();
      vi.mocked(readDir).mockResolvedValue([
        { name: "README.md", isFile: true, isDirectory: false, isSymlink: false },
        { name: "new.ts", isFile: true, isDirectory: false, isSymlink: false },
      ]);

      // The new listing suspends the tree (use()); an awaited act lets it resolve.
      await act(async () => fireEvent.click(screen.getByRole("button", { name })));

      expect(await screen.findByRole("treeitem", { name: /new\.ts/ })).toBeInTheDocument();
    },
  );

  it("keeps the open file on screen through a refresh", async () => {
    await openProject();
    await act(async () => fireEvent.click(screen.getByRole("treeitem", { name: /README\.md/ })));
    await screen.findByText("# App");

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh Files" })));

    expect(await screen.findByRole("treeitem", { name: /README\.md/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("# App")).toBeInTheDocument();
  });

  // The separator's widened hit area overlaps the viewer's left edge, so wheel
  // events over it are forwarded to the viewer's scroller.
  it("forwards a wheel over the separator to the file viewer", async () => {
    await openProject();
    await act(async () => fireEvent.click(screen.getByRole("treeitem", { name: /README\.md/ })));
    await screen.findByText("# App");
    const scrollBy = vi.fn();
    HTMLElement.prototype.scrollBy = scrollBy;

    fireEvent.wheel(screen.getByRole("separator", { name: "Resize File Tree" }), { deltaY: 100 });

    expect(scrollBy).toHaveBeenCalledWith(0, 100);
  });

  it("resizes the tree with the keyboard and a pointer drag, within limits", async () => {
    await openProject();
    const handle = screen.getByRole("separator", { name: "Resize File Tree" });

    fireEvent.keyDown(handle, { key: "End" });
    expect(handle).toHaveAttribute("aria-valuenow", "480");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(handle).toHaveAttribute("aria-valuenow", "464");

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 500 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 100 });
    expect(handle).toHaveAttribute("aria-valuenow", "180");
    fireEvent.lostPointerCapture(handle, { pointerId: 1 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 400 });
    expect(handle).toHaveAttribute("aria-valuenow", "180");
  });

  it("says where the open file is, how long and how large", async () => {
    vi.mocked(stat).mockResolvedValue({ size: 6 } as Awaited<ReturnType<typeof stat>>);
    await openProject();
    await act(async () => fireEvent.click(screen.getByRole("treeitem", { name: /README\.md/ })));
    const head = await screen.findByRole("heading", { level: 2 });
    expect(head).toHaveTextContent("D:\\code\\app\\README.md");
    expect(screen.getByText("1 Line, 6 Bytes")).toBeInTheDocument();
  });

  it("shows the file over the tree in one column, and goes back to its row", async () => {
    getDefaultStore().set(oneColumnAtom, true);
    await openProject();
    act(() => getDefaultStore().set(oneColumnAtom, true));
    expect(screen.queryByRole("separator")).toBeNull();
    screen.getByRole("tree").focus();
    await act(async () => fireEvent.click(screen.getByRole("treeitem", { name: /README\.md/ })));
    expect(screen.queryByRole("tree")).toBeNull();
    // The row that had the focus is gone from the screen with its tree.
    expect(await screen.findByRole("button", { name: "Files" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    expect(screen.getByRole("tree", { name: "Project Files" })).toHaveFocus();
    expect(screen.getByRole("treeitem", { name: /README\.md/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // The same file once more is that file, not a press without an answer.
    await act(async () => fireEvent.click(screen.getByRole("treeitem", { name: /README\.md/ })));
    expect(await screen.findByText("# App")).toBeVisible();
  });
});
