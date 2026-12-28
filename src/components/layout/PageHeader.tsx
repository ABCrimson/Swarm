import "#styles/view.css";
import { useLayoutEffect, useRef } from "react";
import { useViewDoors } from "#hooks/useViewDoors";

/** A field with words in it: whoever left one goes on typing there. */
const FIELD =
  'textarea, [contenteditable="true"], input:not([type="radio"], [type="checkbox"], [type="range"], [type="file"])';

/**
 * The title of a page. Beside the threads it takes the focus each time the page is shown, but for a
 * field that was typed in last, which has it back; in one column a way back stands before it. A finger
 * gets the title: a field would raise its keyboard over the page.
 */
function PageTitle({ title }: { readonly title: string }): React.ReactElement {
  const doors = useViewDoors();
  const titleRef = useRef<HTMLHeadingElement>(null);
  /** What had the focus last in this page. */
  const lastRef = useRef<Element | null>(null);
  const inShell = doors !== null;
  // Runs each time the page is shown: a hidden <Activity> takes its effects down.
  useLayoutEffect(() => {
    if (!inShell) return;
    const heading = titleRef.current;
    const page = heading?.closest<HTMLElement>("[data-view]");
    const last = lastRef.current;
    const coarse = globalThis.matchMedia?.("(pointer: coarse)").matches ?? false;
    const back = !coarse && last instanceof HTMLElement && last.matches(FIELD) && last.isConnected;
    (back ? last : heading)?.focus({ preventScroll: true });
    const note = ({ target }: FocusEvent): void => {
      lastRef.current = target instanceof Element ? target : null;
    };
    page?.addEventListener("focusin", note);
    return () => page?.removeEventListener("focusin", note);
  }, [inShell]);
  return (
    <>
      {doors !== null && (
        <button
          type="button"
          className="quiet back page-back"
          aria-label="Back"
          onClick={doors.back}
        >
          <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10 3 5 8l5 5" />
          </svg>
        </button>
      )}
      <h1 ref={titleRef} tabIndex={-1}>
        {title}
      </h1>
    </>
  );
}

/** The one head of a page: its title, a line on it or whatever `children` say of what is open, and what can be done on it. */
export function PageHeader({
  title,
  subtitle,
  children,
  actions,
}: {
  readonly title: string;
  readonly subtitle?: string;
  readonly children?: React.ReactNode;
  readonly actions?: React.ReactNode;
}): React.ReactElement {
  return (
    <header className="page-head">
      <PageTitle title={title} />
      {subtitle !== undefined && <p>{subtitle}</p>}
      {children}
      {actions !== undefined && <div className="page-acts">{actions}</div>}
    </header>
  );
}
