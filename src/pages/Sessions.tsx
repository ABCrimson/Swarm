import "./sessions.css";
import { Activity, useActionState, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import { PageHeader } from "#components/layout/PageHeader";
import { HistorySearch } from "#components/session/HistorySearch";
import { SessionActions } from "#components/session/SessionActions";
import { SessionList } from "#components/session/SessionList";
import { TemplateSelector } from "#components/session/TemplateSelector";
import { Button } from "#components/ui/Button";
import { ConfirmDialog } from "#components/ui/ConfirmDialog";
import { Input } from "#components/ui/Input";
import { SEGMENT_LIST_CLASS, SEGMENT_TAB_CLASS } from "#components/ui/Tabs";
import { isNowhere } from "#hooks/usePageKeys";
import { escapeForDisplay, escapePathForDisplay } from "#lib/display-escape";
import { exportAsMarkdown, saveToFile, sessionFileSlug } from "#lib/export";
import { pluralize } from "#lib/format";
import { errorMessage } from "#lib/is-error";
import { deleteSession, exportSessionToFile } from "#lib/session-lifecycle";
import { createSnapshot } from "#lib/snapshots";
import { hasCapability } from "#lib/tauri";
import {
  applyTemplate,
  createTemplateFromSession,
  deleteUserTemplate,
  saveUserTemplate,
} from "#lib/templates";
import { useSessionStore } from "#store/sessions";
import type { Session, SessionTemplate } from "#store/types";

type SessionView = "list" | "search" | "templates";

const VIEWS = [
  { id: "list", label: "Sessions" },
  { id: "search", label: "Search" },
  { id: "templates", label: "Templates" },
] as const satisfies readonly { readonly id: SessionView; readonly label: string }[];

/** A stable (module-level) ref callback, so it runs once per mount — never again on a re-render. */
function focusOnMount(element: HTMLInputElement | null): void {
  element?.focus();
}

// ── Actions (module level: each one owns its try/catch and its toast) ──

/** Whether it is gone. */
async function deleteSessionWithReport(session: Session): Promise<boolean> {
  try {
    await deleteSession(session.id);
  } catch (err) {
    toast.error(`Failed To Delete Session: ${escapeForDisplay(errorMessage(err))}`);
    return false;
  }
  toast.success(`Session "${escapeForDisplay(session.name)}" Deleted`);
  return true;
}

async function deleteTemplateWithReport(template: SessionTemplate): Promise<void> {
  try {
    await deleteUserTemplate(template.id);
    toast.success(`Template "${escapeForDisplay(template.name)}" Deleted`);
  } catch (err) {
    toast.error(`Failed To Delete Template: ${escapeForDisplay(errorMessage(err))}`);
  }
}

async function exportSessionJson(session: Session): Promise<void> {
  try {
    const path = await exportSessionToFile(session);
    if (path != null) toast.success(`Session Exported To ${escapePathForDisplay(path)}`);
  } catch (err) {
    toast.error(`Export Failed: ${escapeForDisplay(errorMessage(err))}`);
  }
}

async function exportSessionMarkdown(session: Session): Promise<void> {
  try {
    const markdown = exportAsMarkdown(session);
    const path = await saveToFile(
      markdown,
      `${sessionFileSlug(session.name)}.md`,
      "Markdown",
      "md",
    );
    if (path != null) toast.success(`Session Exported To ${escapePathForDisplay(path)}`);
  } catch (err) {
    toast.error(`Export Failed: ${escapeForDisplay(errorMessage(err))}`);
  }
}

async function snapshotSession(session: Session): Promise<void> {
  try {
    await createSnapshot(session);
    toast.success("Snapshot Created");
  } catch (err) {
    toast.error(`Failed To Create Snapshot: ${escapeForDisplay(errorMessage(err))}`);
  }
}

/** `act` on the session called `id` as it is now, if it is still there. */
function on(act: (session: Session) => Promise<void>): (id: string) => void {
  return (id) => {
    const session = useSessionStore.getState().sessions.get(id);
    if (session !== undefined) void act(session);
  };
}

/**
 * Applies `template` (a new session plus one thread per spec) and reports
 * honestly: an empty template, a total spawn failure and a partial one
 * each get their own message rather than a blanket success.
 */
async function applyTemplateWithReport(template: SessionTemplate): Promise<void> {
  const total = template.workerConfigs.length;
  try {
    const { session, workerIds, failures } = await applyTemplate(template);
    useSessionStore.getState().setActiveSession(session.id);
    const spawned = workerIds.length;
    if (total === 0) {
      toast.warning(
        `Template "${escapeForDisplay(template.name)}" Starts No Threads — Created An Empty Session`,
      );
    } else if (spawned === 0) {
      toast.error(
        `Template "${escapeForDisplay(template.name)}" Failed — 0 Of ${total} Threads Started`,
        {
          description: failures.join("; "),
        },
      );
    } else if (spawned < total) {
      toast.warning(
        `Template "${escapeForDisplay(template.name)}" Partially Applied — ${spawned} Of ${total} Threads Started`,
        { description: failures.join("; ") },
      );
    } else {
      toast.success(
        `Template "${escapeForDisplay(template.name)}" Applied — ${pluralize("Thread", spawned)} Started`,
      );
    }
  } catch (err) {
    toast.error(
      `Failed To Apply Template "${escapeForDisplay(template.name)}": ${escapeForDisplay(errorMessage(err))}`,
    );
  }
}

/** What the save-as-template form action leaves behind for the next render. */
interface TemplateFormState {
  readonly error: string | null;
  readonly saved: boolean;
  /** The submitted values, so a failed submit (which resets the form) keeps what was typed. */
  readonly name: string | null;
  readonly description: string;
}

const INITIAL_TEMPLATE_FORM: TemplateFormState = {
  error: null,
  saved: false,
  name: null,
  description: "",
};

async function saveSessionAsTemplate(session: Session, form: FormData): Promise<TemplateFormState> {
  const name = String(form.get("name") ?? "").trim();
  const description = String(form.get("description") ?? "").trim();
  const failure = (error: string): TemplateFormState => ({
    error,
    saved: false,
    name,
    description,
  });

  if (name === "") return failure("Enter A Template Name.");
  const template = createTemplateFromSession(session, { name, description });
  if (template.workerConfigs.length === 0) {
    return failure("This Session Has No Threads To Save As A Template.");
  }
  try {
    await saveUserTemplate(template);
  } catch (err) {
    return failure(`Failed To Save Template: ${escapeForDisplay(errorMessage(err))}`);
  }
  toast.success(`Template "${escapeForDisplay(name)}" Saved`);
  return { ...INITIAL_TEMPLATE_FORM, saved: true };
}

// ── Page ─────────────────────────────────────────────

/** Gives the focus to the first of `targets` that can take it. */
function focusFirst(...targets: readonly (HTMLElement | null | undefined)[]): void {
  for (const target of targets) {
    target?.focus();
    if (target != null && document.activeElement === target) return;
  }
}

/**
 * The sessions by day, a search over them, and the templates. What is done to
 * a session is in the menu of its line; the head makes a new one or takes one
 * from a file.
 *
 * Each view sits in an `<Activity>` with a scroller of its own, so switching
 * hides the others instead of unmounting them: a search, its dates and the
 * place in the list are there on the way back.
 */
export function Sessions(): React.ReactElement {
  const [view, setView] = useState<SessionView>("list");
  const [templateSourceId, setTemplateSourceId] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [templateToDelete, setTemplateToDelete] = useState<SessionTemplate | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);

  /** The buttons of the lines on screen that open their menus, by session. */
  const menuButtons = (): Map<string, HTMLElement> =>
    new Map(
      [...(pageRef.current?.querySelectorAll<HTMLElement>("[data-session]") ?? [])].flatMap(
        (line) => {
          const button = line.querySelector<HTMLElement>('[aria-haspopup="menu"]');
          return button === null ? [] : [[line.dataset["session"] ?? "", button] as const];
        },
      ),
    );
  const viewButton = (): HTMLElement | null | undefined =>
    pageRef.current?.querySelector<HTMLElement>('.page-bar [aria-pressed="true"]');

  // The form has the focus: it goes back to the line it was asked for on, or
  // where another view hides that, to the name of the view.
  const closeTemplateForm = (): void => {
    focusFirst(menuButtons().get(templateSourceId ?? ""), viewButton());
    setTemplateSourceId(null);
  };
  const setActiveSession = useSessionStore((s) => s.setActiveSession);
  const templateSource = useSessionStore((s) =>
    templateSourceId == null ? undefined : s.sessions.get(templateSourceId),
  );
  // Undefined again if the session goes away while the question is up, which closes it.
  const deleteTarget = useSessionStore((s) =>
    deleteId == null ? undefined : s.sessions.get(deleteId),
  );

  /** The line leaves with its button, which has the focus: the line beside it takes it. */
  const handleDelete = async (session: Session): Promise<void> => {
    const buttons = [...menuButtons()];
    const at = buttons.findIndex(([id]) => id === session.id);
    if (!(await deleteSessionWithReport(session))) return;
    // Wherever a person has gone meanwhile, it stays.
    if (!isNowhere(document.activeElement)) return;
    focusFirst(
      buttons[at + 1]?.[1],
      buttons[at - 1]?.[1],
      pageRef.current?.querySelector<HTMLElement>(".page-acts button"),
    );
  };

  /** The list, for what was pressed in another view, which goes with its focus: the line of `sessionId` takes it, or the name of the list. */
  const showList = (sessionId = ""): void => {
    flushSync(() => setView("list"));
    focusFirst(menuButtons().get(sessionId), viewButton());
  };

  const handleTemplateSelect = (template: SessionTemplate) => {
    showList();
    void applyTemplateWithReport(template);
  };

  const handleSearchResultSelect = (sessionId: string) => {
    setActiveSession(sessionId);
    showList(sessionId);
  };

  return (
    <div ref={pageRef} className="page">
      <PageHeader title="Sessions" actions={<SessionActions />} />
      <div className="page-bar">
        <fieldset className={SEGMENT_LIST_CLASS}>
          <legend className="sr-only">View</legend>
          {VIEWS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className={SEGMENT_TAB_CLASS}
              aria-pressed={view === id}
              data-label={label}
              onClick={() => setView(id)}
            >
              {label}
            </button>
          ))}
        </fieldset>
        {templateSource != null && (
          <TemplateForm
            key={templateSource.id}
            session={templateSource}
            onDone={closeTemplateForm}
          />
        )}
      </div>

      {deleteTarget != null && (
        <ConfirmDialog
          title="Delete Session?"
          confirmLabel="Delete Session"
          onClose={(confirmed) => {
            setDeleteId(null);
            if (confirmed) void handleDelete(deleteTarget);
          }}
        >
          "<bdi>{escapeForDisplay(deleteTarget.name)}</bdi>" Will Be Deleted. This Cannot Be Undone.
        </ConfirmDialog>
      )}

      {templateToDelete != null && (
        <ConfirmDialog
          title="Delete Template?"
          confirmLabel="Delete Template"
          onClose={(confirmed) => {
            setTemplateToDelete(null);
            if (!confirmed) return;
            // The pressed Delete button leaves with its line, and the re-read hides the
            // others for a moment, so the focus moves to a control that stays.
            focusFirst(viewButton());
            void deleteTemplateWithReport(templateToDelete);
          }}
        >
          "<bdi>{escapeForDisplay(templateToDelete.name)}</bdi>" Will Be Deleted. This Cannot Be
          Undone.
        </ConfirmDialog>
      )}

      <Activity mode={view === "list" ? "visible" : "hidden"}>
        <div className="page-body">
          <SessionList
            onSnapshot={on(snapshotSession)}
            onExportMarkdown={on(exportSessionMarkdown)}
            onExportJson={on(exportSessionJson)}
            onCreateTemplate={setTemplateSourceId}
            onDelete={setDeleteId}
          />
        </div>
      </Activity>
      <Activity mode={view === "search" ? "visible" : "hidden"}>
        <div className="page-body">
          <HistorySearch onResultSelect={handleSearchResultSelect} />
        </div>
      </Activity>
      <Activity mode={view === "templates" ? "visible" : "hidden"}>
        {/* Where no template can start, nothing in it takes the focus: the keys scroll the page itself. */}
        <section
          className="page-body"
          aria-label="Templates"
          tabIndex={hasCapability("localAiChat") ? undefined : 0}
        >
          <TemplateSelector onSelect={handleTemplateSelect} onDelete={setTemplateToDelete} />
        </section>
      </Activity>
    </div>
  );
}

