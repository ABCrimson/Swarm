import { type Measure, type Sample, TRACE, traceOf } from "#lib/samples";

/** One measure over the last samples: a line, where its limit is, and the moment that is read. */
export function Trace({
  samples,
  measure,
  top,
  limit,
  index,
}: {
  readonly samples: readonly Sample[];
  readonly measure: Measure;
  /** The value at the upper edge. */
  readonly top: number;
  /** The value from which it is too much; null where there is none. */
  readonly limit: number | null;
  /** The sample that is read; null while that is the newest. */
  readonly index: number | null;
}): React.ReactElement {
  const at = index === null ? null : TRACE.width - (samples.length - 1 - index);
  return (
    <svg
      className="trace"
      viewBox={`0 0 ${TRACE.width} ${TRACE.height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {limit !== null && limit <= top && (
        <path className="trace-limit" d={`M0 ${TRACE.height * (1 - limit / top)}h${TRACE.width}`} />
      )}
      <path className="trace-line" d={traceOf(samples, measure, top)} />
      {at !== null && <path className="trace-at" d={`M${at} 0v${TRACE.height}`} />}
    </svg>
  );
}
