import { useId } from "react";
import { EmptyState } from "#components/ui/EmptyState";
import { useNow } from "#hooks/useNow";
import { useSessionStore } from "#store/sessions";
import type { Session } from "#store/types";
import { dateName, dayOf } from "./day.ts";
import { SessionCard } from "./SessionCard.tsx";

/** How often the list looks whether its days still have the right names. */
const DAY_TICK_MS = 60_000;

/** What the menu of a line does, each with the id of the session it was opened on. */
interface SessionListProps {
  readonly onSnapshot: (id: string) => void;
  readonly onExportMarkdown: (id: string) => void;
  readonly onExportJson: (id: string) => void;
  readonly onCreateTemplate: (id: string) => void;
  readonly onDelete: (id: string) => void;
}

/**
 * Every session under the day it was last changed on, newest first; the one
 * that new threads join says so, and each has a menu (`SessionCard`).
 *
 * Lines are plain flow layout with `content-visibility: auto` (sessions.css):
 * the browser skips those off screen while every line keeps the height of its
 * words, so one that wraps never lies over the next.
 */
export function SessionList(acts: SessionListProps): React.ReactElement {
  const sessions = useSessionStore((s) => s.sessions);
  const now = useNow(DAY_TICK_MS);

  if (sessions.size === 0) {
    return (
      <EmptyState title="No Sessions Yet" body="A Session Keeps Threads Together Under A Name" />
    );
  }

  const days = Map.groupBy(
    sessions
      .values()
      .toArray()
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    ({ updatedAt }) => dayOf(updatedAt).toString(),
  );
  const today = dayOf(new Date(now).toISOString());
  const names = new Map([
    [today.toString(), "Today"],
    [today.subtract({ days: 1 }).toString(), "Yesterday"],
  ]);
  return (
    <>
      {[...days].map(([date, [first, ...rest]]) =>
        first === undefined ? null : (
          <Day
            key={date}
            name={names.get(date) ?? dateName(Date.parse(first.updatedAt), now)}
            sessions={[first, ...rest]}
            {...acts}
          />
        ),
      )}
    </>
  );
}

function Day({
  name,
  sessions,
  ...acts
}: SessionListProps & {
  readonly name: string;
  readonly sessions: readonly Session[];
}): React.ReactElement {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const setActiveSession = useSessionStore((s) => s.setActiveSession);
  const headingId = useId();
  return (
    <section className="day">
      <h2 id={headingId}>{name}</h2>
      <ul className="lines" aria-labelledby={headingId}>
        {sessions.map((session) => (
          <li key={session.id} className="session" data-session={session.id}>
            <SessionCard
              session={session}
              isActive={session.id === activeSessionId}
              onActivate={setActiveSession}
              {...acts}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}
