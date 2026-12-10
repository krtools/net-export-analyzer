import type { AggregateResult, CertInfo, EventsPage, LoadProgress, LoadResult, Redaction, StepNode, WorkerRequest, WorkerResponse } from './protocol';

// "?worker&inline" builds the worker into the main bundle and starts it from a blob: URL.
// That matters for the content security policy: a worker started from a blob inherits
// the page's policy, whereas one loaded from its own URL is governed only by that file's
// HTTP headers, which a static host such as GitHub Pages does not let us set. This
// worker holds the whole capture, so it must be covered.
import CaptureWorker from './worker.ts?worker&inline';

type Op = WorkerRequest extends infer R ? (R extends { id: number } ? Omit<R, 'id'> : never) : never;

/** Promise-based handle on the worker that parses and holds the capture. */
export class CaptureClient {
  private worker: Worker = new CaptureWorker();
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  onProgress: ((p: LoadProgress) => void) | null = null;

  constructor() {
    this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const msg = e.data;
      if ('progress' in msg) {
        this.onProgress?.(msg.progress);
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error));
    };
    this.worker.onerror = (e) => {
      for (const p of this.pending.values()) p.reject(new Error(e.message || 'The capture worker failed'));
      this.pending.clear();
    };
  }

  private call<T>(op: Op): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ id, ...op });
    });
  }

  load(file: File): Promise<LoadResult> {
    return this.call({ op: 'load', file, name: file.name });
  }

  loadUrl(url: string): Promise<LoadResult> {
    return this.call({ op: 'loadUrl', url });
  }

  tree(index: number): Promise<StepNode> {
    return this.call({ op: 'tree', index });
  }

  events(sourceIndex: number, from: number, to: number, limit = 1000): Promise<EventsPage> {
    return this.call({ op: 'events', sourceIndex, from, to, limit });
  }

  certificates(sourceIndex: number): Promise<CertInfo[]> {
    return this.call({ op: 'certificates', sourceIndex });
  }

  /** Indexes of the requests whose step tree includes this source. */
  requestsUsing(sourceIndex: number): Promise<number[]> {
    return this.call({ op: 'requestsUsing', sourceIndex });
  }

  aggregate(indices: number[]): Promise<AggregateResult> {
    return this.call({ op: 'aggregate', indices });
  }

  report(redact: Redaction): Promise<string> {
    return this.call({ op: 'report', redact });
  }

  digest(redact: Redaction): Promise<string> {
    return this.call({ op: 'digest', redact });
  }

  trace(index: number): Promise<string> {
    return this.call({ op: 'trace', index });
  }

  dispose(): void {
    this.worker.terminate();
  }
}
