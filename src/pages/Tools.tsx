import "./tools.css";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import { PageHeader } from "#components/layout/PageHeader";
import { ToolBuilder } from "#components/tools/ToolBuilder";
import { ToolList } from "#components/tools/ToolList";
import { Button } from "#components/ui/Button";
import { isNowhere } from "#hooks/usePageKeys";
import type { CustomToolDef } from "#lib/custom-tools";
import { escapeForDisplay } from "#lib/display-escape";
import { hasCapability } from "#lib/tauri";
import { toolRegistry } from "#lib/tools";
import { useCustomToolsStore } from "#store/custom-tools";

/** What the page shows: the list, or the builder for a new (`tool` absent) or existing tool. */
type View =
  { readonly mode: "list" } | { readonly mode: "build"; readonly tool?: CustomToolDef | undefined };

/** The Edit button of the tool named `toolName`: its label holds the name as the page shows it. */
function editButton(page: HTMLElement | null, toolName: string): HTMLElement | null | undefined {
  const label = CSS.escape(`Edit ${escapeForDisplay(toolName)}`);
  return page?.querySelector<HTMLElement>(`button[aria-label="${label}"]`);
}

/** Focuses the Edit button of the tool named `toolName`, or New Tool (what the head does) without one. */
function focusToolOrNew(page: HTMLElement | null, toolName: string | undefined): void {
  const edit = toolName === undefined ? null : editButton(page, toolName);
  (edit ?? page?.querySelector<HTMLElement>(".page-acts button"))?.focus();
}

/**
 * Tools page for managing built-in and custom tool definitions: a list
 * of every tool, and a builder form beside the live JSON that Claude is told.
 * Custom tools persist via the settings store and are offered to Claude
 * with every AI chat request (see `#store/custom-tools`, `#lib/tools`).
 * A build without `localStores` could not keep one, and offers none.
 * Deleting a custom tool is undoable from its toast.
 */
export function Tools(): React.ReactElement {
  const customTools = useCustomToolsStore((s) => s.customTools);
  const saveTool = useCustomToolsStore((s) => s.saveTool);
  const deleteTool = useCustomToolsStore((s) => s.deleteTool);
  const [view, setView] = useState<View>({ mode: "list" });
  const pageRef = useRef<HTMLDivElement>(null);
  const pendingEditFocus = useRef<string | null>(null);

  // saveTool commits asynchronously (it waits for the stored list and earlier changes), so the saved tool's row renders after showList returns.
  useEffect(() => {
    const name = pendingEditFocus.current;
    if (name === null || customTools.every((tool) => tool.name !== name)) return;
    pendingEditFocus.current = null;
    editButton(pageRef.current, name)?.focus();
  }, [customTools]);

  // List and builder swap in place, so the activated control unmounts: commit synchronously, then focus the new view.
  const showBuilder = (tool?: CustomToolDef): void => {
    flushSync(() => setView({ mode: "build", tool }));
    pageRef.current?.querySelector<HTMLInputElement>("input")?.focus();
  };
  const showList = (toolName: string | undefined): void => {
    flushSync(() => setView({ mode: "list" }));
    focusToolOrNew(pageRef.current, toolName);
  };

  const handleDelete = async (tool: CustomToolDef): Promise<void> => {
    const pressed = document.activeElement;
    const index = customTools.findIndex((t) => t.id === tool.id);
    const neighbour = (customTools[index + 1] ?? customTools[index - 1])?.name;
    // A refused delete has already told the user why, and its row stays.
    if (!(await deleteTool(tool.id))) return;
    // The pressed Delete button goes with its row. Focus the user has moved since stays put.
    const active = document.activeElement;
    if (active === pressed || isNowhere(active)) focusToolOrNew(pageRef.current, neighbour);
    toast.success(`Deleted ${escapeForDisplay(tool.name)}`, {
      action: { label: "Undo", onClick: () => void saveTool(tool) },
    });
  };

  const takenNamesFor = (editing: CustomToolDef | undefined): ReadonlySet<string> =>
    new Set([
      ...toolRegistry.keys(),
      ...customTools.filter((tool) => tool.id !== editing?.id).map((tool) => tool.name),
    ]);

  return (
    <div ref={pageRef} className="page">
      <PageHeader
        title="Tools"
        subtitle="What The Built-In Claude Chat May Call. Claude Code And Codex Bring Their Own"
        actions={
          view.mode === "list" && hasCapability("localStores") ? (
            <Button variant="primary" size="sm" onClick={() => showBuilder()}>
              New Tool
            </Button>
          ) : undefined
        }
      />

      {/* Where no tool can be written, nothing in it takes the focus: the keys scroll the page itself. */}
      <section
        className="page-body"
        aria-label="All Tools"
        tabIndex={hasCapability("localStores") ? undefined : 0}
      >
        {view.mode === "build" ? (
          <ToolBuilder
            key={view.tool?.id ?? "new"}
            initialTool={view.tool}
            takenNames={takenNamesFor(view.tool)}
            onSave={(tool) => {
              pendingEditFocus.current = tool.name;
              void saveTool(tool);
              showList(tool.name);
            }}
            onCancel={() => showList(view.tool?.name)}
          />
        ) : (
          <ToolList
            customTools={customTools}
            onEdit={(tool) => showBuilder(tool)}
            onDelete={(tool) => void handleDelete(tool)}
            onCreateNew={() => showBuilder()}
          />
        )}
      </section>
    </div>
  );
}
