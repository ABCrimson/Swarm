export const NUMBER = new Intl.NumberFormat("en-US");

/** Lines that came and went; null on a side that nobody counted. */
export interface Counted {
  readonly insertions: number | null;
  readonly deletions: number | null;
}

export function Counts({ insertions, deletions }: Counted): React.ReactElement {
  if (insertions === null || deletions === null)
    return <span className="changed-counts">Not Counted</span>;
  if (insertions === 0 && deletions === 0) return <span className="changed-counts">0 Lines</span>;
  return (
    <span className="changed-counts">
      {insertions > 0 && <span data-kind="add">{`+${NUMBER.format(insertions)}`}</span>}
      {insertions > 0 && deletions > 0 && " "}
      {deletions > 0 && <span data-kind="del">{`\u2212${NUMBER.format(deletions)}`}</span>}
    </span>
  );
}

/** The same in words, for a name that is read out. */
export function countWords({ insertions, deletions }: Counted): string {
  if (insertions === null || deletions === null) return "Not Counted";
  const words = [
    insertions > 0 ? `${NUMBER.format(insertions)} Added` : null,
    deletions > 0 ? `${NUMBER.format(deletions)} Removed` : null,
  ].filter((one) => one !== null);
  return words.length === 0 ? "0 Lines" : words.join(", ");
}
