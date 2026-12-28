// The comments of a JSONC file are written in it.
import "@fontsource/ibm-plex-mono/400-italic.css";
import "#styles/workspace.css";
import { WorkspacePanel } from "#components/workspace/WorkspacePanel";

/**
 * Workspace page: the files of a project, to be read without leaving. The
 * {@link WorkspacePanel} draws the head, too, because that is the address of
 * the open file.
 */
export function Workspace(): React.ReactElement {
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <WorkspacePanel />
    </div>
  );
}
