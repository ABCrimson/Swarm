import { isWindowsPath } from "#lib/display-escape";

/** Where the last part of `path` begins. Only in a whole path of Windows a backslash parts it. */
const lastPart = (path: string): number =>
  Math.max(path.lastIndexOf("/"), isWindowsPath(path) ? path.lastIndexOf("\\") : -1) + 1;

/** The folder and the name of a path that is spelled for the page already. */
function partsOf(shown: string): { readonly folder: string; readonly name: string } {
  const cut = lastPart(shown);
  return { folder: shown.slice(0, cut), name: shown.slice(cut) };
}

export const nameOf = (shown: string): string => partsOf(shown).name;

/** The name first, for one who hears it: "fit.py In harmonics". */
export function spokenPath(shown: string): string {
  const { folder, name } = partsOf(shown);
  return folder.length < 2 ? shown : `${name} In ${folder.slice(0, -1)}`;
}

/** A path that is spelled for the page already, its name in ink. Without room for all of it the folder is cut in its middle, and the name last. */
export function Path({ shown }: { readonly shown: string }): React.ReactElement {
  const { folder, name } = partsOf(shown);
  const last = lastPart(folder.slice(0, -1));
  return (
    <span className="changed-path" dir="ltr">
      <span>{folder.slice(0, last)}</span>
      <span>{folder.slice(last)}</span>
      <span>{name}</span>
    </span>
  );
}
