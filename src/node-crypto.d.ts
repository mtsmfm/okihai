// The few functions used from nodejs_compat (@types/node would also bring in globals that Workers do not have)
declare module 'node:crypto' {
  interface Block { setAutoPadding(on: boolean): Block; update(d: Uint8Array): Uint8Array; final(): Uint8Array }
  export function createCipheriv(alg: string, key: Uint8Array, iv: null): Block;
  export function createDecipheriv(alg: string, key: Uint8Array, iv: null): Block;
}
