import { expect, test } from "./fixtures.ts";

// ── Settings ──────────────────────────────────────────
//
// Frontend-shell coverage only — see docs/e2e.md. Settings reads/writes
// that touch the backend (`readConfig`/`writeConfig`/`setMaxWorkers`,
// the API key field, "Check For Updates") degrade gracefully without a
// Tauri bridge (`hasTransport()`/`isTauri()` false — see #lib/tauri) but
// their success paths aren't observable headless, so this suite covers
// what IS fully client-side: section rendering, model selection,
// keybinding capture, and number-field clamping.

test.beforeEach(async ({ app }) => {
  await app.goTo("Settings");
});

test.describe("Settings", () => {
  test("renders every configuration section", async ({ app }) => {
    for (const heading of [
      "Look",
      "Claude API Key",
      "Model Of The Built-In Chat",
      "Limits",
      "Sessions And Logs",
      "Alerts",
      "Keys",
      "Reading Aloud",
      "About",
    ]) {
      await expect(app.main.getByRole("heading", { level: 2, name: heading })).toBeVisible();
    }
  });

  test("the AI model catalog lets you switch the selected model", async ({ page }) => {
    const models = page.getByRole("radiogroup", { name: "Model Of The Built-In Chat" });
    const sonnet = models.getByRole("radio", { name: "Claude Sonnet 5.6" });
    const haiku = models.getByRole("radio", { name: "Claude Haiku 5.5" });

    // "sonnet" is the default selection (see selectedModelAtom in #store/ui).
    await expect(sonnet).toBeChecked();
    await expect(haiku).not.toBeChecked();

    // The whole line is the radio's <label>.
    await models.getByText("Claude Haiku 5.5", { exact: true }).click();

    await expect(haiku).toBeChecked();
    await expect(sonnet).not.toBeChecked();
    await expect(page.getByText("Switched To Claude Haiku 5.5")).toBeVisible();
  });

  test("selecting the gated model shows a verification warning instead of the plain switch toast", async ({
    page,
  }) => {
    // Matched by family, not the exact label, so a point release (e.g.
    // "Claude Mythos 5.2") does not break the spec.
    await page
      .getByRole("radiogroup", { name: "Model Of The Built-In Chat" })
      .getByText(/^Claude Mythos \d[\d.]*$/)
      .click();

    await expect(
      page.getByText(/^Claude Mythos \d[\d.]* Requires Anthropic Verification$/),
    ).toBeVisible();
    await expect(page.getByText(/^Switched To Claude Mythos/)).toHaveCount(0);
  });

  test("a changed setting says its default and is put back", async ({ page }) => {
    const streams = page.getByRole("spinbutton", { name: "Streams At Once" });
    await streams.fill("7");
    await streams.press("Enter");
    await expect(page.locator("[data-changed]")).toContainText("Default 3");
    await page.getByRole("button", { name: "Put Back Streams At Once" }).click();
    await expect(streams).toHaveValue("3");
    await expect(streams).toBeFocused();
    await expect(page.locator("[data-changed]")).toHaveCount(0);
  });

  test("keybinding capture accepts a new binding", async ({ page }) => {
    const captureButton = page.getByRole("button", { name: "Change Shortcut For Command Palette" });
    await expect(captureButton).toHaveText("Ctrl+K");

    await captureButton.click();
    await expect(captureButton).toHaveText("Press Keys…");

    await page.keyboard.press("Alt+j");

    await expect(captureButton).toHaveText("Alt+J");
    await expect(page.getByText("Command Palette Bound To Alt+J")).toBeVisible();
  });

  test("keybinding capture rejects a binding already assigned elsewhere", async ({ page }) => {
    const graphToggleButton = page.getByRole("button", {
      name: "Change Shortcut For Graph / List Toggle",
    });
    await expect(graphToggleButton).toHaveText("Ctrl+Shift+G");

    await graphToggleButton.click();
    // "ctrl+k" is already the Command Palette's binding (DEFAULT_KEYBINDINGS).
    await page.keyboard.press("Control+k");

    await expect(page.getByText("Ctrl+K Is Already Assigned To Another Shortcut")).toBeVisible();
    await expect(graphToggleButton).toHaveText("Ctrl+Shift+G");
  });

  test("number fields clamp out-of-range input to the field's max on commit", async ({ page }) => {
    const streamLimit = page.getByRole("spinbutton", { name: "Streams At Once" });
    await expect(streamLimit).toHaveValue("3"); // aiConcurrentLimit default (DEFAULT_APP_SETTINGS)

    await streamLimit.fill("999");
    await streamLimit.blur();

    // min=1, max=10 for this field (see Settings.tsx's NumberField usage).
    await expect(streamLimit).toHaveValue("10");
  });

  test("number fields clamp out-of-range input to the field's min on commit", async ({ page }) => {
    const streamLimit = page.getByRole("spinbutton", { name: "Streams At Once" });
    await streamLimit.fill("0");
    await streamLimit.blur();

    await expect(streamLimit).toHaveValue("1");
  });
});

