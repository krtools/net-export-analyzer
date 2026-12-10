import type { ByteSource } from './types';

const NEWLINE = 10;

/**
 * Calls `onLine` for every newline-terminated line of the source, with the line's bytes
 * (no terminator) and its byte offset in the source. The byte view passed to `onLine` is
 * only valid during the call.
 *
 * Works at byte level rather than on decoded text so offsets stay exact for files with
 * non-ASCII content, and so a multi-hundred-MB file never exists as one string.
 */
export async function forEachLine(
  src: ByteSource,
  onLine: (line: Uint8Array, offset: number) => void,
  onChunk?: (bytesRead: number) => void | Promise<void>,
): Promise<void> {
  // A line split across chunks is kept as parts and joined once, so a very long line
  // (a capture saved on a single line) costs one copy, not one per chunk.
  let carry: Uint8Array[] = [];
  let carryLen = 0;
  let carryOffset = 0;
  let pos = 0;

  const flushCarry = (tail: Uint8Array) => {
    const merged = new Uint8Array(carryLen + tail.length);
    let at = 0;
    for (const part of carry) {
      merged.set(part, at);
      at += part.length;
    }
    merged.set(tail, at);
    carry = [];
    carryLen = 0;
    return merged;
  };

  for await (const chunk of src.chunks()) {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(NEWLINE, start);
      if (nl === -1) break;
      if (carryLen > 0) {
        onLine(flushCarry(chunk.subarray(start, nl)), carryOffset);
      } else {
        onLine(chunk.subarray(start, nl), pos + start);
      }
      start = nl + 1;
    }
    if (start < chunk.length) {
      if (carryLen === 0) carryOffset = pos + start;
      // Copy: the chunk's buffer may be reused by the producer.
      const rest = chunk.slice(start);
      carry.push(rest);
      carryLen += rest.length;
    }
    pos += chunk.length;
    if (onChunk) await onChunk(pos);
  }
  if (carryLen > 0) onLine(flushCarry(new Uint8Array(0)), carryOffset);
}

/** In-memory ByteSource, used for tests and for captures that had to be re-laid-out. */
export function memorySource(parts: Uint8Array[] | Uint8Array): ByteSource {
  const list = Array.isArray(parts) ? parts : [parts];
  let size = 0;
  for (const p of list) size += p.length;
  let flat: Uint8Array | null = list.length === 1 ? list[0] : null;
  const flatten = () => {
    if (!flat) {
      flat = new Uint8Array(size);
      let at = 0;
      for (const p of list) {
        flat.set(p, at);
        at += p.length;
      }
    }
    return flat;
  };
  return {
    size,
    async *chunks() {
      for (const p of list) yield p;
    },
    async read(offset, length) {
      return flatten().subarray(offset, offset + length);
    },
  };
}

export function textSource(text: string): ByteSource {
  return memorySource(new TextEncoder().encode(text));
}
