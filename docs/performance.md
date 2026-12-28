# Performance Architecture

> Performance targets, budgets, and implementation details for the SWARM Orchestrator.

---

## Table of Contents

- [Targets](#targets)
- [Frontend Performance](#frontend-performance)
- [Backend Performance](#backend-performance)
- [GPU Performance](#gpu-performance)
- [Build Optimization](#build-optimization)

---

## Targets

| Metric | Target | Implementation |
|--------|--------|---------------|
| JS frame budget | < 5ms | React Compiler auto-memoization, `content-visibility` and windowed lists |
| GPU frame latency | 2-8 ms | The adaptive particle count (min 2,000, max 10,000 = `PARTICLE_CAPACITY`) shrinks above 8 ms and grows below 2 ms, measured by `ParticleBackground` |
| Cold start | < 1.5s | Lazy page loading, deferred WebGPU initialization, polyfills fetched only where the engine lacks them |
| Memory (idle) | < 150 MB | Bounded log store (the Log Retention setting, 10k entries by default), bounded event and turn queues |
| IPC latency | < 2ms | One shared command registry; on the desktop each of its commands is a thin forwarder that passes the JSON arguments to `Registry::dispatch` and returns its value untouched |

---

## Frontend Performance

### React 19 + Compiler

- The React Compiler (the Oxc port, `oxc-transform-react`) auto-memoizes all components and hooks
- No manual `useMemo`/`useCallback` -- the compiler handles dependency tracking; `pnpm check:compiler` fails the build when a key component ships uncompiled
- `useDeferredValue` for non-urgent content: streamed AI text (`AIMessageStream`), the log search (`LogViewer`) and the history search (`HistorySearch`) -- typing stays responsive without a debounce timer
- `startTransition` for navigation (`useNavigate`) and worker actions (`useWorker`)
- Lazy page loading via `React.lazy()` + `Suspense` -- all 9 pages are code-split (`PageHost.tsx`). Visited pages stay mounted inside `<Activity>` (hidden, effects unmounted, state kept), so returning to a page is instant
- `onIdle` (`#lib/idle`) defers startup tasks: `requestIdleCallback` where the webview has it, a macrotask on WebKit

### The Recorder

The drag of the Recorder's playhead over a 50,000-event log, by engine, and what its long frames in WebKit are: [Measuring It](recorder.md#measuring-it).

### The Record Of A Thread

The slider beside a thread, pulled from its foot to its head over 100 turns with 4,201 events, in the built desktop bundle: a median of 16.7 ms and a p99 of 16.8 ms a frame in Chromium, the same in three runs (2026-12-27, Intel Core Ultra 9 290HX Plus, 1280 x 720). WebKit was not measured. `SWARM_MEASURE=1 pnpm test:e2e --project=chromium e2e/panel.spec.ts -g "Two thousand events"` measures it again, on the dev server; with `CI=1` on the built bundle.

A thread whose open turn holds 2,000 steps and gets 45 to 50 more a second, each a call and its result, at 1440 x 900 in Chromium. The built browser bundle is served by a real `swarmd`, with a stand-in for the provider's CLI; the reader presses a step or scrolls once a second (2026-12-27, Intel Core Ultra 9 290HX Plus, while other work took 80 % of the processor):

| Processor | What is open | Worst task | Frame, median / p99 | Slowest press |
|-----------|--------------|------------|---------------------|---------------|
| As it is | Why and the fold, 30 s | none over 50 ms | 16.7 / 33.4 ms | 64 ms |
| As it is | The same with ten other threads working | none over 50 ms | 16.7 / 33.3 ms | 64 ms |
| As it is | Why and the fold, scrolled up | none over 50 ms | 16.7 / 16.8 ms | 56 ms |
| As it is | No panel, or Family, with the fold closed | none over 50 ms | 16.7 / 16.8 ms | not pressed |
| Slowed 4 times | Why and the fold, 30 s | 161 ms | 83 / 183 ms | 184 ms |
| Slowed 4 times | The same with ten other threads working | 242 ms | 83 / 267 ms | 264 ms |
| Slowed 4 times | No panel / Family | 115 / 128 ms | 17 / 100 and 50 / 167 ms | not pressed |

Claude Code measures as Codex does (190 ms slowed). How long after its event a step stands in the page, at worst in 20 to 30 s of that stream with Why and the fold open (2026-12-28, same machine):

| Processor | Codex | Claude Code |
|-----------|-------|-------------|
| As it is | 20 ms | 27 ms |
| Slowed 4 times | 0.3 s | 0.2 to 0.8 s |
| Slowed 4 times, ten other threads working | 0.3 s | 0.7 s |
| Slowed 4 times, all of the processor taken by other work | 1.2 s | 4.6 s, and growing |
| Slowed 7 times | not measured | 4 to 5.3 s, and growing |

In the last two rows the main thread is full and the page falls behind for as long as the agent goes on that fast; tasks, frames and presses stay as they are, because the events wait. Two things stand in the way. Each render walks over the whole turn (`pairTurns`, `loggedItems`, `receiptOf`, `paged`, `FoldedSteps`), which takes about as long for one new step as for ten. And a frame gives the events a part of its time only: a quarter and 50 ms at most, or half and 100 ms at most while the oldest of them has waited for more than 250 ms (`frame-queue.ts`). With a quarter alone the page was 5.9 to 9.1 s behind on the processor slowed 7 times.

The slowed rows move with what else the machine does: with all of it taken the worst task was 327 ms. One press costs 72 to 192 ms on the slowed processor also where nothing streams and 40 steps are loaded, for the render of the row and of Why, one layout and one paint, so 100 ms is not reached there.

What keeps it so, and what tests hold by counting: events reach the page once a frame (`frame-queue.test.ts`), an event is a new row and no other (`turns.test.ts`, `agent-sessions.test.ts`), only the pages of steps near the window are laid out, and only rows in sight are measured, once a frame (`Spine.browser.test.tsx`, `places.test.ts`), and no style rule looks through a whole tile ([What Was Recorded](threads.md#what-was-recorded)).

The command above measures this again too, without a daemon: events come through the stand-in for Tauri's IPC, and `SWARM_MEASURE=4` in place of `1` slows the processor four times.

The panel beside a thread is a chunk of its own. `ThreadShell` reads it with `onIdle`, after its first paint, so that neither the first screen nor a press waits for it. What the first screen may weigh is a gate, `pnpm check:first-screen`.

### Boot

`index.html` loads `src/boot.ts`, which awaits `ensureTemporal()` and only then imports `main.tsx`. WebView2 144, WKWebView with Safari 27.3 and WebKitGTK 2.54, or newer, have `Temporal` and never fetch the polyfill chunk; older ones (the floors are Chromium 136 and WebKit 18.4) load `temporal-polyfill` before the first app module evaluates.

### Long Lists

| Component | Technique | Notes |
|-----------|-----------|-------|
| `LogViewer` | Scroll-window virtualization, 28px rows, overscan 10 | Auto-scroll with pause-on-scroll-up detection |
| `FileTree` | Scroll-window virtualization, 28px rows, overscan 10 | Flattened tree for O(1) index lookup |
| `SessionList` | `content-visibility: auto` with `contain-intrinsic-size` | Plain flow layout, so wrapped tag rows can never overlap; the browser skips off-screen cards |
| `AgentChat`, `AIChat` | `content-visibility: auto` per transcript row (`auto 51px`) and committed message (`auto 112px`) | `contain-intrinsic-size` sizes the content box: a row reserves 51px (112px) plus its own padding and border until it has rendered once, and its real size after that (the values are median border-box heights on the e2e transcript fixture at 1440x900, Chromium); the streaming bubble has none. Home and End in a focused transcript jump straight to the oldest and newest row (`src/lib/transcript-keys.ts`), since Chromium's native keys stop short over never-rendered rows |

The virtualized lists track container size with `@crimson_dev/use-resize-observer` and compute the visible range from `scrollTop`.

---

## Backend Performance

### Tokio Runtime

The desktop process builds one multi-threaded Tokio runtime (`install_async_runtime`, threads named `swarm-tokio`, default worker count) and hands it to Tauri, so IPC commands, plugin work and swarm-core's background loops share a single pool. `swarmd` runs the same core on its own runtime.

- PTY workers use dedicated OS threads (`pty-<id>` to read output, `pty-emit-<id>` to emit it, `pty-exit-<id>` for exit detection), not Tokio threads
- `spawn_blocking` carries the remaining blocking work: child `wait`/kill-and-wait, the sysinfo refresh in `metrics.rs`, and similar
- `CancellationToken::run_until_cancelled` races the 500ms metrics tick against shutdown
- `JoinSet` tracks the agent scheduler's running turns and drains them on shutdown
- A single `SharedSystem` (one `sysinfo::System` behind a `parking_lot::Mutex`) serves both the background metrics loop and the on-demand `get_metrics` command, so CPU-usage deltas come from one tracker instead of two independently-refreshing instances

### Concurrency

| Primitive | Crate | Usage |
|-----------|-------|-------|
| `DashMap` | `dashmap` | Sharded concurrent map: worker registry, session manager, agent session registry, per-repository git locks |
| `parking_lot::Mutex` | `parking_lot` | PTY child wrapping, the shared sysinfo `System`, the config file lock |
| `parking_lot::RwLock` | `parking_lot` | System configuration (max workers, default shell), the message bus topic registry (bounded at 1024 topics) |
| `tokio::sync::watch` | `tokio` | The live agent-turn concurrency cap (`AgentScheduler`, default 3, changed at runtime); the dispatch loop starts a turn while its `JoinSet` holds fewer |
| `tokio::sync::Semaphore` | `tokio` | `swarmd` admission: authenticated WebSocket connections, upgrades still in their handshake, and 8 in-flight RPCs per connection |
| `tokio::sync::mpsc` | `tokio` | The scheduler's intake and the piped-process output channel (4096 capacity) |
| `tokio::sync::broadcast` | `tokio` | The orchestration engine's secondary fan-out of ordered events to subscribers (`OrchestrationEngine::subscribe`) |

`parking_lot` replaces `std::sync::Mutex`/`RwLock` everywhere (`clippy.toml` bans the std types): no poisoning and better behavior under contention. Worker metrics aggregate sequentially inside `spawn_blocking`; with a default registry cap of 64 workers, parallel dispatch would cost more than it saves.

### Event Log Persistence

The ordered-event writer commits each persistent event as its own autocommit `INSERT` (`Writer::persist` in `engine.rs` -> `EventLog::append`) plus one seq-block reservation per 1024 seqs, all on the single `swarm-event-writer` thread. The log runs `synchronous=EXTRA` with `fullfsync=1` in WAL mode ([ADR-0039](adr/0039-event-log-flushes-every-commit.md)); in WAL mode EXTRA is FULL, so every commit waits for a sync of the `-wal` file (on macOS an `F_FULLFSYNC`). That wait, not SQLite's CPU work, bounds the writer's persistent-event rate and sets the latency of a persistent event. Ephemeral events are not stored, but they share the writer's FIFO, so a terminal-output or delta event queued behind a persistent one waits for that event's flush (about 2 ms on the measured disk; a burst of N persistent events delays them about N x 2 ms, more when a commit triggers a WAL checkpoint).

The first three row groups were measured 2026-10-13 with `measure_append_throughput_by_synchronous_level` (3000 appends of a 392-byte `agent_tool_call` payload, one per transaction, reservations every 1024 seqs; `agent_tool_result` content is unbounded, so larger events cost more; `open` sets EXTRA, and the test lowers or raises the level on the connection only for the comparison). Three runs per row (EXTRA: two, within run-to-run noise of FULL); events/s is the per-run rate, latencies are per-append p50 / p99. The macOS, Windows and Linux rows are one run each on 2026-10-14, the ignored test run on GitHub-hosted runners (test profile, the command under Reproduce, `TMPDIR` left at the runner default), with all three levels measured in that run.

| Directory (filesystem) | `synchronous` | events/s (3 runs) | p50 | p99 |
|------------------------|---------------|-------------------|-----|-----|
| `/root/swarm-bench` (ext4 on a WSL2 VHD) | NORMAL | 27578, 31606, 23219 | 6.6-7.2 µs | 48-69 µs |
| `/root/swarm-bench` (ext4 on a WSL2 VHD) | FULL | 499, 469, 514 | 1.97-2.19 ms | 4.8-6.3 ms |
| `/root/swarm-bench` (ext4 on a WSL2 VHD) | EXTRA (parity check, 2 runs) | 463, 492 | 2.2-2.4 ms | 5.4-5.6 ms |
| `C:\` through WSL2 9p (`/mnt/c`) | NORMAL | 247, 174, 381 | 2.3-3.1 ms | 6.2-48.5 ms |
| `C:\` through WSL2 9p (`/mnt/c`) | FULL | 230, 229, 260 | 3.4-4.1 ms | 9.0-13.8 ms |
| `TMPDIR` under `/var/folders` (APFS, GitHub-hosted `macos-26`, macOS 26.6.2) | NORMAL | 39657 | 11.75 µs | 50.3 µs |
| `TMPDIR` under `/var/folders` (APFS, GitHub-hosted `macos-26`, macOS 26.6.2) | FULL | 933 | 816 µs | 8.17 ms |
| `TMPDIR` under `/var/folders` (APFS, GitHub-hosted `macos-26`, macOS 26.6.2) | EXTRA | 1217 | 749 µs | 2.61 ms |
| `C:\Users\RUNNER~1\AppData\Local\Temp` (NTFS, GitHub-hosted `windows-2025`, Windows 10.0.26100.33438) | NORMAL | 2823 | 19.5 µs | 122 µs |
| `C:\Users\RUNNER~1\AppData\Local\Temp` (NTFS, GitHub-hosted `windows-2025`, Windows 10.0.26100.33438) | FULL | 251 | 3.45 ms | 12.1 ms |
| `C:\Users\RUNNER~1\AppData\Local\Temp` (NTFS, GitHub-hosted `windows-2025`, Windows 10.0.26100.33438) | EXTRA | 259 | 3.37 ms | 10.0 ms |
| `/tmp` (GitHub-hosted `ubuntu-26.04`, Ubuntu 26.04.1 LTS; control) | NORMAL / FULL / EXTRA | 91143 / 91067 / 91443 | 9.0 / 9.2 / 9.2 µs | 24.2 / 22.2 / 22.3 µs |

The slowest single append (`max`) was 8-72 ms on ext4 and up to 976 ms through 9p, so a flush occasionally stalls the writer far beyond the median. On the runners it was 13.7-38.2 ms on APFS and 25.1-35.8 ms on NTFS at FULL and EXTRA.

Reading the numbers: on the ext4 VHD, FULL (EXTRA measured the same, as SQLite documents for WAL) costs about 2 ms per persistent event (a ceiling near 500 events/s, roughly 60x below NORMAL). Through 9p the per-operation cost already dominates, so FULL adds about 1 ms at p50 and the rates overlap. A `tmpfs` control (`/tmp`) showed no difference (about 150-178k events/s for both), so a sync-level comparison needs a real disk. WSL numbers are a proxy for the shipped app, which runs on native Windows NTFS and macOS. The runner rows measure those filesystems: at the shipped `EXTRA` the p50 per commit is 0.75 ms on APFS (`F_FULLFSYNC`) and 3.37 ms on NTFS, both under the 5 ms gate of [ADR-0039](adr/0039-event-log-flushes-every-commit.md). Read them as upper bounds on the platform's caching behavior, not as guarantees for a given machine: they are GitHub-hosted virtual machines, and the Linux control's flat 9 µs at every level shows that runner's virtual disk does not honor fsync as a physical disk does. On macOS EXTRA measured faster than FULL, which is run-to-run noise. A burst of N persistent events delays queued ephemeral events by about N x 3.4 ms on NTFS.

The WSL2 rows ran on this machine: Intel Core Ultra 9 290HX Plus, 24 CPUs, 70 GiB RAM visible to WSL (`free -g`), WSL2 kernel `6.18.54.1-microsoft-standard-WSL2`, Ubuntu-26.04, bundled SQLite from `libsqlite3-sys` 0.38.2 (`rusqlite` 0.40.2), the versions of the 2026-10-13 measurement, which the table keeps. A re-run on 2026-12-01 on the same distro after its in-place upgrade to Ubuntu 26.10 (kernel `6.18.58.1-microsoft-standard-WSL2`, `rusqlite` 0.43.0 with `libsqlite3-sys` 0.40.0, rustc 1.102.0-nightly of 2026-11-30, the Reproduce command) measured the ext4 FULL rate at 459-668 events/s in one session and 137-146 events/s in a second session about half an hour later on the same shared host, so a single run on this machine does not pin the rate.

Reproduce (the test prints, it asserts nothing; point `TMPDIR` at the filesystem under test; the runner rows used the runner's default temp directory):

```bash
TMPDIR=/path/on/the/disk/under/test \
  cargo test -p swarm-core measure_append_throughput_by_synchronous_level -- --ignored --nocapture
```

### Reading One Thread

[`worker_events`](api.md#worker_events) pages one worker's events from the newest down. `events` has no index on the worker (its indexes are the seq and `(type, seq)`), so a page reads every row between its two ends and takes the worker from each payload. It ends at 5000 events, at 1 MiB of payload, or after 1 s. `worker_spawned` is found through the type index, so nothing below a thread's first event is read.

Measured 2026-12-26 with `measure_worker_events_page_on_a_long_log`: 300,000 events of 30 workers, most of them 640 characters of text and every 500th a tool result of 100 KiB, in a file of 316 MB. The least and the most of 15 reads (three runs of five), with the file in the system's cache and other builds running on the host:

| Read | NTFS (`C:\`, NVMe) | ext4 on a WSL2 VHD |
|------|--------------------|--------------------|
| The newest page of a thread with a third of all events (1358 events, ended by the bytes) | 5.0-13.1 ms | 2.4-6.1 ms |
| From the newest event down to the first event of the log's oldest thread | 270-550 ms, 1 call | 141-169 ms, 1 call |
| An id that the log does not know | 315-566 ms, 1 call | 140-162 ms, 1 call |
| The `worker_spawned` alone of the log's oldest thread (measured 2026-12-27) | 0.03-0.26 ms, 1 call | not measured |

What follows: opening a thread that spoke lately costs milliseconds, and one that lies at the bottom of the log costs a read of the whole log, in as many calls of about 1 s as that takes. Whoever opens a thread that its first page does not hold whole pays for that way down once, also without asking for the earlier turns: the thread view reads the types that say what the thread is (`tell` in `src/lib/thread/history.ts`). That is right for one thread that somebody opened, and too much for each row of a list. A row asks for `worker_spawned` alone, which the type index finds (`src/lib/thread/names.ts`).

The host is the one of the WSL2 rows above (Intel Core Ultra 9 290HX Plus; WSL2 kernel `6.18.58.1-microsoft-standard-WSL2`, Ubuntu 26.10), with Windows 11 10.0.26300, `rusqlite` 0.44.0 with `libsqlite3-sys` 0.41.0, and rustc 1.103.0-nightly of 2026-12-26 in the release profile.

Reproduce (it prints and asserts nothing; the file goes to the temp directory, `TMPDIR` on Unix and `TEMP` on Windows):

```bash
TMPDIR=/path/on/the/disk/under/test \
  cargo test --release -p swarm-core measure_worker_events_page_on_a_long_log -- --ignored --nocapture
```

### Memory

- **Log store:** Capped at `maxEntries` (`src/store/logs.ts`), which follows the Log Retention setting (`logMaxEntries` in `src/store/ui.ts`: 10,000 by default, clamped to 100-100,000); the oldest entries are dropped on overflow
- **Metrics loop:** 500ms interval, missed ticks delayed rather than caught up, one shared `sysinfo::System` reused across ticks for accurate CPU deltas
- **Agent turn queue:** At most 256 turns wait for dispatch (`AGENT_TURN_QUEUE_CAPACITY`); `enqueue` beyond that fails with `QueueFull` instead of growing. Dispatch order is priority, then FIFO, and a follow-up for a busy worker waits without counting against the concurrency cap
- **Worker output:** PTY output is read into an 8 KiB buffer (a ConPTY read averages about 70 bytes) and joined before it reaches the ordered event stream: output after a pause is emitted at once, and what follows is gathered for 8 ms or up to about 64 KiB per event. At most 64 reads wait between the reader and the emitter, then the reader stops reading; piped workers read 4 KiB chunks, frame them into lines on the reader thread and send the lines through a 4096-slot channel that applies backpressure

---

## GPU Performance

### WebGPU Pipeline

The particle system runs a three-stage GPU pipeline:

1. **Compute:** WGSL compute shader with `@workgroup_size(64)`, dispatch = `ceil(drawnCount / 64)`: only the drawn particles are simulated, so the adaptive count sheds simulation cost too. PCG hash RNG, gravity-well attractors from active workers, velocity damping.
2. **Render:** Instanced billboard quads with additive blending (`src-alpha + one`). Triangle-strip topology, 4 vertices per particle.
3. **Post-process:** The scene renders into one intermediate texture, then:
   - Dual-Kawase bloom (4-level mip chain: threshold, downsample, upsample)
   - One final pass onto the canvas that adds the bloom, applies the chromatic aberration (a radial offset of the red and blue channels, at most 2 px per axis, at the corners) and the vignette (smoothstep edge darkening), so no full-resolution texture besides the scene is held

Draw and post-processing share one command encoder and one queue submit per frame; each simulation step has its own submit because its clock write must land before its dispatch.

The canvas backing store holds at most 1920 × 1080 = 2,073,600 pixels in total (`MAX_BACKING_PIXELS` in `src/hooks/useWebGPU.ts`): a larger device-pixel box is scaled down uniformly, keeping its aspect ratio, and the CSS box stretches it, because every post-processing pass scales with the pixel count.

Pipeline compilation uses `createComputePipelineAsync` / `createRenderPipelineAsync` for non-blocking initialization.

### Adaptive Particle Count

The renderer measures real GPU latency -- submit to `queue.onSubmittedWorkDone()` -- and averages it over a 30-sample window:

| Condition | Action | Clamped Range |
|-----------|--------|---------------|
| avg latency > 8ms | Reduce the drawn count by 20% | min 2,000 |
| avg latency < 2ms | Increase the drawn count by 10% | max 10,000 (the buffer capacity) |

The count starts at the 10,000 capacity. The averaged latency is exposed via `gpuFrameTimeAtom` for the performance overlay and the status bar. Simulation runs in fixed steps (at most 3 per frame), so a slow frame never inflates a step; a frame with no step due submits nothing, so a display above 60 Hz redraws only when the simulation advanced.

### Fallback

- **WebGPU unavailable:** solid background (`bg-void`), with the reason logged once; a toast appears only for failures after WebGPU is exposed (no adapter, no canvas context, device request), never for a WebView that has no WebGPU at all
- **Software fallback adapter:** refused, since the passes would run on the CPU; solid background, and the reason, No Compatible GPU Adapter Found, is logged and toasted once per launch (so a machine whose only adapter is a software one, such as a VM, sees the toast at every launch)
- **`prefers-reduced-motion`:** particle rendering disabled, solid background
- **`particlesEnabled` off:** user toggle in theme preferences, solid background
- **Device loss:** `useWebGPU` re-initializes after 1 second, up to 3 times in a row

---

## Build Optimization

### Vite + Rolldown

The frontend builds with Vite 8.5 (beta) using the Rolldown bundler. The React Compiler runs inside `@vitejs/plugin-react` (`react({ compiler: true })`) as the Oxc port, `oxc-transform-react`: its native binding, or its WASI binding where the native one cannot load (on Windows, an Application Control policy such as Smart App Control). No Babel is involved:

```ts
build: {
  sourcemap: mode === "web" || TAURI_ENV_DEBUG === "true",
  target: "esnext",
  modulePreload: { polyfill: false },
  rolldownOptions: {
    output: {
      codeSplitting: { groups: [ /* ... */ ] },  // the vendor chunks and `live`
    },
  },
}
```

A release desktop build writes no source maps, because `tauri-codegen` embeds every file in `dist/` and a release webview has no inspector to read them; `pnpm build --sourcemap` turns them back on.

`esnext` is safe because WebView2 is Chromium and WKWebView/WebKitGTK are current WebKit; the one engine gap, Temporal (missing in Safari/WKWebView before 27.3, WebKitGTK before 2.54 and WebView2 before 144), is polyfilled at boot (`src/boot.ts`). The code also calls iterator helpers, `Error.isError`, `RegExp.escape` and `JSON.rawJSON` unguarded, so the WebKit floor is Safari 18.4: `bundle.macOS.minimumSystemVersion` is `15.4`, the oldest macOS that guarantees it. The Chromium floor is 136 (`RegExp.escape`): `bundle.windows.minimumWebview2Version` makes both Windows installers update an older WebView2. The NSIS installer skips the update without an EdgeUpdate registry path, and when an update fails it asks Abort, Retry or Ignore; only Ignore installs over the old runtime, so the NSIS path has no hard floor. The MSI runs the update as a checked custom action, so a failed update fails the MSI install (`vite.config.ts` states the reasoning).

Minification is Vite's default (Oxc). `pnpm build` writes `dist/` for the desktop bundle; `pnpm build:web` writes `dist-web/` for `swarmd --serve-ui`.

### Chunk Splitting (`codeSplitting`)

Vendor code is split into dedicated chunks by `rolldownOptions.output.codeSplitting.groups` to maximize caching (Rolldown keeps `manualChunks` only as a deprecated, function-only alias that it ignores when `codeSplitting` is set):

| Chunk | Contents |
|-------|----------|
| `react-vendor` | `react`, `react-dom`, `scheduler` |
| `state` | `zustand`, `immer`, `jotai` |
| `d3-shared` | `d3-color`, `d3-interpolate` (used by both `graph` and `charts`) |
| `graph` | `@xyflow/react` with its other d3 modules (`d3-zoom`, `d3-selection`, `d3-drag`, `d3-transition`, `d3-dispatch`, `d3-ease`, `d3-timer`), `elkjs` |
| `terminal` | `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-webgl` |
| `charts` | `recharts` and its other `d3-*` |
| `live` | From `src/store/`: `agent-sessions.ts`, `ai.ts`, `logs.ts`, `message-history.ts`, `system.ts`, `worker-agents.ts`, `workers.ts`. From `src/lib/`: `ansi.ts`, `format.ts`, `memory.ts`, `metrics-aggregation.ts`, `project-root.ts`, `tool-approvals.ts`. From `src/hooks/`: `useNavigate.ts`, `useRequestKill.ts`, `useWaitingWorkers.ts`. The first screen loads them all and the threads and the pages some of them, and each of those would be a file of its own |

The order matters: a vendor group also takes its modules' dependencies and the first match wins, so `state` and `d3-shared` come before `graph`, and only the lazy Workers page loads `graph`.

`@anthropic-ai/sdk` has no vendor group. Only `src/lib/anthropic.ts` imports it at runtime, with an `import()` that runs on the first webview request that has an API key, so Rolldown gives the SDK its own chunk and no page loads it: the swarmd web build, which has no webview chat, never downloads it. A static import of the SDK, there or in a module a page imports, would put it back in that page's chunks. `zodToTool` lives in `src/lib/tool-schema.ts` so that the Tools page needs neither the SDK nor the API client.

There is no animation library to split: transitions are CSS (`@starting-style`, `transition-discrete`, `details-content:`, and the `--ease-spring` `linear()` token in `src/styles/tokens.css`).

### Rust Release Profile

```toml
[profile.release]
opt-level     = 3
lto           = "fat"        # Full link-time optimization
codegen-units = 1            # Maximum optimization, single codegen unit
strip         = "symbols"    # Strip symbols from the binary
trim-paths    = "all"        # Remap build-machine paths out of the binary
```

`panic` stays at its default, `unwind`: a panic ends only the task or thread it happens on, so one panicking agent turn or WebSocket connection leaves every other worker running. `abort` would save roughly 16% of the desktop binary's stripped size and 9% of `swarmd`'s (measured 2026-09-23) at the cost of killing every agent and terminal on any panic.

### Workers

ELK layout computation runs in a dedicated ES module web worker (`elk.worker.ts`) to keep graph layout off the main thread.
