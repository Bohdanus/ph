declare module 'utif' {
  type TiffImageDirectory = {
    width?: number;
    height?: number;
    [key: string]: unknown;
  };

  type UTIF = {
    decode: (buffer: ArrayBuffer) => TiffImageDirectory[];
    decodeImage: (buffer: ArrayBuffer, ifd: TiffImageDirectory) => void;
    toRGBA8: (ifd: TiffImageDirectory) => Uint8Array;
    encodeImage: (
      rgba: ArrayBuffer | ArrayBufferView,
      width: number,
      height: number,
      metadata?: TiffImageDirectory
    ) => ArrayBuffer;
  };

  const UTIF: UTIF;
  export default UTIF;
}

declare module 'onnxruntime-web' {
  export interface InferenceSession {
    inputNames: string[];
    outputNames: string[];
    run(feeds: Record<string, any>): Promise<Record<string, any>>;
    release(): void;
  }

  export interface Tensor {
    new (type: string, data: Float32Array, dims: number[]): any;
  }

  export interface Env {
    wasm: {
      wasmPaths: string;
    };
  }

  export const env: Env;

  export const InferenceSession: {
    create(url: string, options?: any): Promise<InferenceSession>;
  };

  export const Tensor: {
    new (type: string, data: Float32Array, dims: number[]): any;
  };

  export default {
    InferenceSession: {
      create: (url: string, options?: any) => Promise<InferenceSession>,
    },
    env: {
      wasm: {
        wasmPaths: '',
      },
    },
    Tensor: class {
      constructor(type: string, data: Float32Array, dims: number[]) {}
    },
  };
}
