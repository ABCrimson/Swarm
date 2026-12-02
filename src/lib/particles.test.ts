import { beforeEach, describe, expect, it } from "vitest";
import {
  createParticleSystem,
  DEFAULT_SIM_PARAMS,
  dispatchCompute,
  PARTICLE_COMPUTE_WGSL,
  renderParticles,
  SIM_TIME_OFFSET,
  WORKGROUP_SIZE,
  writeSimParams,
  writeSimTime,
} from "#lib/particles";
import { recordingDevice, stubGpuGlobals } from "#test/gpu-device";

/** Field names of the WGSL `SimParams` struct, in declaration order. */
function wgslSimParamsFields(): string[] {
  const body = /struct\s+SimParams\s*\{([^}]*)\}/.exec(PARTICLE_COMPUTE_WGSL)?.[1] ?? "";
  return body
    .split(",")
    .map((field) => field.split(":")[0]?.trim() ?? "")
    .filter(Boolean);
}

beforeEach(stubGpuGlobals);

describe("createParticleSystem", () => {
  it("compiles both pipelines, sets the workgroup-size override and uploads nothing", async () => {
    const { device, asGpu } = recordingDevice();

    const system = await createParticleSystem(asGpu, "bgra8unorm", 1000);

    expect(device.createComputePipelineAsync.mock.calls[0]?.[0].compute.constants).toEqual({
      WORKGROUP_SIZE,
    });
    // New buffers are zero-filled: no initial particle upload.
    expect(device.queue.writeBuffer).not.toHaveBeenCalled();
    expect(system.maxParticles).toBe(1000);
    expect(device.createRenderPipelineAsync).toHaveBeenCalledOnce();
    expect(device.createRenderPipelineAsync.mock.calls[0]?.[0].fragment?.targets).toEqual([
      expect.objectContaining({ format: "bgra8unorm" }),
    ]);
    expect(system.computePipeline).toMatchObject({ kind: "compute-pipeline" });
    expect(system.renderPipeline).toMatchObject({ kind: "render-pipeline" });
    expect(device.createBuffer.mock.calls.map(([d]) => d.size)).toEqual([48 * 1000, 48, 8]);
  });
});

describe("createParticleSystem labels", () => {
  it("labels every resource it creates", async () => {
    const { device, asGpu } = recordingDevice();

    await createParticleSystem(asGpu, "bgra8unorm", 64);

    const created = [
      device.createBuffer,
      device.createBindGroupLayout,
      device.createPipelineLayout,
      device.createShaderModule,
      device.createBindGroup,
      device.createComputePipelineAsync,
      device.createRenderPipelineAsync,
    ].flatMap((factory) => factory.mock.calls.map(([descriptor]) => descriptor));
    expect(created).toHaveLength(14);
    for (const descriptor of created) expect(descriptor.label).toEqual(expect.any(String));
  });
});

describe("createParticleSystem failure", () => {
  it("destroys its buffers when a pipeline fails to compile", async () => {
    const { device, asGpu } = recordingDevice();
    const failure = new Error("WGSL compile error");
    device.createComputePipelineAsync.mockRejectedValueOnce(failure);

    await expect(createParticleSystem(asGpu, "bgra8unorm", 64)).rejects.toBe(failure);

    const buffers = device.createBuffer.mock.results.map((r) => r.value as { destroy: () => void });
    expect(buffers).toHaveLength(3);
    for (const buffer of buffers) expect(buffer.destroy).toHaveBeenCalledOnce();
  });
});

