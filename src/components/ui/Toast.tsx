import { Toaster as SonnerToaster } from "sonner";

/**
 * Sonner's color variables, set to the house OKLCH palette as utility
 * classes on the toaster element. Sonner reads `--normal-*` for plain toasts
 * and — because `richColors` is on — `--success-*`, `--error-*`, `--warning-*`
 * and `--info-*` for typed ones. Typed toasts are dark tints of their accent
 * token (same hue, via relative color syntax), and light ones where tokens.css
 * sets `--toast-lightness`; an accent that is grey keeps its tint grey. Sonner injects its own
 * defaults for these variables in an unlayered stylesheet, which outranks the
 * `utilities` layer; the important modifier (`!`) makes the palette win
 * (an important declaration in a layer outranks a normal unlayered one).
 */
const TOASTER_CLASS = [
  "font-sans!",
  "[--normal-bg:oklch(from_var(--color-surface-2)_l_c_h/0.9)]!",
  "[--normal-border:var(--color-border-2)]!",
  "[--normal-text:var(--color-fg)]!",
  "[--success-bg:oklch(from_var(--color-lime)_var(--toast-lightness,0.14)_min(c,0.06)_h/0.9)]!",
  "[--success-border:oklch(from_var(--color-lime)_0.55_min(c,0.12)_h)]!",
  "[--success-text:var(--color-lime)]!",
  "[--error-bg:oklch(from_var(--color-rose)_var(--toast-lightness,0.14)_min(c,0.06)_h/0.9)]!",
  "[--error-border:oklch(from_var(--color-rose)_0.5_min(c,0.14)_h)]!",
  "[--error-text:var(--color-rose)]!",
  "[--warning-bg:oklch(from_var(--color-amber)_var(--toast-lightness,0.14)_min(c,0.06)_h/0.9)]!",
  "[--warning-border:oklch(from_var(--color-amber)_0.55_min(c,0.12)_h)]!",
  "[--warning-text:var(--color-amber)]!",
  "[--info-bg:oklch(from_var(--color-fg-bright)_var(--toast-lightness,0.14)_min(c,0.06)_h/0.9)]!",
  "[--info-border:oklch(from_var(--color-fg-bright)_0.55_min(c,0.12)_h)]!",
  "[--info-text:var(--color-fg-bright)]!",
].join(" ");

/** The frosted-glass backdrop of every toast (`toastOptions.className`). */
const TOAST_CLASS = "backdrop-blur-[12px] backdrop-saturate-150";

/** A toast's button is 24 px high in Sonner's own CSS; in a window under 760 px wide it is 44 px, a finger's target. */
const ACTION_CLASS = "max-[760px]:h-11!";

/**
 * The app's single Sonner toaster, themed with the OKLCH palette above:
 * plain toasts use the surface colors, and success, error, warning and
 * info toasts each get their own tinted background, border and text. Toasts
 * sit at the top because the bottom-right corner holds the worker panel's
 * actions and the chat's Send, Interrupt and Cancel.
 *
 * Render it once, outside the root error boundary (see `App`).
 */
export function SwarmToaster(): React.ReactElement {
  return (
    <SonnerToaster
      position="top-center"
      // 8 px below the 48 px top bar.
      offset={{ top: 56 }}
      mobileOffset={{ top: 56 }}
      theme="dark"
      richColors
      className={TOASTER_CLASS}
      toastOptions={{ className: TOAST_CLASS, classNames: { actionButton: ACTION_CLASS } }}
    />
  );
}
