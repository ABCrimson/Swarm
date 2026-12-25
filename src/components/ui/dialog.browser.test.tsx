// Three of the app's native modal dialogs (Spawn Worker, Causality Trace,
// Inject Instruction) in real Chromium and WebKit (vitest.config.ts, project
// `browser`); ConfirmDialog.browser.test.tsx covers the fourth. Each one opens with showModal(), sets
// `closedby="any"`, and adds a press-and-release backdrop test (`isOutside`
// here in `#components/ui/dialog`) that runs only where
// `'closedBy' in HTMLDialogElement.prototype` is false. The jsdom suites
// drive those handlers with hand-built events against a shim; here the
// engine owns hit testing, focus and the event order.
//
// Both engines the project pins (Playwright's Chromium and WebKit 27.2) have
// `closedby`, so the native path runs as is. WKWebView and WebKitGTK builds
// without it take the fallback; the fallback cases reproduce that engine in
// these ones by hiding the `closedBy` accessor (the component's feature
// test) and removing the `closedby` attribute (the native light dismiss),
// and a control case proves that leaves the fallback as the only backdrop
// dismissal.
//
// The backdrop cases drive `userEvent.pointer()`, which @vitest/browser
// 5.2 marks `@experimental` (not subject to semver): a Vitest bump can break
// them without a code change here. The suite loads no app CSS, so each dialog
// keeps the UA modal box (centered, at most `100% - 6px - 2em` wide and
// tall) and the viewport point (5, 5) lies on its backdrop.
//
// `#lib/tauri`, `#lib/ai-chat` and `#lib/project-root` are mocked in spy
// mode, not with an `importOriginal` factory: `#lib/tauri` sits in an import
// cycle (`#lib/transport` → `#lib/event-bus` → `#lib/tauri`), and the
// browser mocker's `importOriginal` never settles on it.

import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type Locator, page, userEvent } from "vitest/browser";
import { WorkerAIPanel } from "#components/ai/WorkerAIPanel";
import { CausalityPanel } from "#components/graph/CausalityPanel";
import { SpawnWorkerDialog } from "#components/worker/SpawnWorkerDialog";
import { injectInstruction } from "#lib/ai-chat";
import { getPersistedRepoRoot } from "#lib/project-root";
import { agentProbe, agentSpawn, hasCapability, invoke, spawnWorker } from "#lib/tauri";

vi.mock(import("#components/worker/WorkerTerminal"), () => ({ WorkerTerminal: () => <></> }));
vi.mock(import("#components/layout/SplitPane"), () => ({
  SplitPane: ({ primary, secondary }: { primary: React.ReactNode; secondary: React.ReactNode }) => (
    <>
      {primary}
      {secondary}
    </>
  ),
}));
vi.mock(import("#lib/tauri"), { spy: true });
vi.mock(import("#lib/ai-chat"), { spy: true });
vi.mock(import("#lib/project-root"), { spy: true });

/** A page that mounts `dialog` while open and unmounts it on its `onClose`, as the app's callers do. */
function Opener({
  label,
  dialog,
}: {
  readonly label: string;
  readonly dialog: (onClose: () => void) => React.ReactElement;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        {label}
      </button>
      {open && dialog(() => setOpen(false))}
    </>
  );
}

interface DialogCase {
  readonly title: string;
  readonly ui: React.ReactElement;
  /** The button that opens the dialog. */
  readonly opener: () => Locator;
  /** Includes a closed dialog, so `not.toBeInTheDocument()` proves the owner unmounted it through `onClose`. */
  readonly dialog: () => Locator;
  /** Readies the dialog for a drag and returns where it starts; `draft` is a field whose value must survive. */
  readonly dragFrom: () => Promise<{ readonly start: Locator; readonly draft?: Locator }>;
}

const CASES: readonly DialogCase[] = [
  {
    title: "SpawnWorkerDialog",
    ui: (
      <Opener
        label="Open Spawn Worker"
        dialog={(onClose) => <SpawnWorkerDialog onClose={onClose} />}
      />
    ),
    opener: () => page.getByRole("button", { name: "Open Spawn Worker" }),
    dialog: () => page.getByRole("dialog", { name: "Spawn Worker", includeHidden: true }),
    dragFrom: async () => {
      // The Model Alias field shows for an agent provider.
      await userEvent.click(page.getByRole("radio", { name: "Claude Code" }));
      const start = page.getByRole("textbox", { name: "Model Alias" });
      await userEvent.fill(start, "keep me");
      return { start, draft: start };
    },
  },
  {
    title: "CausalityPanel",
    ui: (
      <Opener
        label="Open Causality Trace"
        dialog={(onClose) => <CausalityPanel startSeq={999} onClose={onClose} />}
      />
    ),
    opener: () => page.getByRole("button", { name: "Open Causality Trace" }),
    dialog: () => page.getByRole("dialog", { name: "Causality Trace", includeHidden: true }),
    // The panel has no text field; a drag-select starts on its heading.
    dragFrom: async () => ({ start: page.getByRole("heading", { name: "Causality Trace" }) }),
  },
  {
    title: "WorkerAIPanel",
    ui: <WorkerAIPanel workerId="w1" />,
    opener: () => page.getByRole("button", { name: "Inject Instruction", exact: true }),
    dialog: () =>
      page.getByRole("dialog", {
        name: "Inject Mid-Conversation Instruction",
        includeHidden: true,
      }),
    dragFrom: async () => {
      const start = page.getByRole("textbox", { name: "Instruction" });
      await userEvent.fill(start, "keep me");
      return { start, draft: start };
    },
  },
];

