// What Claude Code 2.1.358 sends back for a call of its own tools that it never
// ran, as its process wrote it.

/** A Read, a Write or an Edit of a path that a rule of the settings denies. No `permission_denied` comes with it. */
export const DENIED_PATH =
  "<tool_use_error>File is in a directory that is denied by your permission settings.</tool_use_error>";
/** An Edit of a file that may not be read. */
export const DENIED_EDIT =
  "<tool_use_error>File is covered by a Read deny rule in your permission settings and cannot be edited.</tool_use_error>";
/** A Write of a file that may not be read. */
export const DENIED_WRITE =
  "<tool_use_error>File is covered by a Read deny rule in your permission settings and cannot be written.</tool_use_error>";
/** A command whose folder moved away while its question waited. */
export const MOVED_AWAY =
  "The working directory no longer leads where it did when this call was permission-checked (it was deleted, a part of its path was replaced, or it can't be examined), so the call was not run. Make the call again to have it checked afresh.";
/** A command that was approved for a folder in which its shell may not stand any more. From the program's own text. */
export const SHELL_LOST =
  "This call was not run. Claude Code could not confirm that the shell is back in the directory where it was approved. It kept no record of that directory.";
