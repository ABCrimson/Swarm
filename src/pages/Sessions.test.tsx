import "#test/top-layer-shim";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSnapshot } from "#lib/snapshots";
import type { applyTemplate, UserTemplatesResult } from "#lib/templates";
import { BUILT_IN_TEMPLATES } from "#lib/templates";
import { Sessions } from "#pages/Sessions";
import { useSessionStore } from "#store/sessions";
import type { Session, SessionTemplate } from "#store/types";
import { useWorkerAgentStore } from "#store/worker-agents";
import { useWorkerStore } from "#store/workers";

const mockSaveUserTemplate = vi.fn<(template: SessionTemplate) => Promise<void>>();
const mockDeleteUserTemplate = vi.fn<(id: string) => Promise<void>>();
const mockApplyTemplate = vi.fn<typeof applyTemplate>();
/** One promise per test, like the real cached resource (a fresh promise per call would re-suspend forever). */
let userTemplates: Promise<UserTemplatesResult>;
vi.mock(import("#lib/templates"), async (importOriginal) => ({
  ...(await importOriginal()),
  saveUserTemplate: (template) => mockSaveUserTemplate(template),
  deleteUserTemplate: (id) => mockDeleteUserTemplate(id),
  applyTemplate: (template) => mockApplyTemplate(template),
  userTemplatesResource: () => userTemplates,
}));

/** `true` makes the active transport report no capabilities (the `build:web` page). */
const web = vi.hoisted(() => ({ on: false }));
vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  hasCapability: () => !web.on,
}));

const mockDeleteSession = vi.fn<(id: string) => Promise<void>>();
vi.mock(import("#lib/session-lifecycle"), async (importOriginal) => ({
  ...(await importOriginal()),
  deleteSession: (id) => mockDeleteSession(id),
}));

vi.mock(import("#lib/snapshots"), { spy: true });

const mockSaveToFile = vi.fn<(...args: unknown[]) => Promise<string | null>>();
vi.mock(import("#lib/export"), async (importOriginal) => ({
  ...(await importOriginal()),
  saveToFile: (...args) => mockSaveToFile(...args),
}));

const WORKER_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";

function addSession(overrides: Partial<Session> = {}): Session {
  const session: Session = {
    id: crypto.randomUUID(),
    name: "Research Sprint",
    workerIds: [],
    createdAt: "2026-09-01T12:00:00.000Z",
    updatedAt: "2026-09-01T12:00:00.000Z",
    ...overrides,
  };
  useSessionStore.getState().addSession(session);
  return session;
}

function resetStores(): void {
  const sessions = useSessionStore.getState();
  for (const [id] of sessions.sessions) sessions.removeSession(id);
  sessions.setActiveSession(null);
  useWorkerStore.getState().removeWorker(WORKER_ID);
  useWorkerAgentStore.getState().removeAgentMetadata(WORKER_ID);
}

async function renderPage() {
  await act(async () => {
    render(<Sessions />);
  });
}

/** Chooses `name` in the menu of the session called `of`. */
async function choose(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  of = "Research Sprint",
): Promise<void> {
  await user.click(screen.getByRole("button", { name: `Actions For Session "${of}"` }));
  await user.click(screen.getByRole("menuitem", { name: new RegExp(`^${name}`) }));
}

beforeEach(() => {
  web.on = false;
  vi.stubGlobal("isTauri", true);
  resetStores();
  mockSaveUserTemplate.mockReset().mockResolvedValue(undefined);
  mockSaveToFile.mockReset().mockResolvedValue(null);
  vi.mocked(createSnapshot)
    .mockReset()
    .mockImplementation(async (session) => ({
      id: crypto.randomUUID(),
      sessionId: session.id,
      timestamp: "2026-09-01T12:00:00.000Z",
      data: { session, workers: {} },
    }));
  mockApplyTemplate.mockReset();
  userTemplates = Promise.resolve({ templates: [], failed: false });
});
afterEach(() => {
  cleanup();
  resetStores();
});

describe("Sessions — local stores need the local-stores capability", () => {
  it("holds the snapshot and the template, with the reason, in the browser build", async () => {
    web.on = true;
    const user = userEvent.setup();
    addSession();
    await renderPage();

    await choose(user, "Take A Snapshot");
    // It does nothing, so the menu stays, with the reason in it.
    for (const name of [/^Take A Snapshot/, /^Save As Template/]) {
      const item = screen.getByRole("menuitem", { name });
      expect(item).toHaveAttribute("aria-disabled", "true");
      expect(item).toHaveTextContent("Available In The Desktop App Only");
      await user.click(item);
    }
    expect(createSnapshot).not.toHaveBeenCalled();
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
  });
});

