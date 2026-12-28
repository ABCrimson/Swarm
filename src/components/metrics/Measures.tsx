import "./measures.css";
import { useAtomValue } from "jotai";
import { useEffect, useEffectEvent, useId, useState } from "react";
import { Trace } from "#components/metrics/Trace";
import { type AlertThresholds, alertThresholdsAtom } from "#lib/alerts";
import { formatMb, formatPercent, formatTokens } from "#lib/measure-format";
import { memSeverity } from "#lib/memory";
import { clockSeconds } from "#lib/recorder/clock";
import {
  follow,
  type Measure,
  peakOf,
  pendingByPriority,
  ratesByModel,
  SAMPLE_EVERY_MS,
  type Sample,
  sampleOf,
  TRACE,
} from "#lib/samples";
import { type Severity, severityFor } from "#lib/severity";
import { hasCapability } from "#lib/tauri";
import { useAiStore } from "#store/ai";
import { useSystemStore } from "#store/system";

/** A sample with the words that stand beside its figures. */
type Reading = Sample & {
  /** When the machine was last heard; undefined before the first figure. */
  readonly heard: number | undefined;
  /** The size of the memory in MB; 0 while it is not known. */
  readonly memoryTotal: number;
  /** What each model adds to the tokens, while there are two. */
  readonly models: string | null;
  /** The requests that wait, by what they are worth. */
  readonly waiting: string | null;
};

/** The samples as they were when a moment was chosen, so that what is read does not walk away. */
interface Held {
  readonly samples: readonly Reading[];
  readonly index: number;
  /** Chosen by a click, a finger or a key: it stays when the pointer leaves. */
  readonly kept: boolean;
}

const MACHINE = ["cpu", "memory", "threads"] as const satisfies readonly Measure[];
const CHAT = ["tokens", "requests", "streams", "queue"] as const satisfies readonly Measure[];

const NAMES: Readonly<Record<Measure, string>> = {
  cpu: "CPU",
  memory: "Memory",
  threads: "Threads Running",
  tokens: "Tokens A Second",
  requests: "Requests In The Last Minute",
  streams: "Open Streams",
  queue: "Waiting Requests",
};

const FORMATS: Partial<Readonly<Record<Measure, (value: number) => string>>> = {
  cpu: formatPercent,
  memory: formatMb,
  tokens: formatTokens,
};

const OVER = { warning: "High", critical: "Critical" } as const;
/** The least a trace of a count is high, so that one more is a step and not a wall. */
const LEAST_COUNT = 4;
/** The width of the slider's thumb in measures.css: its steps lie this much inside its ends. */
const THUMB = 16;

/** Between a name and its number: a line never ends there. */
const NBSP = "\u00a0";

const titled = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

function readingAt(now: number): Reading {
  const { metrics } = useSystemStore.getState();
  const { queue, activeStreams, cumulativeUsage } = useAiStore.getState();
  const usage = cumulativeUsage.history;
  const models = ratesByModel(usage, now);
  const waiting = Object.entries(pendingByPriority(queue)).filter(([, count]) => count > 0);
  return {
    ...sampleOf(now, metrics, { queue, activeStreams, usage }),
    heard: metrics.history.at(-1)?.time,
    memoryTotal: metrics.memoryTotalMb,
    models:
      models.length < 2
        ? null
        : models.map(([model, rate]) => `${titled(model)}${NBSP}${formatTokens(rate)}`).join(", "),
    waiting:
      waiting.length === 0
        ? null
        : waiting.map(([priority, count]) => `${count}${NBSP}${titled(priority)}`).join(", "),
  };
}

/** One sample at once where the machine was heard already, so that a page that opens is not empty. */
function firstSamples(): readonly Reading[] {
  const now = readingAt(Date.now());
  return now.heard === undefined ? [] : [now];
}

