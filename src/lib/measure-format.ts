// The figures of the measures as words.

/** Megabytes, as gigabytes from 1024 up: "512 MB", "1.5 GB". */
export function formatMb(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(0)} MB`;
}

/** A percentage to one decimal, because what is measured is a raw float: "12.3%". */
export function formatPercent(percent: number): string {
  return `${percent.toFixed(1)}%`;
}

/** A count of tokens, with a `k` from 1000 up: "450", "2.3k". */
export function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : tokens.toFixed(0);
}
