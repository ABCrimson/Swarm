import { useLayoutEffect, useRef } from "react";
import { focusRail } from "#components/shell/Rail";
import { focusTile, focusView } from "#hooks/useHandOff";
import { type Notice, undoLast, useNotices } from "#store/notices";

function Line({ notice: { text, undo } }: { readonly notice: Notice }): React.ReactElement {
  const ref = useRef<HTMLParagraphElement>(null);
  // It leaves by its own button, by Ctrl+Z and for the next notice: the focus goes back to the list,
  // or to the thread or the page where one column hides the list, which then takes no focus.
  useLayoutEffect(() => {
    const line = ref.current;
    const shell = line?.closest(".shell");
    const holds = (): boolean => line?.contains(document.activeElement) === true;
    return () => {
      if (holds()) focusRail(shell?.querySelector(".rail"), true);
      if (holds()) focusTile(shell?.querySelector("[data-tile]") ?? null);
      if (holds()) focusView(shell);
      if (holds()) shell?.querySelector<HTMLElement>(".tile")?.focus({ preventScroll: true });
    };
  }, []);
  return (
    <p ref={ref}>
      <span dir="auto">{text}</span>
      {undo !== null && (
        <button type="button" className="button plain" onClick={() => undoLast()}>
          Undo
        </button>
      )}
    </p>
  );
}

/** What the last press did, and its way back. It stands while the pointer or the focus is on it. */
export function NoticeLine(): React.ReactElement {
  const notice = useNotices((s) => s.notice);
  const hold = useNotices((s) => s.hold);
  return (
    // The box is there before its words come, so that they are read out.
    <div
      className="notice"
      role="status"
      onPointerEnter={() => hold(true)}
      onPointerLeave={() => hold(false)}
      onFocus={() => hold(true)}
      onBlur={() => hold(false)}
    >
      {notice !== null && <Line key={notice.id} notice={notice} />}
    </div>
  );
}
