import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { Activity, StrictMode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSettingsBridge } from "#hooks/useSettingsBridge";
import { alertThresholdsAtom, DEFAULT_THRESHOLDS } from "#lib/alerts";
import { DEFAULT_KEYBINDINGS } from "#lib/keybindings";
import { CLAUDE_MODELS } from "#lib/models";
import {
  checkForUpdates,
  DESKTOP_ONLY_REASON,
  hasCapability,
  hasTransport,
  isTauri,
  readConfig,
  setAgentConcurrency,
  setMaxWorkers,
  writeConfig,
} from "#lib/tauri";
import { Settings } from "#pages/Settings";
import { colorThemeAtom } from "#store/color-theme";
import {
  agentConcurrencySyncAtom,
  appSettingsAtom,
  DEFAULT_APP_SETTINGS,
  DEFAULT_MAX_WORKERS,
  DEFAULT_THEME_PREFS,
  keybindingsAtom,
  maxWorkersAtom,
  maxWorkersSyncAtom,
  selectedModelAtom,
  themeAtom,
} from "#store/ui";

vi.mock(import("#lib/tauri"), async (importOriginal) => ({
  ...(await importOriginal()),
  isTauri: vi.fn(),
  hasCapability: vi.fn(),
  hasTransport: vi.fn(),
  setAgentConcurrency: vi.fn(),
  readConfig: vi.fn(),
  writeConfig: vi.fn(),
  setMaxWorkers: vi.fn(),
  checkForUpdates: vi.fn(),
}));

// The shared sonner mock (src/test/setup.ts) has no `dismiss`, which the
// settings bridge uses to clear a stale failure toast.
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    dismiss: vi.fn(),
  }),
  Toaster: () => null,
}));

/** Renders inside an awaited act(), so the API key field — read through `use()` — reveals before the test goes on. */
async function renderPage(ui: React.ReactElement) {
  return act(async () => render(ui));
}

const store = getDefaultStore();

beforeEach(() => {
  vi.mocked(readConfig).mockResolvedValue(null);
  vi.mocked(writeConfig).mockResolvedValue(undefined);
  vi.mocked(setMaxWorkers).mockResolvedValue(null);
  vi.mocked(checkForUpdates).mockResolvedValue({ available: false });
  vi.mocked(hasCapability).mockReturnValue(true);
  vi.mocked(hasTransport).mockReturnValue(false);
  vi.mocked(isTauri).mockReturnValue(false);
  vi.mocked(setAgentConcurrency).mockResolvedValue(null);
  store.set(agentConcurrencySyncAtom, { status: "idle" });
  store.set(maxWorkersAtom, DEFAULT_MAX_WORKERS);
  store.set(maxWorkersSyncAtom, { status: "idle" });
  store.set(alertThresholdsAtom, DEFAULT_THRESHOLDS);
  store.set(appSettingsAtom, DEFAULT_APP_SETTINGS);
  store.set(selectedModelAtom, "sonnet");
  store.set(colorThemeAtom, "system");
  store.set(keybindingsAtom, DEFAULT_KEYBINDINGS);
  store.set(themeAtom, DEFAULT_THEME_PREFS);
});

describe("Settings — header subtitle", () => {
  it("says settings are saved on this device in the desktop app", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(hasTransport).mockReturnValue(true);
    await renderPage(<Settings />);
    expect(screen.getByText("Saved On This Device")).toBeInTheDocument();
  });

  it("says on swarmd what this browser keeps, and what the server does", async () => {
    vi.mocked(hasTransport).mockReturnValue(true);
    await renderPage(<Settings />);
    expect(
      screen.getByText(
        "Saved In This Browser. Streams At Once And Threads At Most Are Saved On The Server",
      ),
    ).toBeInTheDocument();
  });

  it("says that this browser keeps them without a backend", async () => {
    await renderPage(<Settings />);
    expect(screen.getByText("Saved In This Browser")).toBeInTheDocument();
  });
});

describe("Settings — the theme", () => {
  it("is a choice of three that holds at once", async () => {
    const user = userEvent.setup();
    store.set(colorThemeAtom, "system");
    await renderPage(<Settings />);
    const themes = within(screen.getByRole("radiogroup", { name: "Theme" }));
    expect(themes.getAllByRole("radio").map((one) => one.getAttribute("value"))).toEqual([
      "system",
      "dark",
      "light",
    ]);
    expect(themes.getByRole("radio", { name: "System" })).toBeChecked();
    await user.click(themes.getByRole("radio", { name: "Light" }));
    expect(store.get(colorThemeAtom)).toBe("light");
  });
});

