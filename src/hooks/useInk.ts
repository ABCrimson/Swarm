import { type RefObject, useLayoutEffect, useState } from "react";
import { type Ink, readInk } from "#lib/recorder/paint";

/**
 * The strip's colours where `host` stands. Read again when the theme or forced
 * colours change, and once the fonts are in, because the canvas has drawn its
 * words in a fallback until then: a new object is a new painting.
 */
export function useInk(host: RefObject<Element | null>): Ink | null {
  const [ink, setInk] = useState<Ink | null>(null);
  useLayoutEffect(() => {
    let gone = false;
    const read = () => {
      if (!gone && host.current !== null) setInk(readInk(host.current));
    };
    read();
    const queries = ["(forced-colors: active)", "(prefers-color-scheme: dark)"].map((query) =>
      matchMedia(query),
    );
    for (const query of queries) query.addEventListener("change", read);
    const theme = new MutationObserver(read);
    theme.observe(document.documentElement, {
      attributeFilter: ["class", "data-theme", "style"],
    });
    // jsdom has no font set.
    if ("fonts" in document) void document.fonts.ready.then(read);
    return () => {
      gone = true;
      theme.disconnect();
      for (const query of queries) query.removeEventListener("change", read);
    };
  }, [host]);
  return ink;
}
