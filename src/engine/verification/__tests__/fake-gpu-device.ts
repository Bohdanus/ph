/**
 * A tracing stand-in for `GPUDevice`, enough for the harness's GPU runners to run in Node (PEWORK-213).
 *
 * It does not run shaders. It keeps every buffer's bytes, records what the runner creates, binds,
 * dispatches and copies, replays the command buffer at `queue.submit` in order, and lets a test play
 * the part of the GPU through two hooks: `onDispatch` (called when a compute pass dispatches, with
 * the bound buffers) and `onTextureToBuffer` (called to fill the destination of a texture copy).
 * What a test can then check is everything the CPU side of a runner is responsible for: sizes, usage
 * flags, binding numbers, dispatch extents, uniform contents, row padding, and that every resource
 * it makes it destroys.
 */
export type FakeBuffer = {
  id: number;
  size: number;
  usage: number;
  bytes: Uint8Array;
  destroyed: boolean;
  mapAsync(mode: number): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  destroy(): void;
};

export type FakeTexture = {
  size: { width: number; height: number };
  format: string;
  usage: number;
  destroyed: boolean;
  createView(): { texture: FakeTexture };
  destroy(): void;
};

type BindEntry = { binding: number; resource: { buffer?: FakeBuffer } | { texture: FakeTexture } };
type FakeBindGroup = { pipeline: string; entries: BindEntry[] };
type FakePipeline = { entryPoint: string; getBindGroupLayout(index: number): { pipeline: string } };

export type Dispatch = {
  pipeline: string;
  groups: [number, number, number];
  bindings: Map<number, FakeBuffer | FakeTexture>;
};

export type FakeOptions = {
  /** When set, every `mapAsync()` rejects with it, the way a lost device does. */
  mapError?: Error;
  /** Messages `getCompilationInfo()` reports. */
  messages?: Array<{ type: string; message: string }>;
  onDispatch?(dispatch: Dispatch): void;
  onTextureToBuffer?(copy: {
    texture: FakeTexture;
    buffer: FakeBuffer;
    bytesPerRow: number;
    size: { width: number; height: number };
  }): void;
};

type Command =
  | { type: 'dispatch'; dispatch: Dispatch }
  | { type: 'copyBuffer'; from: FakeBuffer; to: FakeBuffer; bytes: number }
  | {
      type: 'copyTexture';
      texture: FakeTexture;
      buffer: FakeBuffer;
      bytesPerRow: number;
      size: { width: number; height: number };
    };

export type FakeDevice = GPUDevice & {
  trace: {
    shaderCodes: string[];
    pipelines: Array<{ entryPoint: string }>;
    buffers: FakeBuffer[];
    textures: FakeTexture[];
    dispatches: Dispatch[];
    copies: Array<{ kind: 'buffer' | 'texture'; bytes?: number; bytesPerRow?: number }>;
    submits: number;
  };
};

export function createFakeDevice(options: FakeOptions = {}): FakeDevice {
  const trace: FakeDevice['trace'] = {
    shaderCodes: [],
    pipelines: [],
    buffers: [],
    textures: [],
    dispatches: [],
    copies: [],
    submits: 0,
  };

  const device = {
    trace,
    createShaderModule({ code }: { code: string }) {
      trace.shaderCodes.push(code);
      return { getCompilationInfo: async () => ({ messages: options.messages ?? [] }) };
    },
    async createComputePipelineAsync({ compute }: { compute: { entryPoint: string } }): Promise<FakePipeline> {
      trace.pipelines.push({ entryPoint: compute.entryPoint });
      return { entryPoint: compute.entryPoint, getBindGroupLayout: () => ({ pipeline: compute.entryPoint }) };
    },
    createBuffer({ size, usage }: { size: number; usage: number }): FakeBuffer {
      const bytes = new Uint8Array(size);
      // WebGPU hands out the mapped range as an ArrayBuffer that unmap() detaches (its length becomes 0); a reader
      // that keeps the range instead of copying it gets nothing. The fake does the same on a copy of the bytes.
      let mapped: ArrayBuffer | null = null;
      const buffer: FakeBuffer = {
        id: trace.buffers.length,
        size,
        usage,
        bytes,
        destroyed: false,
        mapAsync: async () => {
          if (options.mapError) throw options.mapError;
        },
        getMappedRange: () => {
          mapped = bytes.buffer.slice(0) as ArrayBuffer;
          return mapped;
        },
        unmap: () => {
          if (mapped) structuredClone(mapped, { transfer: [mapped] });
          mapped = null;
        },
        destroy: () => {
          buffer.destroyed = true;
        },
      };
      trace.buffers.push(buffer);
      return buffer;
    },
    createTexture({ size, format, usage }: { size: { width: number; height: number }; format: string; usage: number }) {
      const texture: FakeTexture = {
        size,
        format,
        usage,
        destroyed: false,
        createView: () => ({ texture }),
        destroy: () => {
          texture.destroyed = true;
        },
      };
      trace.textures.push(texture);
      return texture;
    },
    createBindGroup({ layout, entries }: { layout: { pipeline: string }; entries: BindEntry[] }): FakeBindGroup {
      return { pipeline: layout.pipeline, entries };
    },
    createCommandEncoder() {
      const commands: Command[] = [];
      return {
        beginComputePass() {
          let pipeline = '';
          let group: FakeBindGroup | null = null;
          return {
            setPipeline: (p: FakePipeline) => {
              pipeline = p.entryPoint;
            },
            setBindGroup: (_index: number, g: FakeBindGroup) => {
              group = g;
            },
            dispatchWorkgroups: (x: number, y = 1, z = 1) => {
              const bindings = new Map<number, FakeBuffer | FakeTexture>();
              for (const entry of group?.entries ?? []) {
                const resource = entry.resource;
                bindings.set(entry.binding, 'texture' in resource ? resource.texture : resource.buffer!);
              }
              commands.push({ type: 'dispatch', dispatch: { pipeline, groups: [x, y, z], bindings } });
            },
            end: () => undefined,
          };
        },
        copyBufferToBuffer(from: FakeBuffer, fromOffset: number, to: FakeBuffer, toOffset: number, bytes: number) {
          if (fromOffset !== 0 || toOffset !== 0) throw new Error('the fake copies from offset 0 only');
          commands.push({ type: 'copyBuffer', from, to, bytes });
        },
        copyTextureToBuffer(
          source: { texture: FakeTexture },
          destination: { buffer: FakeBuffer; bytesPerRow: number },
          size: { width: number; height: number }
        ) {
          commands.push({
            type: 'copyTexture',
            texture: source.texture,
            buffer: destination.buffer,
            bytesPerRow: destination.bytesPerRow,
            size,
          });
        },
        finish: () => commands,
      };
    },
    queue: {
      writeBuffer(buffer: FakeBuffer, offset: number, data: ArrayBufferView) {
        buffer.bytes.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), offset);
      },
      submit(buffers: Command[][]) {
        trace.submits += 1;
        for (const commands of buffers) {
          for (const command of commands) {
            if (command.type === 'dispatch') {
              trace.dispatches.push(command.dispatch);
              options.onDispatch?.(command.dispatch);
            } else if (command.type === 'copyBuffer') {
              trace.copies.push({ kind: 'buffer', bytes: command.bytes });
              command.to.bytes.set(command.from.bytes.subarray(0, command.bytes));
            } else {
              trace.copies.push({ kind: 'texture', bytesPerRow: command.bytesPerRow });
              options.onTextureToBuffer?.(command);
            }
          }
        }
      },
    },
  };
  return device as unknown as FakeDevice;
}
