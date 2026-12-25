import type { Glyph as Shape } from "#lib/recorder/marks";

/** A mark of the strip in the page's text: the same path data, coloured by its tone. */
export function Glyph({ of }: { readonly of: Shape }): React.ReactElement {
  const { body, tone, path } = of;
  return (
    <svg className="rec-glyph" data-tone={tone} viewBox="-8 -8 16 16" aria-hidden="true">
      {body === "square" ? (
        <rect x="-7" y="-7" width="14" height="14" rx="2.5" data-part="solid" />
      ) : (
        <circle
          r={body === "dot" ? 3 : body === "ring" ? 6.25 : 7}
          data-part={body === "ring" ? "ring" : "solid"}
        />
      )}
      <path d={path} data-part={body === "ring" ? "ring" : "cut"} />
    </svg>
  );
}