/**
 * The inline "Save As Template" form for one session (keyed by it, so
 * opening it for another session starts fresh and focuses the name).
 * Submission is a form action: while the save is pending the submit
 * button is held, so Enter plus a click can never save twice.
 */
function TemplateForm({
  session,
  onDone,
}: {
  readonly session: Session;
  readonly onDone: () => void;
}): React.ReactElement {
  const id = useId();
  const [state, saveAction, saving] = useActionState(
    async (_previous: TemplateFormState, form: FormData) => {
      const next = await saveSessionAsTemplate(session, form);
      if (next.saved) onDone();
      return next;
    },
    INITIAL_TEMPLATE_FORM,
  );
  const errorProps =
    state.error != null ? { "aria-invalid": true, "aria-describedby": `${id}-error` } : {};

  return (
    <form
      action={saveAction}
      aria-labelledby={`${id}-title`}
      className="template-form"
      onKeyDown={(e) => {
        if (e.key === "Escape") onDone();
      }}
    >
      <p id={`${id}-title`} className="line-title">
        Save "<bdi>{escapeForDisplay(session.name)}</bdi>" As A Template
      </p>
      <div>
        <label htmlFor={`${id}-name`}>Template Name</label>
        <Input
          id={`${id}-name`}
          name="name"
          required
          ref={focusOnMount}
          defaultValue={state.name ?? session.name}
          {...errorProps}
        />
      </div>
      <div>
        <label htmlFor={`${id}-description`}>Description</label>
        <Input
          id={`${id}-description`}
          name="description"
          placeholder="Optional"
          defaultValue={state.description}
        />
      </div>
      <div className="template-form-acts">
        <Button variant="ghost" size="sm" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" size="sm" loading={saving}>
          Save Template
        </Button>
      </div>
      {state.error != null && (
        <p id={`${id}-error`} role="alert" className="session-problem">
          {state.error}
        </p>
      )}
    </form>
  );
}
