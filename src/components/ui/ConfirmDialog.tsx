import { useId, useRef } from "react";
import { Button } from "./Button.tsx";
import { isOutside, showModalOnMount } from "./dialog.tsx";

interface ConfirmDialogProps {
  readonly title: string;
  /** What will happen, as the dialog's description. */
  readonly children: React.ReactNode;
  /** The confirming button's label: the action itself, never "OK". */
  readonly confirmLabel: string;
  /** Called once, when the dialog closes; `false` for Cancel, Escape and a backdrop click. */
  readonly onClose: (confirmed: boolean) => void;
}

/** The `returnValue` the confirming button closes with; every other way out leaves it empty. */
const CONFIRMED = "confirmed";

/** Tailwind's preflight zeroes dialog margins; `m-auto` re-centers the modal. */
const DIALOG_CLASS =
  "m-auto w-100 max-w-[calc(100vw-32px)] rounded-lg border border-border-2 bg-surface-1 p-5 text-fg shadow-[0_16px_48px_oklch(from_var(--color-void)_l_c_h/0.6)] opacity-0 translate-y-2 transition-[opacity,translate,display,overlay] transition-discrete duration-200 ease-out-cubic open:translate-y-0 open:opacity-100 starting:open:translate-y-2 starting:open:opacity-0 backdrop:bg-void/60 backdrop:backdrop-blur-[2px]";

/**
 * Asks before an action that cannot be undone. Mount it to ask; its
 * `onClose` unmounts it.
 *
 * It is a page `<dialog>` in the desktop app too, not the dialog plugin's
 * `ask`: on Linux that one needs `zenity` and answers "no" without it.
 * Cancel comes first in the document, so `showModal()` focuses it and a
 * stray Enter changes nothing.
 */
export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  onClose,
}: ConfirmDialogProps): React.ReactElement {
  const titleId = useId();
  const descriptionId = useId();
  const backdropPressRef = useRef(false);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard path is Escape (the dialog's native `cancel`); this click handler only adds backdrop dismissal where `closedby` is missing.
    <dialog
      ref={showModalOnMount}
      role="alertdialog"
      closedby="any"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onPointerDown={(event) => {
        backdropPressRef.current =
          event.target === event.currentTarget &&
          isOutside(event.currentTarget, event.clientX, event.clientY);
      }}
      onClick={(event) => {
        // Only engines without `closedby` (older WKWebView and WebKitGTK) take
        // this path: a press and a release that both land on the backdrop.
        const pressed = backdropPressRef.current;
        backdropPressRef.current = false;
        if ("closedBy" in HTMLDialogElement.prototype) return;
        const dialog = event.currentTarget;
        if (pressed && event.target === dialog && isOutside(dialog, event.clientX, event.clientY))
          dialog.close();
      }}
      onClose={(event) => onClose(event.currentTarget.returnValue === CONFIRMED)}
      className={DIALOG_CLASS}
    >
      <h2
        id={titleId}
        className="m-0 font-display font-semibold text-(length:--text-lg) text-fg-bright wrap-anywhere"
      >
        {title}
      </h2>
      <p id={descriptionId} className="mt-2 mb-0 text-pretty text-fg-muted text-sm wrap-anywhere">
        {children}
      </p>
      <div className="mt-5 flex justify-end gap-2">
        <Button
          variant="ghost"
          size="sm"
          onClick={(event) => event.currentTarget.closest("dialog")?.close()}
        >
          Cancel
        </Button>
        <Button
          variant="danger"
          size="sm"
          onClick={(event) => event.currentTarget.closest("dialog")?.close(CONFIRMED)}
        >
          {confirmLabel}
        </Button>
      </div>
    </dialog>
  );
}
