import { useAtomValue, useSetAtom } from "jotai";
import { useEffect, useRef, useState } from "react";
import { useParticleSync } from "#hooks/useParticleSync";
import { useWebGPU } from "#hooks/useWebGPU";
import type { ParticleSystem } from "#lib/particles";
import {
  createParticleSystem,
  DEFAULT_SIM_PARAMS,
  destroyParticleSystem,
  dispatchCompute,
  renderParticles,
  writeRenderParams,
  writeSimParams,
  writeSimTime,
} from "#lib/particles";
import { warnParticlesUnavailable } from "#lib/particles-diagnostics";
import type { PostProcessPipeline } from "#lib/postprocess";
import { getWebGPUUnavailableReason, isWebGPUSupported } from "#lib/webgpu";
import { gpuFrameTimeAtom, particleCountAtom, reducedMotionAtom, themeAtom } from "#store/ui";

// ── Simulation constants ─────────────────────────────

/** Particles the GPU buffer holds; the compute pass simulates the drawn count of them. */
export const PARTICLE_CAPACITY = 10_000;
/** Fewest particles the adaptive count will draw. */
export const MIN_PARTICLE_COUNT = 2_000;
/** GPU frame latency (ms) above which fewer particles are drawn. */
const TARGET_HIGH_MS = 8;
/** GPU frame latency (ms) below which more particles are drawn. */
const TARGET_LOW_MS = 2;
/** Latency samples averaged before each adjustment. */
const SAMPLE_WINDOW = 30;
/**
 * Fixed simulation step, in ms: the `dt` the parameter sync writes
 * (`DEFAULT_SIM_PARAMS.dt`, scaled down when every worker is paused).
 * Stepping on a fixed clock keeps the motion speed independent of the
 * display's refresh rate without the render loop ever writing `dt`.
 */
const STEP_MS = DEFAULT_SIM_PARAMS.dt * 1000;
/** At most this many simulation steps per frame (after a stall, time is dropped). */
const MAX_STEPS_PER_FRAME = 3;

/**
 * Full-viewport WebGPU particle background.
 *
 * A fixed canvas behind all content (`-z-1`, pointer-events none) with
 * compute-shader particles, bloom, chromatic aberration and vignette.
 * When WebGPU is unsupported, particles are off in Settings, or the OS
 * asks for reduced motion, it renders the plain background color.
 *
 * z-index -1 (not 0) is load-bearing: the app's root grid is an in-flow,
 * non-positioned box, and per the CSS 2.1 painting order a sibling with
 * `z-index: 0` paints above it — this full-viewport layer would then
 * cover the whole app. A negative z-index paints below it.
 */
export function ParticleBackground(): React.ReactElement {
  const theme = useAtomValue(themeAtom);
  const reducedMotion = useAtomValue(reducedMotionAtom);

  const wanted = theme.particlesEnabled && !reducedMotion;

  // Diagnose "enabled in Settings but can't start" at the first gate
  // (WebGPU not exposed). Later gates (no adapter, no context) are
  // diagnosed in ParticleCanvas, where they are detected.
  useEffect(() => {
    if (!wanted) return;
    const reason = getWebGPUUnavailableReason();
    if (reason) warnParticlesUnavailable(reason);
  }, [wanted]);

  if (!wanted || !isWebGPUSupported()) {
    return <div aria-hidden="true" className="pointer-events-none fixed inset-0 -z-1 bg-void" />;
  }
  return <ParticleCanvas />;
}

/** Size-dependent post-processing resources, replaced together on resize. */
interface PostProcessTargets {
  /** The device these resources belong to; stale after a device loss. */
  readonly device: GPUDevice;
  /** Its module, a chunk of its own: only a window with a GPU device asks for it, after the first paint. */
  readonly chain: typeof import("#lib/postprocess");
  readonly pipeline: PostProcessPipeline;
  /** Particles render here first; post-processing reads it. */
  readonly intermediate: GPUTexture;
}