describe("Settings — what was changed", () => {
  it("marks it, says the default, and puts it back without losing the focus", async () => {
    const user = userEvent.setup();
    store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, logMaxEntries: 1234 });
    await renderPage(<Settings />);
    const field = screen.getByRole("spinbutton", { name: "Log Retention" });
    expect(field.closest("[data-changed]")).toHaveTextContent("Default 10,000");
    await user.click(screen.getByRole("button", { name: "Put Back Log Retention" }));
    expect(store.get(appSettingsAtom).logMaxEntries).toBe(DEFAULT_APP_SETTINGS.logMaxEntries);
    expect(field).toHaveFocus();
    expect(field.closest("[data-changed]")).toBeNull();
  });

  it("marks nothing that is as it came", async () => {
    await renderPage(<Settings />);
    expect(document.querySelector("[data-changed]")).toBeNull();
  });

  it("puts back a choice, a switch and a key, and leaves the focus on each", async () => {
    const user = userEvent.setup();
    store.set(colorThemeAtom, "light");
    store.set(selectedModelAtom, "haiku");
    store.set(themeAtom, { ...DEFAULT_THEME_PREFS, particlesEnabled: false });
    store.set(keybindingsAtom, { ...DEFAULT_KEYBINDINGS, graphToggle: "alt+g" });
    await renderPage(<Settings />);
    const changed = [...document.querySelectorAll("[data-changed]")];
    expect(changed.map((row) => /Default .*(?=Put Back)/.exec(row.textContent)?.[0])).toEqual([
      "Default System",
      "Default On",
      "Default Claude Sonnet 5.6",
      "Default Ctrl+Shift+G",
    ]);

    await user.click(screen.getByRole("button", { name: "Put Back Theme" }));
    expect(screen.getByRole("radio", { name: "System" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Put Back Particle Background" }));
    expect(screen.getByRole("switch", { name: "Particle Background" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Put Back Model" }));
    expect(screen.getByRole("radio", { name: "Claude Sonnet 5.6" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Put Back Graph / List Toggle" }));
    expect(
      screen.getByRole("button", { name: /Change Shortcut For Graph \/ List Toggle$/ }),
    ).toHaveFocus();

    expect(document.querySelector("[data-changed]")).toBeNull();
    expect(store.get(colorThemeAtom)).toBe("system");
    expect(store.get(selectedModelAtom)).toBe("sonnet");
    expect(store.get(themeAtom)).toEqual(DEFAULT_THEME_PREFS);
    expect(store.get(keybindingsAtom)).toEqual(DEFAULT_KEYBINDINGS);
  });

  it("asks the server when Threads At Most is put back, and shows what it answers", async () => {
    const user = userEvent.setup();
    vi.mocked(hasTransport).mockReturnValue(true);
    vi.mocked(readConfig).mockImplementation(async (key) => (key === "max_workers" ? 8 : null));
    vi.mocked(setMaxWorkers).mockResolvedValue(40);
    await renderPage(<SettingsWithBridge />);
    await user.click(await screen.findByRole("button", { name: "Put Back Threads At Most" }));
    expect(setMaxWorkers).toHaveBeenCalledExactlyOnceWith(DEFAULT_MAX_WORKERS);
    await waitFor(() => expect(screen.getByLabelText("Threads At Most")).toHaveValue(40));
    expect(screen.getByRole("button", { name: "Put Back Threads At Most" })).toBeInTheDocument();
  });

  it("puts one threshold back, but not over the level it has to stay under", async () => {
    const user = userEvent.setup();
    const low = { ...DEFAULT_THRESHOLDS, cpuWarning: 20, cpuCritical: 30 };
    store.set(alertThresholdsAtom, low);
    await renderPage(<Settings />);
    await user.click(screen.getByRole("button", { name: "Put Back CPU Warning" }));
    expect(screen.getByRole("alert")).toHaveTextContent("CPU Warning Must Be Below CPU Critical");
    expect(store.get(alertThresholdsAtom)).toEqual(low);

    await user.click(screen.getByRole("button", { name: "Put Back CPU Critical" }));
    await user.click(screen.getByRole("button", { name: "Put Back CPU Warning" }));
    expect(store.get(alertThresholdsAtom)).toEqual(DEFAULT_THRESHOLDS);
    expect(screen.queryByRole("alert")).toBeNull();
    // Its own field is at rest until it is edited.
    expect(screen.getByRole("button", { name: "Edit Thresholds" })).toHaveFocus();
  });

  it("offers nothing to put back where this build cannot change it", async () => {
    vi.mocked(hasCapability).mockReturnValue(false);
    store.set(appSettingsAtom, { ...DEFAULT_APP_SETTINGS, snapshotIntervalMin: 9 });
    await renderPage(<Settings />);
    expect(screen.queryByRole("button", { name: "Put Back Auto-Snapshot Interval" })).toBeNull();
  });
});

it("can stand twice in one document, once for each frame", async () => {
  await renderPage(
    <>
      <Settings />
      <Settings />
    </>,
  );
  const ids = [...document.querySelectorAll("[id]")].map(({ id }) => id);
  expect(ids).toHaveLength(new Set(ids).size);
});

it("gives the heading of a section the focus when its name is pressed", async () => {
  const user = userEvent.setup();
  await renderPage(<Settings />);
  const names = within(screen.getByRole("navigation", { name: "Sections Of Settings" }));
  const buttons = names.getAllByRole("button", { hidden: true });
  const headings = screen.getAllByRole("heading", { level: 2 });
  expect(buttons.map((one) => one.textContent)).toEqual(headings.map((one) => one.textContent));
  expect(headings.map((one) => one.textContent)).toEqual([
    "Look",
    "Claude API Key",
    "Model Of The Built-In Chat",
    "Limits",
    "Sessions And Logs",
    "Alerts",
    "Keys",
    "Reading Aloud",
    "About",
  ]);
  const alerts = names.getByRole("button", { name: "Alerts" });
  await user.click(alerts);
  expect(screen.getByRole("heading", { level: 2, name: "Alerts" })).toHaveFocus();
  expect(alerts).toHaveAttribute("aria-current", "true");
});

describe("Settings — what the log keeps", () => {
  it.each([
    [true, "On This Computer"],
    [false, "On The Computer That Runs The Daemon"],
  ])("says so, and where, first under Sessions And Logs: desktop %s", async (desktop, where) => {
    vi.mocked(isTauri).mockReturnValue(desktop);
    await renderPage(<Settings />);
    const section = screen.getByRole("region", { name: "Sessions And Logs" });
    const label = within(section).getByText("What The Log Keeps");
    expect(
      within(section).getByText(
        `Each Message You Send To An Agent Session Is Kept In The Event Log ${where}, With Known Secrets Removed, Up To 256 KiB. Nothing Deletes It Yet.`,
      ),
    ).toBeInTheDocument();
    const next = within(section).getByText("Auto-Snapshot Interval");
    expect(label.compareDocumentPosition(next)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });
});

describe("Settings — API key", () => {
  it("reads the anthropic_api_key config key on mount and shows the stored key", async () => {
    vi.mocked(readConfig).mockImplementation(async (key) =>
      key === "anthropic_api_key" ? "sk-ant-existing-key" : null,
    );
    await renderPage(<Settings />);

    const input = screen.getByLabelText<HTMLInputElement>("API Key");
    await waitFor(() => expect(input.value).toBe("sk-ant-existing-key"));
    expect(input.type).toBe("password");
  });

  it("holds the field read-only until the saved key answers, then makes it editable", async () => {
    const read = Promise.withResolvers<string | null>();
    vi.mocked(readConfig).mockImplementation((key) =>
      key === "anthropic_api_key" ? read.promise : Promise.resolve(null),
    );
    await renderPage(<Settings />);

    expect(screen.getByLabelText("API Key")).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Save API Key" })).toBeDisabled();

    await act(async () => read.resolve("sk-ant-late-key"));

    const input = screen.getByLabelText<HTMLInputElement>("API Key");
    expect(input.value).toBe("sk-ant-late-key");
    expect(input).not.toHaveAttribute("readonly");
  });

  it("leaves the field empty and editable when the saved key cannot be read", async () => {
    const user = userEvent.setup();
    using spyStack = new DisposableStack();
    const warn = spyStack.use(vi.spyOn(console, "warn").mockImplementation(() => {}));
    vi.mocked(readConfig).mockImplementation(async (key) => {
      if (key === "anthropic_api_key") throw new Error("transport down");
      return null;
    });
    await renderPage(<Settings />);

    const input = screen.getByLabelText<HTMLInputElement>("API Key");
    expect(input.value).toBe("");
    await user.type(input, "sk-ant-typed");
    expect(input.value).toBe("sk-ant-typed");
    expect(warn).toHaveBeenCalledWith(
      "[settings] Could not read the saved API key:",
      expect.any(Error),
    );
  });

  it("reads the saved key once, even when Strict Mode mounts the page twice", async () => {
    vi.mocked(readConfig).mockImplementation(async (key) =>
      key === "anthropic_api_key" ? "sk-ant-existing-key" : null,
    );
    await renderPage(
      <StrictMode>
        <Settings />
      </StrictMode>,
    );

    expect(screen.getByLabelText<HTMLInputElement>("API Key").value).toBe("sk-ant-existing-key");
    expect(
      vi.mocked(readConfig).mock.calls.filter(([key]) => key === "anthropic_api_key"),
    ).toHaveLength(1);
  });

  it("reads the saved key afresh when the page mounts again", async () => {
    vi.mocked(readConfig).mockImplementation(async (key) =>
      key === "anthropic_api_key" ? "sk-ant-first" : null,
    );
    const { unmount } = await renderPage(<Settings />);
    expect(screen.getByLabelText<HTMLInputElement>("API Key").value).toBe("sk-ant-first");
    unmount();

    vi.mocked(readConfig).mockImplementation(async (key) =>
      key === "anthropic_api_key" ? "sk-ant-second" : null,
    );
    await renderPage(<Settings />);

    expect(screen.getByLabelText<HTMLInputElement>("API Key").value).toBe("sk-ant-second");
  });

  it("describes where the key is stored: the OS keychain, never plaintext", async () => {
    await renderPage(<Settings />);

    const input = screen.getByLabelText("API Key");
    expect(input).toHaveAccessibleDescription(/Stored In Your OS Keychain/);
    expect(input).not.toHaveAccessibleDescription(/Plaintext/);
  });

  it("enables Save only for a change, writes the key, and never logs it", async () => {
    const user = userEvent.setup();
    // Restored when the test ends, pass or fail (spies are Disposable).
    using spyStack = new DisposableStack();
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      spyStack.use(vi.spyOn(console, method).mockImplementation(() => {})),
    );
    await renderPage(<Settings />);

    const save = screen.getByRole("button", { name: "Save API Key" });
    expect(save).toBeDisabled();

    await user.type(screen.getByLabelText("API Key"), "sk-ant-brand-new-key");
    expect(save).toBeEnabled();
    await user.click(save);

    await waitFor(() =>
      expect(writeConfig).toHaveBeenCalledWith("anthropic_api_key", "sk-ant-brand-new-key"),
    );
    await waitFor(() => expect(save).toBeDisabled());
    expect(toast.success).toHaveBeenCalledWith("API Key Saved");
    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        expect(call.map(String).join(" ")).not.toContain("sk-ant-brand-new-key");
      }
    }
  });

  it("says the key was removed when an emptied field is saved", async () => {
    const user = userEvent.setup();
    vi.mocked(readConfig).mockResolvedValue("sk-ant-old");
    await renderPage(<Settings />);
    const input = screen.getByLabelText("API Key");
    expect(input).toHaveValue("sk-ant-old");
    expect(input).toHaveAccessibleDescription(/Save An Empty Field To Remove It\./);

    await user.clear(input);
    await user.click(screen.getByRole("button", { name: "Save API Key" }));

    await waitFor(() => expect(writeConfig).toHaveBeenCalledWith("anthropic_api_key", ""));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("API Key Removed"));
    expect(toast.success).not.toHaveBeenCalledWith("API Key Saved");
  });

  it("keeps Save enabled and reports a failed write", async () => {
    const user = userEvent.setup();
    vi.mocked(writeConfig).mockRejectedValue(new Error("disk\u202E full"));
    await renderPage(<Settings />);

    await user.type(screen.getByLabelText("API Key"), "sk-ant-x");
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Failed To Save API Key", {
        description: String.raw`disk\u202E full`,
      }),
    );
    expect(screen.getByRole("button", { name: "Save API Key" })).toBeEnabled();
  });
});

describe("Settings — AI model", () => {
  it("is a single-choice radio group named by the model", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);

    const group = screen.getByRole("radiogroup", { name: "Model Of The Built-In Chat" });
    const sonnet = within(group).getByRole("radio", { name: "Claude Sonnet 5.6" });
    const haiku = within(group).getByRole("radio", { name: "Claude Haiku 5.5" });
    expect(sonnet).toBeChecked();
    expect(haiku).toHaveAccessibleDescription(/Fastest/);

    await user.click(haiku);

    expect(haiku).toBeChecked();
    expect(sonnet).not.toBeChecked();
    expect(store.get(selectedModelAtom)).toBe("haiku");
    expect(toast.success).toHaveBeenCalledWith("Switched To Claude Haiku 5.5");
  });

  it("warns once, and does not also toast success, for the gated model", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);

    // Looked up from the catalog so a relabel (e.g. a point release) cannot break this.
    const gated = Object.values(CLAUDE_MODELS).find((model) => model.gated !== undefined);
    if (!gated) throw new Error("the catalog has no gated model");
    await user.click(screen.getByRole("radio", { name: gated.label }));

    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalledWith(`${gated.label} Requires Anthropic Verification`);
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("Settings — switches and number fields", () => {
  it("names each switch by its label and describes it by its description", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);

    const toggle = screen.getByRole("switch", { name: "Check For Updates On Launch" });
    expect(toggle).toHaveAccessibleDescription(
      "Query The Update Endpoint Once Each Time The App Starts.",
    );
    expect(toggle).toHaveAttribute("aria-checked", "false");

    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(store.get(appSettingsAtom).updateCheckOnLaunch).toBe(true);
  });

  it("turns terminal screen reader support on from its switch", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);

    const toggle = screen.getByRole("switch", { name: "Terminal Screen Reader Support" });
    expect(toggle).toHaveAttribute("aria-checked", "false");

    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(store.get(appSettingsAtom).terminalScreenReader).toBe(true);
  });

  it("commits a number field once, clamped, on blur — never per keystroke", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);

    const retention = screen.getByLabelText("Log Retention");
    await user.clear(retention);
    await user.type(retention, "5");
    expect(store.get(appSettingsAtom).logMaxEntries).toBe(DEFAULT_APP_SETTINGS.logMaxEntries);

    await user.tab();

    expect(store.get(appSettingsAtom).logMaxEntries).toBe(100);
    expect(retention).toHaveValue(100);
  });

  it("restores the current value when a number field is left blank", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);

    const cooldown = screen.getByLabelText("Alert Cooldown");
    await user.clear(cooldown);
    await user.tab();

    expect(cooldown).toHaveValue(DEFAULT_APP_SETTINGS.alertCooldownSec);
    expect(store.get(appSettingsAtom).alertCooldownSec).toBe(DEFAULT_APP_SETTINGS.alertCooldownSec);
  });
});

