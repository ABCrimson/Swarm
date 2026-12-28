export type PillTone = "neutral" | "info" | "success" | "warning" | "danger";
type PillSize = "sm" | "md";

interface PillOwnProps {
  /** Semantic color — distinct from decorative/categorical accent colors, which are applied as utility classes in `className`. */
  readonly tone?: PillTone;
  readonly size?: PillSize;
  /** Caps the label width so overflowing (e.g. user-generated) text ellipsizes instead of stretching the pill. */
  readonly maxWidth?: number | string;
}

/** A pill that only labels: a static `<span>`, which takes no click handler. */
type StaticPillProps = PillOwnProps & { readonly interactive?: false } & Omit<
    React.ComponentPropsWithRef<"span">,
    keyof PillOwnProps | "onClick"
  >;

/** A pill that acts: a real `<button>` with hover, active and focus-visible states. */
type InteractivePillProps = PillOwnProps & { readonly interactive: true } & Omit<
    React.ComponentPropsWithRef<"button">,
    keyof PillOwnProps
  >;

type PillProps = StaticPillProps | InteractivePillProps;

/**
 * A state, a count or a kind said as one word (`.swarm-pill` in
 * components.css): its `tone` colours the word, and nothing is drawn around it.
 * A colour that is not one of the five tones is applied through `className`:
 * the `utilities` layer wins over the rules in the `components` layer.
 *
 * `interactive` picks the element: a pill that acts is a `<button>` with the
 * look of the other buttons (and the only one the types let take `onClick`); a
 * pill that says is a static `<span>`. Either forwards `ref`.
 */
export function Pill(props: PillProps): React.ReactElement {
  const { tone = "neutral", size = "sm", maxWidth, children, className, ...rest } = props;
  const label = (
    <span
      className={
        maxWidth != null ? "swarm-pill-label max-w-(--pill-max-width)" : "swarm-pill-label"
      }
      style={
        maxWidth != null
          ? {
              "--pill-max-width": typeof maxWidth === "number" ? `${maxWidth}px` : maxWidth,
            }
          : undefined
      }
    >
      {children}
    </span>
  );
  const pillClass = `swarm-pill ${className ?? ""}`;

  if (rest.interactive) {
    const { interactive: _, type = "button", ...buttonProps } = rest;
    return (
      <button
        type={type}
        className={pillClass}
        data-tone={tone}
        data-size={size}
        data-interactive
        {...buttonProps}
      >
        {label}
      </button>
    );
  }

  const { interactive: _, ...spanProps } = rest;
  return (
    <span className={pillClass} data-tone={tone} data-size={size} {...spanProps}>
      {label}
    </span>
  );
}
