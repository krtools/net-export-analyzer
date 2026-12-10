import { Capture, CaptureBuilder, type NetLogConstants, type RawEvent } from './capture';
import { forEachLine, memorySource } from './lineReader';
import type { ByteSource, LoadProgress } from './types';

const BRACE_OPEN = 0x7b; // {
const BRACE_CLOSE = 0x7d; // }
const BRACKET_CLOSE = 0x5d; // ]
const QUOTE = 0x22; // "
const SPACE = 0x20;

/** Above this size a capture saved as a single line cannot be re-laid-out in memory. */
const MAX_SINGLE_LINE = 512 * 1024 * 1024;

interface WholeFile {
  constants?: NetLogConstants;
  events?: RawEvent[];
  polledData?: unknown;
}

interface JsonlRecord {
  type: string;
  constants?: NetLogConstants;
  event?: RawEvent;
  polledData?: unknown;
}

const JSONL_EVENT_PREFIX = '{"type":"event","event":';

export interface LoadOptions {
  onProgress?: (p: LoadProgress) => void;
  now?: () => number;
}

/**
 * Reads a net-export capture into a queryable Capture.
 *
 * Chrome writes the file as one JSON object but puts each event on its own line:
 *
 *     {"constants":{...},
 *     "events": [
 *     {...event...},
 *     {...event...}],
 *     "polledData": {...}}
 *
 * so the file is read line by line and each event parsed on its own. That also covers
 * captures cut short by a crash (the tail is simply missing) and plain line-delimited
 * event streams. A capture re-saved as a single line is re-laid-out in memory first.
 *
 * Newer Chrome writes `.jsonl` by default: every line is a complete JSON record that
 * says what it is,
 *
 *     {"type":"constants","constants":{...}}
 *     {"type":"event","event":{...event...}}
 *     {"type":"polledData","polledData":{...}}
 *     {"type":"end"}
 *
 * and a file without the final "end" record was cut short.
 */
