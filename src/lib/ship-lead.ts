/**
 * A backticked run in a ship lead (a command, remote or branch): one or more
 * characters from a backtick to the first backtick followed by an ASCII space,
 * the end, or a full stop or comma that an ASCII space or the end follows. Git
 * allows a backtick, a full stop, a comma and every space but the ASCII one
 * (U+00A0, U+3000, U+FEFF) inside a branch name, but no ASCII space, no
 * ASCII control character and no trailing full stop, so the closing backtick
 * is known by what follows it, never by the next backtick: `release/fix`.v2`
 * stays one run. `escapeForDisplay` spells no ASCII space, full stop or comma,
 * so escaping a lead before or after the cut closes its runs at the same
 * backticks.
 */
const CODE_RUN = /`(.+?)`(?= |[.,](?: |$)|$)/g;

/** One stretch of a lead: plain text, or a backticked run without its backticks; `at` is where it starts. */
export interface LeadPart {
  readonly text: string;
  readonly code: boolean;
  readonly at: number;
}

/**
 * A lead (or a preflight blocker, or a failed step's detail) cut at its
 * backticked runs, in order. Each run loses its two backticks; a backtick
 * without a partner stays in the text as typed.
 */
export function splitLead(lead: string): LeadPart[] {
  const parts: LeadPart[] = [];
  let last = 0;
  for (const match of lead.matchAll(CODE_RUN)) {
    if (match.index > last)
      parts.push({ text: lead.slice(last, match.index), code: false, at: last });
    parts.push({ text: match[1] ?? "", code: true, at: match.index });
    last = match.index + match[0].length;
  }
  if (last < lead.length) parts.push({ text: lead.slice(last), code: false, at: last });
  return parts;
}

/** A lead as plain text for a surface that draws no code (a toast, a tooltip): each run keeps its text and drops its backticks, as {@link splitLead} cuts it. */
export function plainLead(lead: string): string {
  return lead.replaceAll(CODE_RUN, "$1");
}
