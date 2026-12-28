import { use, useId, useSyncExternalStore } from "react";
import { Button } from "#components/ui/Button";
import { Reveal } from "#components/ui/Reveal";
import { escapeForDisplay } from "#lib/display-escape";
import { pluralize } from "#lib/format";
import { DESKTOP_ONLY_REASON, hasCapability, isTauri } from "#lib/tauri";
import { BUILT_IN_TEMPLATES, subscribeUserTemplates, userTemplatesResource } from "#lib/templates";
import type { SessionTemplate } from "#store/types";

interface TemplateSelectorProps {
  readonly onSelect: (template: SessionTemplate) => void;
  /** Asked for from a user template's Delete button; built-in templates have none. */
  readonly onDelete: (template: SessionTemplate) => void;
}

/**
 * The templates as lines, each with what it starts: the user's own first,
 * then the built-in ones. The user's stream in (the cached
 * `userTemplatesResource` read through `use()`, re-read after every template
 * write), and a store that cannot be read says so instead of silently showing
 * the built-ins alone. They are a local store file, so without the Tauri
 * bridge the store is never read and their section says why. A template's
 * threads are webview workers, so a build without `localAiChat` (the swarmd
 * web page) holds every template that starts any, with the reason.
 */
export function TemplateSelector({
  onSelect,
  onDelete,
}: TemplateSelectorProps): React.ReactElement {
  const reasonId = useId();
  const heldBy = hasCapability("localAiChat") ? undefined : reasonId;
  return (
    <>
      {hasCapability("localStores") && isTauri() ? (
        <Reveal
          fallback={
            <div className="part">
              <p role="status" className="line-note">
                Loading Your Templates…
              </p>
            </div>
          }
        >
          <UserTemplates onSelect={onSelect} onDelete={onDelete} heldBy={heldBy} />
        </Reveal>
      ) : (
        <section aria-label="Yours" className="part">
          <h2>Yours</h2>
          <p className="line-note">{DESKTOP_ONLY_REASON}</p>
        </section>
      )}

      <section aria-label="Built In" className="part">
        <h2>Built In</h2>
        {heldBy !== undefined && (
          <p id={heldBy} className="line-note">
            {DESKTOP_ONLY_REASON}
          </p>
        )}
        <ul className="lines">
          {BUILT_IN_TEMPLATES.map((template) => (
            <TemplateLine
              key={template.id}
              template={template}
              onSelect={onSelect}
              heldBy={heldBy}
            />
          ))}
        </ul>
      </section>
    </>
  );
}

function UserTemplates({
  onSelect,
  onDelete,
  heldBy,
}: TemplateSelectorProps & {
  readonly heldBy: string | undefined;
}): React.ReactElement | null {
  // The cached read, swapped for a fresh one whenever a template is saved
  // or deleted — this stays mounted inside a hidden <Activity> on the
  // Sessions page, so it must not keep showing the list it first read.
  const { templates, failed } = use(
    useSyncExternalStore(subscribeUserTemplates, userTemplatesResource),
  );

  if (!failed && templates.length === 0) return null;
  return (
    <section aria-label="Yours" className="part">
      <h2>Yours</h2>
      {failed ? (
        <p role="alert" className="session-problem">
          Could Not Load Your Templates.
        </p>
      ) : (
        <ul className="lines">
          {templates.map((template) => (
            <TemplateLine
              key={template.id}
              template={template}
              onSelect={onSelect}
              onDelete={onDelete}
              heldBy={heldBy}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** "2 Threads: Builder, Reviewer" */
function whatItStarts({ workerConfigs }: SessionTemplate): string {
  const count = pluralize("Thread", workerConfigs.length);
  const names = workerConfigs.flatMap(({ name }) => (name ? [escapeForDisplay(name)] : []));
  return names.length === 0 ? count : `${count}: ${names.join(", ")}`;
}

function TemplateLine({
  template,
  onSelect,
  onDelete,
  heldBy,
}: {
  readonly template: SessionTemplate;
  readonly onSelect: (template: SessionTemplate) => void;
  readonly onDelete?: (template: SessionTemplate) => void;
  /** Set where no thread of it can start; the element with this id says why. */
  readonly heldBy: string | undefined;
}): React.ReactElement {
  const held = heldBy !== undefined && template.workerConfigs.length > 0;
  const name = escapeForDisplay(template.name);
  return (
    <li className="template">
      <div className="template-words">
        <h3 className="line-title">
          <bdi>{name}</bdi>
        </h3>
        {template.description !== "" && (
          <p className="line-note">
            <bdi>{escapeForDisplay(template.description)}</bdi>
          </p>
        )}
        <p className="template-starts">{whatItStarts(template)}</p>
      </div>
      <div className="template-acts">
        {onDelete !== undefined && (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Delete Template "${name}"`}
            onClick={() => onDelete(template)}
          >
            Delete
          </Button>
        )}
        <Button
          variant="secondary"
          size="sm"
          disabled={held}
          aria-label={`Start ${name}`}
          aria-describedby={held ? heldBy : undefined}
          onClick={() => onSelect(template)}
        >
          Start
        </Button>
      </div>
    </li>
  );
}