describe("Settings — threads at most", () => {
  it("applies a new cap through set_max_workers", async () => {
    const user = userEvent.setup();
    await renderPage(<SettingsWithBridge />);

    const cap = screen.getByLabelText("Threads At Most");
    await user.clear(cap);
    await user.type(cap, "12{Enter}");

    await waitFor(() => expect(setMaxWorkers).toHaveBeenCalledWith(12));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Threads At Most Set To 12"));
    expect(cap).toHaveValue(12);
  });

  it("rounds a typed decimal to a whole number before it is sent", async () => {
    const user = userEvent.setup();
    await renderPage(<SettingsWithBridge />);

    const cap = screen.getByLabelText("Threads At Most");
    await user.clear(cap);
    await user.type(cap, "2.6{Enter}");

    await waitFor(() => expect(setMaxWorkers).toHaveBeenCalledWith(3));
    expect(setMaxWorkers).not.toHaveBeenCalledWith(2.6);
    expect(cap).toHaveValue(3);
  });

  it("shows and announces the cap the backend reports when it differs from the request", async () => {
    vi.mocked(setMaxWorkers).mockResolvedValue(10);
    const user = userEvent.setup();
    await renderPage(<SettingsWithBridge />);

    const cap = screen.getByLabelText("Threads At Most");
    await user.clear(cap);
    await user.type(cap, "12{Enter}");

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Threads At Most Set To 10"));
    expect(cap).toHaveValue(10);
  });

  it("rolls the shown cap back when the backend refuses it", async () => {
    const user = userEvent.setup();
    vi.mocked(setMaxWorkers).mockRejectedValue(new Error("refused"));
    await renderPage(<SettingsWithBridge />);

    const cap = screen.getByLabelText("Threads At Most");
    await user.clear(cap);
    await user.type(cap, "12{Enter}");

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Failed To Change Threads At Most",
        expect.objectContaining({ description: "refused" }),
      ),
    );
    await waitFor(() => expect(cap).toHaveValue(64));
  });
});