function severityOf(reading: Reading, measure: Measure, limits: AlertThresholds): Severity {
  const value = reading[measure];
  if (value === null) return "good";
  if (measure === "cpu") {
    return severityFor(value, { warning: limits.cpuWarning, critical: limits.cpuCritical });
  }
  if (measure !== "memory") return "good";
  return memSeverity(value, reading.memoryTotal, {
    warning: limits.memoryWarning,
    critical: limits.memoryCritical,
  });
}

/** How this computer is now, in words: the first that is true. */
function Verdict({
  latest,
  limits,
  aside,
}: {
  readonly latest: Reading | undefined;
  readonly limits: AlertThresholds;
  /** An earlier moment is read under it. */
  readonly aside: boolean;
}): React.ReactElement {
  let worst: Severity = "good";
  let words: React.ReactNode;
  if (latest?.heard === undefined) words = "Not Measured Yet";
  else if (latest.cpu === null) {
    // Said once as "No News": the count would be read out every second.
    const seconds = Math.floor((latest.at - latest.heard) / 1000);
    words = (
      <>
        No News<span aria-hidden="true"> For {seconds} s</span>
      </>
    );
  } else {
    const over = (["cpu", "memory"] as const).flatMap((measure) => {
      const severity = severityOf(latest, measure, limits);
      if (severity === "good") return [];
      if (worst !== "critical") worst = severity;
      return `${NAMES[measure]} Is ${OVER[severity]}`;
    });
    if (over.length > 0) words = over.join(", ");
    else if (latest.memoryTotal <= 0) {
      words = "CPU Is Not Over Its Limit, Memory's Share Is Not Known";
    } else words = "Nothing Over Its Limit";
  }
  return (
    <p role="status" className="verdict" data-severity={worst}>
      {aside && (
        <span aria-hidden="true" className="verdict-now">
          Now:{" "}
        </span>
      )}
      {words}
    </p>
  );
}

/** One measure: its name, its trace and its value at the moment that is read. */
function MeasureLine({
  measure,
  samples,
  index,
  limits,
}: {
  readonly measure: Measure;
  readonly samples: readonly Reading[];
  readonly index: number | null;
  readonly limits: AlertThresholds;
}): React.ReactElement {
  const nameId = useId();
  const reading = samples.at(index ?? -1);
  const value = reading?.[measure] ?? null;
  const total = reading?.memoryTotal ?? 0;
  const severity = reading === undefined ? "good" : severityOf(reading, measure, limits);
  const known = peakOf(samples, measure);
  const peak = known ?? 0;

  let top = Math.max(peak, LEAST_COUNT);
  let limit: number | null = null;
  if (measure === "cpu") {
    top = 100;
    limit = limits.cpuWarning;
  } else if (measure === "memory") {
    top = total > 0 ? total : peak;
    limit = total > 0 ? (total * limits.memoryWarning) / 100 : null;
  }

  let beside: string | null = null;
  if (severity !== "good") beside = OVER[severity];
  else if (measure === "tokens") beside = reading?.models ?? null;
  else if (measure === "queue") beside = reading?.waiting ?? null;

  return (
    <li className="measure" aria-labelledby={nameId} data-severity={severity}>
      <span className="measure-name">
        <span id={nameId}>{NAMES[measure]}</span>
        {measure === "memory" && total > 0 && value !== null && (
          <span className="measure-note">Of {formatMb(total)}</span>
        )}
      </span>
      <Trace
        samples={samples}
        measure={measure}
        top={top}
        limit={known === null ? null : limit}
        index={index}
      />
      {value === null ? (
        <span className="measure-none">
          {reading?.heard === undefined ? "Not Measured Yet" : "No News"}
        </span>
      ) : (
        <>
          <span className="measure-value">{(FORMATS[measure] ?? String)(value)}</span>
          {beside !== null && <span className="measure-beside">{beside}</span>}
        </>
      )}
    </li>
  );
}

/**
 * What this computer does, and the app's own chat where there is one: a line for
 * each measure over the last twenty seconds. One slider lies over all the traces
 * and reads one moment across every line; it lets go when the pointer leaves, and
 * holds after a click, a finger or a key until Escape or its last step.
 */
