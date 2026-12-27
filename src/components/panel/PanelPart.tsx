import { type ComponentProps, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { Panel } from "#components/panel/Panel";
import { PanelHead } from "#components/panel/PanelHead";

/** The panel with its tabs, or null until it is here. It is a chunk of its own, for which no thread waits. */
let part: typeof Panel | "failed" | null = null;
let reading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function came(what: typeof part): void {
  part = what;
  for (const listener of listeners) listener();
}

/** Reads the panel, once. `ThreadShell` asks for it when the page has gone idle, before anybody presses. */
export function loadPanel(): Promise<void> {
  reading ??= import("#components/panel/Panel").then(
    (module) => came(module.Panel),
    () => {
      // The next one that opens it reads it again.
      reading = null;
      came("failed");
    },
  );
  return reading;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The panel. A press that is faster than its chunk opens an empty one, which has the way out already. */
export function PanelPart(props: ComponentProps<typeof Panel>): React.ReactElement {
  const Part = useSyncExternalStore(subscribe, () => part);
  const lateRef = useRef<HTMLElement>(null);
  const slotRef = useRef<Element | null>(null);
  const isHere = Part !== null && Part !== "failed";
  useLayoutEffect(() => {
    if (!isHere) {
      slotRef.current = lateRef.current?.closest("[data-tile]") ?? null;
      void loadPanel();
      return;
    }
    // The empty one is gone, and the focus with it if it had it.
    const tile = slotRef.current;
    slotRef.current = null;
    if (tile === null || document.activeElement !== document.body) return;
    tile.querySelector<HTMLElement>('.panel [role="tab"][aria-selected="true"]')?.focus();
  }, [isHere]);
  // biome-ignore lint/nursery/useReactCompiler: it is made by its module, once, and only read here
  if (isHere) return <Part {...props} />;
  return (
    <aside ref={lateRef} className="panel" aria-label="Panel" data-late="">
      <PanelHead onClose={props.onClose} />
      {Part === "failed" && (
        <p className="hollow" role="alert">
          The Panel Could Not Be Loaded. Open It Again, Or Reload The Page.
        </p>
      )}
    </aside>
  );
}
