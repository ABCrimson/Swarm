// What a thread is called by what it is asked. Pure.

/** The most letters of a thread's first name, and the most of its line that is looked at. */
const NAME_LETTERS = 60;
const NAME_LINE = 500;

/** A thread's first name: the first line of what it is asked, cut after a word. */
export function nameOf(prompt: string): string {
  const [line = ""] = prompt.trim().split("\n", 1);
  const start = line.slice(0, NAME_LINE);
  const letters = Array.from(new Intl.Segmenter().segment(start), ({ segment }) => segment);
  if (start === line && letters.length <= NAME_LETTERS) return line.trim();
  // The last letter of a long line may be cut itself; one that is all there is stands as it is.
  const whole = start === line ? letters.length : Math.max(1, letters.length - 1);
  const head = letters.slice(0, Math.min(NAME_LETTERS, whole)).join("");
  const space = head.lastIndexOf(" ");
  return (space > 0 ? head.slice(0, space) : head).trim();
}
