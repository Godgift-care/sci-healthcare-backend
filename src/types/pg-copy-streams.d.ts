declare module 'pg-copy-streams' {
  import type { Writable } from 'node:stream';

  export function from(sql: string): Writable;
  export function to(sql: string): NodeJS.ReadableStream;
  const copy: { from: typeof from; to: typeof to };
  export default copy;
}
