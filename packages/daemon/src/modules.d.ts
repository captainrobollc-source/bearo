// Libraries that ship without type declarations.
declare module 'heic-convert' {
  function convert(o: { buffer: Buffer | Uint8Array | ArrayBuffer; format: 'JPEG' | 'PNG'; quality?: number }): Promise<ArrayBuffer>;
  export default convert;
}
