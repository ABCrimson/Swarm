import { useAtomValue } from "jotai";
import { useId, useRef, useState } from "react";
import { HighlightedJson } from "#components/ai/HighlightedJson";
import { Button } from "#components/ui/Button";
import { Input } from "#components/ui/Input";
import {
  type CustomToolDef,
  type CustomToolIssues,
  customToolIssues,
  customToolToAnthropic,
  hasNoIssues,
  PARAM_TYPES,
  type ToolParam,
} from "#lib/custom-tools";
import { escapeForDisplay } from "#lib/display-escape";
import { oneColumnAtom } from "#store/ui";

/** Props for the tool builder form. */
interface ToolBuilderProps {
  /** Existing tool to edit, or undefined for a new tool. */
  readonly initialTool?: CustomToolDef | undefined;
  /**
   * Names this tool may not take: every built-in tool plus every other
   * custom tool. A taken name would be saved but silently never offered
   * to the model (the runtime keeps the first owner of a name).
   */
  readonly takenNames: ReadonlySet<string>;
  /** Callback on save. */
  readonly onSave: (tool: CustomToolDef) => void;
  /** Callback on cancel. */
  readonly onCancel: () => void;
}

/** What keeps a tool from being saved, in one line beside the button that was pressed. */
function whatIsMissing(name: string, issues: CustomToolIssues): string {
  const wrong = issues.params.size;
  return [
    name === "" ? "The Tool Needs A Name" : issues.name && "The Name Cannot Be Used",
    wrong > 0 && `${wrong} ${wrong === 1 ? "Parameter Needs" : "Parameters Need"} Another Name`,
  ]
    .filter(Boolean)
    .join(". ");
}

/**
 * Form for creating or editing a custom tool definition: name,
 * description, a parameter builder (name, JSON type, description per
 * row) and the execution script, beside the live JSON that
 * `customToolToAnthropic` will send.
 *
 * A name that the API would reject or another tool shadows is said in a
 * sentence under its field (`aria-invalid` + `aria-describedby`). Saving with
 * one saves nothing: it says what is missing and goes to the first such field.
 */