/** Loads the post-processing and builds its chain. */
async function createPostProcessing(
  ...size: Parameters<PostProcessTargets["chain"]["createPostProcessPipeline"]>
): Promise<Pick<PostProcessTargets, "chain" | "pipeline">> {
  const chain = await import("#lib/postprocess");
  return { chain, pipeline: await chain.createPostProcessPipeline(...size) };
}

/**
 * The canvas and its GPU resources (mounted only while WebGPU is active).
 *
 * - The particle system (buffers, pipelines, particle state) is created
 *   once per device and format and held in state, so `useParticleSync`
 *   receives it and pushes worker/AI/system state into the simulation
 *   parameters. A resize never rebuilds it.
 * - Post-processing is created per canvas size; the previous set is only
 *   destroyed once its replacement is committed, so a resize never drops
 *   a frame to the unprocessed path.
 * - The render loop starts only once the system exists, and schedules the
 *   next frame before doing any work, so a slow pipeline compile or a
 *   throwing frame can never stop it.
 * - Per frame the loop writes only the simulation clock (`time`) and runs
 *   fixed-size steps; everything else in the uniform belongs to the sync.
 *   A frame with no step due (displays above 60 Hz) draws nothing.
 * - The adaptive count and the status bar's "GPU" readout use the real
 *   GPU latency: submit → `queue.onSubmittedWorkDone()`.
 */
