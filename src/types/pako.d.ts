declare module 'pako' {
  export class Inflate {
    constructor(options?: { chunkSize?: number; windowBits?: number });
    err: number;
    msg: string;
    ended: boolean;
    onData(chunk: Uint8Array): void;
    push(data: Uint8Array, finish?: boolean): boolean;
  }

  export function inflate(data: Uint8Array): Uint8Array;
  export function deflate(data: Uint8Array): Uint8Array;
  export function gzip(data: Uint8Array): Uint8Array;
}
