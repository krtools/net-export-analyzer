/** Random-access byte container. Implemented over a browser File/Blob, a Node file, or memory. */
export interface ByteSource {
  readonly size: number;
  /** Sequential read of the whole source. */
  chunks(): AsyncIterable<Uint8Array>;
  /** Random read, used to fetch event parameters on demand. */
  read(offset: number, length: number): Promise<Uint8Array>;
}

/**
 * Stages a request's wall-clock time is divided into. Order is display order.
 * `id` is stable and used in filters; `label` is what people see, `short` where space is tight.
 */
export const STAGES = [
  { id: 'blocked', label: 'Held by browser checks', short: 'Browser', hint: 'Extensions, policy checks or the page itself held the request before or after the network part.' },
  { id: 'cache', label: 'Disk cache', short: 'Cache', hint: 'Looking the response up in, or writing it to, the browser cache.' },
  { id: 'proxy', label: 'Proxy lookup', short: 'Proxy', hint: 'Working out which proxy (if any) to use for this URL.' },
  { id: 'queue', label: 'Getting a connection', short: 'Connection', hint: 'Waiting to be given a connection: queued behind other requests, racing HTTP/3 against HTTP/2, or setting up a connection in ways not broken out below.' },
  { id: 'dns', label: 'DNS lookup', short: 'DNS', hint: 'Turning the hostname into an IP address.' },
  { id: 'connect', label: 'TCP connect', short: 'TCP', hint: 'Opening the network connection to the server. Roughly one round trip.' },
  { id: 'tls', label: 'TLS handshake', short: 'TLS', hint: 'Agreeing encryption keys and checking the server certificate.' },
  { id: 'send', label: 'Sending request', short: 'Send', hint: 'Writing the request headers and body to the connection.' },
  { id: 'wait', label: 'Waiting for server', short: 'Server', hint: 'Request sent; waiting for the first bytes of the response.' },
  { id: 'download', label: 'Downloading', short: 'Download', hint: 'Receiving the response body.' },
  { id: 'other', label: 'Other', short: 'Other', hint: 'Time inside the request that no logged step accounts for.' },
] as const;

export type StageId = (typeof STAGES)[number]['id'];
export const STAGE_INDEX: Record<StageId, number> = Object.fromEntries(
  STAGES.map((s, i) => [s.id, i]),
) as Record<StageId, number>;

export interface CaptureSummary {
  fileSize: number;
  eventCount: number;
  sourceCount: number;
  requestCount: number;
  spanCount: number;
  /** Lines that looked like events but failed to parse. */
  badLines: number;
  /** True when the file ends without the closing bracket, e.g. the browser crashed mid-capture. */
  truncated: boolean;
  hasConstants: boolean;
  /** Unix epoch ms of the first event, when the capture carries a clock offset. */
  startWallClockMs: number | null;
  durationMs: number;
  clientName: string | null;
  clientVersion: string | null;
  osType: string | null;
  commandLine: string | null;
  captureMode: string | null;
  sourcesByType: { type: string; count: number }[];
  parseMs: number;
}

export interface RequestRow {
  /** Index into the request list, stable for the loaded capture. */
  index: number;
  /** Chrome's own id for the request source, as shown in other NetLog tools. */
  sourceId: number;
  url: string;
  host: string;
  path: string;
  method: string;
  status: number;
  /** 'h2', 'h3', 'http/1.1' or '' when unknown (e.g. served from cache). */
  protocol: string;
  /** Chrome net error name such as ERR_CONNECTION_RESET, or '' when none. */
  error: string;
  mime: string;
  bytes: number;
  priority: string;
  /** ms since capture start */
  start: number;
  /** ms */
  duration: number;
  /** True when the request was still running when the capture ended. */
  unfinished: boolean;
  /**
   * ms the request had already been running when the capture began, or 0. Its start
   * and duration here cover only the part inside the capture.
   */
  beforeCapture: number;
  /** ms per stage, same order as STAGES. */
  stages: number[];
}

export interface StepNode {
  /** Unique within one tree. */
  key: string;
  /**
   * source: a Chrome-side actor (a request, a connection attempt, a socket...).
   * span:   a step with a start and an end inside a source.
   * group:  a run of identical short steps folded into one row.
   */
  kind: 'source' | 'span' | 'group';
  /** Raw Chrome name: event type for spans, source type for sources. */
  name: string;
  sourceId: number;
  sourceIndex: number;
  /** ms since capture start, clipped to the request's lifetime for nodes below the root. */
  start: number;
  end: number;
  /** ms within the request's lifetime. */
  duration: number;
  /** ms not covered by any child. */
  self: number;
  /** Step never logged an end. */
  open: boolean;
  /** Net error name logged when the step ended, if any. */
  error: string;
  /** Short identifying text for sources: URL, host, address. */
  desc: string;
  /** Source also serves other requests in this capture. */
  shared: boolean;
  /** Source existed before this request started (e.g. a reused connection). */
  preexisting: boolean;
  /** Source carried on after this request ended. */
  outlives: boolean;
  /** Steps of this source that fall wholly outside this request's lifetime and are not shown. */
  hiddenSteps: number;
  /** For groups: how many steps were folded. */
  count: number;
  children: StepNode[];
}

export interface EventRow {
  index: number;
  /** ms since capture start */
  time: number;
  name: string;
  phase: 'begin' | 'end' | 'none';
  /** Raw params object from the capture, or null. */
  params: unknown;
}

export interface EventsPage {
  events: EventRow[];
  /** Total events of the source in the requested time range. */
  total: number;
}

export interface LoadProgress {
  bytesRead: number;
  totalBytes: number;
  events: number;
  phase: 'reading' | 'indexing';
}
