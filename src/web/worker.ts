/// <reference lib="webworker" />
import { buildAggregate } from '../core/aggregate';
import type { Capture } from '../core/capture';
import { buildConnections, connectionCertificates } from '../core/connections';
import { analyze } from '../core/findings';
import { loadCapture } from '../core/parser';
import { buildDigest, markdownReport } from '../core/report';
import { requestTrace } from '../core/trace';
import type { ByteSource, LoadProgress } from '../core/types';
import type { LoadResult, Marker, WorkerRequest, WorkerResponse } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

let capture: Capture | null = null;
let captureName = '';

const MARKER_EVENTS = ['NETWORK_CHANGED', 'NETWORK_IP_ADDRESSES_CHANGED', 'NETWORK_CONNECTIVITY_CHANGED', 'DNS_CONFIG_CHANGED'];

function markers(c: Capture): Marker[] {
  const out: Marker[] = [];
  const seen = new Set<string>();
  for (const [name, events] of c.collectEvents(MARKER_EVENTS)) {
    for (const e of events) {
      const time = c.rel(c.d.time[e]);
      const key = `${name}@${Math.round(time / 50)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ time, name });
    }
  }
  return out.sort((a, b) => a.time - b.time);
}

function blobSource(blob: Blob): ByteSource {
  return {
    size: blob.size,
    async *chunks() {
      const reader = blob.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        yield value;
      }
    },
    async read(offset, length) {
      return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
    },
  };
}

/** Gzip is unpacked to a Blob first so events can still be read back by position. */
async function maybeGunzip(blob: Blob): Promise<Blob> {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (head[0] !== 0x1f || head[1] !== 0x8b) return blob;
  return new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
}

async function load(blob: Blob, name: string): Promise<LoadResult> {
  capture = null;
  const plain = await maybeGunzip(blob);
  let lastPost = 0;
  const onProgress = (p: LoadProgress) => {
    const now = performance.now();
    if (p.phase === 'reading' && now - lastPost < 80) return;
    lastPost = now;
    self.postMessage({ id: -1, progress: p } satisfies WorkerResponse);
  };
  capture = await loadCapture(blobSource(plain), { onProgress, now: () => performance.now() });
  captureName = name;
  const connections = buildConnections(capture);
  return {
    name,
    summary: capture.summary(),
    requests: capture.requests(),
    connections,
    findings: analyze(capture, connections),
    markers: markers(capture),
  };
}

async function handle(msg: WorkerRequest): Promise<unknown> {
  switch (msg.op) {
    case 'load':
      return load(msg.file, msg.name);
    case 'loadUrl': {
      const res = await fetch(msg.url);
      if (!res.ok) throw new Error(`Could not fetch ${msg.url}: HTTP ${res.status}`);
      return load(await res.blob(), msg.url.split('/').pop() || msg.url);
    }
  }
  if (!capture) throw new Error('No capture loaded');
  switch (msg.op) {
    case 'tree':
      return capture.requestTree(msg.index);
    case 'events':
      return capture.events(msg.sourceIndex, msg.from, msg.to, msg.limit);
    case 'certificates':
      return connectionCertificates(capture, msg.sourceIndex);
    case 'requestsUsing':
      return capture.requestsUsing(msg.sourceIndex);
    case 'aggregate':
      return buildAggregate(capture, msg.indices);
    case 'report':
      return markdownReport(capture, { redact: msg.redact, fileName: captureName });
    case 'digest':
      return JSON.stringify(buildDigest(capture, { redact: msg.redact }), null, 1) + '\n';
    case 'trace':
      return requestTrace(capture, msg.index);
  }
}

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
  handle(msg).then(
    (result) => self.postMessage({ id: msg.id, ok: true, result } satisfies WorkerResponse),
    (err: unknown) =>
      self.postMessage({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) } satisfies WorkerResponse),
  );
};