describe("writeSimParams", () => {
  it("packs every field at its WGSL struct offset, integers as u32", async () => {
    const { device, asGpu } = recordingDevice();
    const system = await createParticleSystem(asGpu, "bgra8unorm", 64);

    writeSimParams(asGpu, system, {
      ...DEFAULT_SIM_PARAMS,
      dt: 0.5,
      workerCount: 3,
      time: 12,
      deltaHue: 10,
      speedMultiplier: 2,
      chromaMultiplier: 1.5,
      throughput: 0.25,
      errorRate: 0.75,
      activeWorkers: 2,
      queueDepth: 7,
    });

    const bytes = device.queue.writeBuffer.mock.calls[0]?.[2] as ArrayBuffer;
    const f32 = new Float32Array(bytes);
    const u32 = new Uint32Array(bytes);
    const at = (name: string): number => wgslSimParamsFields().indexOf(name);
    expect(wgslSimParamsFields()).toHaveLength(bytes.byteLength / 4);
    expect(f32[at("dt")]).toBe(0.5);
    expect(u32[at("workerCount")]).toBe(3);
    expect(f32[at("time")]).toBe(12);
    expect(f32[at("deltaHue")]).toBe(10);
    expect(f32[at("speedMultiplier")]).toBe(2);
    expect(f32[at("chromaMultiplier")]).toBe(1.5);
    expect(f32[at("throughput")]).toBe(0.25);
    expect(f32[at("errorRate")]).toBe(0.75);
    expect(u32[at("activeWorkers")]).toBe(2);
    expect(u32[at("queueDepth")]).toBe(7);
    expect(device.queue.writeBuffer.mock.calls[0]?.[0]).toBe(system.simUniformBuffer);
    expect(device.queue.writeBuffer.mock.calls[0]?.[1]).toBe(0);
  });

  it("fills omitted optional fields from DEFAULT_SIM_PARAMS", async () => {
    const { device, asGpu } = recordingDevice();
    const system = await createParticleSystem(asGpu, "bgra8unorm", 64);
    writeSimParams(asGpu, system, {
      dt: 0.016,
      workerCount: 1,
      time: 0,
      deltaHue: 0,
      speedMultiplier: 1,
      chromaMultiplier: 1,
    });
    const bytes = device.queue.writeBuffer.mock.calls[0]?.[2] as ArrayBuffer;
    const f32 = new Float32Array(bytes);
    const at = (name: string): number => wgslSimParamsFields().indexOf(name);
    expect(f32[at("throughput")]).toBe(DEFAULT_SIM_PARAMS.throughput);
    expect(f32[at("errorRate")]).toBe(DEFAULT_SIM_PARAMS.errorRate);
  });
});

describe("writeSimTime", () => {
  it("locates `time` at byte 8 of the SimParams struct", () => {
    expect(SIM_TIME_OFFSET).toBe(8);
  });

  it("agrees with writeSimParams about where `time` lives", async () => {
    const { device, asGpu } = recordingDevice();
    const system = await createParticleSystem(asGpu, "bgra8unorm", 64);
    writeSimParams(asGpu, system, { ...DEFAULT_SIM_PARAMS, time: 12.5 });
    const packed = new Float32Array(device.queue.writeBuffer.mock.calls[0]?.[2] as ArrayBuffer);

    expect(packed[(SIM_TIME_OFFSET ?? Number.NaN) / 4]).toBe(12.5);
  });

  it("writes only the clock, as one f32 at the time offset", async () => {
    const { device, asGpu } = recordingDevice();
    const system = await createParticleSystem(asGpu, "bgra8unorm", 64);

    writeSimTime(asGpu, system, 3.25);

    expect(device.queue.writeBuffer).toHaveBeenCalledOnce();
    const [buffer, offset, data] = device.queue.writeBuffer.mock.calls[0] ?? [];
    expect(buffer).toBe(system.simUniformBuffer);
    expect(offset).toBe(SIM_TIME_OFFSET);
    expect(data).toEqual(Float32Array.of(3.25));
  });
});

describe("renderParticles", () => {
  it("labels its render pass", async () => {
    const { device, asGpu } = recordingDevice();
    const system = await createParticleSystem(asGpu, "bgra8unorm", 64);
    const encoder = device.createCommandEncoder();

    renderParticles(encoder as unknown as GPUCommandEncoder, system, {} as GPUTextureView, 64);

    expect(encoder.beginRenderPass).toHaveBeenCalledWith(
      expect.objectContaining({ label: "particles-draw" }),
    );
  });
});

describe("dispatchCompute", () => {
  it("simulates only the requested count, in whole workgroups", async () => {
    const { device, pass, asGpu } = recordingDevice();
    const system = await createParticleSystem(asGpu, "bgra8unorm", 10_000);
    const encoder = device.createCommandEncoder() as unknown as GPUCommandEncoder;

    dispatchCompute(encoder, system, 2000);
    dispatchCompute(encoder, system);
    dispatchCompute(encoder, system, 50_000);

    expect(pass.dispatchWorkgroups.mock.calls).toEqual([
      [Math.ceil(2000 / WORKGROUP_SIZE)],
      [Math.ceil(10_000 / WORKGROUP_SIZE)],
      [Math.ceil(10_000 / WORKGROUP_SIZE)],
    ]);
    expect(pass.setPipeline).toHaveBeenCalledWith(system.computePipeline);
    expect(pass.setBindGroup).toHaveBeenCalledWith(0, system.computeBindGroup);
    expect(pass.end).toHaveBeenCalledTimes(3);
  });

  it("encodes nothing for zero particles", async () => {
    const { device, pass, asGpu } = recordingDevice();
    const system = await createParticleSystem(asGpu, "bgra8unorm", 100);

    dispatchCompute(device.createCommandEncoder() as unknown as GPUCommandEncoder, system, 0);

    expect(pass.dispatchWorkgroups).not.toHaveBeenCalled();
  });
});
