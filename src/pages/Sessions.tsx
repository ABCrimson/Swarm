import { Activity, useActionState, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "#components/layout/PageHeader";
import { HistorySearch } from "#components/session/HistorySearch";
import { SessionActions } from "#components/session/SessionActions";
import { SessionList } from "#components/session/SessionList";
import { TemplateSelector } from "#components/session/TemplateSelector";
import { Button } from "#components/ui/Button";
import { ConfirmDialog } from "#components/ui/ConfirmDialog";
import { SEGMENT_LIST_CLASS, SEGMENT_TAB_CLASS } from "#components/ui/Tabs";
import { escapeForDisplay, escapePathForDisplay } from "#lib/display-escape";
import { exportAsMarkdown, exportMetricsCSV, saveToFile, sessionFileSlug } from "#lib/export";
import { pluralizeWorkers } from "#lib/format";
import { errorMessage } from "#lib/is-error";
import { deleteSession, exportSessionToFile } from "#lib/session-lifecycle";
import { createSnapshot } from "#lib/snapshots";
import { DESKTOP_ONLY_REASON, hasCapability } from "#lib/tauri";
import {
  applyTemplate,
  createTemplateFromSession,
  deleteUserTemplate,
  saveUserTemplate,
} from "#lib/templates";
import { useSessionStore } from "#store/sessions";
import { useSystemStore } from "#store/system";
import type { Session, SessionTemplate } from "#store/types";

type SessionView = "list" | "search" | "templates";

const VIEWS = [
  { id: "list", label: "List" },
  { id: "search", label: "Search" },
  { id: "templates", label: "Templates" },
] as const satisfies readonly { readonly id: SessionView; readonly label: string }[];

/** A stable (module-level) ref callback, so it runs once per mount — never again on a re-render. */
function focusOnMount(element: HTMLInputElement | null): void {
  element?.focus();
}

// ── Actions (module level: each one owns its try/catch and its toast) ──

async function deleteSessionWithReport(session: Session): Promise<void> {
  try {
    await deleteSession(session.id);
    toast.success(`Session "${escapeForDisplay(session.name)}" Deleted`);
  } catch (err) {
    toast.error(`Failed To Delete Session: ${escapeForDisplay(errorMessage(err))}`);
  }
}

async function deleteTemplateWithReport(template: SessionTemplate): Promise<void> {
  try {
    await deleteUserTemplate(template.id);
    toast.success(`Template "${escapeForDisplay(template.name)}" Deleted`);
  } catch (err) {
    toast.error(`Failed To Delete Template: ${escapeForDisplay(errorMessage(err))}`);
  }
}

async function exportSessionJson(id: string): Promise<void> {
  const session = useSessionStore.getState().sessions.get(id);
  if (session == null) return;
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

async function exportMetrics(): Promise<void> {
  try {
    // Read at click time: subscribing would re-render this page on every metrics tick.
    const csv = exportMetricsCSV(useSystemStore.getState().metrics.history);
    const path = await saveToFile(csv, "swarm-metrics.csv", "CSV", "csv");
    if (path != null) toast.success(`Metrics Exported To ${escapePathForDisplay(path)}`);
  } catch (err) {
    toast.error(`Metrics Export Failed: ${escapeForDisplay(errorMessage(err))}`);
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

/**
 * Applies `template` (a new session plus one worker per spec) and reports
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
        `Template "${escapeForDisplay(template.name)}" Has No Workers — Created An Empty Session`,
      );
    } else if (spawned === 0) {
      toast.error(
        `Template "${escapeForDisplay(template.name)}" Failed — 0 Of ${total} Workers Spawned`,
        {
          description: failures.join("; "),
        },
      );
    } else if (spawned < total) {
      toast.warning(
        `Template "${escapeForDisplay(template.name)}" Partially Applied — ${spawned} Of ${total} Workers Spawned`,
        { description: failures.join("; ") },
      );
    } else {
      toast.success(
        `Template "${escapeForDisplay(template.name)}" Applied — ${pluralizeWorkers(spawned)} Spawned`,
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
    return failure("This Session Has No Workers To Save As A Template.");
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

/**
 * Sessions page: the session list, history search and template views,
 * plus session create/import, snapshots and export (Markdown, JSON, and
 * the metrics history as CSV).
 *
 * Each view sits in an `<Activity>`, so switching views hides the others
 * instead of unmounting them — a search query, its date range and the
 * list's scroll position survive a round trip through another view.
 */
export function Sessions(): React.ReactElement {
  const [view, setView] = useState<SessionView>("list");
  const [templateSourceId, setTemplateSourceId] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [templateToDelete, setTemplateToDelete] = useState<SessionTemplate | null>(null);
  const templateOpenerRef = useRef<HTMLElement | null>(null);
  // Every export goes through a native save dialog; without one the buttons
  // stay visible but disabled, described by the reason.
  const canExportFiles = hasCapability("workspaceBrowsing");
  const exportReasonId = useId();
  // Snapshots and templates live in local store files, which only the
  // desktop transport offers.
  const canUseLocalStores = hasCapability("localStores");

  // The session menu has already returned focus to its trigger; remember it
  // so closing the form hands focus back instead of dropping it to <body>.
  const openTemplateForm = (id: string): void => {
    templateOpenerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTemplateSourceId(id);
  };

  const closeTemplateForm = (): void => {
    const opener = templateOpenerRef.current;
    templateOpenerRef.current = null;
    if (opener?.isConnected) opener.focus();
    setTemplateSourceId(null);
  };
  const setActiveSession = useSessionStore((s) => s.setActiveSession);
  const activeSession = useSessionStore((s) =>
    s.activeSessionId == null ? undefined : s.sessions.get(s.activeSessionId),
  );
  const templateSource = useSessionStore((s) =>
    templateSourceId == null ? undefined : s.sessions.get(templateSourceId),
  );
  // Undefined again if the session goes away while the question is up, which closes it.
  const deleteTarget = useSessionStore((s) =>
    deleteId == null ? undefined : s.sessions.get(deleteId),
  );

  const handleTemplateSelect = (template: SessionTemplate) => {
    setView("list");
    void applyTemplateWithReport(template);
  };

  const handleSearchResultSelect = (sessionId: string) => {
    setActiveSession(sessionId);
    setView("list");
  };

  return (
    <div className="flex h-full flex-col overflow-auto">
      <PageHeader title="Sessions" />
      <div className="flex min-h-0 flex-1 flex-col gap-6 px-7 pb-6">
        <div className="glass-panel flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border p-3">
          <SessionActions />

          <div className="flex flex-wrap items-center gap-2">
            <fieldset className={`m-0 ${SEGMENT_LIST_CLASS}`}>
              <legend className="sr-only">View</legend>
              {VIEWS.map(({ id, label }) => (
                <ViewToggle
                  key={id}
                  label={label}
                  active={view === id}
                  onClick={() => setView(id)}
                />
              ))}
            </fieldset>

            {/* Actions on the active session */}
            {activeSession != null && (
              <div className="ml-2 flex items-center gap-1 border-l border-border pl-2">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!canUseLocalStores}
                  aria-describedby={canUseLocalStores ? undefined : exportReasonId}
                  onClick={() => void snapshotSession(activeSession)}
                >
                  Snapshot
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!canExportFiles}
                  aria-describedby={canExportFiles ? undefined : exportReasonId}
                  onClick={() => void exportSessionMarkdown(activeSession)}
                >
                  Export MD
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!canExportFiles}
                  aria-describedby={canExportFiles ? undefined : exportReasonId}
                  onClick={() => void exportSessionJson(activeSession.id)}
                >
                  Export JSON
                </Button>
              </div>
            )}
            <Button
              variant="ghost"
              size="sm"
              disabled={!canExportFiles}
              aria-describedby={canExportFiles ? undefined : exportReasonId}
              onClick={() => void exportMetrics()}
            >
              Export Metrics
            </Button>
            {(!canExportFiles || (activeSession != null && !canUseLocalStores)) && (
              <span id={exportReasonId} className="text-fg-dim text-xs">
                {DESKTOP_ONLY_REASON}
              </span>
            )}
          </div>
        </div>

        {templateSource != null && (
          <TemplateForm
            key={templateSource.id}
            session={templateSource}
            onDone={closeTemplateForm}
          />
        )}

        {deleteTarget != null && (
          <ConfirmDialog
            title="Delete Session?"
            confirmLabel="Delete Session"
            onClose={(confirmed) => {
              setDeleteId(null);
              if (confirmed) void deleteSessionWithReport(deleteTarget);
            }}
          >
            "{escapeForDisplay(deleteTarget.name)}" Will Be Deleted. This Cannot Be Undone.
          </ConfirmDialog>
        )}

        {templateToDelete != null && (
          <ConfirmDialog
            title="Delete Template?"
            confirmLabel="Delete Template"
            onClose={(confirmed) => {
              setTemplateToDelete(null);
              if (!confirmed) return;
              // The pressed Delete button unmounts with its card, and the re-read hides the
              // other cards for a moment, so focus moves to a control that stays.
              document
                .querySelector<HTMLElement>('button[aria-label="Close Template Selector"]')
                ?.focus();
              void deleteTemplateWithReport(templateToDelete);
            }}
          >
            "{escapeForDisplay(templateToDelete.name)}" Will Be Deleted. This Cannot Be Undone.
          </ConfirmDialog>
        )}

        <div className="min-h-0 flex-1">
          <Activity mode={view === "list" ? "visible" : "hidden"}>
            <SessionList
              onDelete={setDeleteId}
              onExport={(id) => void exportSessionJson(id)}
              onCreateTemplate={openTemplateForm}
            />
          </Activity>
          <Activity mode={view === "search" ? "visible" : "hidden"}>
            <HistorySearch onResultSelect={handleSearchResultSelect} />
          </Activity>
          <Activity mode={view === "templates" ? "visible" : "hidden"}>
            <TemplateSelector
              onSelect={handleTemplateSelect}
              onDelete={setTemplateToDelete}
              onClose={() => setView("list")}
            />
          </Activity>
        </div>
      </div>
    </div>
  );
}

/**
 * The inline "Save As Template" form for one session (keyed by it, so
 * opening it for another session starts fresh and focuses the name).
 * Submission is a form action: while the save is pending the submit
 * button is disabled, so Enter plus a click can never save twice.
 */
function TemplateForm({
  session,
  onDone,
}: {
  readonly session: Session;
  readonly onDone: () => void;
}): React.ReactElement {
  const nameId = useId();
  const descriptionId = useId();
  const errorId = useId();
  const [state, saveAction, saving] = useActionState(
    async (_previous: TemplateFormState, form: FormData) => {
      const next = await saveSessionAsTemplate(session, form);
      if (next.saved) onDone();
      return next;
    },
    INITIAL_TEMPLATE_FORM,
  );

  const labelClass = "text-xs font-medium text-fg-muted";
  const errorProps =
    state.error != null ? { "aria-invalid": true, "aria-describedby": errorId } : {};

  return (
    <form
      action={saveAction}
      aria-label={`Save "${escapeForDisplay(session.name)}" As A Template`}
      className="flex flex-wrap items-center gap-3 rounded-lg border border-plasma/30 bg-plasma/8 p-3"
      onKeyDown={(e) => {
        if (e.key === "Escape") onDone();
      }}
    >
      <label htmlFor={nameId} className={labelClass}>
        Template Name
      </label>
      <input
        id={nameId}
        name="name"
        type="text"
        required
        ref={focusOnMount}
        defaultValue={state.name ?? session.name}
        className="swarm-input h-8 flex-1 text-sm"
        {...errorProps}
      />
      <label htmlFor={descriptionId} className={labelClass}>
        Description
      </label>
      <input
        id={descriptionId}
        name="description"
        type="text"
        placeholder="Optional"
        defaultValue={state.description}
        className="swarm-input h-8 flex-1 text-sm"
      />
      <Button type="submit" variant="primary" size="sm" loading={saving}>
        Save Template
      </Button>
      <Button variant="ghost" size="sm" onClick={onDone}>
        Cancel
      </Button>
      {state.error != null && (
        <span id={errorId} role="alert" className="basis-full text-rose text-xs">
          {state.error}
        </span>
      )}
    </form>
  );
}

function ViewToggle({
  label,
  active,
  onClick,
}: {
  readonly label: string;
  readonly active: boolean;
  readonly onClick: () => void;
}): React.ReactElement {
  return (
    <button type="button" aria-pressed={active} onClick={onClick} className={SEGMENT_TAB_CLASS}>
      {label}
    </button>
  );
}
