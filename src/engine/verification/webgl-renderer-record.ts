/**
 * What WebGL2 renderer a filter run had, and whether it is a hardware GPU (PEWORK-1029, audit B1).
 *
 * Filters run on WebGL2, and `adapter-record.ts` only classifies WebGPU adapters, so a filter run had no
 * honest way to say "this was a real GPU". This module is that classifier, pure and total: the caller
 * reads the strings in the page (`readWebGLRendererInput`) and hands them here, in Node or in the page.
 *
 * KINDS. `hardware` is "a WebGL2 context exists, its renderer string was UNMASKED (the
 * `WEBGL_debug_renderer_info` extension was available) and it names neither a CPU rasterizer nor a
 * virtual GPU". That is the strongest claim a page can make: the browser exposes no PCI id or driver
 * path, so an unrecognised software renderer would read as hardware (the same honesty note as
 * adapter-record.ts). Everything weaker is NOT hardware, so a qualification that requires hardware fails
 * closed:
 *   - `software`: the vendor or renderer names a CPU rasterizer. The name list is the repository's own
 *     WebGPU one (`summarizeAdapter` in the f16 fidelity probe: SwiftShader, llvmpipe, lavapipe,
 *     softpipe, WARP, Microsoft Basic Render, "software"), reused rather than copied, plus the names
 *     only WebGL strings carry (`WEBGL_ONLY_SOFTWARE_NAMES`).
 *   - `virtual`: a paravirtualized or emulated GPU (a CI macOS VM, VMware, VirtualBox, virgl). It may be
 *     fast, but it is not the hardware a user has, so it can never qualify a driver.
 *   - `unknown`: a context exists but the renderer string is masked (`WebKit WebGL`) or empty.
 *   - `none`: no WebGL2 context.
 *
 * HOSTILE INPUT. Every field is read once; a non-string is treated as absent, strings are clipped to
 * `MAX_RENDERER_TEXT` UTF-16 units, a `maxTextureSize` that is not a safe integer in 1..65536 is `null`.
 * The returned record is frozen. Nothing here throws.
 */
import { summarizeAdapter } from '../backends/webgpu/f16-fidelity-probe.ts';

export type WebGLRendererKind = 'hardware' | 'software' | 'virtual' | 'unknown' | 'none';

/** Why the record says `kind`. */
export type WebGLRendererBasis =
  'no-context' | 'no-renderer-string' | 'masked' | 'software-name' | 'virtual-name' | 'not-labelled-software';

/** The ANGLE backend named in an `ANGLE (vendor, device, backend)` string; `null` when the string is not ANGLE. */
export type AngleBackend = 'metal' | 'd3d11' | 'd3d9' | 'vulkan' | 'opengles' | 'opengl' | 'unknown';

export type WebGLRendererInput = {
  /** Whether a `webgl2` context could be created at all. */
  available: unknown;
  /** `UNMASKED_VENDOR_WEBGL` when `unmasked`, else `VENDOR`. */
  vendor?: unknown;
  /** `UNMASKED_RENDERER_WEBGL` when `unmasked`, else `RENDERER`. */
  renderer?: unknown;
  /** Whether `WEBGL_debug_renderer_info` was available, so the strings above are the real ones. */
  unmasked?: unknown;
  maxTextureSize?: unknown;
};

export type WebGLRendererRecord = Readonly<{
  kind: WebGLRendererKind;
  basis: WebGLRendererBasis;
  vendor: string;
  renderer: string;
  unmasked: boolean;
  angleBackend: AngleBackend | null;
  /** The last component of an ANGLE string (often the driver or its version); `null` when not ANGLE. */
  driver: string | null;
  maxTextureSize: number | null;
}>;

/** The longest vendor or renderer text kept. Real strings are under 200 units. */
export const MAX_RENDERER_TEXT = 512;
/** The largest `MAX_TEXTURE_SIZE` believed. Real GPUs report up to 32768. */
export const MAX_BELIEVED_TEXTURE_SIZE = 65_536;

/**
 * CPU rasterizer names that appear in WebGL strings and not in the WebGPU list. `0x0000C0DE` is
 * SwiftShader's device id inside ANGLE-on-Vulkan strings; `Subzero` is its JIT; `Mesa OffScreen` is
 * OSMesa; any `Microsoft` vendor in a GL string is WARP or the Basic Render/Display driver (a real GPU
 * on Windows reports its own vendor, e.g. `ANGLE (NVIDIA, ...)`).
 */
