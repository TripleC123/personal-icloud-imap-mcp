// The one piece of node:buffer the relay uses (workerd provides it with
// nodejs_compat; its indexOf is native).
declare module "node:buffer" {
  export const Buffer: {
    from(a: ArrayBufferLike, byteOffset?: number, length?: number): { indexOf(n: Uint8Array): number };
  };
}
