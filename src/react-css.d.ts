// CSS custom properties in a React `style` object. @types/react declares
// `CSSProperties` as csstype's closed `Properties<string | number>` and
// leaves custom properties to module augmentation, so components hand a
// computed value to their classes (`bg-(--handle-color)`) through a
// `--name` key typed here, never through a cast. React DOM sets such a key
// with `style.setProperty`, clears it for `undefined`, and writes a number as
// given, without `px`, so a length is passed as a string with its unit.

export {};

declare module "react" {
  interface CSSProperties {
    [customProperty: `--${string}`]: string | number | undefined;
  }
}