export const WEBGL_ONLY_SOFTWARE_NAMES = /0x0000c0de|subzero|mesa offscreen|\bmicrosoft\b/i;

/** Paravirtualized or emulated GPUs: not software, but not a user's hardware either. */
export const VIRTUAL_GPU_NAMES = /paravirtual|vmware|svga3d|virtualbox|virgl|virtio|parallels|hyper-v|qxl|bochs/i;

/** The masked strings browsers return when the debug extension is withheld. */
const MASKED_RENDERERS = /^(webkit webgl|mozilla|generic renderer)$/i;

const text = (value: unknown): string => (typeof value === 'string' ? value.slice(0, MAX_RENDERER_TEXT).trim() : '');

function textureSize(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_BELIEVED_TEXTURE_SIZE
    ? value
    : null;
}

/** The inside of `ANGLE ( ... )`, or null. */
function angleBody(renderer: string): string | null {
  const match = /^ANGLE \((.*)\)$/s.exec(renderer);
  return match ? match[1]! : null;
}

/** Which backend an ANGLE renderer string names. Order matters: `OpenGL ES` before `OpenGL`. */
export function parseAngleBackend(renderer: string): AngleBackend | null {
  const body = angleBody(renderer);
  if (body === null) return null;
  if (/\bmetal\b/i.test(body)) return 'metal';
  if (/\bd3d11\b|direct3d11/i.test(body)) return 'd3d11';
  if (/\bd3d9\b|direct3d9/i.test(body)) return 'd3d9';
  if (/\bvulkan\b/i.test(body)) return 'vulkan';
  if (/opengl es/i.test(body)) return 'opengles';
  if (/opengl/i.test(body)) return 'opengl';
  return 'unknown';
}

/** The last top-level comma-separated component of an ANGLE string (parentheses nest), or null. */
export function parseAngleDriver(renderer: string): string | null {
  const body = angleBody(renderer);
  if (body === null) return null;
  let depth = 0;
  let cut = -1;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) cut = i;
  }
  if (cut < 0) return null;
  const last = body.slice(cut + 1).trim();
  return last === '' ? null : last;
}

/** Classifies a WebGL2 renderer. Total and pure; see the module comment for the kinds. */
export function classifyWebGLRenderer(input: WebGLRendererInput | null | undefined): WebGLRendererRecord {
  const source = (typeof input === 'object' && input !== null ? input : {}) as Partial<WebGLRendererInput>;
  // Read each field once: a getter cannot answer differently to two reads.
  const available = source.available === true;
  const vendor = text(source.vendor);
  const renderer = text(source.renderer);
  const unmasked = source.unmasked === true;
  const maxTextureSize = textureSize(source.maxTextureSize);
  const record = (kind: WebGLRendererKind, basis: WebGLRendererBasis): WebGLRendererRecord =>
    Object.freeze({
      kind,
      basis,
      vendor,
      renderer,
      unmasked,
      angleBackend: parseAngleBackend(renderer),
      driver: parseAngleDriver(renderer),
      maxTextureSize,
    });
  if (!available) return record('none', 'no-context');
  // A software name wins over everything else, even in a masked string: it can only make the verdict stricter.
  const named =
    summarizeAdapter({ vendor, description: renderer }).kind === 'software' ||
    WEBGL_ONLY_SOFTWARE_NAMES.test(`${vendor} ${renderer}`);
  if (named) return record('software', 'software-name');
  if (VIRTUAL_GPU_NAMES.test(`${vendor} ${renderer}`)) return record('virtual', 'virtual-name');
  if (renderer === '') return record('unknown', 'no-renderer-string');
  if (!unmasked || MASKED_RENDERERS.test(renderer)) return record('unknown', 'masked');
  return record('hardware', 'not-labelled-software');
}

/**
 * Reads the classifier's input from a live context. Browser-only (it needs a real `WebGL2RenderingContext`);
 * the bench and the qualification probe call the same logic inline in `page.evaluate`, because a page
 * cannot import this module through the bench's evaluate boundary without a second module instance.
 */
export function readWebGLRendererInput(gl: WebGL2RenderingContext | null): WebGLRendererInput {
  if (!gl) return { available: false };
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    available: true,
    unmasked: debug !== null,
    vendor: String(gl.getParameter(debug ? debug.UNMASKED_VENDOR_WEBGL : gl.VENDOR)),
    renderer: String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)),
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
  };
}
