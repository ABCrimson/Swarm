type SpinnerSize = "sm" | "md" | "lg";

/** Rendered width/height in CSS pixels for each size. */
const SIZE_PX = { sm: 16, md: 24, lg: 32 } as const satisfies Record<SpinnerSize, number>;

interface SpinnerProps {
  readonly size?: SpinnerSize;
  readonly className?: string;
  /**
   * Decoration only: hidden from assistive technology, for a spinner inside
   * a control that already reports its busy state (a loading `Button` sets
   * `aria-busy`).
   */
  readonly decorative?: boolean;
}

/**
 * An arc of 1.5 px in `currentColor`. By default it is a "Loading" status
 * (`<output>` with visually hidden text).
 *
 * The rotation is Tailwind's `animate-spin` (a stylesheet animation), so
 * the global reduced-motion override in animations.css stops it, and the words
 * beside it say what is waited for.
 */
export function Spinner({
  size = "md",
  className,
  decorative = false,
}: SpinnerProps): React.ReactElement {
  const px = SIZE_PX[size];
  const svg = (
    <svg
      width={px}
      height={px}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="animate-spin"
    >
      <path
        d="M12 3a9 9 0 1 1-9 9"
        stroke="currentColor"
        strokeWidth={36 / px}
        strokeLinecap="round"
      />
    </svg>
  );
  const frame = `inline-flex leading-none ${className ?? ""}`;

  return decorative ? (
    <span aria-hidden="true" className={frame}>
      {svg}
    </span>
  ) : (
    <output className={frame}>
      <span className="sr-only">Loading</span>
      {svg}
    </output>
  );
}
