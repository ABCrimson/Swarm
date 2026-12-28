// The keys of the threads' frame. Pure: which key means what, and where it is
// left to the page.

import { type Keybindings, matchesBinding } from "#lib/keybindings";

/** Whether a person gave the key to one of the app's shortcuts: then it is nobody else's. */
export function isBound(event: KeyboardEvent, bindings: Keybindings): boolean {
  return Object.values(bindings).some((binding) => matchesBinding(event, binding));
}

export type ShellKey =
  | { readonly do: "new" | "next" | "undo" | "panel" | "close" | "settings" }
  /** To the next part of the frame, or to the one before it. */
  | { readonly do: "part"; readonly by: 1 | -1 }
  /** The thread at this place of the list, from 0. */
  | { readonly do: "open"; readonly place: number };

export interface KeyPlace {
  /** The desktop window: a browser keeps Ctrl+N for itself. */
  readonly desktop: boolean;
  readonly mac: boolean;
  /** Whether what has the focus takes letters. */
  readonly typing: boolean;
}

/** Opens Settings, and leads back from there. */
export const SETTINGS_KEY = "ctrl+,";

/** Whether a browser keeps `binding` for itself: on a Mac it opens its own settings with it. */
export function isBrowsers(binding: string, at: Pick<KeyPlace, "desktop" | "mac">): boolean {
  return binding === SETTINGS_KEY && at.mac && !at.desktop;
}

/** The row under a digit key, by its place on the keyboard: Alt with a digit types another character on some layouts. */
const DIGIT = /^Digit([1-9])$/;

/** What `event` asks of the shell; null when it is somebody else's. */
export function shellKey(
  event: KeyboardEvent,
  { desktop, mac, typing }: KeyPlace,
): ShellKey | null {
  if (event.isComposing || event.repeat) return null;
  // Option with a letter types a character on macOS.
  const alt = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  if (alt && !(mac && typing)) {
    if (matchesBinding(event, "alt+n")) return { do: "new" };
    const digit = DIGIT.exec(event.code)?.[1];
    if (digit !== undefined) return { do: "open", place: Number(digit) - 1 };
  }
  if (desktop && matchesBinding(event, "ctrl+n")) return { do: "new" };
  if (matchesBinding(event, "ctrl+j")) return { do: "next" };
  if (matchesBinding(event, "ctrl+.")) return { do: "panel" };
  if (!isBrowsers(SETTINGS_KEY, { desktop, mac }) && matchesBinding(event, SETTINGS_KEY)) {
    return { do: "settings" };
  }
  if (matchesBinding(event, "f6")) return { do: "part", by: 1 };
  if (matchesBinding(event, "shift+f6")) return { do: "part", by: -1 };
  // Whoever types leaves the text with it, and not the panel.
  if (!typing && matchesBinding(event, "escape")) return { do: "close" };
  // In a text field it takes back what was typed.
  if (!typing && matchesBinding(event, "ctrl+z")) return { do: "undo" };
  return null;
}

export type RowKey = "allow" | "deny" | "settle" | "pin" | "snooze" | "rename" | "why";

const ROW_KEYS: ReadonlyMap<string, RowKey> = new Map([
  ["a", "allow"],
  ["d", "deny"],
  ["s", "settle"],
  ["p", "pin"],
  ["z", "snooze"],
  ["F2", "rename"],
  ["w", "why"],
]);

/** What a key does to the row that has the focus. A key that is held down is one press. */
export function rowKey(event: KeyboardEvent): RowKey | null {
  const { altKey, ctrlKey, metaKey, shiftKey, isComposing, repeat, key } = event;
  if (altKey || ctrlKey || metaKey || shiftKey || isComposing || repeat) return null;
  return ROW_KEYS.get(key.length === 1 ? key.toLowerCase() : key) ?? null;
}