/** The app-root bridge sits outside the page host's Activity, as in App. */
function Host({ mode }: { readonly mode: "visible" | "hidden" }): React.ReactElement {
  useSettingsBridge();
  return (
    <Activity mode={mode}>
      <Settings />
    </Activity>
  );
}

describe("Settings — threads at most, one call in flight", () => {
  /** Matches the sync's acknowledgement deadline. */
  const ACK_TIMEOUT_MS = 10_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Commits `value` the way a keyboard user does: type, then Enter. */
  function commitCap(value: number): HTMLElement {
    const cap = screen.getByLabelText("Threads At Most");
    fireEvent.change(cap, { target: { value: String(value) } });
    fireEvent.keyDown(cap, { key: "Enter" });
    return cap;
  }

  it("shows the saved cap at launch without pushing it", async () => {
    vi.mocked(hasTransport).mockReturnValue(true);
    vi.mocked(readConfig).mockImplementation(async (key) => (key === "max_workers" ? 8 : null));
    await renderPage(<SettingsWithBridge />);
    await waitFor(() => expect(screen.getByLabelText("Threads At Most")).toHaveValue(8));
    expect(setMaxWorkers).not.toHaveBeenCalled();
  });

  it("sends a second rapid commit only after the first reply, then the latest value", async () => {
    const first = Promise.withResolvers<number | null>();
    vi.mocked(setMaxWorkers).mockReturnValueOnce(first.promise);
    await renderPage(<SettingsWithBridge />);

    commitCap(12);
    const cap = commitCap(10);
    expect(vi.mocked(setMaxWorkers).mock.calls).toStrictEqual([[12]]);
    expect(cap).toHaveAttribute("aria-busy", "true");

    await act(async () => first.resolve(12));

    expect(vi.mocked(setMaxWorkers).mock.calls).toStrictEqual([[12], [10]]);
    await waitFor(() => expect(cap).toHaveValue(10));
    await waitFor(() => expect(cap).not.toHaveAttribute("aria-busy"));
  });

  it("collapses commits made meanwhile into the latest one", async () => {
    const first = Promise.withResolvers<number | null>();
    vi.mocked(setMaxWorkers).mockReturnValueOnce(first.promise);
    await renderPage(<SettingsWithBridge />);

    commitCap(12);
    commitCap(11);
    commitCap(10);
    await act(async () => first.resolve(12));

    expect(vi.mocked(setMaxWorkers).mock.calls).toStrictEqual([[12], [10]]);
  });

  it("shows the server's value when the reply differs from the request", async () => {
    vi.mocked(setMaxWorkers).mockResolvedValueOnce(9);
    await renderPage(<SettingsWithBridge />);

    const cap = commitCap(12);

    await waitFor(() => expect(cap).toHaveValue(9));
    expect(toast.success).toHaveBeenCalledWith("Threads At Most Set To 9");
  });

  it("rolls back with a visible error after the acknowledgement timeout and Retry sends again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(setMaxWorkers).mockReturnValueOnce(new Promise<number | null>(() => {}));
    await renderPage(<SettingsWithBridge />);

    const cap = commitCap(12);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACK_TIMEOUT_MS);
    });

    expect(cap).toHaveValue(64);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Could Not Apply 12 Threads");

    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await act(async () => {});

    expect(vi.mocked(setMaxWorkers).mock.calls).toStrictEqual([[12], [12]]);
    expect(cap).toHaveValue(12);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("re-sends the latest value when a reply arrives late with an older one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = Promise.withResolvers<number | null>();
    const b = Promise.withResolvers<number | null>();
    vi.mocked(setMaxWorkers).mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    await renderPage(<SettingsWithBridge />);

    commitCap(12);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACK_TIMEOUT_MS);
    });
    const cap = commitCap(10);
    expect(vi.mocked(setMaxWorkers).mock.calls).toStrictEqual([[12], [10]]);

    await act(async () => b.resolve(10));
    await act(async () => a.resolve(12));

    expect(vi.mocked(setMaxWorkers).mock.calls).toStrictEqual([[12], [10], [10]]);
    expect(cap).toHaveValue(10);
  });

  it("keeps the queue moving after the page is hidden and shown again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(setMaxWorkers).mockReturnValueOnce(new Promise<number | null>(() => {}));
    const { rerender } = await renderPage(<Host mode="visible" />);

    commitCap(12);
    rerender(<Host mode="hidden" />);
    rerender(<Host mode="visible" />);
    commitCap(10);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACK_TIMEOUT_MS);
    });

    expect(vi.mocked(setMaxWorkers).mock.calls).toStrictEqual([[12], [10]]);
    await act(async () => {});
    expect(store.get(maxWorkersSyncAtom)).toStrictEqual({ status: "idle" });
  });
});

