/**
 * What stands beside a turn: the day, where it changes. `beside` says that the
 * tile may use the room there; whether it has any is shell.css's to say. Where a
 * panel has taken it the day stands under the time, and where the tile is too
 * narrow for either it is a line under the request.
 */
export function TurnMargin({
  day,
  beside,
}: {
  readonly day: string | null;
  readonly beside: boolean;
}): React.ReactElement | null {
  if (day === null) return null;
  return (
    <aside className="turn-margin" aria-label="About This Turn" data-beside={beside}>
      <p>{day}</p>
    </aside>
  );
}
