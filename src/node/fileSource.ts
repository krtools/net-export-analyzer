import { createReadStream, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { ByteSource } from '../core/types';

/** ByteSource over a file on disk, for the CLI and tests. */
export function fileSource(path: string): ByteSource {
  const size = statSync(path).size;
  return {
    size,
    async *chunks() {
      for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
        yield chunk as Uint8Array;
      }
    },
    async read(offset, length) {
      const handle = await open(path, 'r');
      try {
        const buf = new Uint8Array(length);
        await handle.read(buf, 0, length, offset);
        return buf;
      } finally {
        await handle.close();
      }
    },
  };
}