describe("Settings — alert thresholds", () => {
  async function startEditing(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(screen.getByRole("button", { name: "Edit Thresholds" }));
  }

  it("clamps typed values to 0–100 and restores blank fields on blur", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);
    await startEditing(user);

    const cpuCritical = screen.getByLabelText("CPU Critical");
    await user.clear(cpuCritical);
    await user.type(cpuCritical, "250");
    await user.tab();
    expect(cpuCritical).toHaveValue(100);

    const memoryWarning = screen.getByLabelText("Memory Warning");
    await user.clear(memoryWarning);
    await user.tab();
    expect(memoryWarning).toHaveValue(DEFAULT_THRESHOLDS.memoryWarning);

    await user.click(screen.getByRole("button", { name: "Save Thresholds" }));

    expect(store.get(alertThresholdsAtom)).toEqual({ ...DEFAULT_THRESHOLDS, cpuCritical: 100 });
    expect(toast.success).toHaveBeenCalledWith("Alert Thresholds Updated");
  });

  it("never saves a blank field as 0, even when submitted without blurring", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);
    await startEditing(user);

    const cpuWarning = screen.getByLabelText("CPU Warning");
    await user.clear(cpuWarning);
    await user.keyboard("{Enter}");
    expect(toast.success).toHaveBeenCalledWith("Alert Thresholds Updated");
    expect(screen.getByRole("button", { name: "Edit Thresholds" })).toBeInTheDocument();

    expect(store.get(alertThresholdsAtom).cpuWarning).toBe(DEFAULT_THRESHOLDS.cpuWarning);
  });

  it("refuses a warning level at or above its critical level", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);
    await startEditing(user);

    const cpuWarning = screen.getByLabelText("CPU Warning");
    await user.clear(cpuWarning);
    await user.type(cpuWarning, "95");
    await user.click(screen.getByRole("button", { name: "Save Thresholds" }));

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("CPU Warning Must Be Below CPU Critical");
    // Only the offending pair is invalid, and each names the message.
    for (const label of ["CPU Warning", "CPU Critical"]) {
      const input = screen.getByLabelText(label);
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(input).toHaveAccessibleDescription("CPU Warning Must Be Below CPU Critical");
    }
    for (const label of ["Memory Warning", "Memory Critical"]) {
      expect(screen.getByLabelText(label)).not.toHaveAttribute("aria-invalid");
      expect(screen.getByLabelText(label)).not.toHaveAttribute("aria-describedby");
    }
    expect(toast.error).toHaveBeenCalledWith("CPU Warning Must Be Below CPU Critical");
    expect(store.get(alertThresholdsAtom)).toEqual(DEFAULT_THRESHOLDS);
    // Still editing, with the typed value kept for correction.
    expect(cpuWarning).toBeEnabled();
    expect(cpuWarning).toHaveValue(95);
  });

  it("discards drafts on Cancel", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);
    await startEditing(user);

    const cpuWarning = screen.getByLabelText("CPU Warning");
    await user.clear(cpuWarning);
    await user.type(cpuWarning, "10");
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(cpuWarning).toBeDisabled();
    expect(cpuWarning).toHaveValue(DEFAULT_THRESHOLDS.cpuWarning);
    expect(store.get(alertThresholdsAtom)).toEqual(DEFAULT_THRESHOLDS);
  });
});

