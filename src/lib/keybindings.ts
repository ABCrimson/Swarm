// ── Keybindings ─────────────────────────────────────
// One normalized format ("ctrl+shift+g") for the app's remappable
// shortcuts, shared by CommandPalette, Workers and PerformanceOverlay.
// "ctrl" matches either Ctrl or Cmd. The terminal key is the typed
// character when that is a Latin letter or digit, otherwise the
// physical key (`KeyboardEvent.code`), so a shortcut still works on a
// Cyrillic or Greek layout, with macOS Option (Option+G types "©",
// Option+E is a dead key) and with Shift+digit (which types "!").

/** The app's remappable shortcuts. */
export interface Keybindings {
  /** Open the command palette. */
  readonly commandPalette: string;
  /** Toggle the Workers page between graph and list view. */
  readonly graphToggle: string;
  /** Toggle the performance overlay. */
  readonly perfOverlay: string;
}

export const DEFAULT_KEYBINDINGS: Keybindings = {
  commandPalette: "ctrl+k",
  graphToggle: "ctrl+shift+g",
  perfOverlay: "ctrl+shift+p",
};

/** Keys that are pure modifiers — never a binding's terminal key. */
const MODIFIER_KEYS = new Set(["control", "shift", "alt", "meta", "altgraph"]);

/**
 * The terminal key of `e` in binding form: `e.key` lower-cased, except
 * that a single character outside a–z/0–9, or a dead key (`e.key`
 * "Dead"), on a letter or digit key (`KeyG`, `Digit1`) becomes that key's
 * Latin letter or digit.
 */
function terminalKey(e: KeyboardEvent): string {
  const key = e.key.toLowerCase();
  if (key !== "dead" && (key.length !== 1 || /^[a-z0-9]$/.test(key))) return key;
  const { letter, digit } =
    /^(?:Key(?<letter>[A-Z])|Digit(?<digit>\d))$/.exec(e.code)?.groups ?? {};
  return (letter ?? digit ?? key).toLowerCase();
}

/**
 * Builds a normalized binding string from a keydown event, or `null`
 * when the event can't form a complete binding: a keystroke that is
 * part of an IME composition, a bare modifier press, a bare
 * letter/digit with no modifier (would hijack typing), a dead key on any
 * key but a letter or digit (every such key reports the same "Dead"), or a
 * terminal key that can't round-trip through the "+"-joined format ("+"
 * itself and space).
 */
export function bindingFromEvent(e: KeyboardEvent): string | null {
  if (e.isComposing) return null;
  const key = terminalKey(e);
  if (MODIFIER_KEYS.has(key)) return null;
  if (key === "+" || key === " " || key === "dead") return null;

  const hasModifier = e.ctrlKey || e.metaKey || e.altKey;
  const isFunctionKey = /^f\d{1,2}$/.test(key);
  if (!hasModifier && !isFunctionKey) return null;

  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("ctrl");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  parts.push(key);
  return parts.join("+");
}

/** Tests whether a keydown event matches a normalized binding string. Never during IME composition. */
export function matchesBinding(e: KeyboardEvent, binding: string): boolean {
  if (e.isComposing) return false;
  const parts = binding.toLowerCase().split("+");
  const key = parts.at(-1) ?? "";
  const wantsCtrl = parts.includes("ctrl");
  const wantsAlt = parts.includes("alt");
  const wantsShift = parts.includes("shift");

  return (
    terminalKey(e) === key &&
    (e.ctrlKey || e.metaKey) === wantsCtrl &&
    e.altKey === wantsAlt &&
    e.shiftKey === wantsShift
  );
}

/** Whether a person gave the key to one of the app's shortcuts: then it is nobody else's. */
export function isBound(e: KeyboardEvent, bindings: Keybindings): boolean {
  return Object.values(bindings).some((binding) => matchesBinding(e, binding));
}

/** Display names for multi-word named keys that plain capitalization would mangle. */
const KEY_DISPLAY_NAMES: Record<string, string> = {
  arrowup: "ArrowUp",
  arrowdown: "ArrowDown",
  arrowleft: "ArrowLeft",
  arrowright: "ArrowRight",
  pageup: "PageUp",
  pagedown: "PageDown",
  capslock: "CapsLock",
  numlock: "NumLock",
  scrolllock: "ScrollLock",
  contextmenu: "ContextMenu",
  printscreen: "PrintScreen",
};

/** Formats a normalized binding for display: "ctrl+shift+g" → "Ctrl+Shift+G". */
export function formatBinding(binding: string): string {
  return binding
    .split("+")
    .filter((part) => part.length > 0)
    .map((part) => KEY_DISPLAY_NAMES[part] ?? part.charAt(0).toUpperCase() + part.slice(1))
    .join("+");
}
