// How far two colours are apart as a page draws them, for the browser suites.
// A ratio is WCAG 2's, taken from the pixel a canvas makes of the computed
// colours, so `color-mix()` and a see-through fill count as they are drawn.

const canvas = document.createElement("canvas");
canvas.width = 1;
canvas.height = 1;
const context = canvas.getContext("2d", { willReadFrequently: true });
if (context === null) throw new Error("No 2D context");
const pixel = context;

/** The relative luminance of the pixel that `colors`, painted one over the other, leave. */
export function luminance(colors: readonly string[]): number {
  pixel.clearRect(0, 0, 1, 1);
  for (const color of colors) {
    pixel.fillStyle = color;
    pixel.fillRect(0, 0, 1, 1);
  }
  const [r = 0, g = 0, b = 0] = [...pixel.getImageData(0, 0, 1, 1).data].map((byte) => {
    const s = byte / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The contrast of `color` over `grounds`, which lie one over the other. */
export function ratio(color: string, grounds: readonly string[]): number {
  const [a, b] = [luminance([...grounds, color]), luminance(grounds)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** The backgrounds under `el`'s text, its own last. */
export function groundsOf(el: Element | null): string[] {
  return el === null ? [] : [...groundsOf(el.parentElement), getComputedStyle(el).backgroundColor];
}

/** A colour token's value under the theme that is on, as the engine writes a computed colour. */
export function token(name: string): string {
  const el = document.createElement("span");
  el.style.color = `var(--color-${name})`;
  document.body.append(el);
  const { color } = getComputedStyle(el);
  el.remove();
  return color;
}
