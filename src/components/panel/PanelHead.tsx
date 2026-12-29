/** The way out of the panel: back to the thread that it covers in one column, else a cross (spine.css). */
export function PanelHead({
  onClose,
  wide = false,
  onWide,
  children,
}: {
  readonly onClose: () => void;
  /** Whether the panel lies over the thread to have more room. */
  readonly wide?: boolean;
  /** Gives it that room, or takes it back. Its button is drawn where a thread can stand beside the panel (spine.css). */
  readonly onWide?: (wide: boolean) => void;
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
      {onWide !== undefined && (
        <button
          type="button"
          className="quiet panel-wide"
          aria-label={wide ? "Narrower" : "Wider"}
          title={wide ? "Narrower" : "Wider"}
          onClick={() => onWide(!wide)}
        >
          <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d={
                wide
                  ? "M2 8h4.5m-2-2 2 2-2 2M14 8H9.5m2-2-2 2 2 2"
                  : "M6.5 8H2m2-2L2 8l2 2M9.5 8H14m-2-2 2 2-2 2"
              }
            />
          </svg>
        </button>
      )}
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