describe("Sessions — Save As Template", () => {
  // A saved template carries the session's reproducible workers in workerConfigs; an empty
  // list would make every apply report "0 Of 0 Workers Spawned".
  it("saves a template carrying the session's workers", async () => {
    const user = userEvent.setup();
    useWorkerStore.getState().addWorker({
      id: WORKER_ID,
      state: "running",
      name: "Analyst",
      startedAt: "2026-09-01T12:00:00.000Z",
    });
    useWorkerAgentStore
      .getState()
      .setAgentMetadata(WORKER_ID, { role: "analyst", model: "opus", systemPrompt: "Analyze." });
    addSession({ workerIds: [WORKER_ID] });
    await renderPage();

    await choose(user, "Save As Template");
    const form = screen.getByRole("form", { name: 'Save "Research Sprint" As A Template' });
    const name = within(form).getByRole("textbox", { name: "Template Name" });
    expect(name).toHaveValue("Research Sprint");
    expect(name).toHaveFocus();

    await user.type(within(form).getByRole("textbox", { name: "Description" }), "Mine");
    await user.click(within(form).getByRole("button", { name: "Save Template" }));

    expect(mockSaveUserTemplate).toHaveBeenCalledOnce();
    expect(mockSaveUserTemplate.mock.calls[0]?.[0]).toMatchObject({
      name: "Research Sprint",
      description: "Mine",
      builtIn: false,
      workerConfigs: [
        { name: "Analyst", role: "analyst", model: "opus", systemPrompt: "Analyze." },
      ],
    });
    expect(toast.success).toHaveBeenCalledWith('Template "Research Sprint" Saved');
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
  });

  it("refuses to save a session with no reproducible workers, saying why", async () => {
    const user = userEvent.setup();
    addSession({ workerIds: ["0a0b0c0d-0e0f-4a1b-8c2d-3e4f5a6b7c8d"] });
    await renderPage();

    await choose(user, "Save As Template");
    await user.click(screen.getByRole("button", { name: "Save Template" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This Session Has No Threads To Save As A Template.",
    );
    expect(mockSaveUserTemplate).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Template Name" })).toHaveAttribute(
      "aria-invalid",
      "true",
    );
  });

  it("saves once when Enter and a click race while the save is pending", async () => {
    const user = userEvent.setup();
    const pending = Promise.withResolvers<void>();
    mockSaveUserTemplate.mockReturnValue(pending.promise);
    useWorkerStore.getState().addWorker({
      id: WORKER_ID,
      state: "running",
      name: "Analyst",
      startedAt: "2026-09-01T12:00:00.000Z",
    });
    addSession({ workerIds: [WORKER_ID] });
    await renderPage();

    await choose(user, "Save As Template");
    await user.type(screen.getByRole("textbox", { name: "Template Name" }), "{Enter}");
    await user.click(screen.getByRole("button", { name: /Save Template/ }));

    expect(mockSaveUserTemplate).toHaveBeenCalledOnce();
    await act(async () => {
      pending.resolve();
    });
    expect(mockSaveUserTemplate).toHaveBeenCalledOnce();
  });

  it("returns focus to the menu trigger when the form closes", async () => {
    const user = userEvent.setup();
    addSession();
    await renderPage();

    const trigger = screen.getByRole("button", { name: 'Actions For Session "Research Sprint"' });
    await choose(user, "Save As Template");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    await choose(user, "Save As Template");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});

describe("Sessions — views", () => {
  it("marks the active view with aria-pressed", async () => {
    const user = userEvent.setup();
    await renderPage();

    expect(screen.getByRole("button", { name: "Sessions" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(screen.getByRole("button", { name: "Search" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Sessions" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("keeps a search behind the list and behind the templates", async () => {
    const user = userEvent.setup();
    await renderPage();
    await user.click(screen.getByRole("button", { name: "Search" }));
    await user.type(screen.getByRole("searchbox"), "tides");
    await user.click(screen.getByRole("button", { name: "Sessions" }));
    await user.click(screen.getByRole("button", { name: "Templates" }));
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(screen.getByRole("searchbox")).toHaveValue("tides");
  });
});

it("leads from a search hit to the line of its session, with the focus", async () => {
  const user = userEvent.setup();
  const { id } = addSession();
  await renderPage();
  await user.click(screen.getByRole("button", { name: "Search" }));
  await user.type(screen.getByRole("searchbox"), "Research{Enter}");
  await user.click(await screen.findByRole("button", { name: /Research Sprint/ }));
  expect(useSessionStore.getState().activeSessionId).toBe(id);
  expect(
    screen.getByRole("button", { name: 'Actions For Session "Research Sprint"' }),
  ).toHaveFocus();
});

describe("Sessions — the menu of a line", () => {
  it("acts on the session whose menu was opened, not on the one in use", async () => {
    const user = userEvent.setup();
    const [used, other] = [addSession({ name: "Used" }), addSession({ name: "Other" })];
    useSessionStore.getState().setActiveSession(used.id);
    await renderPage();
    await user.click(screen.getByRole("button", { name: 'Actions For Session "Other"' }));
    const menu = within(await screen.findByRole("menu"));
    await user.click(menu.getByRole("menuitem", { name: "Take A Snapshot" }));
    await waitFor(() =>
      expect(createSnapshot).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: other.id }),
      ),
    );
    expect(toast.success).toHaveBeenCalledWith("Snapshot Created");
  });

  it("uses the session it was opened on", async () => {
    const user = userEvent.setup();
    const [used, other] = [addSession({ name: "Used" }), addSession({ name: "Other" })];
    useSessionStore.getState().setActiveSession(used.id);
    await renderPage();
    await choose(user, "Use This Session", "Other");
    expect(useSessionStore.getState().activeSessionId).toBe(other.id);
  });
});

describe("Sessions — export and templates", () => {
  it("holds every file export and says why when the transport cannot browse files", async () => {
    web.on = true;
    const user = userEvent.setup();
    addSession();
    await renderPage();

    await choose(user, "Export As Markdown");
    for (const name of [/^Export As Markdown/, /^Export As JSON/]) {
      const item = screen.getByRole("menuitem", { name });
      expect(item).toHaveAttribute("aria-disabled", "true");
      expect(item).toHaveTextContent("Available In The Desktop App Only");
      await user.click(item);
    }
    expect(mockSaveToFile).not.toHaveBeenCalled();
  });

  it("escapes the error of a failed export and a failed template save", async () => {
    const user = userEvent.setup();
    useWorkerStore.getState().addWorker({
      id: WORKER_ID,
      state: "running",
      name: "Analyst",
      startedAt: "2026-09-01T12:00:00.000Z",
    });
    addSession({ workerIds: [WORKER_ID] });
    mockSaveToFile.mockRejectedValue(new Error("disk\u202E full"));
    mockSaveUserTemplate.mockRejectedValue(new Error("store\u2066 locked"));
    await renderPage();

    await choose(user, "Export As Markdown");
    expect(toast.error).toHaveBeenCalledWith(String.raw`Export Failed: disk\u202E full`);

    await choose(user, "Save As Template");
    await user.click(screen.getByRole("button", { name: "Save Template" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      String.raw`Failed To Save Template: store\u2066 locked`,
    );
  });

  it("exports a session as Markdown under a filesystem-safe name", async () => {
    const user = userEvent.setup();
    addSession({ name: 'Q3: "Big" Plan' });
    mockSaveToFile.mockResolvedValue("C:\\out\\q3-big-plan.md");
    await renderPage();

    await choose(user, "Export As Markdown", 'Q3: "Big" Plan');

    expect(mockSaveToFile).toHaveBeenCalledWith(
      expect.stringContaining('# Session: Q3: "Big" Plan'),
      "q3-big-plan.md",
      "Markdown",
      "md",
    );
    expect(toast.success).toHaveBeenCalledWith("Session Exported To C:\\out\\q3-big-plan.md");
  });

  // A path from the save dialog is filesystem-controlled: each export toast
  // shows it through escapePathForDisplay, so a backslash before `n` is
  // doubled, any other backslash stays single, and a bidi control is spelled out.
  it("shows the path each export was saved to escaped as a path", async () => {
    const user = userEvent.setup();
    const rlo = String.fromCodePoint(0x202e);
    addSession({ name: "Plan" });
    mockSaveToFile
      .mockResolvedValueOnce(`C:\\new\\a${rlo}dm.md`)
      .mockResolvedValueOnce(`C:\\new\\b${rlo}nosj.json`);
    await renderPage();

    await choose(user, "Export As Markdown", "Plan");
    await choose(user, "Export As JSON", "Plan");

    expect(toast.success).toHaveBeenCalledWith(
      String.raw`Session Exported To C:\new\a<U+202E>dm.md`,
    );
    expect(toast.success).toHaveBeenCalledWith(
      String.raw`Session Exported To C:\new\b<U+202E>nosj.json`,
    );
  });

  function appliedSession(): Session {
    return {
      id: crypto.randomUUID(),
      name: "Applied",
      workerIds: [],
      createdAt: "2026-09-01T12:00:00.000Z",
      updatedAt: "2026-09-01T12:00:00.000Z",
    };
  }

  it("reports a template whose workers all failed to spawn as a failure, and activates its session", async () => {
    const user = userEvent.setup();
    const session = appliedSession();
    mockApplyTemplate.mockResolvedValue({
      session,
      workerIds: [],
      failures: ["Coder: Thread Limit Reached"],
    });
    const template = BUILT_IN_TEMPLATES[0] as SessionTemplate;
    await renderPage();

    await user.click(screen.getByRole("button", { name: "Templates" }));
    await user.click(screen.getByRole("button", { name: `Start ${template.name}` }));

    await vi.waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        `Template "${template.name}" Failed — 0 Of ${template.workerConfigs.length} Threads Started`,
        { description: "Coder: Thread Limit Reached" },
      );
    });
    expect(useSessionStore.getState().activeSessionId).toBe(session.id);
    // Start went with its view.
    expect(screen.getByRole("button", { name: "Sessions" })).toHaveFocus();
  });

  it("reports a template with no workers as an empty session, not a spawn failure", async () => {
    const user = userEvent.setup();
    const empty: SessionTemplate = {
      id: "6e5d4c3b-2a19-4807-8f6e-5d4c3b2a1908",
      name: "Legacy Empty",
      description: "Saved By An Older Build",
      workerConfigs: [],
      builtIn: false,
    };
    userTemplates = Promise.resolve({ templates: [empty], failed: false });
    mockApplyTemplate.mockResolvedValue({
      session: appliedSession(),
      workerIds: [],
      failures: [],
    });
    await renderPage();

    await user.click(screen.getByRole("button", { name: "Templates" }));
    await user.click(await screen.findByRole("button", { name: "Start Legacy Empty" }));

    await vi.waitFor(() => {
      expect(toast.warning).toHaveBeenCalledWith(
        'Template "Legacy Empty" Starts No Threads — Created An Empty Session',
      );
    });
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("Sessions — Trojan Source", () => {
  it("shows a template's name with a bidi override as escaped data in its apply toast", async () => {
    const user = userEvent.setup();
    const rlo: SessionTemplate = {
      id: "7f6e5d4c-3b2a-4918-8a7f-6e5d4c3b2a19",
      name: "a\u202Eb",
      description: "Crew",
      workerConfigs: [],
      builtIn: false,
    };
    userTemplates = Promise.resolve({ templates: [rlo], failed: false });
    mockApplyTemplate.mockResolvedValue({ session: addSession(), workerIds: [], failures: [] });
    await renderPage();

    await user.click(screen.getByRole("button", { name: "Templates" }));
    await user.click(await screen.findByRole("button", { name: String.raw`Start a\u202Eb` }));

    await vi.waitFor(() => {
      expect(toast.warning).toHaveBeenCalledWith(
        String.raw`Template "a\u202Eb" Starts No Threads — Created An Empty Session`,
      );
    });
  });

  it("shows the session name in the Save As Template form's label as escaped data", async () => {
    const user = userEvent.setup();
    addSession({ name: "a\u202Eb" });
    await renderPage();

    await choose(user, "Save As Template", String.raw`a\u202Eb`);

    expect(
      screen.getByRole("form", { name: String.raw`Save "a\u202Eb" As A Template` }),
    ).toBeInTheDocument();
  });
});

it("reads a name that a person gave in its own direction, wherever it stands", async () => {
  const user = userEvent.setup();
  const name = `${String.fromCodePoint(0x5dc, 0x5d5, 0x5d7)} (v2)`;
  const session = addSession();
  useSessionStore.getState().updateSession(session.id, { name });
  userTemplates = Promise.resolve({
    templates: [{ id: "own", name, description: "", workerConfigs: [], builtIn: false }],
    failed: false,
  });
  await renderPage();
  await user.click(screen.getByRole("button", { name: `Actions For Session "${name}"` }));
  await user.click(screen.getByRole("menuitem", { name: "Delete This Session" }));

  // The line of the session, the question, and the template on the view behind.
  const shown = screen.getAllByText(name);
  expect(shown).toHaveLength(3);
  for (const words of shown) expect(words.closest("bdi")).toHaveTextContent(name);
});

describe("Sessions — templates in the browser build", () => {
  it("holds every template with the reason and applies nothing", async () => {
    web.on = true;
    const user = userEvent.setup();
    await renderPage();

    await user.click(screen.getByRole("button", { name: "Templates" }));
    const template = BUILT_IN_TEMPLATES[0] as SessionTemplate;
    const start = screen.getByRole("button", { name: `Start ${template.name}` });
    expect(start).toBeDisabled();
    expect(start).toHaveAccessibleDescription("Available In The Desktop App Only");
    await user.click(start);

    expect(mockApplyTemplate).not.toHaveBeenCalled();
    // Nothing in it takes the focus, so the page itself does: the keys can scroll it.
    expect(screen.getByRole("region", { name: "Templates" })).toHaveAttribute("tabindex", "0");
  });
});

describe("deleting a session", () => {
  async function askToDelete(session: Session) {
    await renderPage();
    await userEvent.click(
      screen.getByRole("button", { name: `Actions For Session "${session.name}"` }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete This Session" }));
    return screen.getByRole("alertdialog", { name: "Delete Session?" });
  }

  beforeEach(() => {
    mockDeleteSession.mockReset().mockResolvedValue(undefined);
  });

  it("names the session and deletes it only once confirmed", async () => {
    const session = addSession();
    const dialog = await askToDelete(session);
    expect(dialog).toHaveAccessibleDescription(
      '"Research Sprint" Will Be Deleted. This Cannot Be Undone.',
    );
    expect(mockDeleteSession).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Session" }));
    expect(mockDeleteSession).toHaveBeenCalledExactlyOnceWith(session.id);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("hands the focus to the line beside the one that left, and to New Session after the last", async () => {
    mockDeleteSession.mockImplementation(async (id) => {
      act(() => useSessionStore.getState().removeSession(id));
    });
    const [first, second] = [
      addSession({ name: "First", updatedAt: "2026-09-02T12:00:00.000Z" }),
      addSession({ name: "Second" }),
    ];
    const confirm = async (dialog: HTMLElement) =>
      userEvent.click(within(dialog).getByRole("button", { name: "Delete Session" }));
    await confirm(await askToDelete(second));
    const left = screen.getByRole("button", { name: 'Actions For Session "First"' });
    await waitFor(() => expect(left).toHaveFocus());

    cleanup();
    await confirm(await askToDelete(first));
    await waitFor(() => expect(screen.getByRole("button", { name: "New Session" })).toHaveFocus());
  });

  it("deletes nothing on Cancel, and can ask again", async () => {
    const session = addSession();
    const dialog = await askToDelete(session);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(mockDeleteSession).not.toHaveBeenCalled();

    cleanup();
    expect(await askToDelete(session)).toBeInTheDocument();
  });

  it("closes the question when the session goes away meanwhile", async () => {
    const session = addSession();
    await askToDelete(session);
    act(() => useSessionStore.getState().removeSession(session.id));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});

describe("deleting a template", () => {
  const TEMPLATE: SessionTemplate = {
    id: "8a7f6e5d-4c3b-4a29-9b8a-7f6e5d4c3b2a",
    name: "a\u202Eb",
    description: "Crew",
    workerConfigs: [],
    builtIn: false,
  };

  async function askToDelete() {
    userTemplates = Promise.resolve({ templates: [TEMPLATE], failed: false });
    await renderPage();
    await userEvent.click(screen.getByRole("button", { name: "Templates" }));
    await userEvent.click(await screen.findByRole("button", { name: /^Delete Template/ }));
    return screen.getByRole("alertdialog", { name: "Delete Template?" });
  }

  beforeEach(() => {
    mockDeleteUserTemplate.mockReset().mockResolvedValue(undefined);
  });

  it("names the template and deletes it only once confirmed", async () => {
    const dialog = await askToDelete();
    expect(dialog).toHaveAccessibleDescription(
      String.raw`"a\u202Eb" Will Be Deleted. This Cannot Be Undone.`,
    );
    expect(mockDeleteUserTemplate).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Template" }));

    expect(mockDeleteUserTemplate).toHaveBeenCalledExactlyOnceWith(TEMPLATE.id);
    expect(toast.success).toHaveBeenCalledWith(String.raw`Template "a\u202Eb" Deleted`);
    expect(mockApplyTemplate).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Templates" })).toHaveFocus();
  });

  it("deletes nothing on Cancel", async () => {
    const dialog = await askToDelete();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(mockDeleteUserTemplate).not.toHaveBeenCalled();
  });

  it("escapes the error of a failed delete", async () => {
    mockDeleteUserTemplate.mockRejectedValue(new Error("store\u2066 locked"));
    const dialog = await askToDelete();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Template" }));

    expect(toast.error).toHaveBeenCalledWith(
      String.raw`Failed To Delete Template: store\u2066 locked`,
    );
  });
});