export async function loadCapture(src: ByteSource, options: LoadOptions = {}): Promise<Capture> {
  const now = options.now ?? (() => Date.now());
  const started = now();
  const builder = new CaptureBuilder();
  const decoder = new TextDecoder();
  let sawEventsClose = false;
  let sawPolled = false;
  let lastLineBad = false;
  // Held in an object so the assignment inside the callback is visible to the type checker.
  const single: { file: WholeFile | null } = { file: null };

  /** A parsed .jsonl record. Its position is the whole line; readers unwrap it. */
  const record = (rec: JsonlRecord, offset: number, length: number) => {
    switch (rec.type) {
      case 'constants':
        builder.setConstants(rec.constants ?? {});
        break;
      case 'event':
        if (rec.event) builder.addEvent(rec.event, offset, length);
        else builder.badLines++;
        break;
      case 'polledData':
        sawPolled = true;
        builder.polledData = rec.polledData ?? null;
        break;
      case 'end':
        sawEventsClose = true;
        break;
      // Record kinds this version does not know are skipped.
    }
  };

  await forEachLine(
    src,
    (line, offset) => {
      // Trim leading whitespace and trailing whitespace / CR.
      let a = 0;
      let b = line.length;
      while (a < b && line[a] <= SPACE) a++;
      while (b > a && line[b - 1] <= SPACE) b--;
      if (a === b) return;
      const first = line[a];

      if (first === BRACE_OPEN) {
        if (startsWith(line, a, '{"type":"')) {
          // .jsonl record. Events are nearly all of the file, so they take a short cut:
          // the event itself sits between a fixed prefix and the record's closing brace,
          // and is stored by its own position.
          lastLineBad = false;
          try {
            if (startsWith(line, a, JSONL_EVENT_PREFIX) && line[b - 1] === BRACE_CLOSE) {
              const from = a + JSONL_EVENT_PREFIX.length;
              const ev = JSON.parse(decoder.decode(line.subarray(from, b - 1))) as RawEvent;
              builder.addEvent(ev, offset + from, b - 1 - from);
            } else {
              record(JSON.parse(decoder.decode(line.subarray(a, b))) as JsonlRecord, offset + a, b - a);
            }
          } catch {
            builder.badLines++;
            lastLineBad = true;
          }
          return;
        }
        if (startsWith(line, a, '{"constants"')) {
          const parsed = parseConstantsLine(decoder.decode(line.subarray(a, b)));
          if (parsed && Array.isArray((parsed as { events?: unknown }).events)) {
            single.file = parsed as WholeFile;
          } else if (parsed) {
            builder.setConstants((parsed as { constants: NetLogConstants }).constants ?? {});
          } else {
            builder.badLines++;
          }
          return;
        }
        // An event. It ends at the last closing brace; anything after is the separator
        // (`,`) or, on the final event, the end of the array (`],`).
        let end = b;
        while (end > a && line[end - 1] !== BRACE_CLOSE) {
          if (line[end - 1] === BRACKET_CLOSE) sawEventsClose = true;
          end--;
        }
        lastLineBad = false;
        if (end === a) {
          builder.badLines++;
          lastLineBad = true;
          return;
        }
        try {
          const ev = JSON.parse(decoder.decode(line.subarray(a, end))) as RawEvent | JsonlRecord;
          // A .jsonl record whose keys are in another order lands here; its "type" is a
          // word where an event's is a number.
          if (typeof ev.type === 'string') record(ev as JsonlRecord, offset + a, end - a);
          else builder.addEvent(ev as RawEvent, offset + a, end - a);
        } catch {
          builder.badLines++;
          lastLineBad = true;
        }
        return;
      }

      if (first === QUOTE && startsWith(line, a, '"polledData"')) {
        sawPolled = true;
        sawEventsClose = true;
        const text = decoder.decode(line.subarray(a, b));
        const value = text.slice(text.indexOf(':') + 1).trim();
        builder.polledData = tryJson(value) ?? tryJson(value.replace(/\}\s*$/, '')) ?? null;
        return;
      }

      if (first === BRACKET_CLOSE) sawEventsClose = true;
      // Anything else is structure: `"events": [`, the closing `}`.
    },
    (bytesRead) => {
      options.onProgress?.({ bytesRead, totalBytes: src.size, events: builder.eventCount, phase: 'reading' });
    },
  );

  if (single.file) {
    // The capture was on a single line. Lay it out one event per line and load that, so
    // events can still be fetched by position later.
    if (src.size > MAX_SINGLE_LINE) {
      throw new Error('This capture is saved as a single line and is too large to re-lay-out in memory.');
    }
    return loadCapture(memorySource(relayout(single.file)), options);
  }

  // A capture that stops mid-array, or a .jsonl without its "end" record, was cut short.
  // A bare event stream never has either, but then it has no constants line.
  builder.truncated = builder.sawConstants && !sawEventsClose && !sawPolled && builder.eventCount > 0;
  if (lastLineBad && builder.truncated) builder.badLines--;

  options.onProgress?.({ bytesRead: src.size, totalBytes: src.size, events: builder.eventCount, phase: 'indexing' });
  return builder.finish(src, now() - started);
}

function startsWith(line: Uint8Array, at: number, text: string): boolean {
  if (line.length - at < text.length) return false;
  for (let i = 0; i < text.length; i++) if (line[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The first line is `{"constants":{...},` — one closing brace short of valid JSON. */
function parseConstantsLine(text: string): object | null {
  const whole = tryJson(text);
  if (whole && typeof whole === 'object') return whole;
  const stripped = text.replace(/,\s*$/, '');
  const closed = tryJson(stripped + '}');
  if (closed && typeof closed === 'object') return closed;
  return null;
}

function relayout(file: WholeFile): Uint8Array[] {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  parts.push(enc.encode(`{"constants":${JSON.stringify(file.constants ?? {})},\n"events": [\n`));
  const events = file.events ?? [];
  // Encode in batches: one array entry per event would be millions of tiny buffers.
  let batch: string[] = [];
  for (let i = 0; i < events.length; i++) {
    batch.push(JSON.stringify(events[i]) + (i === events.length - 1 ? '],\n' : ',\n'));
    if (batch.length === 4096) {
      parts.push(enc.encode(batch.join('')));
      batch = [];
    }
  }
  if (batch.length) parts.push(enc.encode(batch.join('')));
  if (!events.length) parts.push(enc.encode('],\n'));
  parts.push(enc.encode(`"polledData": ${JSON.stringify(file.polledData ?? {})}}\n`));
  return parts;
}
