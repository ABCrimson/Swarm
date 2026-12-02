// The app's stylesheets for the browser test project, imported in
// src/main.tsx's order: the bundled variable fonts, modern-cmdk's base
// styles, then global.css (Tailwind, the tokens, the component classes).
// vitest.config.ts compiles them with the Tailwind Vite plugin in the
// browser project only. A `*.browser.test.tsx` suite that asserts a computed
// style imports this first; a suite that imports no stylesheet renders with
// the engine's defaults.

import "@fontsource-variable/jetbrains-mono/index.css";
import "@fontsource-variable/syne/index.css";
import "@fontsource-variable/dm-sans/index.css";
import "@fontsource-variable/dm-sans/wght-italic.css";
import "modern-cmdk/styles.css";
import "#styles/global.css";
