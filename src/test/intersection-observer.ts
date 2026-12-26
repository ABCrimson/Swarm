/**
 * A controllable `IntersectionObserver` for the unit project: jsdom 31 has
 * none and does no layout, so a test says what each observation reports.
 * `installIntersectionObserver` stubs the global (the unit project restores
 * global stubs before every test, so call it in `beforeEach` or in the test).
 * Like the real one, each `observe()` delivers one first entry for its target
 * later, never inside the call: `intersecting` says whether that first entry
 * intersects. With no root an observer is judged against the viewport, as
 * the approval prompt's scroll hold is, so `true` models a target on screen
 * (arguments that fit) and `false` one clipped away by anything between it
 * and the window: content that overflows its scroller, or a scroller the
 * prompt band, the chat pane or the window itself cuts off. `setIntersecting`
 * then delivers a change, the way scrolling a target into or out of view
 * (its root's, or the viewport's when it has none) does.
 *
 * What is on screen by its geometry can lie under something else, which
 * `document.elementFromPoint` tells and jsdom has not got. It is stubbed here
 * too: every point hits a target that the last entry called intersecting, or
 * the page itself while there is none, or while `cover(true)` lays something
 * over everything.
 */

import { vi } from "vitest";

interface Observation {
  readonly root: Element | Document | null;
  readonly target: Element;
}

/** Every observer still watching something, in creation order. */
const live = new Set<FakeIntersectionObserver>();

/** What the first entry of each new observation reports. */
let firstIntersecting = true;

/** The target of the last entry, while that called it intersecting. */
let onScreen: Element | null = null;
let covered = false;

function entry(target: Element, root: Element | Document | null, isIntersecting: boolean) {
  const empty = new DOMRectReadOnly();
  return {
    boundingClientRect: empty,
    intersectionRatio: isIntersecting ? 1 : 0,
    intersectionRect: empty,
    isIntersecting,
    rootBounds: root === null ? null : empty,
    target,
    time: performance.now(),
  };
}

class FakeIntersectionObserver implements IntersectionObserver {
  readonly root: Element | Document | null;
  readonly rootMargin = "0px";
  readonly scrollMargin = "0px";
  readonly thresholds: ReadonlyArray<number> = [0];
  readonly #callback: IntersectionObserverCallback;
  readonly #targets = new Set<Element>();

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.#callback = callback;
    this.root = options?.root ?? null;
  }

  observe(target: Element): void {
    this.#targets.add(target);
    live.add(this);
    const first = firstIntersecting;
    queueMicrotask(() => this.deliver(target, first));
  }

  unobserve(target: Element): void {
    this.#targets.delete(target);
    if (this.#targets.size === 0) live.delete(this);
  }

  disconnect(): void {
    this.#targets.clear();
    live.delete(this);
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }

  /** Calls back with one entry for `target`, if this observer still watches it. */
  deliver(target: Element, isIntersecting: boolean): void {
    if (!this.#targets.has(target)) return;
    onScreen = isIntersecting ? target : null;
    this.#callback([entry(target, this.root, isIntersecting)], this);
  }

  watches(): ReadonlyArray<Observation> {
    return [...this.#targets].map((target) => ({ root: this.root, target }));
  }
}

/** Stubs the global `IntersectionObserver`; each new observation's first entry reports `intersecting`. */
export function installIntersectionObserver({
  intersecting,
}: {
  readonly intersecting: boolean;
}): void {
  live.clear();
  firstIntersecting = intersecting;
  onScreen = null;
  covered = false;
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => (covered ? document.body : (onScreen ?? document.body)),
  });
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
}

/** Delivers an entry saying `isIntersecting` for every observed target, or only for `only`. */
export function setIntersecting(isIntersecting: boolean, only?: Element): void {
  for (const observer of [...live]) {
    for (const { target } of observer.watches()) {
      if (only === undefined || target === only) observer.deliver(target, isIntersecting);
    }
  }
}

/** Lays something over all that is on screen, or takes it away. */
export function cover(over: boolean): void {
  covered = over;
}

/** Every target still observed, with the root it is observed against. */
export function observations(): ReadonlyArray<Observation> {
  return [...live].flatMap((observer) => observer.watches());
}
