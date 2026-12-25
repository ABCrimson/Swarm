import { Button } from "#components/ui/Button";

/** The way to the live worker. A name has no longest length, so its label gives way and the title keeps it whole. */
export function OpenWorker({
  name,
  onOpen,
}: {
  readonly name: string;
  readonly onOpen: () => void;
}): React.ReactElement {
  const words = `Open ${name}`;
  return (
    <Button size="sm" className="rec-open" aria-label={words} title={words} onClick={onOpen}>
      <span>{words}</span>
    </Button>
  );
}
