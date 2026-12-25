import "@fontsource-variable/hanken-grotesk/index.css";
import "@fontsource-variable/hanken-grotesk/wght-italic.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-sans-arabic/arabic-400.css";
import "@fontsource/ibm-plex-sans-arabic/arabic-500.css";
import "@fontsource/ibm-plex-sans-hebrew/hebrew-400.css";
import "@fontsource/ibm-plex-sans-hebrew/hebrew-500.css";
import "#styles/shell.css";
import { useAtomValue } from "jotai";
import { useLayoutEffect, useRef } from "react";
import { useColorTheme } from "#hooks/useColorTheme";
import { useNavigate } from "#hooks/useNavigate";
import { classicPageAtom } from "#store/ui";

/**
 * The threads' frame: the rail and one tile. It takes the place of the classic
 * view's whole frame, with its own colours, faces and stylesheet, which arrive
 * with this chunk. `App` keeps it mounted and hidden once it was visited.
 */
export function ThreadShell(): React.ReactElement {
  useColorTheme();
  const classicPage = useAtomValue(classicPageAtom);
  const navigate = useNavigate();
  const railRef = useRef<HTMLElement>(null);

  // What was pressed on the way in is hidden with its frame, where `<Activity>`
  // writes the style. A dialog or a toast over both frames keeps its focus.
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (at && at !== document.body && !at.closest('[style*="display: none"]')) return;
    // One selector for both would find whichever stands first.
    const target =
      railRef.current?.querySelector<HTMLElement>('[tabindex="0"]') ??
      railRef.current?.querySelector("button");
    target?.focus();
  }, []);

  return (
    <div data-frame="threads" data-depth="rail" className="shell">
      <nav ref={railRef} className="rail" aria-label="Threads">
        <div className="rail-head">
          <button type="button" className="brand" aria-current="page">
            <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M5 2.5h8.5M2.5 5.25h5M4 8h8M8.5 10.75h5M2.5 13.5H11" />
            </svg>
            Swarm
          </button>
        </div>
        <div className="rail-foot">
          <button type="button" className="rail-link" onClick={() => navigate(classicPage)}>
            Classic View
          </button>
        </div>
      </nav>
      <main className="tile">
        <h1>Nothing Is Open</h1>
      </main>
    </div>
  );
}
