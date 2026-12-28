import { useNow } from "#hooks/useNow";
import { clock, day } from "#lib/recorder/clock";
import { type Link, useLink } from "#store/link";

/** A component of its own: it alone looks whether the day has changed. */
function Away({ heardAt, refused }: Extract<Link, { readonly kind: "away" }>): React.ReactElement {
  const today = day(useNow(60_000));
  const on = day(heardAt);
  const heard = `Last Heard ${on === today ? "" : `${on}, `}${clock(heardAt)}.`;
  return (
    <p>
      <strong>
        {refused
          ? "Not Let In."
          : heardAt === 0
            ? "The Server Does Not Answer."
            : "The Server Is Away."}
      </strong>{" "}
      {heardAt !== 0 && !refused && (
        <>
          <span>{heard}</span>{" "}
        </>
      )}
      <span>{refused ? "Open The Link That swarmd Printed" : "Trying Again"}</span>
    </p>
  );
}

/**
 * The one line that says that the server is gone, and that it is back. It stands in the head of the list; where one
 * column hides the list, in the head of the thread, or of the panel that lies over the thread. The room is always there:
 * nothing moves when it comes or goes.
 */
export function ServerLine(): React.ReactElement {
  const link = useLink((s) => s.link);
  return (
    // The box is there before its words come, so that they are read out.
    <div className="server" role="status">
      {link.kind === "away" && <Away {...link} />}
      {link.kind === "back" && (
        <p>
          <strong>The Server Is Back</strong>
        </p>
      )}
    </div>
  );
}
