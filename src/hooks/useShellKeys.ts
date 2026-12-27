import { isTauri } from "@tauri-apps/api/core";
import { useAtomValue } from "jotai";
import { useEffect, useEffectEvent, useState } from "react";
import { matchesBinding } from "#lib/keybindings";
import { type ShellKey, shellKey } from "#lib/thread/keys";
import { keybindingsAtom } from "#store/ui";

/** Alt is held this long before the digits show, so that Alt+Tab shows none. */
const DIGITS_AFTER_MS = 200;
const OVER = 'dialog[open], [role="dialog"], [role="menu"]:popover-open';
const TYPED_IN =
  'input:not([type="radio"], [type="checkbox"]), textarea, select, [contenteditable="true"], .cm-editor, .xterm';

/**
 * Hears the shell's keys for as long as its frame is on screen, except under a
 * dialog or a menu, and except a key that a person gave to one of the app's own
 * shortcuts. `onKey` returns whether it did something: a key that did nothing
 * stays the browser's. Returns whether the digits are to be shown.
 */
export function useShellKeys(onKey: (key: ShellKey) => boolean): boolean {
  const [numbered, setNumbered] = useState(false);
  const bindings = useAtomValue(keybindingsAtom);
  const act = useEffectEvent((event: KeyboardEvent): boolean => {
    if (Object.values(bindings).some((binding) => matchesBinding(event, binding))) return false;
    const typing = event.target instanceof Element && event.target.closest(TYPED_IN) !== null;
    const mac = navigator.userAgent.includes("Mac");
    const key = shellKey(event, { desktop: isTauri(), mac, typing });
    return key !== null && onKey(key);
  });
  useEffect(() => {
    const listening = new AbortController();
    const { signal } = listening;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = (): void => {
      clearTimeout(timer);
      setNumbered(false);
    };
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.defaultPrevented || document.querySelector(OVER) !== null) return;
        if (event.key === "Alt" && !event.repeat) {
          clearTimeout(timer);
          timer = setTimeout(() => setNumbered(true), DIGITS_AFTER_MS);
        }
        if (act(event)) event.preventDefault();
      },
      { signal },
    );
    window.addEventListener("keyup", ({ key }) => key === "Alt" && off(), { signal });
    // The key may come up over another window.
    window.addEventListener("blur", off, { signal });
    return () => {
      listening.abort();
      off();
    };
  }, []);
  return numbered;
}
