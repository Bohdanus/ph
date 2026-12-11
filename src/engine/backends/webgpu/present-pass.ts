/**
 * PH-08 prototype, slice 7 (PEWORK-88): presents the compositor's rgba32float output to a WebGPU
 * canvas texture without reading it back. One full-screen triangle; each fragment loads its own
 * output texel (no sampling, no filtering), converts it with the display policy below and writes
 * the canvas format. The canvas must be the size of the output.
 *
 * Display policy (the CPU twin is `encodeForDisplay` in ../cpu/display-encode.ts):
 *  - Input is linear, premultiplied, unbounded RGB with alpha in [0, 1] (PH-04 working content).
 *  - Alpha is clamped to [0, 1]. At alpha 0 the output is (0, 0, 0, 0).
 *  - Otherwise RGB is unpremultiplied, clamped per channel to [0, 1] (HDR above 1 clips to 1,
 *    negative, out-of-gamut values clip to 0; no tone mapping, no gamut mapping), encoded with
 *    the sRGB transfer function, and premultiplied again by alpha in encoded space. That is what
 *    a canvas with `alphaMode: 'premultiplied'` holds: the page composites it in sRGB.
 *  - The canvas format (8-bit unorm) quantizes the result.
 */

const SHADER_STAGE_FRAGMENT = 0x2;

export const PRESENT_WGSL = /* wgsl */ `
@group(0) @binding(0) var source: texture_2d<f32>;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  // One triangle covering the viewport: (-1,-1), (3,-1), (-1,3).
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

fn srgb_encode(c: vec3<f32>) -> vec3<f32> {
  let lo = c * 12.92;
  // max() keeps pow away from 0; select() discards that branch there anyway.
  let hi = 1.055 * pow(max(c, vec3<f32>(0.0031308)), vec3<f32>(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3<f32>(0.0031308));
}

@fragment
fn fs(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let texel = textureLoad(source, vec2<i32>(position.xy), 0);
  let a = clamp(texel.a, 0.0, 1.0);
  if (a <= 0.0) {
    return vec4<f32>(0.0);
  }
  let straight = clamp(texel.rgb / a, vec3<f32>(0.0), vec3<f32>(1.0));
  return vec4<f32>(srgb_encode(straight) * a, a);
}
`;

type PresentPipeline = { pipeline: GPURenderPipeline; layout: GPUBindGroupLayout };

const pipelines = new WeakMap<GPUDevice, Map<GPUTextureFormat, Promise<PresentPipeline>>>();

/** The present pipeline for this device and canvas format, compiled once. */
export function presentPipeline(device: GPUDevice, format: GPUTextureFormat): Promise<PresentPipeline> {
  let perDevice = pipelines.get(device);
  if (!perDevice) {
    perDevice = new Map();
    pipelines.set(device, perDevice);
  }
  let entry = perDevice.get(format);
  if (!entry) {
    const layout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: SHADER_STAGE_FRAGMENT, texture: { sampleType: 'unfilterable-float' } }],
    });
    const module = device.createShaderModule({ code: PRESENT_WGSL });
    entry = device
      .createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format }] },
        primitive: { topology: 'triangle-list' },
      })
      .then((pipeline) => ({ pipeline, layout }));
    // A failed compile is not cached: the next present tries again.
    entry.catch(() => perDevice?.delete(format));
    perDevice.set(format, entry);
  }
  return entry;
}

/** Encodes the present pass: `source` (rgba32float output) into `target` (the canvas texture). */
export function encodePresent(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  { pipeline, layout }: PresentPipeline,
  source: GPUTexture,
  target: GPUTexture
): void {
  const bindGroup = device.createBindGroup({ layout, entries: [{ binding: 0, resource: source.createView() }] });
  const pass = encoder.beginRenderPass({
    colorAttachments: [
      { view: target.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' },
    ],
  });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3);
  pass.end();
}