describe("Settings — keybindings", () => {
  it("captures a new binding once, even after the parent re-renders", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);

    const chip = screen.getByRole("button", { name: /Change Shortcut For Performance Overlay$/ });
    await user.click(chip);
    expect(chip).toHaveTextContent("Press Keys…");
    expect(chip).toHaveAccessibleName("Press Keys…, Change Shortcut For Performance Overlay");
    await user.keyboard("{Alt>}j{/Alt}");

    expect(chip).toHaveTextContent("Alt+J");
    // Who speaks to the screen says the words that stand there.
    expect(chip).toHaveAccessibleName("Alt+J, Change Shortcut For Performance Overlay");
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Performance Overlay Bound To Alt+J");
  });

  // fireEvent.click moves no focus, like a mouse click on a button in WebKit on macOS.
  it("focuses the clicked chip, so clicking another one ends its capture", async () => {
    await renderPage(<Settings />);
    const overlay = screen.getByRole("button", {
      name: /Change Shortcut For Performance Overlay$/,
    });
    const toggle = screen.getByRole("button", {
      name: /Change Shortcut For Graph \/ List Toggle$/,
    });
    const binding = overlay.textContent;

    fireEvent.click(overlay);
    expect(overlay).toHaveFocus();
    expect(overlay).toHaveTextContent("Press Keys…");

    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent("Press Keys…");
    expect(overlay.textContent).toBe(binding);
  });

  it("rejects a binding another shortcut already uses", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);

    const chip = screen.getByRole("button", { name: /Change Shortcut For Graph \/ List Toggle$/ });
    await user.click(chip);
    await user.keyboard("{Control>}k{/Control}");

    expect(toast.error).toHaveBeenCalledWith("Ctrl+K Is Already Assigned To Another Shortcut");
    expect(chip).toHaveTextContent("Ctrl+Shift+G");
  });
});

