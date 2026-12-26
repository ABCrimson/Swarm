import { CodeText, MAX_MARKED_RUNS } from "#components/ui/CodeText";
import { spellInvisibleInCode } from "#lib/display-escape";

/** How many invisible characters each of `count` pieces of a text may mark: they share what one text may. */
export const shareOfMarks = (count: number): number =>
  Math.max(1, Math.floor(MAX_MARKED_RUNS / count));

/** A component of its own, so that a text that grows draws only its last paragraph again. */
function Paragraph({ text, marks }: { readonly text: string; readonly marks: number }) {
  return (
    <p dir="auto">
      <CodeText text={spellInvisibleInCode(text)} maxMarked={marks} />
    </p>
  );
}

/** What an agent thought or a provider reported: its own words and line breaks, with what is invisible spelled. */
export function Prose({ text }: { readonly text: string }): React.ReactElement {
  const paragraphs = text.trim().split(/\n(?:[ \t]*\n)+/);
  const marks = shareOfMarks(paragraphs.length);
  return (
    <div className="md plain">
      {paragraphs.map((paragraph, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a paragraph has no other name, and the paragraphs of one text do not move
        <Paragraph key={index} text={paragraph} marks={marks} />
      ))}
    </div>
  );
}
