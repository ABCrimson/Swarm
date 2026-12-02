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
 * With no button held (the menu key, Shift+F10, or a release-time
 * `contextmenu`), it opens at once.
 */
export function openContextMenu(buttonHeld: boolean, open: () => void): () => void {
  if (!buttonHeld) {
    open();
    return () => {};
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const openAfterRelease = (): void => {
    timer = setTimeout(open);
  };
  window.addEventListener("pointerup", openAfterRelease, { once: true });
  return () => {
    window.removeEventListener("pointerup", openAfterRelease);
    clearTimeout(timer);
  };
}