const RIGHT_TO_LEFT_OVERRIDE = String.fromCodePoint(0x202e);
const BACKSLASH = String.fromCodePoint(0x5c);

describe("Settings — updates", () => {
  it.for([
    [{ available: true, version: "9.9.9" }, "info", "Update Available: Version 9.9.9"],
    [
      { available: true, version: `9.9.9-rc${RIGHT_TO_LEFT_OVERRIDE}1` },
      "info",
      `Update Available: Version 9.9.9-rc${BACKSLASH}u202E1`,
    ],
    [{ available: false }, "success", "You Are On The Latest Version"],
  ] as const)("reports %j", async ([result, level, message]) => {
    const user = userEvent.setup();
    vi.mocked(checkForUpdates).mockResolvedValue(result);
    await renderPage(<Settings />);

    await user.click(screen.getByRole("button", { name: "Check For Updates" }));

    await waitFor(() => expect(toast[level]).toHaveBeenCalledWith(message));
  });

  it("reports why the update check failed", async () => {
    const user = userEvent.setup();
    vi.mocked(checkForUpdates).mockRejectedValue(new Error("off\u202Eline"));
    await renderPage(<Settings />);

    await user.click(screen.getByRole("button", { name: "Check For Updates" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Update Check Failed", {
        description: String.raw`off\u202Eline`,
      }),
    );
  });
});

