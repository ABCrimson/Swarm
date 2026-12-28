import { createContext, use } from "react";

/** The ways that lead out of a page beside the threads. */
export interface ViewDoors {
  readonly back: () => void;
  readonly openThread: (id: string) => void;
  /** Opens a thread at an event of its log. */
  readonly openStep: (id: string, seq: number) => void;
  readonly newThread: () => void;
}

export const ViewDoorsContext = createContext<ViewDoors | null>(null);

/** The ways out of a view; null in the classic frame, which has its own. */
export function useViewDoors(): ViewDoors | null {
  return use(ViewDoorsContext);
}
