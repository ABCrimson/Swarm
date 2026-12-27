/** The way out of the panel: back to the thread that it covers in one column, else a cross (spine.css). */
export function PanelHead({
  onClose,
  children,
}: {
  readonly onClose: () => void;
  readonly children?: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="panel-head">
      <button
        type="button"
        className="quiet back"
        aria-label="Back To The Thread"
        onClick={onClose}
      >
        <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M10 3 5 8l5 5" />
        </svg>
      </button>
      {children ?? <span />}
      <button
        type="button"
        className="quiet panel-close"
        aria-label="Close The Panel"
        onClick={onClose}
      >
        <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="m4 4 8 8M12 4l-8 8" />
        </svg>
      </button>
    </div>
  );
}
