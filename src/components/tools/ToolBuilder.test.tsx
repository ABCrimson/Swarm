import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { describe, expect, it, vi } from "vitest";
import { ToolBuilder } from "#components/tools/ToolBuilder";
import { oneColumnAtom } from "#store/ui";

const TAKEN = new Set(["spawn_worker", "other_tool"]);

function renderBuilder() {
  const onSave = vi.fn();
  render(<ToolBuilder takenNames={TAKEN} onSave={onSave} onCancel={vi.fn()} />);
  return { onSave, user: userEvent.setup() };
}

describe("ToolBuilder", () => {
  it("blocks saving a name another tool already owns", async () => {
    const { user, onSave } = renderBuilder();

    await user.type(screen.getByLabelText("Tool Name"), "spawn_worker");

    expect(screen.getByLabelText("Tool Name")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Tool Name")).toHaveAccessibleDescription(
      "Name Already In Use By Another Tool.",
    );
    await user.click(screen.getByRole("button", { name: "Save Tool" }));
    expect(screen.getByRole("alert")).toHaveTextContent("The Name Cannot Be Used");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("blocks saving an API-invalid parameter name and explains why, per row", async () => {
    const { user, onSave } = renderBuilder();
    await user.type(screen.getByLabelText("Tool Name"), "lookup_docs");
    await user.click(screen.getByRole("button", { name: "+ Add Parameter" }));

    const paramName = screen.getByLabelText("Parameter 1 Name");
    await user.type(paramName, "file path");

    expect(paramName).toHaveAttribute("aria-invalid", "true");
    expect(paramName).toHaveAccessibleDescription(/The API Rejects Anything Else/);
    await user.click(screen.getByRole("button", { name: "Save Tool" }));
    expect(screen.getByRole("alert")).toHaveTextContent("1 Parameter Needs Another Name");
    expect(paramName).toHaveFocus();
    expect(onSave).not.toHaveBeenCalled();

    await user.clear(paramName);
    await user.type(paramName, "file.path");
    await user.click(screen.getByRole("button", { name: "Save Tool" }));

    expect(onSave).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: "lookup_docs",
        params: [expect.objectContaining({ name: "file.path", type: "string" })],
      }),
    );
  });

  it("says that a tool needs a name only once it is saved without one", async () => {
    const { user, onSave } = renderBuilder();
    const name = screen.getByLabelText("Tool Name");
    expect(name).toHaveAttribute("aria-invalid", "false");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save Tool" }));

    expect(screen.getByRole("alert")).toHaveTextContent("The Tool Needs A Name");
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveFocus();
    expect(onSave).not.toHaveBeenCalled();

    await user.type(name, "lookup_docs");
    expect(screen.queryByText("The Tool Needs A Name")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save Tool" }));
    expect(onSave).toHaveBeenCalledOnce();
  });

  it("flags duplicate parameter names", async () => {
    const { user, onSave } = renderBuilder();
    await user.type(screen.getByLabelText("Tool Name"), "lookup_docs");
    await user.click(screen.getByRole("button", { name: "+ Add Parameter" }));
    await user.click(screen.getByRole("button", { name: "+ Add Parameter" }));
    await user.type(screen.getByLabelText("Parameter 1 Name"), "q");
    await user.type(screen.getByLabelText("Parameter 2 Name"), "q");

    expect(screen.getAllByText("Duplicate Parameter Name.")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Save Tool" }));
    expect(screen.getByRole("alert")).toHaveTextContent("2 Parameters Need Another Name");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("hands focus on as parameters are removed with the keyboard", async () => {
    const { user } = renderBuilder();
    const add = screen.getByRole("button", { name: "+ Add Parameter" });
    for (const [index, name] of ["a", "b", "c"].entries()) {
      await user.click(add);
      await user.type(screen.getByLabelText(`Parameter ${index + 1} Name`), name);
    }

    screen.getByRole("button", { name: "Remove b" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Remove c" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Remove a" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(add).toHaveFocus();
    expect(screen.queryByRole("button", { name: /^Remove/ })).not.toBeInTheDocument();
  });

  it("previews exactly the tool JSON that is sent, including an empty description", async () => {
    const { user } = renderBuilder();
    await user.type(screen.getByLabelText("Tool Name"), "lookup_docs");

    const preview = screen.getByRole("region", { name: "What Claude Is Told" });
    expect(JSON.parse(preview.querySelector("pre")?.textContent ?? "")).toEqual({
      name: "lookup_docs",
      description: "",
      input_schema: { type: "object", properties: {}, required: [] },
    });
  });

  it("folds what Claude is told away in one column", () => {
    const store = getDefaultStore();
    renderBuilder();
    expect(screen.getByRole("region").querySelector("details")).toBeNull();
    using cleanup = new DisposableStack();
    cleanup.defer(() => act(() => store.set(oneColumnAtom, false)));
    act(() => store.set(oneColumnAtom, true));
    const preview = screen.getByRole("region", { name: "What Claude Is Told" });
    expect(preview.querySelector("details")).not.toHaveAttribute("open");
  });
});