export function Measures({
  onMoment,
}: {
  /** Hears which moment is read; null when that is now again. */
  readonly onMoment?: (at: number | null) => void;
}): React.ReactElement {
  const noteId = useId();
  const limits = useAtomValue(alertThresholdsAtom);
  const [samples, setSamples] = useState(firstSamples);
  const [held, setHeld] = useState<Held | null>(null);

  // A page that comes back does not show for a second what was minutes ago.
  const resume = useEffectEvent(() => {
    const next = readingAt(Date.now());
    const last = samples.at(-1);
    if (last !== undefined && next.at - last.at >= SAMPLE_EVERY_MS) {
      setSamples(follow(samples, next));
    }
  });
  useEffect(() => {
    const first = setTimeout(resume, 0);
    const timer = setInterval(() => {
      const next = readingAt(Date.now());
      setSamples((before) => follow(before, next));
    }, SAMPLE_EVERY_MS);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, []);

  const shown = held?.samples ?? samples;
  const index = held?.index ?? null;
  /** The step of the oldest sample: the slider goes no further back. */
  const first = TRACE.width + 1 - shown.length;

  const read = (step: number, kept: boolean): void => {
    const next =
      step >= TRACE.width ? null : { samples: shown, index: Math.max(0, step - first), kept };
    setHeld(next);
    onMoment?.(next?.samples[next.index]?.at ?? null);
  };
  const release = (): void => read(TRACE.width, false);

  const moment = index === null ? undefined : shown[index];
  const newest = shown.at(-1);
  // Counted from when the moment was chosen: a count that ran on would be read out every second.
  const valueText =
    moment !== undefined && newest !== undefined
      ? `${clockSeconds(moment.at)}, ${Math.round((newest.at - moment.at) / 1000)} s Ago`
      : shown.length === 0
        ? "Not Measured Yet"
        : "Now";

  const lines = (measures: readonly Measure[]) =>
    measures.map((measure) => (
      <MeasureLine key={measure} measure={measure} samples={shown} index={index} limits={limits} />
    ));

  return (
    <div className="measures">
      <Verdict latest={samples.at(-1)} limits={limits} aside={held !== null} />
      <div className="measures-lines">
        <section className="part">
          <h2>This Computer</h2>
          <ul>{lines(MACHINE)}</ul>
        </section>
        {hasCapability("localAiChat") && (
          <section className="part">
            <h2>The Built-In Claude Chat</h2>
            <ul aria-describedby={noteId}>{lines(CHAT)}</ul>
            <p id={noteId} className="measures-note">
              Threads Of Claude Code And Codex Are Not Counted Here
            </p>
          </section>
        )}
        <div className="moment">
          <input
            type="range"
            aria-label="Moment"
            className="moment-slider"
            style={{ "--moment-from": first / TRACE.width }}
            disabled={shown.length === 0}
            min={Math.min(first, TRACE.width)}
            max={TRACE.width}
            value={index === null ? TRACE.width : first + index}
            aria-valuetext={valueText}
            onChange={(e) => read(e.target.valueAsNumber, true)}
            onClick={(e) => {
              if (held === null) return;
              setHeld({ ...held, kept: true });
              // WebKit gives a slider no focus when it is clicked, and Escape has to reach it.
              e.currentTarget.focus();
            }}
            onKeyDown={({ key }) => {
              if (key === "Escape") release();
            }}
            onPointerMove={(e) => {
              // A finger and a pressed button drag the slider themselves.
              if (e.pointerType === "touch" || e.buttons !== 0 || held?.kept === true) return;
              const box = e.currentTarget.getBoundingClientRect();
              const share = (e.clientX - box.left - THUMB / 2) / (box.width - THUMB);
              read(
                first + Math.round(Math.min(1, Math.max(0, share)) * (TRACE.width - first)),
                false,
              );
            }}
            onPointerLeave={() => {
              if (held?.kept === false) release();
            }}
          />
        </div>
      </div>
    </div>
  );
}