test.describe("Settings accessibility", () => {
  test("switches, models and number fields show a keyboard focus ring", async ({ page }) => {
    const particles = page.getByRole("switch", { name: "Particle Background" });
    await particles.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(particles).toBeFocused();
    await expect(particles).toHaveCSS("outline-style", "solid");

    // The line of a model draws the ring for its radio.
    const selected = page.getByRole("radio", { name: "Claude Sonnet 5.6" });
    // Reached by Tab. The arrow-key step is covered in its own test (fixme on WebKit).
    await selected.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(selected).toBeFocused();
    const line = page.locator("label", { has: selected });
    await expect(line).toHaveCSS("outline-style", "solid");

    const streamLimit = page.getByRole("spinbutton", { name: "Streams At Once" });
    await streamLimit.focus();
    await expect(streamLimit).toHaveCSS("outline-style", "solid");
  });

  test("the line of a model keeps the focus ring after an arrow-key step", async ({
    page,
    browserName,
  }) => {
    test.fixme(
      browserName === "webkit",
      "WebKit does not match :focus-visible on a radio reached by an arrow key",
    );
    const selected = page.getByRole("radio", { name: "Claude Sonnet 5.6" });
    await selected.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(selected).toBeFocused();
    await page.keyboard.press("ArrowRight");
    const next = page.getByRole("radio", { name: "Claude Haiku 5.5" });
    await expect(next).toBeFocused();
    const line = page.locator("label", { has: next });
    await expect(line).toHaveCSS("outline-style", "solid");
  });

  test("the primary buttons are the page's ground on ink", async ({ page }) => {
    // --color-void on --color-fg-bright: 14.9:1.
    const button = page.getByRole("button", { name: "Check For Updates" });
    const [voidColor, ink] = await page.evaluate(() => {
      const probe = (value: string): string => {
        const span = document.createElement("span");
        span.style.color = value;
        document.body.append(span);
        const color = getComputedStyle(span).color;
        span.remove();
        return color;
      };
      return [probe("var(--color-void)"), probe("var(--color-fg-bright)")] as const;
    });
    await expect(button).toHaveCSS("color", voidColor);
    await expect(button).toHaveCSS("background-color", ink);
  });

  test("an inverted threshold pair is refused with an inline error", async ({ page }) => {
    await page.getByRole("button", { name: "Edit Thresholds" }).click();
    await page.getByRole("spinbutton", { name: "CPU Warning" }).fill("95");
    await page.getByRole("button", { name: "Save Thresholds" }).click();

    await expect(
      page.getByRole("alert").filter({ hasText: "CPU Warning Must Be Below CPU Critical" }),
    ).toBeVisible();
    await expect(page.getByRole("spinbutton", { name: "CPU Warning" })).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await expect(page.getByRole("spinbutton", { name: "CPU Critical" })).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    // Only the offending pair is marked invalid.
    await expect(page.getByRole("spinbutton", { name: "Memory Warning" })).not.toHaveAttribute(
      "aria-invalid",
    );
  });
});
