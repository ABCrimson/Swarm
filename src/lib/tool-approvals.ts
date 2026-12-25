/**
 * The webview chat's tool calls that wait for the user's answer. `#lib/tools`
 * asks and answers; the prompt and the shell's Needs Approval marks read.
 *
 * It imports nothing, so the shell can watch the list from the startup chunk
 * without pulling in `#lib/tools`: the tool registry, its schemas and what
 * they import.
 *
 * @module tool-approvals
 */

/** A tool call waiting for the user's decision. */
export interface ToolApprovalRequest {
  readonly id: string;
  readonly tool: string;
  /** The call's validated input, shown to the user as structured data. */
  readonly input: unknown;
  /** Whether "Allow for session" is offered; it never is for `write_file`. */
  readonly sessionAllowed: boolean;
  /** The worker whose AI turn made the call, when it is known. */
  readonly workerId?: string;
}

const listeners = new Set<() => void>();
let pending: readonly ToolApprovalRequest[] = [];

/** Replaces the pending list and tells every subscriber. Only `#lib/tools` calls it. */
export function publishToolApprovals(next: readonly ToolApprovalRequest[]): void {
  pending = next;
  for (const listener of listeners) listener();
}

/** `useSyncExternalStore` subscription to the pending approval list. */
export function subscribeToolApprovals(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The pending approvals, oldest first; the same array until it changes. */
export function getPendingToolApprovals(): readonly ToolApprovalRequest[] {
  return pending;
}
