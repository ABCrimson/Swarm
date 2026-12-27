import { atom } from "jotai";

/** An event that a person picked: its row, its mark and what the panel tells of it go together. */
export interface Selected {
  readonly thread: string;
  readonly seq: number;
}

/** One for the window. It lives as long as the page, and a reload begins without it. */
export const selectedEventAtom = atom<Selected | null>(null);
