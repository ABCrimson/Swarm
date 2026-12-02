/**
 * Opens a context menu (a `popover="auto"`) for a `contextmenu` event,
 * without letting the right-click that raised it close it again. Returns a
 * function that cancels an open still pending.
 *
 * `buttonHeld` is `event.buttons !== 0`: the event arrived while a button was
 * still pressed. Measured on 2026-12-02 under Playwright, `contextmenu` fires
 * on the press of a right-click in WebKit (Windows and Linux) and in Chromium
 * on Linux, and on the release in Chromium on Windows; macOS is unmeasured.
 * In the same measurements, WebKit light-dismisses an open `popover="auto"`
 * on a right-button press outside it, during that press, after
 * `contextmenu`; Chromium on Windows and Linux does not, on a right or
 * middle button. A menu opened from a press-time `contextmenu`
 * would therefore close within the same press in the WebKit measured (the
 * engine of WebKitGTK on Linux; WKWebView and Safari on macOS share it but are
 * unmeasured), so with a button held the menu opens in a task queued by the
 * next `pointerup` on the window, outside that event's dispatch.
 *
 * A gesture that ends with no `pointerup` the page sees cancels the pending
 * open: a `pointercancel` on the window (a touch pan the engine took over)
 * or the window's `blur` (a release outside it). Otherwise the next,
 * unrelated release would open the menu. The menu then never opens, so it
 * never closes either, and `onCancel` is called once to say so: a caller
 * that mounts the menu only for this request unmounts it there. A caller
 * that unmounts first calls the returned function, which cancels without
 * calling `onCancel`.
 *
 * With no button held (the menu key, Shift+F10, or a release-time
 * `contextmenu`), it opens at once.
 */
export function openContextMenu(
  buttonHeld: boolean,
  open: () => void,
  { onCancel }: { readonly onCancel?: () => void } = {},
): () => void {
  if (!buttonHeld) {
    open();
    return () => {};
  }
  const gesture = new AbortController();
  const { signal } = gesture;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = (): void => {
    gesture.abort();
    clearTimeout(timer);
  };
  window.addEventListener(
    "pointerup",
    () => {
      gesture.abort();
      timer = setTimeout(open);
    },
    { signal },
  );
  const gestureCancelled = (): void => {
    cancel();
    onCancel?.();
  };
  window.addEventListener("pointercancel", gestureCancelled, { signal });
  window.addEventListener("blur", gestureCancelled, { signal });
  return cancel;
}
