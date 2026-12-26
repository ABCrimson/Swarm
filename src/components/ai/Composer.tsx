/**
 * Grows with its draft (`field-sizing: content`) from one row to 160 px, or to
 * 30% of a short pane (the chat root is the size container), so the transcript
 * stays in view. The
 * placeholder stays on one line, cut with an ellipsis: in a narrow pane with
 * buttons beside it, a wrapped placeholder grew Chromium's empty box to two
 * rows, and WebKit, which sizes the box without it, cut its second line
 * through the glyphs under a scrollbar. Chromium draws the ellipsis only when
 * the textarea's own `text-overflow` is set as well as the placeholder's; a
 * draft wraps, so it is never cut by it. `leading-5` keeps every line whole
 * pixels tall: WebKit unpins a `column-reverse` transcript from its newest row
 * when the scroller above the form has a fractional height of half a pixel or
 * more.
 */
const TEXTAREA =
  "swarm-input h-auto max-h-[round(down,min(10rem,30cqh),1px)] min-h-10.5 flex-1 resize-none px-3.5 py-2.5 text-(length:--text-md) leading-5 [field-sizing:content] text-ellipsis placeholder:overflow-hidden placeholder:text-ellipsis placeholder:whitespace-nowrap";

interface ComposerProps {
  readonly ref?: React.Ref<HTMLTextAreaElement>;
  /** The box's accessible name. */
  readonly label: string;
  readonly placeholder: string;
  /** Whether Enter submits now. The caller decides: one chat holds a message while a turn runs, the other sends it. */
  readonly canSend: boolean;
  /** Called on every edit with whether the draft is blank. */
  readonly onDraftEmptyChange: (empty: boolean) => void;
}

/**
 * The message box of both worker chats, the `message` field of the form around
 * it. Enter submits that form and Shift+Enter starts a new line. The box is
 * uncontrolled, so React's reset after the form action clears it.
 */
export function Composer({
  ref,
  label,
  placeholder,
  canSend,
  onDraftEmptyChange,
}: ComposerProps): React.ReactElement {
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // WebKit on macOS before the fix for bug 311717 fires compositionend before
    // the keydown of the Enter that confirms an input-method conversion, so
    // isComposing is already false there; keyCode 229 still marks a key the
    // input method handled. Drop the check when the WebKit floor passes that fix.
    if (
      e.key !== "Enter" ||
      e.shiftKey ||
      e.nativeEvent.isComposing ||
      e.nativeEvent.keyCode === 229
    ) {
      return;
    }
    e.preventDefault();
    // requestSubmit() without a submitter ignores a disabled Send button, so the caller's rule is checked here.
    // A repeat submits nothing: a button pressed with Enter can hand its focus to this box while the key is still down.
    if (canSend && !e.repeat) e.currentTarget.form?.requestSubmit();
  };
  return (
    <textarea
      ref={ref}
      name="message"
      className={TEXTAREA}
      aria-label={label}
      placeholder={placeholder}
      rows={3}
      onInput={(e) => onDraftEmptyChange(!e.currentTarget.value.trim())}
      onKeyDown={handleKeyDown}
    />
  );
}
