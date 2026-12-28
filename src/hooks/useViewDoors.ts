import { createContext, type RefObject, use } from "react";

/** The ways that lead out of a page beside the threads. */
export interface ViewDoors {
  readonly back: () => void;
  readonly openThread: (id: string) => void;
  /** Opens a thread at an event of its log. */
  readonly openStep: (id: string, seq: number) => void;
  readonly newThread: () => void;
}

export const ViewDoorsContext = createContext<ViewDoors | null>(null);

/** What the head of a page asks the shell, apart from the doors: a page is not drawn again for a thread that comes to wait. */
export interface HeadFacts {
  /** How many threads need you. */
  readonly waiting: number;
  /** What had the focus when the page that is open began to load; null for one that was there at once. */
  readonly ledRef: RefObject<Element | null>;
}

export const HeadContext = createContext<HeadFacts>({ waiting: 0, ledRef: { current: null } });

/** The ways out of a view; null in the classic frame, which has its own. */
export function useViewDoors(): ViewDoors | null {
  return use(ViewDoorsContext);
}
