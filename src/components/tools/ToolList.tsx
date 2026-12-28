import { useId } from "react";
import { Button } from "#components/ui/Button";
import type { CustomToolDef } from "#lib/custom-tools";
import { escapeForDisplay } from "#lib/display-escape";
import { DESKTOP_ONLY_REASON, hasCapability } from "#lib/tauri";
import { toolRegistry } from "#lib/tools";

/** Props for the tool list component. */
interface ToolListProps {
  /** Custom tools created by the user. */
  readonly customTools: readonly CustomToolDef[];
  /** Callback to edit a custom tool. */
  readonly onEdit: (tool: CustomToolDef) => void;
  /** Callback to delete a custom tool. */
  readonly onDelete: (tool: CustomToolDef) => void;
  /** Callback to create a new tool, asked for where there is none. */
  readonly onCreateNew: () => void;
}

/** Built-in tools as shown on the page: their Title Case `uiDescription`, never the model-facing one. */
const BUILT_IN_TOOLS = toolRegistry
  .values()
  .map(({ name, uiDescription, anthropicTool: { input_schema } }) => ({
    name,
    description: uiDescription,
    params: Object.keys(input_schema.properties ?? {}).map((param) =>
      input_schema.required?.includes(param) ? param : `${param}?`,
    ),
  }))
  .toArray();

/**
 * What the built-in Claude chat may call, each tool written as its signature
 * with its sentence under it: the user's own first, with Edit and Delete
 * (named per tool for assistive technology), then the built-in ones. A `?`
 * marks what a tool can do without; a custom tool requires every parameter it
 * has (`customToolToAnthropic`), and one without a name is never sent. The
 * user's own are kept in a local store file, so a build without `localStores`
 * (the swarmd web page) has none and says why.
 */
export function ToolList({
  customTools,
  onEdit,
  onDelete,
  onCreateNew,
}: ToolListProps): React.ReactElement {
  const yoursId = useId();
  const builtInId = useId();
  return (
    <>
      <section aria-labelledby={yoursId} className="part">
        <h2 id={yoursId}>Yours</h2>
        {customTools.length === 0 ? (
          <div className="tools-none">
            <p className="line-note">
              {hasCapability("localStores") ? "None Of Yours Yet" : DESKTOP_ONLY_REASON}
            </p>
            {hasCapability("localStores") && (
              <Button variant="ghost" size="sm" onClick={onCreateNew}>
                Write The First
              </Button>
            )}
          </div>
        ) : (
          <ul className="lines">
            {customTools.map((tool) => (
              <ToolLine
                key={tool.id}
                name={escapeForDisplay(tool.name)}
                description={escapeForDisplay(tool.description)}
                params={tool.params.flatMap(({ name }) =>
                  name === "" ? [] : [escapeForDisplay(name)],
                )}
                onEdit={() => onEdit(tool)}
                onDelete={() => onDelete(tool)}
              />
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby={builtInId} className="part">
        <h2 id={builtInId}>{`Built In, ${BUILT_IN_TOOLS.length}`}</h2>
        <ul className="lines">
          {BUILT_IN_TOOLS.map((tool) => (
            <ToolLine key={tool.name} {...tool} />
          ))}
        </ul>
      </section>
    </>
  );
}

function ToolLine({
  name,
  description,
  params,
  onEdit,
  onDelete,
}: {
  readonly name: string;
  readonly description: string;
  readonly params: readonly string[];
  /** Present on custom tools only: built-ins cannot be edited or deleted. */
  readonly onEdit?: () => void;
  readonly onDelete?: () => void;
}): React.ReactElement {
  const signatureId = useId();
  return (
    <li>
      <article aria-labelledby={signatureId} className="tool">
        <div className="tool-words">
          <h3 id={signatureId} className="tool-signature">
            {name}
            <span>{`(${params.join(", ")})`}</span>
          </h3>
          {description !== "" && <p className="line-note">{description}</p>}
        </div>
        {onEdit && onDelete && (
          <div className="tool-acts">
            <Button variant="ghost" size="sm" onClick={onEdit} aria-label={`Edit ${name}`}>
              Edit
            </Button>
            <Button variant="ghost" size="sm" onClick={onDelete} aria-label={`Delete ${name}`}>
              Delete
            </Button>
          </div>
        )}
      </article>
    </li>
  );
}
