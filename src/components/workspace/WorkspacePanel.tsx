import { open } from "@tauri-apps/plugin-dialog";
import { useAtomValue } from "jotai";
import { Activity, useId, useRef, useState, useTransition } from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import { PageHeader } from "#components/layout/PageHeader";
import { Button } from "#components/ui/Button";
import { EmptyState } from "#components/ui/EmptyState";
import { Reveal } from "#components/ui/Reveal";
import { Spinner } from "#components/ui/Spinner";
import { isNowhere } from "#hooks/usePageKeys";
import { escapeForDisplay, escapePathForDisplay } from "#lib/display-escape";
import { basename, loadFilePreview } from "#lib/file-preview";
import { errorMessage } from "#lib/is-error";
import { hasCapability } from "#lib/tauri";
import { oneColumnAtom } from "#store/ui";
import { FileTree } from "./FileTree.tsx";
import { FileAddress, FileFacts, type FileSelection, FileViewer } from "./FileViewer.tsx";

/** What the file tree is wide at first, in CSS pixels: less where the window has less for the file. */
const firstSidebarWidth = (): number => (window.innerWidth < 1200 ? 220 : 260);
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 480;
/** Pixels one Arrow key press moves the resize handle. */
const KEYBOARD_RESIZE_STEP = 16;

const clampWidth = (px: number): number =>
  Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, px));

/**
 * The workspace: the address of the open file in the page's head, a resizable
 * file tree and a read-only file viewer for a user-chosen project directory.
 * One column has room for one of the two: the tree, and after a press the
 * file, whose head leads back with "Files". The tree stays mounted under it,
 * so open folders, the active row and the scroll place are there again.
 *
 * The directory is opened with `recursive: true`, which grants the
 * app's fs scope the whole subtree, so folders outside `$HOME` (e.g.
 * `D:\code`) can be expanded and their files read. The chosen folder
 * survives page switches because the page host keeps visited pages
 * mounted.
 *
 * Nothing watches the directory. Expanding a folder lists it again, and
 * Refresh Files, or choosing a folder (the same one included), mounts the
 * tree afresh with every folder collapsed. A refresh leaves the open file
 * on screen.
 *
 * The folder picker and the file reads are native (plugin-dialog and
 * plugin-fs), so on a transport without workspace browsing (the
 * `pnpm build:web` page) the page says where files can be read, and no more.
 *
 * Opening a file starts its read in a transition: the current file stays
 * on screen (dimmed) until the next one is ready.
 */
