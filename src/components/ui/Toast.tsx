import { useAtomValue } from "jotai";
import { Toaster as SonnerToaster } from "sonner";
import { currentPageAtom, oneColumnAtom } from "#store/ui";

/**
 * Sonner's variables on the house tokens. It sets its own in an unlayered
 * sheet, which only an important declaration in a layer outranks.
 */
const TOASTER_CLASS = [
  "font-sans!",
  "[--normal-bg:var(--color-surface-2)]!",
  "[--normal-border:var(--color-border)]!",
  "[--normal-text:var(--color-fg-bright)]!",
].join(" ");

/** The base ring of the focus, which its sheet takes from a toast and from its button. */
const RING = "focus-visible:[outline:2px_solid_var(--color-fg-bright)]!";
/** 28 px high; under a finger 44, of which the clear edges draw nothing (`.swarm-btn` in components.css). */
const BUTTON = [
  RING,
  "h-7! rounded-md! max-[760px]:h-11!",
  "max-[760px]:not-forced-colors:[border-block:8px_solid_transparent]!",
  "max-[760px]:not-forced-colors:[border-radius:6px/14px]!",
  "max-[760px]:not-forced-colors:bg-clip-padding!",
].join(" ");

/** Important for the same reason: its sheet draws a shadow, a grey description and buttons of 24 px. */
const TOAST_CLASSES = {
  toast: `${RING} shadow-lift! text-[13px]/[20px]!`,
  description: "text-fg!",
  actionButton: BUTTON,
  cancelButton: BUTTON,
};

/** The words say what happened; the shape before them says at a glance of which kind it is. */
function Shape({
  of,
  d,
  tone,
}: {
  readonly of: string;
  readonly d: string;
  readonly tone: string;
}): React.ReactElement {
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" data-shape={of}>
      <path
        d={d}
        fill="none"
        stroke={`var(--color-${tone})`}
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

const ICONS = {
  success: <Shape of="tick" d="M2.5 6.4 5 8.8 9.5 3.6" tone="fg-bright" />,
  warning: (
    <Shape
      of="ring"
      d="M6 1.2a4.8 4.8 0 1 1 0 9.6 4.8 4.8 0 0 1 0-9.6M6 3.8v2.6M6 8.4h.01"
      tone="amber"
    />
  ),
  error: (
    <Shape of="diamond" d="M6 .9 11.1 6 6 11.1.9 6zM4.4 4.4l3.2 3.2M7.6 4.4 4.4 7.6" tone="rose" />
  ),
  info: <Shape of="line" d="M2.5 6h7" tone="fg-muted" />,
};

/** Over the notice of the shell (44 px from its foot), and under it where one column has it at the top. */
const IN_SHELL = { bottom: 96, left: 8 };

/**
 * The app's single toaster: one ground, ink words, and the news told by the
 * mark before them. Beside the threads a toast stands at the foot of the rail,
 * never on what is read; in one column, where the message box is at the foot,
 * and in the classic frame it comes from above.
 */
export function SwarmToaster(): React.ReactElement {
  const page = useAtomValue(currentPageAtom);
  const oneColumn = useAtomValue(oneColumnAtom);
  const aside = page === "threads" && !oneColumn;
  const top = page === "threads" ? 104 : 56;
  return (
    <SonnerToaster
      position={aside ? "bottom-left" : "top-center"}
      offset={aside ? IN_SHELL : { top }}
      mobileOffset={{ top }}
      icons={ICONS}
      className={TOASTER_CLASS}
      style={aside ? { "--width": "248px" } : {}}
      toastOptions={{ classNames: TOAST_CLASSES }}
    />
  );
}
