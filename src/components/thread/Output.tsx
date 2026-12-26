import { CodeText } from "#components/ui/CodeText";
import { spellInvisibleInCode } from "#lib/display-escape";

/** What a machine wrote, whole, in a box that scrolls inside itself. */
export function Output({
  name,
  value,
}: {
  readonly name: string;
  readonly value: string;
}): React.ReactElement {
  return (
    <section
      aria-label={name}
      dir="ltr"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroller must take the focus so that it scrolls without a mouse (WCAG 2.1.1)
      tabIndex={0}
      className="out"
    >
      <pre>
        <code>
          <CodeText text={spellInvisibleInCode(value)} />
        </code>
      </pre>
    </section>
  );
}
