import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPostProcessPipeline,
  destroyPostProcessPipeline,
  renderPostProcess,
} from "#lib/postprocess";
import { recordingDevice, stubGpuGlobals } from "#test/gpu-device";

beforeEach(stubGpuGlobals);

const outputView = { kind: "swap-chain-view" } as unknown as GPUTextureView;

async function setup() {
  const recorder = recordingDevice();
  const pipeline = await createPostProcessPipeline(recorder.asGpu, "bgra8unorm", 800, 600);
  const encoder = recorder.device.createCommandEncoder() as unknown as GPUCommandEncoder;
  const scene = recorder.device.createTexture({
    label: "scene",
    size: { width: 800, height: 600 },
    format: "bgra8unorm",
    usage: 1,
  });
  return { ...recorder, encoder, pipeline, scene: scene as unknown as GPUTexture };
}

describe("createPostProcessPipeline", () => {
  it("compiles the four pipelines from one shared vertex module", async () => {
    const { device } = await setup();

    expect(device.createRenderPipelineAsync).toHaveBeenCalledTimes(4);
    const vertexModules = new Set(
      device.createRenderPipelineAsync.mock.calls.map(([d]) => d.vertex.module),
    );
    expect(vertexModules.size).toBe(1);
  });

  it("allocates one texel-size uniform per bloom mip plus the final-pass uniform", async () => {
    const { device } = await setup();

    // 4 mips + 1 final-pass (chromatic aberration) uniform (no unbound buffers).
    expect(device.createBuffer).toHaveBeenCalledTimes(5);
  });

  it("scales the chromatic aberration to 2 px per axis at a corner", async () => {
    const { device } = await setup();

    const index = device.createBuffer.mock.calls.findIndex(([d]) => d.label === "final-params");
    const buffer = device.createBuffer.mock.results[index]?.value;
    const write = device.queue.writeBuffer.mock.calls.find(([target]) => target === buffer);
    // The shader multiplies by (uv - 0.5) × dist², 0.25 per axis at a corner.
    expect(write?.[2]).toEqual(Float32Array.of(8 / 800, 8 / 600));
  });

  it("allocates only the four bloom mips, no full-resolution intermediate", async () => {
    const { device } = await setup();

    // The last texture is the test's own scene.
    const sizes = device.createTexture.mock.results
      .slice(0, -1)
      .map((r) => [r.value.width, r.value.height]);
    expect(sizes).toEqual([
      [400, 300],
      [200, 150],
      [100, 75],
      [50, 37],
    ]);
  });

  it("labels every resource it creates", async () => {
    const { device } = await setup();

    const created = [
      device.createSampler,
      device.createShaderModule,
      device.createTexture,
      device.createBuffer,
      device.createBindGroupLayout,
      device.createPipelineLayout,
      device.createBindGroup,
      device.createRenderPipelineAsync,
    ].flatMap((factory) => factory.mock.calls.map(([descriptor]) => descriptor));
    expect(created.length).toBeGreaterThan(0);
    for (const descriptor of created) expect(descriptor.label).toEqual(expect.any(String));
  });
});

describe("renderPostProcess", () => {
  it("allocates no bind groups or views per frame once the scene texture is known", async () => {
    const { device, encoder, pipeline, scene } = await setup();
    renderPostProcess(encoder, pipeline, scene, outputView);
    const bindGroups = device.createBindGroup.mock.calls.length;
    const sceneViews = (scene.createView as unknown as { mock: { calls: unknown[] } }).mock.calls
      .length;

    for (let frame = 0; frame < 5; frame++) {
      renderPostProcess(encoder, pipeline, scene, outputView);
    }

    expect(device.createBindGroup.mock.calls.length).toBe(bindGroups);
    expect((scene.createView as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(
      sceneViews,
    );
  });

  it("draws threshold, 3 down, 3 up and one final pass into the output, on the caller's encoder", async () => {
    const { device, pass, encoder, pipeline, scene } = await setup();
    device.createCommandEncoder.mockClear();

    renderPostProcess(encoder, pipeline, scene, outputView);

    expect(pass.draw).toHaveBeenCalledTimes(8);
    const descriptors = vi
      .mocked(encoder.beginRenderPass)
      .mock.calls.map(([descriptor]) => descriptor);
    expect(descriptors.map((descriptor) => descriptor.label)).toEqual([
      "bloom-threshold",
      "kawase-down-0",
      "kawase-down-1",
      "kawase-down-2",
      "kawase-up-2",
      "kawase-up-1",
      "kawase-up-0",
      "post-final",
    ]);
    expect([...(descriptors.at(-1)?.colorAttachments ?? [])][0]?.view).toBe(outputView);
    // The caller owns the encoder: nothing is created or submitted here.
    expect(device.createCommandEncoder).not.toHaveBeenCalled();
    expect(device.queue.submit).not.toHaveBeenCalled();
  });

  it("rebuilds the scene bind groups when a new scene texture arrives", async () => {
    const { device, encoder, pipeline, scene } = await setup();
    renderPostProcess(encoder, pipeline, scene, outputView);
    const before = device.createBindGroup.mock.calls.length;
    const next = device.createTexture({
      label: "scene-2",
      size: { width: 800, height: 600 },
      format: "bgra8unorm",
      usage: 1,
    }) as unknown as GPUTexture;

    renderPostProcess(encoder, pipeline, next, outputView);

    expect(device.createBindGroup.mock.calls.length).toBe(before + 2);
  });
});

describe("destroyPostProcessPipeline", () => {
  it("destroys every texture and buffer it created", async () => {
    const { device, pipeline } = await setup();

    destroyPostProcessPipeline(pipeline);

    // The 4 mips (the test's own scene texture is not owned).
    const owned = device.createTexture.mock.results.slice(0, 4).map((r) => r.value);
    for (const texture of owned) expect(texture.destroy).toHaveBeenCalledTimes(1);
    for (const { value } of device.createBuffer.mock.results) {
      expect(value.destroy).toHaveBeenCalledTimes(1);
    }
  });
});
