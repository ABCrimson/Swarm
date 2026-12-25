import { Suspense, ViewTransition } from "react";

interface RevealProps {
  /** Shown while `children` suspend (a `use()` read in flight). */
  readonly fallback: React.ReactNode;
  readonly children: React.ReactNode;
}

/**
 * A Suspense boundary whose reveal cross-fades, wrapped in
 * `<ViewTransition update="auto" default="none">`. `update="auto"`
 * cross-fades any DOM change inside the boundary that commits in a
 * transition or as a Suspense reveal: the swap from `fallback` to the
 * content that `use()` was waiting on, and also, for example, the workspace
 * panel's change from one file to the next. `default="none"` keeps the
 * boundary's own mount and unmount from animating, and a change made outside
 * a transition never animates. Where the engine has no View Transitions API
 * the swap is instant, as a bare `<Suspense>` would be, and the
 * reduced-motion override in animations.css stills the cross-fade.
 */
export function Reveal({ fallback, children }: RevealProps): React.ReactElement {
  return (
    <ViewTransition update="auto" default="none">
      <Suspense fallback={fallback}>{children}</Suspense>
    </ViewTransition>
  );
}
