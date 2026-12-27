import { type ComponentProps, useRef } from "react";
import { useHandOff } from "#hooks/useHandOff";

/** A button that its own press can take away. It hands the focus to its tile when it leaves. */
export function PassingButton(
  props: Omit<ComponentProps<"button">, "ref" | "type">,
): React.ReactElement {
  const ref = useRef<HTMLButtonElement>(null);
  useHandOff(ref);
  return <button {...props} ref={ref} type="button" />;
}
