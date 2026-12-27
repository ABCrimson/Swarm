/**
 * What is said of a command that failed. One whose reply was lost may have
 * arrived all the same: nobody here may call it refused.
 *
 * @module lost-reply
 */

import * as z from "zod";
import { escapeForDisplay } from "#lib/display-escape";
import { errorMessage, isError } from "#lib/is-error";
import { isOutcomeUnknown } from "#lib/transport";

/**
 * Whether a command that failed with `error` may have arrived all the same: its
 * reply was lost, or is one that nobody here can read. A wrapper of `#lib/tauri`
 * keeps what the transport rejected with as the cause.
 */
export const mayHaveArrived = (error: unknown): boolean =>
  isOutcomeUnknown(error) ||
  (isError(error) && (isOutcomeUnknown(error.cause) || error.cause instanceof z.ZodError));

/** What is said of what was sent then, a message or an answer. */
export const LOST = "No Answer Came. It May Have Gone Out Already";

/** The head of the toast for a failed `command`, which `failed` names when it certainly failed. */
export const failureHead = (
  command: string,
  error: unknown,
  failed = `${command} Failed`,
): string => (mayHaveArrived(error) ? `No Reply To ${command}` : failed);

/** That toast in one line, safe to draw. */
export const failureLine = (command: string, error: unknown): string =>
  `${failureHead(command, error)}: ${escapeForDisplay(errorMessage(error))}`;