let root: Root | undefined;
let host: HTMLElement | undefined;

function mount(ui: React.ReactElement): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => mounted.render(ui));
}

beforeEach(() => {
  // The desktop build: every capability, both agent CLIs available, no saved
  // project root, and an empty event log behind the causality walk.
  vi.mocked(hasCapability).mockReturnValue(true);
  vi.mocked(agentProbe).mockResolvedValue({ available: true, version: "1.0.0", detail: null });
  vi.mocked(getPersistedRepoRoot).mockResolvedValue(null);
  vi.mocked(invoke).mockResolvedValue([]);
  vi.mocked(injectInstruction).mockReturnValue("sent");
});

afterEach(() => {
  root?.unmount();
  host?.remove();
  root = undefined;
  host = undefined;
  vi.resetAllMocks();
});

/** Makes this engine behave as one without `closedby`, for the current test. */
function withoutClosedBy(dialog: Locator): void {
  const proto = HTMLDialogElement.prototype;
  const accessor = Object.getOwnPropertyDescriptor(proto, "closedBy");
  Reflect.deleteProperty(proto, "closedBy");
  onTestFinished(() => {
    if (accessor) Object.defineProperty(proto, "closedBy", accessor);
  });
  dialog.element().removeAttribute("closedby");
}

/** Presses and releases the primary button at a viewport point on the backdrop. */
const pressBackdrop = () => userEvent.pointer({ coords: { x: 5, y: 5 }, keys: "[MouseLeft]" });

/** Presses inside the dialog and releases on the backdrop: the end of a drag-select. */
const dragOntoBackdrop = (start: Locator) =>
  userEvent.pointer([
    { target: start, keys: "[MouseLeft>]" },
    { coords: { x: 5, y: 5 } },
    "[/MouseLeft]",
  ]);

describe.for(CASES)("$title (real browser)", ({ ui, opener, dialog, dragFrom }) => {
  async function open(): Promise<void> {
    mount(ui);
    await userEvent.click(opener());
    await expect.element(dialog()).toBeVisible();
  }

  it("closes on Escape without acting and returns focus to its opener", async () => {
    mount(ui);
    // Open from the keyboard: a modal restores focus to what held it at
    // showModal(), and WebKit does not focus a button on a mouse click.
    opener().element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(dialog()).toBeVisible();

    await userEvent.keyboard("{Escape}");

    await expect.element(dialog()).not.toBeInTheDocument();
    await expect.element(opener()).toHaveFocus();
    expect(injectInstruction).not.toHaveBeenCalled();
    expect(spawnWorker).not.toHaveBeenCalled();
    expect(agentSpawn).not.toHaveBeenCalled();
  });

  describe("with native `closedby`", () => {
    it("closes on a press and release on the backdrop", async () => {
      expect("closedBy" in HTMLDialogElement.prototype).toBe(true);
      await open();

      await pressBackdrop();

      await expect.element(dialog()).not.toBeInTheDocument();
    });

    it("stays open when a press inside the dialog is released on the backdrop", async () => {
      await open();
      const { start, draft } = await dragFrom();

      await dragOntoBackdrop(start);

      await expect.element(dialog()).toBeVisible();
      if (draft) await expect.element(draft).toHaveValue("keep me");
    });
  });

  describe("where `closedby` is missing (the press-and-release fallback)", () => {
    it("is the only backdrop dismissal left (control: feature present, attribute gone)", async () => {
      await open();
      dialog().element().removeAttribute("closedby");

      await pressBackdrop();

      await expect.element(dialog()).toBeVisible();
    });

    it("closes on a press and release on the backdrop", async () => {
      await open();
      withoutClosedBy(dialog());
      expect("closedBy" in HTMLDialogElement.prototype).toBe(false);

      await pressBackdrop();

      await expect.element(dialog()).not.toBeInTheDocument();
    });

    it("stays open when a press inside the dialog is released on the backdrop", async () => {
      await open();
      withoutClosedBy(dialog());
      const { start, draft } = await dragFrom();
      const element = dialog().element();
      // The release fires `click` on the dialog itself at a point outside its
      // box, which is why the fallback must check where the press began.
      const clickTargets: (EventTarget | null)[] = [];
      element.addEventListener("click", (event) => clickTargets.push(event.target));

      await dragOntoBackdrop(start);

      expect(clickTargets).toContain(element);
      await expect.element(dialog()).toBeVisible();
      if (draft) await expect.element(draft).toHaveValue("keep me");
    });
  });
});

it("SpawnWorkerDialog opens on its name field with the suggested name selected", async () => {
  mount(<SpawnWorkerDialog onClose={() => {}} />);
  const name = page.getByRole("textbox", { name: "Name" });
  await expect.element(name).toHaveFocus();

  await userEvent.keyboard("Lint Fixer");

  await expect.element(name).toHaveValue("Lint Fixer");
});
