import { useAtomValue } from "jotai";
import type { ReactNode } from "react";
import { usePageKeys } from "#hooks/usePageKeys";
import { sidebarIconsAtom } from "#store/ui";
import { ParticleBackground } from "./ParticleBackground.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { StatusBar } from "./StatusBar.tsx";
import { TopBar } from "./TopBar.tsx";

interface AppShellProps {
  /** The page area — normally `<PageHost />`. */
  readonly children: ReactNode;
}

/**
 * Root layout: a CSS grid of the sidebar (220px, or 56px collapsed, as it
 * always is in a narrow window) and the main column (top bar, page area,
 * status bar), over the particle background.
 *
 * The one-time entrance (the sidebar settles 8px in from the left; the
 * top bar and page area fade in) is pure CSS: Tailwind's `starting:` variant compiles to
 * `@starting-style`, so each region transitions from its starting style
 * the first time it renders. No JS runs for it, it never flashes the
 * final state first, and the global reduced-motion override in
 * animations.css zeroes its durations and delays, so it becomes an
 * instant change. A frame that comes back from `display: none` would play it
 * again, so shell.css, which arrives with the threads, ends it for `data-entrance`.
 */
export function AppShell({ children }: AppShellProps): React.ReactElement {
  const sidebarIcons = useAtomValue(sidebarIconsAtom);
  usePageKeys();

  return (
    <>
      <a
        href="#main-content"
        className="fixed top-1 left-1 z-50 rounded-lg bg-plasma px-4 py-2 font-semibold text-md text-void no-underline not-focus:sr-only"
      >
        Skip To Main Content
      </a>
      <ParticleBackground />
      <div
        data-sidebar-collapsed={sidebarIcons || undefined}
        className="grid h-screen w-screen grid-cols-[220px_1fr] grid-rows-1 overflow-hidden text-fg transition-[grid-template-columns] duration-250 ease-in-out data-sidebar-collapsed:grid-cols-[56px_1fr]"
      >
        <div
          data-entrance=""
          className="row-span-full transition-[opacity,translate] duration-250 ease-out-cubic starting:-translate-x-2 starting:opacity-0"
        >
          <Sidebar />
        </div>

        {/* An `auto` column would be as wide as the top bar's content asks for, past a narrow window's edge. */}
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[auto_1fr_auto]">
          <div
            data-entrance=""
            className="transition-opacity delay-100 duration-250 ease-out-cubic starting:opacity-0"
          >
            <TopBar />
          </div>

          <main
            id="main-content"
            tabIndex={-1}
            data-entrance=""
            className="relative outline-none overflow-hidden transition-opacity delay-250 duration-250 ease-out-cubic starting:opacity-0"
          >
            {children}
          </main>

          <StatusBar />
        </div>
      </div>
    </>
  );
}
