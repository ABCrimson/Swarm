import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ToolList } from "#components/tools/ToolList";
import type { CustomToolDef } from "#lib/custom-tools";
import { toolRegistry } from "#lib/tools";

const CUSTOM: CustomToolDef = {
  id: "t1",
  name: "lookup_docs",
  description: "Searches docs.",
  params: [{ id: "p1", name: "query", type: "string", description: "" }],
  script: "",
};

describe("ToolList", () => {
  it("renders the Title Case uiDescription of built-ins, not the model-facing description", () => {
    render(<ToolList customTools={[]} onEdit={vi.fn()} onDelete={vi.fn()} onCreateNew={vi.fn()} />);

    expect(screen.getByText("Start A New Thread. Returns Its ID.")).toBeVisible();
    // What a person reads calls it a thread; the tool's own name is the model's.
    for (const { uiDescription } of toolRegistry.values()) {
      expect(uiDescription).not.toMatch(/worker/i);
    }
    expect(
      screen.queryByText("Spawn a new worker process. Returns the worker ID."),
    ).not.toBeInTheDocument();
  });

  it("names each custom tool's actions after the tool and hands the whole tool to onDelete", async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn();
    const onEdit = vi.fn();
    render(
      <ToolList customTools={[CUSTOM]} onEdit={onEdit} onDelete={onDelete} onCreateNew={vi.fn()} />,
    );

    const card = screen.getByRole("article", { name: "lookup_docs(query)" });
    await user.click(within(card).getByRole("button", { name: "Edit lookup_docs" }));
    await user.click(within(card).getByRole("button", { name: "Delete lookup_docs" }));

    expect(onEdit).toHaveBeenCalledWith(CUSTOM);
    expect(onDelete).toHaveBeenCalledWith(CUSTOM);
  });

  it("writes a tool as its signature, without a parameter that has no name and is never sent", () => {
    render(
      <ToolList
        customTools={[
          {
            ...CUSTOM,
            params: [...CUSTOM.params, { id: "p2", name: "", type: "string", description: "" }],
          },
        ]}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onCreateNew={vi.fn()}
      />,
    );
    const mine = within(screen.getByRole("region", { name: "Yours" }));
    expect(mine.getByRole("heading", { level: 3 })).toHaveTextContent("lookup_docs(query)");
  });

  it("marks what a built-in tool can do without", () => {
    render(<ToolList customTools={[]} onEdit={vi.fn()} onDelete={vi.fn()} onCreateNew={vi.fn()} />);
    const spawn = toolRegistry.get("spawn_worker");
    const { properties, required } = spawn?.anthropicTool.input_schema ?? {};
    const names = Object.keys(properties ?? {}).map((name) =>
      required?.includes(name) ? name : `${name}?`,
    );
    expect(names.length).toBeGreaterThan(0);
    expect(
      screen.getByRole("heading", { level: 3, name: `spawn_worker(${names.join(", ")})` }),
    ).toBeVisible();
  });

  it("puts yours before the built-in ones", () => {
    render(<ToolList customTools={[]} onEdit={vi.fn()} onDelete={vi.fn()} onCreateNew={vi.fn()} />);
    const names = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(names[0]).toBe("Yours");
    expect(names[1]).toMatch(/^Built In, \d+$/);
  });

  it("offers to write the first one where there is none", async () => {
    const onCreateNew = vi.fn();
    render(
      <ToolList customTools={[]} onEdit={vi.fn()} onDelete={vi.fn()} onCreateNew={onCreateNew} />,
    );
    expect(screen.getByText("None Of Yours Yet")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Write The First" }));
    expect(onCreateNew).toHaveBeenCalledOnce();
  });

  it("escapes whatever a tool of a person's own says", () => {
    const rlo = String.fromCodePoint(0x202e);
    render(
      <ToolList
        customTools={[
          {
            ...CUSTOM,
            name: `a${rlo}b`,
            description: `c${rlo}d`,
            params: [{ id: "p1", name: `e${rlo}f`, type: "string", description: "" }],
          },
        ]}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onCreateNew={vi.fn()}
      />,
    );
    const mine = screen.getByRole("region", { name: "Yours" });
    expect(mine).toHaveTextContent(String.raw`a\u202Eb(e\u202Ef)`);
    expect(mine).toHaveTextContent(String.raw`c\u202Ed`);
    expect(
      within(mine).getByRole("button", { name: String.raw`Delete a\u202Eb` }),
    ).toBeInTheDocument();
    expect(mine.innerHTML).not.toContain(rlo);
  });
});
