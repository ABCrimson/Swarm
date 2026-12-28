// The pages beside the threads: what each is called, and what else finds it.

import type { ViewId } from "#store/places";

export const VIEWS: Readonly<
  Record<ViewId, { readonly title: string; readonly keywords: readonly string[] }>
> = {
  swarm: { title: "Swarm", keywords: ["graph", "agents", "started", "family"] },
  recorder: { title: "Recorder", keywords: ["timeline", "replay", "history", "waiting"] },
  diagnostics: {
    title: "Diagnostics",
    keywords: ["metrics", "logs", "performance", "cpu", "memory", "console"],
  },
  sessions: { title: "Sessions", keywords: ["history", "templates", "export"] },
  tools: { title: "Tools", keywords: ["custom", "builder"] },
  workspace: { title: "Workspace", keywords: ["files", "project"] },
  settings: { title: "Settings", keywords: ["preferences", "config", "theme", "limits", "keys"] },
};