export function ToolBuilder({
  initialTool,
  takenNames,
  onSave,
  onCancel,
}: ToolBuilderProps): React.ReactElement {
  const [name, setName] = useState(initialTool?.name ?? "");
  const [description, setDescription] = useState(initialTool?.description ?? "");
  const [params, setParams] = useState<readonly ToolParam[]>(initialTool?.params ?? []);
  const [script, setScript] = useState(initialTool?.script ?? "// Tool execution script\n");
  const idPrefix = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const paramsRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);

  const draft: CustomToolDef = {
    id: initialTool?.id ?? "",
    name,
    description,
    params,
    script,
  };
  const issues = customToolIssues(draft, takenNames);
  /** Whether it was saved while something was missing: only then is an empty name wrong. */
  const [refused, setRefused] = useState(false);
  const nameProblem = name !== "" || refused ? issues.name : undefined;

  const updateParam = (id: string, patch: Partial<Omit<ToolParam, "id">>) => {
    setParams((prev) => prev.map((param) => (param.id === id ? { ...param, ...patch } : param)));
  };

  // The pressed Remove button unmounts with its row, so focus moves first: to the next row's, the previous row's, or Add.
  const removeParam = (id: string, index: number) => {
    const removes = paramsRef.current?.querySelectorAll("button");
    (removes?.[index + 1] ?? removes?.[index - 1] ?? addRef.current)?.focus();
    setParams((prev) => prev.filter((param) => param.id !== id));
  };

  const save = (event: React.SubmitEvent): void => {
    event.preventDefault();
    if (hasNoIssues(issues)) {
      onSave({ ...draft, id: initialTool?.id ?? crypto.randomUUID() });
      return;
    }
    setRefused(true);
    // An empty name is marked only by this render, so the field is found by what is wrong, not by its mark.
    const wrongParam = params.findIndex(({ id }) => issues.params.has(id));
    const fields = formRef.current?.querySelectorAll<HTMLElement>("input[data-names]");
    fields?.[issues.name === undefined ? wrongParam + 1 : 0]?.focus();
  };

  const nameErrorId = `${idPrefix}-name-error`;

  return (
    <div className="tool-builder">
      <form
        ref={formRef}
        onSubmit={save}
        aria-labelledby={`${idPrefix}-title`}
        className="tool-form"
      >
        <h2 id={`${idPrefix}-title`}>
          {initialTool ? `Edit ${escapeForDisplay(initialTool.name)}` : "New Tool"}
        </h2>
        <div>
          <label htmlFor={`${idPrefix}-name`}>Tool Name</label>
          <Input
            id={`${idPrefix}-name`}
            data-names="tool"
            placeholder="E.g. search_docs"
            autoComplete="off"
            spellCheck={false}
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={nameProblem !== undefined}
            aria-describedby={nameProblem === undefined ? undefined : nameErrorId}
          />
          {nameProblem !== undefined && (
            <p id={nameErrorId} className="tool-problem">
              {nameProblem}
            </p>
          )}
        </div>

        <div>
          <label htmlFor={`${idPrefix}-desc`}>Description</label>
          <textarea
            id={`${idPrefix}-desc`}
            placeholder="What Does This Tool Do?"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="swarm-input"
          />
        </div>

        <fieldset aria-labelledby={`${idPrefix}-params`} className="m-0 min-w-0 border-none p-0">
          <div className="tool-params-head">
            <span id={`${idPrefix}-params`} className="tool-label">
              Parameters
            </span>
            <Button
              ref={addRef}
              variant="secondary"
              size="sm"
              onClick={() =>
                setParams((prev) => [
                  ...prev,
                  { id: crypto.randomUUID(), name: "", type: "string", description: "" },
                ])
              }
            >
              + Add Parameter
            </Button>
          </div>

          <div ref={paramsRef} className="tool-params">
            {params.map((param, index) => {
              const error = issues.params.get(param.id);
              const errorId = `${idPrefix}-param-${param.id}-error`;
              const rowLabel = escapeForDisplay(param.name) || `Parameter ${index + 1}`;
              return (
                <div key={param.id} className="tool-param">
                  <Input
                    data-names="param"
                    placeholder="Name"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={`Parameter ${index + 1} Name`}
                    value={param.name}
                    onChange={(e) => updateParam(param.id, { name: e.target.value })}
                    aria-invalid={error !== undefined}
                    aria-describedby={error ? errorId : undefined}
                  />
                  <select
                    value={param.type}
                    onChange={(e) =>
                      updateParam(param.id, {
                        type: PARAM_TYPES.find((t) => t === e.target.value) ?? "string",
                      })
                    }
                    aria-label={`${rowLabel} Type`}
                    className="swarm-input cursor-pointer"
                  >
                    {PARAM_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {type}
                      </option>
                    ))}
                  </select>
                  <Input
                    placeholder="Description"
                    aria-label={`${rowLabel} Description`}
                    value={param.description}
                    onChange={(e) => updateParam(param.id, { description: e.target.value })}
                  />
                  <button
                    type="button"
                    className="tool-remove"
                    onClick={() => removeParam(param.id, index)}
                    aria-label={`Remove ${rowLabel}`}
                  >
                    <svg viewBox="0 0 12 12" aria-hidden="true">
                      <path d="M2 2l8 8M10 2l-8 8" />
                    </svg>
                  </button>
                  {error && (
                    <p id={errorId} className="tool-problem">
                      {error}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </fieldset>

        <div>
          <label htmlFor={`${idPrefix}-script`}>Execution Script</label>
          <textarea
            id={`${idPrefix}-script`}
            className="swarm-input tool-script"
            placeholder="// JavaScript That Runs In A Sandboxed Worker; `input` Holds The Arguments"
            value={script}
            onChange={(e) => setScript(e.target.value)}
            spellCheck={false}
          />
        </div>

        <div className="tool-form-acts">
          {refused && !hasNoIssues(issues) && (
            <p role="alert" className="tool-problem">
              {whatIsMissing(name, issues)}
            </p>
          )}
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="primary">
            Save Tool
          </Button>
        </div>
      </form>

      <WhatClaudeIsTold draft={draft} />
    </div>
  );
}

/** The JSON of `draft` as it is sent, beside or under the form; a phone folds it away. */
function WhatClaudeIsTold({ draft }: { readonly draft: CustomToolDef }): React.ReactElement {
  const titleId = useId();
  const title = <h2 id={titleId}>What Claude Is Told</h2>;
  const json = <HighlightedJson data={customToolToAnthropic(draft)} className="well" />;
  return (
    <section aria-labelledby={titleId} className="tool-told">
      {useAtomValue(oneColumnAtom) ? (
        <details>
          <summary>{title}</summary>
          {json}
        </details>
      ) : (
        <>
          {title}
          {json}
        </>
      )}
    </section>
  );
}
