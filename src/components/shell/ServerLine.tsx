import { useNow } from "#hooks/useNow";
import { clock, day } from "#lib/recorder/clock";
import { type Link, useLink } from "#store/link";

/** A component of its own: it alone looks whether the day has changed. */
function Away({ heardAt, refused }: Extract<Link, { readonly kind: "away" }>): React.ReactElement {
  const today = day(useNow(60_000));
  const on = day(heardAt);
  const heard = `Last Heard ${on === today ? "" : `${on}, `}${clock(heardAt)}. `;
  return (
    <p>
      <strong>
        {refused
          ? "The Server Did Not Let This Page In."
          : heardAt === 0
            ? "The Server Does Not Answer."
            : "The Server Is Away."}
      </strong>
      {` ${heardAt === 0 ? "" : heard}${refused ? "Open The Link That swarmd Printed" : "Trying Again"}`}
    </p>
  );
}

/** The one line that says that the server is gone, and that it is back. It has a place of its own over the list and the tile. */
export function ServerLine(): React.ReactElement {
  const link = useLink((s) => s.link);
  return (
    // The box is there before its words come, so that they are read out.
    <div className="server" role="status">
      {link.kind === "away" && <Away {...link} />}
      {link.kind === "back" && <p>The Server Is Back</p>}
    </div>
  );
}
