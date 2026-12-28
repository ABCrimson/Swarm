/** The app's one empty state: what is not there yet, an optional line on it and an optional action (`.empty` in components.css). */
export function EmptyState({
  title,
  body,
  action,
}: {
  readonly title: string;
  readonly body?: string;
  readonly action?: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {body && <p>{body}</p>}
      {action}
    </div>
  );
}
