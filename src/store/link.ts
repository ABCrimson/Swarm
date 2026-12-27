// Whether the server is there, as the threads' frame says it. Only a page that
// `swarmd` serves has a connection to lose: on the desktop nothing is ever heard here.

import { create } from "zustand";
import { listen } from "#lib/tauri";
import { LINK_CHANNEL, type LinkState } from "#lib/transport";

/** A loss that is over before this is not said: the first attempts take about half a second and a second. */
export const GRACE_MS = 2000;
/** How long the page says that the server is back. */
export const BACK_MS = 5000;

export type Link =
  | { readonly kind: "here" | "back" }
  /** `heardAt` is 0 where the server was never heard; `refused`: it did not take this page's token. */
  | { readonly kind: "away"; readonly heardAt: number; readonly refused: boolean };

interface LinkStore {
  readonly link: Link;
  /** Whether there is a connection now. A loss that `link` does not say yet is one here. */
  readonly up: boolean;
}

export const useLink = create<LinkStore>()(() => ({ link: { kind: "here" }, up: true }));

/** When the server was heard last, 0 when it never was, and null while it is there. */
export const useLostAt = (): number | null =>
  useLink(({ link }) => (link.kind === "away" ? link.heardAt : null));

/** Hears of the connection for as long as the window lives. Called once. */
export function watchLink(): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  void listen<LinkState>(LINK_CHANNEL, ({ up, heardAt, refused }) => {
    clearTimeout(timer);
    const say = (link: Link): void => useLink.setState({ link });
    const { kind } = useLink.getState().link;
    useLink.setState({ up });
    if (!up) {
      const away: Link = { kind: "away", heardAt, refused };
      if (refused || kind === "away") say(away);
      else {
        // It is not back any more either.
        say({ kind: "here" });
        timer = setTimeout(say, GRACE_MS, away);
      }
    } else if (kind !== "here") {
      say({ kind: "back" });
      timer = setTimeout(say, BACK_MS, { kind: "here" });
    }
  });
}