export function WorkspacePanel(): React.ReactElement {
  const [rootPath, setRootPath] = useState<string | null>(null);
  /** Part of the tree's key: a new value lists the same root again. */
  const [treeVersion, setTreeVersion] = useState(0);
  const [selection, setSelection] = useState<FileSelection | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(firstSidebarWidth);
  const [loadingFile, startFileTransition] = useTransition();
  /** Pointer x and sidebar width when a drag started; `null` when not dragging. */
  const dragStartRef = useRef<{ readonly x: number; readonly width: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const treePaneRef = useRef<HTMLDivElement>(null);
  const changeRef = useRef<HTMLButtonElement>(null);
  const treePaneId = useId();
  const oneColumn = useAtomValue(oneColumnAtom);
  /** Whether one column shows the file that was opened last, and not the tree. */
  const [reading, setReading] = useState(false);
  // Set by a press on a file, so that Files takes the focus of the row it hides, and only then.
  const pressedRef = useRef(false);

  const handleOpenProject = async (): Promise<void> => {
    let selected: string | null;
    try {
      selected = await open({
        title: "Open Project Directory",
        directory: true,
        multiple: false,
        recursive: true,
      });
    } catch (err) {
      toast.error(`Could Not Open The Folder Picker: ${escapeForDisplay(errorMessage(err))}`);
      return;
    }
    if (selected) {
      flushSync(() => {
        setRootPath(selected);
        setTreeVersion((version) => version + 1);
        setSelection(null);
        setReading(false);
      });
      // Open Project left with the empty page. What opens another folder is there at once, the tree
      // after its listing, and never for a folder that is empty or cannot be read.
      if (isNowhere(document.activeElement)) changeRef.current?.focus();
    }
  };

  const handleSelectFile = (path: string): void => {
    pressedRef.current = true;
    startFileTransition(() => {
      setSelection({ path, preview: loadFilePreview(path) });
      setReading(true);
    });
  };

  const showTree = (): void => {
    flushSync(() => setReading(false));
    treePaneRef.current?.querySelector<HTMLElement>("[role=tree]")?.focus();
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLHRElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStartRef.current = { x: e.clientX, width: sidebarWidth };
    setDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLHRElement>): void => {
    const start = dragStartRef.current;
    if (start) setSidebarWidth(clampWidth(start.width + e.clientX - start.x));
  };

  // After pointerup (implicit release) and on pointercancel alike.
  const handleLostPointerCapture = (): void => {
    dragStartRef.current = null;
    setDragging(false);
  };

  const handleSeparatorKeyDown = (e: React.KeyboardEvent<HTMLHRElement>): void => {
    const targets: Partial<Record<string, number>> = {
      ArrowLeft: sidebarWidth - KEYBOARD_RESIZE_STEP,
      ArrowRight: sidebarWidth + KEYBOARD_RESIZE_STEP,
      Home: MIN_SIDEBAR_WIDTH,
      End: MAX_SIDEBAR_WIDTH,
    };
    const target = targets[e.key];
    if (target === undefined) return;
    e.preventDefault();
    setSidebarWidth(clampWidth(target));
  };

  if (!rootPath) {
    return (
      <>
        <PageHeader title="Workspace" />
        <div className="page-body">
          {hasCapability("workspaceBrowsing") ? (
            <EmptyState
              title="No Project Open"
              body="Open A Folder To Read Its Files"
              action={
                <Button variant="primary" size="sm" onClick={() => void handleOpenProject()}>
                  Open Project
                </Button>
              }
            />
          ) : (
            <p className="line-note">Files Of A Project Can Be Read In The Desktop App Only</p>
          )}
        </div>
      </>
    );
  }

  const showsFile = !oneColumn || (reading && selection !== null);
  const opened = showsFile ? selection : null;

  return (
    <>
      <PageHeader
        title="Workspace"
        actions={
          opened && (
            <Reveal fallback={null}>
              <FileFacts preview={opened.preview} />
            </Reveal>
          )
        }
      >
        {opened && (
          <div className="file-head">
            {oneColumn && (
              <Button
                variant="ghost"
                size="sm"
                onClick={showTree}
                ref={(el) => {
                  if (!pressedRef.current) return;
                  pressedRef.current = false;
                  el?.focus();
                }}
              >
                <svg className="file-back" viewBox="0 0 12 12" aria-hidden="true">
                  <path d="M7.5 2.5 4 6l3.5 3.5" />
                </svg>
                Files
              </Button>
            )}
            <FileAddress path={opened.path} />
          </div>
        )}
      </PageHeader>

      <div className="files">
        <Activity mode={oneColumn && showsFile ? "hidden" : "visible"}>
          <div
            ref={treePaneRef}
            id={treePaneId}
            className="files-pane"
            style={{ "--sidebar-width": `${sidebarWidth}px` }}
          >
            <div className="files-head">
              <p title={escapePathForDisplay(rootPath)}>{escapeForDisplay(basename(rootPath))}</p>
              <button
                type="button"
                onClick={() => setTreeVersion((version) => version + 1)}
                aria-label="Refresh Files"
                title="Refresh Files"
                className="line-more"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M13.2 6A5.6 5.6 0 0 0 3 5.5M2.8 10A5.6 5.6 0 0 0 13 10.5M3 2.5v3h3M13 13.5v-3h-3" />
                </svg>
              </button>
              <button
                ref={changeRef}
                type="button"
                onClick={() => void handleOpenProject()}
                aria-label="Change Project Directory"
                title="Change Project Directory"
                className="line-more"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2 12V4a1 1 0 011-1h3l1.5 2H13a1 1 0 011 1v6a1 1 0 01-1 1H3a1 1 0 01-1-1z" />
                </svg>
              </button>
            </div>
            <FileTree
              key={`${treeVersion}:${rootPath}`}
              rootPath={rootPath}
              onSelectFile={handleSelectFile}
              selectedPath={selection?.path}
            />
          </div>
        </Activity>

        {!oneColumn && (
          <hr
            tabIndex={0}
            aria-orientation="vertical"
            aria-controls={treePaneId}
            aria-valuenow={sidebarWidth}
            aria-valuemin={MIN_SIDEBAR_WIDTH}
            aria-valuemax={MAX_SIDEBAR_WIDTH}
            aria-label="Resize File Tree"
            data-dragging={dragging || undefined}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onLostPointerCapture={handleLostPointerCapture}
            onKeyDown={handleSeparatorKeyDown}
            onWheel={(e) => {
              e.currentTarget.nextElementSibling
                ?.querySelector<HTMLElement>(".scroll-area")
                ?.scrollBy(e.deltaX, e.deltaY);
            }}
            className="files-edge"
          />
        )}

        {showsFile && (
          <div className="files-file">
            {selection ? (
              <Reveal
                fallback={
                  <div className="files-note">
                    <Spinner size="md" />
                  </div>
                }
              >
                <FileViewer selection={selection} pending={loadingFile} />
              </Reveal>
            ) : (
              <p className="files-note">Select A File To Read It</p>
            )}
          </div>
        )}
      </div>
    </>
  );
}
