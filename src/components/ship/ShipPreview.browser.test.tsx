// ShipPreview's Staging Mode in real Chromium and WebKit (vitest.config.ts,
// project `browser`). The group is two native radios sharing a `name`,
// visually hidden inside labels drawn as pills, so the engine itself moves
// the selection with the arrow keys and enters the group at the checked
// radio on Tab; jsdom has neither (user-event emulates the arrow keys
// there). The pill's focus ring is `has-focus-visible:outline-*` on the
// label, so the suite checks the selector that ring keys on,
// `:has(:focus-visible)`, in each engine. It loads the app's CSS
// (`#test/browser-styles`), so the pills measure as the app draws them.

import "#test/browser-styles";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, server, userEvent } from "vitest/browser";
import { ShipPreview } from "#components/ship/ShipPreview";
import { hasCapability } from "#lib/tauri";
import type { StagingMode } from "#store/types";

vi.mock(import("#lib/tauri"), { spy: true });

let root: Root | undefined;
let host: HTMLElement | undefined;

/** ShipPreview with pre-staged files, owning `mode` the way ShipPanel does. */
function Harness({
  initial,
  onModeChange,
}: {
  readonly initial: StagingMode;
  readonly onModeChange: (mode: StagingMode) => void;
}): React.ReactElement {
  const [mode, setMode] = useState(initial);
  return (
    <>
      <button type="button">Before</button>
      <ShipPreview
        preflight={{
          workerId: "11111111-2222-3333-8444-555555555555",
          branch: "swarm/agent-abcd1234",
          baseBranch: "main",
          remote: "https://github.com/example/repo.git",
          host: "github.com",
          hostSupportsCompare: true,
          upstream: null,
          ahead: 0,
          behind: 0,
          staged: ["src/main.rs"],
          unstaged: [],
          untracked: [],
          skipped: [],
          diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
          canShip: true,
          blockers: [],
        }}
        message="feat: add feature"
        onMessageChange={vi.fn()}
        mode={mode}
        onModeChange={(next) => {
          onModeChange(next);
          setMode(next);
        }}
        onCommitOnly={vi.fn()}
        onCommitAndPush={vi.fn()}
        onCommitPushAndOpenCompare={vi.fn()}
        context={null}
        contextState="loading"
        onRetryContext={vi.fn()}
        aiProse={null}
        onAiProseChange={vi.fn()}
        aiProseState="idle"
        aiProseError={null}
        onRegenerateProse={vi.fn()}
      />
    </>
  );
}

function mount(initial: StagingMode, onModeChange: (mode: StagingMode) => void): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const mounted = root;
  flushSync(() => {
    mounted.render(<Harness initial={initial} onModeChange={onModeChange} />);
  });
}

const allChanges = page.getByRole("radio", { name: "All Changes" });
const alreadyStaged = page.getByRole("radio", { name: "Already Staged" });

/** Whether the label drawn as `radio`'s pill matches the selector its focus ring keys on. */
function ringShows(radio: typeof allChanges): boolean {
  const label = radio.element().closest("label");
  if (label === null) throw new Error("the radio sits in no label");
  return label.matches(":has(:focus-visible)");
}

/**
 * Focuses the button before the preview and presses Tab past whatever the
 * preview puts before the group; returns the first radio reached, the one
 * Tab enters the group at, or `null` after 20 presses.
 */
async function tabIntoGroup(): Promise<Element | null> {
  page.getByRole("button", { name: "Before" }).element().focus();
  for (let step = 0; step < 20; step++) {
    await userEvent.keyboard("{Tab}");
    const active = document.activeElement;
    if (active instanceof HTMLInputElement && active.type === "radio") return active;
  }
  return null;
}

beforeEach(() => {
  // The desktop build, as ShipPanel renders it there.
  vi.mocked(hasCapability).mockReturnValue(true);
});

afterEach(() => {
  root?.unmount();
  host?.remove();
  root = undefined;
  host = undefined;
  vi.resetAllMocks();
});

describe("ShipPreview Staging Mode (real browser)", () => {
  it("moves the selection and the focus with the arrow keys", async () => {
    const onModeChange = vi.fn();
    mount("all", onModeChange);
    allChanges.element().focus();
    await expect.element(allChanges).toHaveFocus();

    await userEvent.keyboard("{ArrowRight}");

    expect(onModeChange).toHaveBeenCalledExactlyOnceWith("staged");
    await expect.element(alreadyStaged).toHaveFocus();
    await expect.element(alreadyStaged).toBeChecked();
    await expect.element(allChanges).not.toBeChecked();

    await userEvent.keyboard("{ArrowLeft}");

    expect(onModeChange).toHaveBeenLastCalledWith("all");
    await expect.element(allChanges).toHaveFocus();
    await expect.element(allChanges).toBeChecked();
  });

  // Each pill's mark is one 10 px SVG whose check and ring share a viewBox,
  // so a selection change swaps the drawing and moves neither pill.
  it("keeps both pills' boxes and their 10 px marks the same through a selection change", async () => {
    mount("all", vi.fn());
    const boxes = () =>
      [allChanges, alreadyStaged].map((radio) => {
        const label = radio.element().closest("label");
        const mark = label?.querySelector("svg");
        if (label == null || mark == null) throw new Error("the radio sits in no marked label");
        return {
          pill: label.getBoundingClientRect().toJSON(),
          mark: mark.getBoundingClientRect().toJSON(),
        };
      });
    // Laying the pills out starts the web font's load; their widths are the
    // app's only once it is in.
    boxes();
    await document.fonts.ready;
    const before = boxes();
    for (const { mark } of before) {
      expect(mark).toMatchObject({ width: 10, height: 10 });
    }

    // The radio itself is visually hidden; a user clicks the pill.
    await userEvent.click(page.getByText("Already Staged", { exact: true }));
    await expect.element(alreadyStaged).toBeChecked();

    // Polled: the pressed pill eases back to full size over 0.1 s.
    await expect.poll(boxes).toEqual(before);
  });

  it("enters the group from the keyboard at the checked radio, with the focus ring on its pill", async () => {
    mount("staged", vi.fn());

    expect(await tabIntoGroup()).toBe(alreadyStaged.element());
    expect(ringShows(alreadyStaged)).toBe(true);
    expect(ringShows(allChanges)).toBe(false);
  });

  // Measured on 2026-12-02 under Playwright on Windows: the radio an arrow
  // key moves to does not match `:focus-visible` in WebKit (27.2), even
  // after a Tab into the group, so the pill the selection moved to shows no
  // ring there; Chromium matches it. The same gap keeps the Settings model
  // cards' arrow-key case `test.fixme` in WebKit (e2e/settings.spec.ts).
  // `it.fails` pins it, so this case fails once WebKit draws the ring; the
  // first case proves the arrow keys move the focus in both engines.
  (server.browser === "webkit" ? it.fails : it)(
    "keeps the focus ring on the pill an arrow key moves to",
    async () => {
      mount("staged", vi.fn());
      expect(await tabIntoGroup()).toBe(alreadyStaged.element());

      await userEvent.keyboard("{ArrowLeft}");

      await expect.element(allChanges).toHaveFocus();
      expect(ringShows(allChanges)).toBe(true);
    },
  );
});