/** The page with the app-root bridge that applies and acknowledges its backend pushes. */
function SettingsWithBridge(): React.ReactElement {
  useSettingsBridge();
  return <Settings />;
}

describe("Settings — streams at once, acknowledged", () => {
  it("rolls the field back to the last acknowledged value and offers Retry when the push is rejected", async () => {
    const user = userEvent.setup();
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(setAgentConcurrency).mockRejectedValueOnce(new Error("limit out of range"));
    await renderPage(<SettingsWithBridge />);

    const field = screen.getByLabelText("Streams At Once");
    await user.clear(field);
    await user.type(field, "8{Enter}");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could Not Apply 8 Streams");
    expect(alert).toHaveTextContent("limit out of range");
    expect(field).toHaveValue(DEFAULT_APP_SETTINGS.aiConcurrentLimit);
    expect(field).toHaveAccessibleDescription(/limit out of range/);

    await user.click(within(alert).getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(vi.mocked(setAgentConcurrency).mock.calls).toStrictEqual([[8], [8]]);
    expect(field).toHaveValue(8);
  });

  it("marks the field busy and says it is applying until the backend answers", async () => {
    const user = userEvent.setup();
    const ack = Promise.withResolvers<number | null>();
    vi.mocked(setAgentConcurrency).mockReturnValueOnce(ack.promise);
    await renderPage(<SettingsWithBridge />);

    const field = screen.getByLabelText("Streams At Once");
    await user.clear(field);
    await user.type(field, "6{Enter}");

    expect(field).toHaveAttribute("aria-busy", "true");
    expect(screen.getByText("Applying…")).toHaveAttribute("role", "status");

    ack.resolve(null);
    await waitFor(() => expect(field).not.toHaveAttribute("aria-busy"));
    expect(screen.queryByText("Applying…")).not.toBeInTheDocument();
  });
});

describe("Settings — in the browser build", () => {
  beforeEach(() => {
    vi.mocked(hasCapability).mockReturnValue(false);
  });

  it("disables Check For Updates with the desktop-only reason, so the check cannot report up to date", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);

    const button = screen.getByRole("button", { name: "Check For Updates" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(DESKTOP_ONLY_REASON);

    await user.click(button);

    expect(checkForUpdates).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalledWith("You Are On The Latest Version");
  });

  it("disables the API key field and Save with the desktop-only reason, and never touches the key", async () => {
    const user = userEvent.setup();
    await renderPage(<Settings />);

    const input = screen.getByLabelText("API Key");
    expect(input).toBeDisabled();
    expect(input).toHaveAccessibleDescription(new RegExp(DESKTOP_ONLY_REASON));
    expect(screen.getByRole("button", { name: "Save API Key" })).toBeDisabled();

    await user.click(input);
    await user.keyboard("{Enter}");

    expect(readConfig).not.toHaveBeenCalledWith("anthropic_api_key", expect.anything());
    expect(writeConfig).not.toHaveBeenCalled();
  });

  it.for(["Check For Updates On Launch", "Native Alert Notifications"] as const)(
    "disables the %s switch with the desktop-only reason",
    async (name) => {
      const user = userEvent.setup();
      await renderPage(<Settings />);

      const toggle = screen.getByRole("switch", { name });
      expect(toggle).toBeDisabled();
      expect(toggle).toHaveAccessibleDescription(new RegExp(DESKTOP_ONLY_REASON));

      await user.click(toggle);

      expect(toggle).toHaveAttribute("aria-checked", "false");
    },
  );
});

describe("Settings — auto-snapshot interval", () => {
  it("is disabled with the desktop-only reason in the browser build", async () => {
    vi.mocked(hasCapability).mockReturnValue(false);
    await renderPage(<Settings />);

    const field = screen.getByLabelText("Auto-Snapshot Interval");
    expect(field).toBeDisabled();
    expect(field).toHaveAccessibleDescription(new RegExp(DESKTOP_ONLY_REASON));
  });

  it("is editable when the transport offers local stores", async () => {
    await renderPage(<Settings />);

    const field = screen.getByLabelText("Auto-Snapshot Interval");
    expect(field).toBeEnabled();
    expect(field).not.toHaveAccessibleDescription(new RegExp(DESKTOP_ONLY_REASON));
  });
});
