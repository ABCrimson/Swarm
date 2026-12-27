/** Whether a press of `button` would count: while its half second runs it is `aria-disabled` alone, which `toBeEnabled` lets pass. */
export const isLive = (button: Element): boolean =>
  !button.matches(":disabled, [aria-disabled='true']");
