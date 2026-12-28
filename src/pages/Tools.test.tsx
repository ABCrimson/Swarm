import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Tools } from "#pages/Tools";
import { customToolsReady, useCustomToolsStore } from "#store/custom-tools";

/** `true` makes the active transport report no capabilities (the `build:web` page). */
const web = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  hasCapability: () => !web.on,
}));

beforeEach(() => {
  web.on = false;
  useCustomToolsStore.setState({ customTools: [] });
});

async function createTool(user: ReturnType<typeof userEvent.setup>, name: string): Promise<void> {
  await user.click(screen.getByRole("button", { name: "New Tool" }));
  await user.type(screen.getByLabelText("Tool Name"), name);
  await user.click(screen.getByRole("button", { name: "Save Tool" }));
  await act(() => customToolsReady());
}

describe("Tools page of the browser build", () => {
  it("offers no tool that a reload would lose, says why, and scrolls what is left by the keys", () => {
    web.on = true;
    render(<Tools />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    const yours = within(screen.getByRole("region", { name: "Yours" }));
    expect(yours.getByText("Available In The Desktop App Only")).toBeVisible();
    expect(yours.queryByText("None Of Yours Yet")).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: /^Built In, \d+$/ })).toBeVisible();
    // Nothing in it takes the focus.
    expect(screen.getByRole("region", { name: "All Tools" })).toHaveAttribute("tabindex", "0");
  });
});

describe("Tools page focus management", () => {
  it("names no box around the lists where it is no stop of the Tab key", () => {
    render(<Tools />);
    expect(screen.queryByRole("region", { name: "All Tools" })).not.toBeInTheDocument();
  });

  it("says whose tools these are, and has no way to a second draft while one is written", async () => {
    const user = userEvent.setup();
    render(<Tools />);
    expect(
      screen.getByText(
        "What The Built-In Claude Chat May Call. Claude Code And Codex Bring Their Own",
      ),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "New Tool" }));
    expect(screen.getByRole("form", { name: "New Tool" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "New Tool" })).not.toBeInTheDocument();
  });

  it("focuses the name field when New Tool opens the builder", async () => {
    const user = userEvent.setup();
    render(<Tools />);
    await user.click(screen.getByRole("button", { name: "New Tool" }));
    expect(screen.getByLabelText("Tool Name")).toHaveFocus();
  });

  it("focuses the saved tool's Edit button after saving a new tool", async () => {
    const user = userEvent.setup();
    render(<Tools />);
    await createTool(user, "my_tool");
    expect(screen.getByRole("button", { name: "Edit my_tool" })).toHaveFocus();
  });

  it("focuses the renamed tool's Edit button after a rename", async () => {
    const user = userEvent.setup();
    render(<Tools />);
    await createTool(user, "my_tool");
    await user.click(screen.getByRole("button", { name: "Edit my_tool" }));
    const name = screen.getByLabelText("Tool Name");
    await user.clear(name);
    await user.type(name, "renamed");
    await user.click(screen.getByRole("button", { name: "Save Tool" }));
    await act(() => customToolsReady());
    expect(screen.getByRole("button", { name: "Edit renamed" })).toHaveFocus();
  });

  it("escapes the deleted tool's name in its toast", async () => {
    // Saving and loading keep a name to [A-Za-z0-9_-]; the toast escapes it all the same.
    const success = vi.spyOn(toast, "success");
    const name = `my${String.fromCodePoint(0x202e)}tool`;
    useCustomToolsStore.setState({
      customTools: [{ id: "t1", name, description: "", params: [], script: "" }],
    });
    const user = userEvent.setup();
    render(<Tools />);

    await user.click(screen.getByRole("button", { name: String.raw`Delete my\u202Etool` }));

    await vi.waitFor(() =>
      expect(success).toHaveBeenCalledWith(
        `Deleted my${String.fromCodePoint(0x5c)}u202Etool`,
        expect.anything(),
      ),
    );
  });

  it("does not say a tool was deleted when the delete was refused", async () => {
    const success = vi.spyOn(toast, "success");
    const deleteTool = vi.fn().mockResolvedValue(false);
    const original = useCustomToolsStore.getState().deleteTool;
    using cleanup = new DisposableStack();
    cleanup.defer(() => useCustomToolsStore.setState({ deleteTool: original }));
    useCustomToolsStore.setState({
      customTools: [{ id: "t1", name: "my_tool", description: "", params: [], script: "" }],
      deleteTool,
    });
    const user = userEvent.setup();
    render(<Tools />);

    await user.click(screen.getByRole("button", { name: "Delete my_tool" }));

    expect(deleteTool).toHaveBeenCalledExactlyOnceWith("t1");
    await deleteTool.mock.results[0]?.value;
    expect(success).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Delete my_tool" })).toHaveFocus();
  });

  it("hands focus to the next tool, then the previous one, then New Tool as tools are deleted", async () => {
    useCustomToolsStore.setState({
      customTools: ["a", "b", "c"].map((name) => ({
        id: name,
        name,
        description: "",
        params: [],
        script: "",
      })),
    });
    const user = userEvent.setup();
    render(<Tools />);

    for (const [name, next] of [
      ["b", "Edit c"],
      ["c", "Edit a"],
      ["a", "New Tool"],
    ] as const) {
      screen.getByRole("button", { name: `Delete ${name}` }).focus();
      await user.keyboard("{Enter}");
      await act(() => customToolsReady());
      expect(screen.queryByRole("button", { name: `Delete ${name}` })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: next })).toHaveFocus();
    }
  });

  it("returns focus to the edited tool's Edit button on Cancel", async () => {
    const user = userEvent.setup();
    render(<Tools />);
    await createTool(user, "my_tool");
    await user.click(screen.getByRole("button", { name: "Edit my_tool" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Edit my_tool" })).toHaveFocus();
  });
});