function ParticleCanvas(): React.ReactElement {
  const { canvasRef, device, context, format, canvasWidth, canvasHeight, failureReason } =
    useWebGPU();
  const [system, setSystem] = useState<ParticleSystem | null>(null);
  const [targets, setTargets] = useState<PostProcessTargets | null>(null);
  /** Particles drawn per frame, adjusted from GPU latency. Loop-owned. */
  const drawCountRef = useRef(PARTICLE_CAPACITY);
  const setGpuFrameTime = useSetAtom(gpuFrameTimeAtom);
  const setParticleCount = useSetAtom(particleCountAtom);

  // The notice goes when the canvas does, or when its frame is hidden behind the threads.
  useEffect(
    () => (failureReason ? warnParticlesUnavailable(failureReason) : undefined),
    [failureReason],
  );

  useParticleSync({ device, system });

  // ── Particle system: once per device/format ──
  useEffect(() => {
    if (!device || !format) return;
    let cancelled = false;
    let created: ParticleSystem | null = null;
    createParticleSystem(device, format, PARTICLE_CAPACITY).then(
      (next) => {
        if (cancelled) {
          destroyParticleSystem(next);
          return;
        }
        created = next;
        // Sane parameters until the sync's first write.
        writeSimParams(device, next, DEFAULT_SIM_PARAMS);
        setSystem(next);
      },
      (err: unknown) => console.error("[particles] Failed to create particle system:", err),
    );
    return () => {
      cancelled = true;
      if (created) destroyParticleSystem(created);
      setSystem(null);
    };
  }, [device, format]);

  // ── Post-processing: per canvas size ──
  useEffect(() => {
    if (!device || !format || !system || canvasWidth === 0 || canvasHeight === 0) return;
    writeRenderParams(device, system, canvasWidth, canvasHeight);
    let cancelled = false;
    createPostProcessing(device, format, canvasWidth, canvasHeight).then(
      ({ chain, pipeline }) => {
        if (cancelled) {
          chain.destroyPostProcessPipeline(pipeline);
          return;
        }
        const intermediate = device.createTexture({
          label: "particle-scene",
          size: { width: canvasWidth, height: canvasHeight },
          format,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        setTargets({ device, chain, pipeline, intermediate });
      },
      (err: unknown) => console.error("[particles] Failed to create post-processing:", err),
    );
    return () => {
      cancelled = true;
    };
  }, [device, format, system, canvasWidth, canvasHeight]);

  // Destroys a post-processing set once a newer one (or unmount) replaces it.
  useEffect(() => {
    if (!targets) return;
    return () => {
      targets.chain.destroyPostProcessPipeline(targets.pipeline);
      targets.intermediate.destroy();
    };
  }, [targets]);

  // The readouts describe the running canvas, so they reset when it unmounts.
  // Separate from the render loop's cleanup, which also runs on every resize.
  useEffect(
    () => () => {
      setGpuFrameTime(0);
      setParticleCount(PARTICLE_CAPACITY);
    },
    [setGpuFrameTime, setParticleCount],
  );

  // ── Render loop ──
  useEffect(() => {
    if (!device || !context || !system) return;
    let raf = 0;
    let stopped = false;
    let lastFrame: number | null = null;
    let backlogMs = 0;
    let measuring = false;
    let samples: number[] = [];

    const recordLatency = (ms: number): void => {
      samples.push(ms);
      if (samples.length < SAMPLE_WINDOW) return;
      const avg = samples.reduce((sum, ms) => sum + ms, 0) / samples.length;
      samples = [];
      setGpuFrameTime(avg);

      const current = drawCountRef.current;
      const next =
        avg > TARGET_HIGH_MS
          ? Math.max(MIN_PARTICLE_COUNT, Math.floor(current * 0.8))
          : avg < TARGET_LOW_MS
            ? Math.min(PARTICLE_CAPACITY, Math.floor(current * 1.1))
            : current;
      if (next !== current) {
        drawCountRef.current = next;
        setParticleCount(next);
      }
    };

    const frame = (now: number): void => {
      // Scheduled first: nothing below can stop the loop.
      raf = requestAnimationFrame(frame);

      backlogMs += lastFrame === null ? STEP_MS : now - lastFrame;
      lastFrame = now;
      let steps = Math.floor(backlogMs / STEP_MS);
      if (steps > MAX_STEPS_PER_FRAME) {
        steps = MAX_STEPS_PER_FRAME;
        backlogMs = 0;
      } else {
        backlogMs -= steps * STEP_MS;
      }
      // Nothing moved since the last frame, and a WebGPU canvas keeps its
      // presented image when getCurrentTexture is not called; a resize clears
      // it until the next step, at most STEP_MS later.
      if (steps === 0) return;

      try {
        const submitted = performance.now();
        const drawCount = Math.min(drawCountRef.current, system.maxParticles);
        for (let step = 0; step < steps; step++) {
          writeSimTime(device, system, (now - (steps - 1 - step) * STEP_MS) / 1000);
          const encoder = device.createCommandEncoder({ label: "particles-simulate" });
          dispatchCompute(encoder, system, drawCount);
          device.queue.submit([encoder.finish()]);
        }

        // Draw and post-processing share one encoder and one submit.
        const encoder = device.createCommandEncoder({ label: "particles-frame" });
        const output = context.getCurrentTexture().createView();
        // Until the post-processing for a new device is ready, draw unprocessed.
        const post = targets?.device === device ? targets : null;
        if (post) {
          renderParticles(encoder, system, post.intermediate.createView(), drawCount);
          post.chain.renderPostProcess(encoder, post.pipeline, post.intermediate, output);
        } else {
          renderParticles(encoder, system, output, drawCount);
        }
        device.queue.submit([encoder.finish()]);

        if (!measuring) {
          measuring = true;
          device.queue.onSubmittedWorkDone().then(
            () => {
              measuring = false;
              // A measurement can outlive the loop that started it.
              if (!stopped) recordLatency(performance.now() - submitted);
            },
            () => {
              measuring = false;
            },
          );
        }
      } catch (err) {
        // A lost or destroyed device throws here; useWebGPU recovers it.
        console.debug("[particles] Frame skipped:", err);
      }
    };

    raf = requestAnimationFrame(frame);
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
    };
  }, [device, context, system, targets, setGpuFrameTime, setParticleCount]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      tabIndex={-1}
      className="pointer-events-none fixed inset-0 -z-1 size-full bg-void"
    />
  );
}
