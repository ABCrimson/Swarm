/** What one frame spends on what has come; the rest of a long burst waits for the next one. */
const BUDGET_MS = 8;
/** Where frames take long more comes for each: a pass may take this part of the time since the last one, or the rest would grow. */
const SHARE = 1 / 4;
const MOST_MS = 50;
/** What has waited this long is behind what the agent does, and catching up goes before the frames. */
const LATE_MS = 250;
const LATE_SHARE = 1 / 2;
const LATE_MOST_MS = 100;
/** A window that is covered or minimized may get no frame, though it does not say that it is hidden. */
const NO_FRAME_MS = 250;

/**
 * Hands on what comes, in its order and in one pass a frame. Over a socket every
 * event is a task of its own, and each would be a render of its own: where that
 * takes longer than the next event takes to come, the page falls behind for as
 * long as they come. What comes alone goes on at once.
 */
export class FrameQueue<T extends NonNullable<unknown>> {
  readonly #deliver: (item: T) => void;
  readonly #waiting: { readonly item: T; readonly at: number }[] = [];
  #frame: number | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** When the last pass began. */
  #passed = Number.NEGATIVE_INFINITY;

  constructor(deliver: (item: T) => void) {
    this.#deliver = deliver;
  }

  push(item: T): void {
    this.#waiting.push({ item, at: performance.now() });
    // Nobody sees a hidden page, and it has no frames.
    if (document.visibilityState === "hidden") this.flush();
    else if (this.#frame === null) {
      this.#ask();
      this.#passed = performance.now();
      this.flush();
    }
  }

  /** Hands on all that waits, before something that came after it. */
  flush(): void {
    this.#handOn(Number.POSITIVE_INFINITY);
  }

  #handOn(until: number): void {
    do {
      const next = this.#waiting.shift();
      if (next === undefined) return;
      this.#deliver(next.item);
    } while (performance.now() < until);
  }

  #ask(): void {
    this.#frame = requestAnimationFrame(this.#pass);
    this.#timer = setTimeout(this.#pass, NO_FRAME_MS);
  }

  readonly #pass = (): void => {
    if (this.#frame !== null) cancelAnimationFrame(this.#frame);
    clearTimeout(this.#timer);
    this.#frame = null;
    const [oldest] = this.#waiting;
    if (oldest === undefined) return;
    this.#ask();
    const now = performance.now();
    const isLate = now - oldest.at > LATE_MS;
    const share = (now - this.#passed) * (isLate ? LATE_SHARE : SHARE);
    this.#passed = now;
    this.#handOn(now + Math.min(isLate ? LATE_MOST_MS : MOST_MS, Math.max(BUDGET_MS, share)));
  };
}
