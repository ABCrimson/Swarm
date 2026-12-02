/**
 * A backticked run in a ship lead (a command, remote or branch): one or more
 * characters from a backtick to the first backtick followed by whitespace, the
 * end, or a full stop or comma that whitespace or the end follows. Git allows
 * a backtick, a full stop and a comma inside a branch name, but no whitespace
 * and no trailing full stop, so the closing backtick is known by what follows
 * it, never by the next backtick: `release/fix`.v2` stays one run.
 */
const CODE_RUN = /`(.+?)`(?=\s|[.,](?:\s|$)|$)/g;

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
