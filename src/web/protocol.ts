import type { AggregateResult } from '../core/aggregate';
import type { ConnectionRow } from '../core/connections';
import type { Finding } from '../core/findings';
import type { Redaction } from '../core/report';
import type { CaptureSummary, EventsPage, LoadProgress, RequestRow, StepNode } from '../core/types';
import type { CertInfo } from '../core/x509';

/** Messages between the page and the worker that holds the capture. */
export type WorkerRequest =
  | { id: number; op: 'load'; file: Blob; name: string }
  | { id: number; op: 'loadUrl'; url: string }
  | { id: number; op: 'tree'; index: number }
  | { id: number; op: 'events'; sourceIndex: number; from: number; to: number; limit: number }
  | { id: number; op: 'certificates'; sourceIndex: number }
  | { id: number; op: 'requestsUsing'; sourceIndex: number }
  | { id: number; op: 'aggregate'; indices: number[] }
  | { id: number; op: 'report'; redact: Redaction }
  | { id: number; op: 'digest'; redact: Redaction }
  | { id: number; op: 'trace'; index: number };

/** A capture-wide moment worth marking on timelines, such as the network changing. */
export interface Marker {
  /** ms since capture start */
  time: number;
  name: string;
}

export interface LoadResult {
  name: string;
  summary: CaptureSummary;
  requests: RequestRow[];
  connections: ConnectionRow[];
  findings: Finding[];
  markers: Marker[];
}

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string }
  | { id: -1; progress: LoadProgress };

export type { AggregateResult, CaptureSummary, CertInfo, ConnectionRow, EventsPage, Finding, LoadProgress, Redaction, RequestRow, StepNode };
