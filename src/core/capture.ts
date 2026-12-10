import { classifyEventType, sourceRank, SINGLETON_RANK, UNKNOWN_RANK } from './classify';
import {
  STAGES,
  STAGE_INDEX,
  type ByteSource,
  type CaptureSummary,
  type EventRow,
  type EventsPage,
  type RequestRow,
  type StepNode,
} from './types';

export interface NetLogConstants {
  logEventTypes?: Record<string, number>;
  logSourceType?: Record<string, number>;
  logEventPhase?: Record<string, number>;
  netError?: Record<string, number>;
  timeTickOffset?: number | string;
  logCaptureMode?: unknown;
  clientInfo?: { name?: string; version?: string; os_type?: string; command_line?: string };
  [key: string]: unknown;
}

export interface RawEvent {
  time: string | number;
  type: number;
  phase: number;
  source: { id: number; type: number; start_time?: string };
  params?: Record<string, unknown>;
}

const NSTAGE = STAGES.length;
const NPRIO = 10;
const DESC_KEYS = ['url', 'original_url', 'host', 'address', 'group_id', 'origin'] as const;
const MAX_TREE_NODES = 40_000;
const MAX_DESCENDANTS = 2_000;
const GROUP_RUN = 6;

/**
 * Details picked out of event parameters while the file streams past, for the few event
 * types the connection and TLS analysis needs. Everything else stays in the file.
 */
export interface SourceFacts {
  tlsVersion?: string;
  cipherSuite?: number;
  resumed?: boolean;
  nextProto?: string;
  keyGroup?: number;
  ech?: boolean;
  /** Tick time the first TLS hello was sent, and the first reply after it. */
  helloSent?: number;
  firstReply?: number;
  clientHellos?: number;
  handshakeError?: number;
  clientCertRequested?: boolean;
  /** Event index of the certificates the server sent. */
  certsEvent?: number;
  /** Event index of the certificate check's start, which also carries the chain. */
  certJobEvent?: number;
  certHost?: string;
  knownRoot?: boolean;
  additionalTrustAnchor?: boolean;
  certStatus?: number;
  certError?: number;
  closeReason?: string;
  host?: string;
  goaways?: number;
  quicError?: number;
  closedByPeer?: boolean;
  echRestarts?: number;
}

const FACT_ROLES: Record<string, number> = {
  SSL_CONNECT: 1,
  SSL_HANDSHAKE_MESSAGE_SENT: 2,
  SSL_HANDSHAKE_MESSAGE_RECEIVED: 3,
  SSL_HANDSHAKE_ERROR: 4,
  SSL_CLIENT_CERT_REQUESTED: 5,
  SSL_CERTIFICATES_RECEIVED: 6,
  CERT_VERIFIER_JOB: 7,
  SOCKET_POOL_CLOSING_SOCKET: 8,
  HTTP2_SESSION: 9,
  HTTP2_SESSION_CLOSE: 10,
  QUIC_SESSION: 11,
  QUIC_SESSION_CLOSED: 12,
  HTTP2_SESSION_RECV_GOAWAY: 13,
  SSL_CONNECT_JOB_RESTART_WITH_ECH_CONFIG_LIST: 14,
};

interface RequestInfo {
  url: string;
  method: string;
  priority: string;
  status: number;
  mime: string;
  protocol: string;
  error: number;
  netBytes: number;
  decodedBytes: number;
}

function grow<T extends Float64Array | Uint32Array | Uint16Array | Uint8Array | Int32Array>(arr: T, need: number): T {
  if (need <= arr.length) return arr;
  const next = new (arr.constructor as new (n: number) => T)(Math.max(need, arr.length * 2));
  next.set(arr as never);
  return next;
}

function invert(table: Record<string, number> | undefined): string[] {
  const out: string[] = [];
  if (table) for (const [name, id] of Object.entries(table)) out[id] = name;
  return out;
}

/** Accumulates events during the streaming pass, then builds the queryable Capture. */
export class CaptureBuilder {
  private n = 0;
  private time = new Float64Array(1 << 16);
  private type = new Uint16Array(1 << 16);
  private phase = new Uint8Array(1 << 16);
  private src = new Uint32Array(1 << 16);
  private off = new Float64Array(1 << 16);
  private len = new Uint32Array(1 << 16);
  private err = new Int32Array(1 << 16);

  private constants: NetLogConstants = {};
  private hasConstants = false;
  private eventTypeNames: string[] = [];
  private sourceTypeNames: string[] = [];
  private phaseBegin = 1;
  private phaseEnd = 2;

  private idToIndex = new Map<number, number>();
  private srcId: number[] = [];
  private srcType: number[] = [];
  private srcCount: number[] = [];
  private srcFirst: number[] = [];
  private srcLast: number[] = [];
  private srcFirstEv: number[] = [];
  private srcDesc: string[] = [];
  private srcDescRank: number[] = [];

  private edgeFrom: number[] = [];
  private edgeTo: number[] = [];
  private edgeEv: number[] = [];

  private urlRequestType = -1;
  /** Per event type id: 1 response headers, 2 h2 send, 3 h3 send, 4 h1 send, 5 net bytes, 6 decoded bytes. */
  private reqRole = new Uint8Array(0);
  private requests = new Map<number, RequestInfo>();
  private factRole = new Uint8Array(0);
  private facts = new Map<number, SourceFacts>();

  badLines = 0;
  truncated = false;
  polledData: unknown = null;

  get eventCount(): number {
    return this.n;
  }

  get sawConstants(): boolean {
    return this.hasConstants;
  }

  setConstants(c: NetLogConstants): void {
    this.constants = c;
    this.hasConstants = true;
    this.eventTypeNames = invert(c.logEventTypes);
    this.sourceTypeNames = invert(c.logSourceType);
    this.phaseBegin = c.logEventPhase?.PHASE_BEGIN ?? 1;
    this.phaseEnd = c.logEventPhase?.PHASE_END ?? 2;
    this.urlRequestType = c.logSourceType?.URL_REQUEST ?? -1;
    this.reqRole = new Uint8Array(this.eventTypeNames.length + 1);
    this.factRole = new Uint8Array(this.eventTypeNames.length + 1);
    this.eventTypeNames.forEach((name, id) => {
      if (name && FACT_ROLES[name]) this.factRole[id] = FACT_ROLES[name];
    });
    this.eventTypeNames.forEach((name, id) => {
      if (!name) return;
      if (name === 'HTTP_TRANSACTION_READ_RESPONSE_HEADERS') this.reqRole[id] = 1;
      else if (name.endsWith('HTTP2_SEND_REQUEST_HEADERS')) this.reqRole[id] = 2;
      else if (name.endsWith('QUIC_SEND_REQUEST_HEADERS')) this.reqRole[id] = 3;
      else if (name === 'HTTP_TRANSACTION_SEND_REQUEST_HEADERS') this.reqRole[id] = 4;
      else if (name === 'URL_REQUEST_JOB_BYTES_READ') this.reqRole[id] = 5;
      else if (name === 'URL_REQUEST_JOB_FILTERED_BYTES_READ') this.reqRole[id] = 6;
    });
  }

  private sourceIndex(id: number, type: number): number {
    let i = this.idToIndex.get(id);
    if (i === undefined) {
      i = this.srcId.length;
      this.idToIndex.set(id, i);
      this.srcId.push(id);
      this.srcType.push(type);
      this.srcCount.push(0);
      this.srcFirst.push(NaN);
      this.srcLast.push(NaN);
      this.srcFirstEv.push(-1);
      this.srcDesc.push('');
      this.srcDescRank.push(DESC_KEYS.length);
    }
    return i;
  }

  addEvent(ev: RawEvent, offset: number, length: number): void {
    const source = ev.source;
    if (!source || typeof source.id !== 'number') {
      this.badLines++;
      return;
    }
    const i = this.n++;
    if (i >= this.time.length) {
      this.time = grow(this.time, i + 1);
      this.type = grow(this.type, i + 1);
      this.phase = grow(this.phase, i + 1);
      this.src = grow(this.src, i + 1);
      this.off = grow(this.off, i + 1);
      this.len = grow(this.len, i + 1);
      this.err = grow(this.err, i + 1);
    }
    const s = this.sourceIndex(source.id, source.type);
    const t = +ev.time;
    this.time[i] = t;
    this.type[i] = ev.type;
    this.phase[i] = ev.phase;
    this.src[i] = s;
    this.off[i] = offset;
    this.len[i] = length;

    if (this.srcCount[s]++ === 0) {
      this.srcFirst[s] = t;
      this.srcFirstEv[s] = i;
      this.srcType[s] = source.type;
    }
    this.srcLast[s] = t;

    const p = ev.params;
    const role = this.factRole[ev.type];
    if (role) this.addFact(s, role, ev.phase, t, i, p);
    if (!p) return;

    const dep = p.source_dependency as { id?: unknown; type?: unknown } | undefined;
    if (dep && typeof dep.id === 'number') {
      this.edgeFrom.push(s);
      this.edgeTo.push(this.sourceIndex(dep.id, typeof dep.type === 'number' ? dep.type : -1));
      this.edgeEv.push(i);
    }

    const ne = p.net_error;
    if (typeof ne === 'number' && ne < 0) this.err[i] = ne;

    let rank = this.srcDescRank[s];
    if (rank > 0) {
      for (let k = 0; k < rank; k++) {
        const v = p[DESC_KEYS[k]];
        if (typeof v === 'string' && v) {
          this.srcDesc[s] = v;
          this.srcDescRank[s] = rank = k;
          break;
        }
      }
    }

    if (source.type === this.urlRequestType) this.addRequestParams(s, ev.type, p);
  }

  private addFact(s: number, role: number, phase: number, t: number, eventIndex: number, p: Record<string, unknown> | undefined): void {
    let f = this.facts.get(s);
    if (!f) this.facts.set(s, (f = {}));
    const str = (k: string) => (p && typeof p[k] === 'string' ? (p[k] as string) : undefined);
    const num = (k: string) => (p && typeof p[k] === 'number' ? (p[k] as number) : undefined);
    const bool = (k: string) => (p && typeof p[k] === 'boolean' ? (p[k] as boolean) : undefined);
    switch (role) {
      case 1: // SSL_CONNECT
        if (phase === this.phaseEnd && p) {
          f.tlsVersion = str('version') ?? f.tlsVersion;
          f.cipherSuite = num('cipher_suite') ?? f.cipherSuite;
          f.resumed = bool('is_resumed') ?? f.resumed;
          f.nextProto = str('next_proto') ?? f.nextProto;
          f.keyGroup = num('key_exchange_group') ?? f.keyGroup;
          f.ech = bool('encrypted_client_hello') ?? f.ech;
          const ne = num('net_error');
          if (ne !== undefined && ne < 0) f.handshakeError = ne;
        }
        break;
      case 2: // handshake message sent
        if (num('type') === 1) {
          f.clientHellos = (f.clientHellos ?? 0) + 1;
          if (f.helloSent === undefined) f.helloSent = t;
        }
        break;
      case 3: // handshake message received
        if (f.helloSent !== undefined && f.firstReply === undefined) f.firstReply = t;
        break;
      case 4: {
        const ne = num('net_error');
        if (ne !== undefined && ne < 0) f.handshakeError = ne;
        break;
      }
      case 5:
        f.clientCertRequested = true;
        break;
      case 6:
        if (f.certsEvent === undefined) f.certsEvent = eventIndex;
        break;
      case 7: // CERT_VERIFIER_JOB
        if (phase === this.phaseBegin) {
          f.certHost = str('host') ?? f.certHost;
          f.certJobEvent = eventIndex;
        } else if (phase === this.phaseEnd && p) {
          f.knownRoot = bool('is_issued_by_known_root');
          f.additionalTrustAnchor = bool('is_issued_by_additional_trust_anchor');
          f.certStatus = num('cert_status');
          const ne = num('net_error');
          if (ne !== undefined && ne < 0) f.certError = ne;
        }
        break;
      case 8:
        f.closeReason = str('reason') ?? f.closeReason;
        break;
      case 9:
      case 11:
        if (phase === this.phaseBegin) f.host = str('host') ?? f.host;
        break;
      case 10:
        f.closeReason = str('description') ?? f.closeReason;
        break;
      case 12:
        f.closeReason = str('details') ?? f.closeReason;
        f.quicError = num('quic_error');
        f.closedByPeer = bool('from_peer');
        break;
      case 13:
        f.goaways = (f.goaways ?? 0) + 1;
        break;
      case 14:
        f.echRestarts = (f.echRestarts ?? 0) + 1;
        break;
    }
  }

  private addRequestParams(s: number, type: number, p: Record<string, unknown>): void {
    let r = this.requests.get(s);
    if (!r) {
      r = { url: '', method: '', priority: '', status: 0, mime: '', protocol: '', error: 0, netBytes: 0, decodedBytes: 0 };
      this.requests.set(s, r);
    }
    if (!r.url && typeof p.url === 'string') r.url = p.url;
    if (!r.method && typeof p.method === 'string') r.method = p.method;
    if (typeof p.priority === 'string') r.priority = p.priority;
    if (typeof p.net_error === 'number' && p.net_error < 0) r.error = p.net_error;
    switch (this.reqRole[type]) {
      case 1: {
        const headers = p.headers;
        if (Array.isArray(headers) && typeof headers[0] === 'string') {
          const m = /^HTTP\/[\d.]+ (\d{3})/.exec(headers[0]);
          if (m) r.status = +m[1];
          r.mime = '';
          for (let k = 1; k < headers.length; k++) {
            const h = headers[k];
            if (typeof h === 'string' && h.length > 13 && h.slice(0, 13).toLowerCase() === 'content-type:') {
              r.mime = h.slice(13).split(';')[0].trim();
              break;
            }
          }
        }
        break;
      }
      case 2:
        r.protocol = 'h2';
        break;
      case 3:
        r.protocol = 'h3';
        break;
      case 4:
        r.protocol = 'http/1.1';
        break;
      case 5:
        if (typeof p.byte_count === 'number') r.netBytes += p.byte_count;
        break;
      case 6:
        if (typeof p.byte_count === 'number') r.decodedBytes += p.byte_count;
        break;
    }
  }

  finish(source: ByteSource, parseMs: number): Capture {
    const n = this.n;
    const nSrc = this.srcId.length;
    const { time, type, phase, src } = this;

    // ---- things that were already under way when the capture began ----
    // When logging starts from chrome://net-export, the browser first writes one "alive"
    // marker for every request and WebSocket that already exists, stamped with the time
    // it was created, which can be hours earlier. Nothing else is known about that
    // earlier period, so those markers are moved to the moment the capture really
    // starts and the head start is remembered separately. Without this a 16-second
    // capture looks 15 hours long.
    const srcBefore = new Float64Array(nSrc);
    {
      const alive = this.eventTypeNames.map((name) => !!name && name.endsWith('_ALIVE'));
      let lead = 0;
      while (lead < n && phase[lead] === this.phaseBegin && alive[type[lead]]) lead++;
      if (lead > 0 && lead < n) {
        const startTick = time[lead];
        let earliest = startTick;
        for (let i = 0; i < lead; i++) if (time[i] < earliest) earliest = time[i];
        // A capture taken from browser start-up also opens with "alive" markers, a few
        // milliseconds apart. Only a real head start counts.
        if (startTick - earliest >= 1000) {
          for (let i = 0; i < lead; i++) {
            if (time[i] >= startTick) continue;
            const s = src[i];
            srcBefore[s] = Math.max(srcBefore[s], startTick - time[i]);
            time[i] = startTick;
            if (this.srcFirst[s] < startTick) this.srcFirst[s] = startTick;
            if (this.srcLast[s] < startTick) this.srcLast[s] = startTick;
          }
        }
      }
    }

    // ---- events grouped by source (file order is kept within a source) ----
    const srcEvStart = new Uint32Array(nSrc + 1);
    for (let i = 0; i < n; i++) srcEvStart[src[i] + 1]++;
    for (let s = 0; s < nSrc; s++) srcEvStart[s + 1] += srcEvStart[s];
    const srcEvIdx = new Uint32Array(n);
    const cursor = srcEvStart.slice(0, nSrc);
    for (let i = 0; i < n; i++) srcEvIdx[cursor[src[i]]++] = i;

    // ---- pair BEGIN/END into spans ----
    let nSpan = 0;
    for (let i = 0; i < n; i++) if (phase[i] === this.phaseBegin) nSpan++;
    const sStart = new Float64Array(nSpan);
    const sEnd = new Float64Array(nSpan);
    const sType = new Uint16Array(nSpan);
    const sParent = new Int32Array(nSpan);
    const sBeginEv = new Uint32Array(nSpan);
    const sEndEv = new Int32Array(nSpan);
    const sErr = new Int32Array(nSpan);
    const srcSpanStart = new Uint32Array(nSrc + 1);

    const typeClass = this.eventTypeNames.map((name) => (name ? classifyEventType(name) : null));
    const stageSpanStart = new Uint32Array(nSrc + 1);
    const stageSpans: number[] = [];

    let k = 0;
    const stack: number[] = [];
    for (let s = 0; s < nSrc; s++) {
      srcSpanStart[s] = k;
      stageSpanStart[s] = stageSpans.length;
      stack.length = 0;
      for (let e = srcEvStart[s]; e < srcEvStart[s + 1]; e++) {
        const i = srcEvIdx[e];
        const ph = phase[i];
        if (ph === this.phaseBegin) {
          sStart[k] = time[i];
          sEnd[k] = NaN;
          sType[k] = type[i];
          sParent[k] = stack.length ? stack[stack.length - 1] : -1;
          sBeginEv[k] = i;
          sEndEv[k] = -1;
          sErr[k] = this.err[i];
          stack.push(k);
          if (typeClass[type[i]]) stageSpans.push(k);
          k++;
        } else if (ph === this.phaseEnd) {
          // Chrome does not always close steps in strict nesting order, so close the
          // matching one wherever it sits and leave the others open.
          for (let j = stack.length - 1; j >= 0; j--) {
            const sp = stack[j];
            if (sType[sp] === type[i]) {
              sEnd[sp] = time[i];
              sEndEv[sp] = i;
              if (this.err[i]) sErr[sp] = this.err[i];
              stack.splice(j, 1);
              break;
            }
          }
        }
      }
      // Steps that never ended run to the last thing the source logged.
      for (const sp of stack) sEnd[sp] = this.srcLast[s];
    }
    srcSpanStart[nSrc] = k;
    stageSpanStart[nSrc] = stageSpans.length;

    // ---- orient source links into parent -> child ----
    const rank = this.srcType.map((t) => sourceRank(this.sourceTypeNames[t] ?? ''));
    const pairParentEv = new Map<number, number>();
    const pairChildEv = new Map<number, number>();
    for (let e = 0; e < this.edgeFrom.length; e++) {
      const a = this.edgeFrom[e];
      const b = this.edgeTo[e];
      if (a === b) continue;
      const ra = rank[a];
      const rb = rank[b];
      if (ra === SINGLETON_RANK || rb === SINGLETON_RANK) continue;
      let parent: number;
      let child: number;
      if (ra < rb) {
        parent = a;
        child = b;
      } else if (ra > rb) {
        parent = b;
        child = a;
      } else if (ra === UNKNOWN_RANK) {
        parent = a;
        child = b;
      } else {
        continue;
      }
      const key = parent * nSrc + child;
      // For each pair remember the first time each end logged the link (-1 = never).
      const mine = parent === a ? pairParentEv : pairChildEv;
      const theirs = parent === a ? pairChildEv : pairParentEv;
      const cur = mine.get(key);
      if (cur === undefined || cur < 0) mine.set(key, this.edgeEv[e]);
      if (!theirs.has(key)) theirs.set(key, -1);
    }
    const childStart = new Uint32Array(nSrc + 1);
    for (const key of pairParentEv.keys()) childStart[Math.floor(key / nSrc) + 1]++;
    for (let s = 0; s < nSrc; s++) childStart[s + 1] += childStart[s];
    const nPair = pairParentEv.size;
    const childIdx = new Uint32Array(nPair);
    const childParentEv = new Int32Array(nPair);
    const childChildEv = new Int32Array(nPair);
    const ccur = childStart.slice(0, nSrc);
    for (const [key, pev] of pairParentEv) {
      const parent = Math.floor(key / nSrc);
      const at = ccur[parent]++;
      childIdx[at] = key - parent * nSrc;
      childParentEv[at] = pev;
      childChildEv[at] = pairChildEv.get(key) ?? -1;
    }

    return new Capture({
      source,
      n,
      time: time.subarray(0, n),
      type: type.subarray(0, n),
      phase: phase.subarray(0, n),
      src: src.subarray(0, n),
      off: this.off.subarray(0, n),
      len: this.len.subarray(0, n),
      constants: this.constants,
      hasConstants: this.hasConstants,
      eventTypeNames: this.eventTypeNames,
      sourceTypeNames: this.sourceTypeNames,
      phaseBegin: this.phaseBegin,
      phaseEnd: this.phaseEnd,
      srcId: this.srcId,
      srcType: this.srcType,
      srcCount: this.srcCount,
      srcFirst: this.srcFirst,
      srcLast: this.srcLast,
      srcFirstEv: this.srcFirstEv,
      srcDesc: this.srcDesc,
      srcBefore,
      srcRank: rank,
      srcEvStart,
      srcEvIdx,
      sStart,
      sEnd,
      sType,
      sParent,
      sBeginEv,
      sEndEv,
      sErr,
      srcSpanStart,
      stageSpanStart,
      stageSpans: Uint32Array.from(stageSpans),
      typeClass,
      childStart,
      childIdx,
      childParentEv,
      childChildEv,
      requests: this.requests,
      facts: this.facts,
      urlRequestType: this.urlRequestType,
      badLines: this.badLines,
      truncated: this.truncated,
      polledData: this.polledData,
      parseMs,
    });
  }
}

export interface CaptureData {
  source: ByteSource;
  n: number;
  time: Float64Array;
  type: Uint16Array;
  phase: Uint8Array;
  /** Source index of each event. */
  src: Uint32Array;
  off: Float64Array;
  len: Uint32Array;
  constants: NetLogConstants;
  hasConstants: boolean;
  eventTypeNames: string[];
  sourceTypeNames: string[];
  phaseBegin: number;
  phaseEnd: number;
  srcId: number[];
  srcType: number[];
  srcCount: number[];
  srcFirst: number[];
  srcLast: number[];
  srcFirstEv: number[];
  srcDesc: string[];
  /** ms a source had already existed when the capture began; 0 for everything started during it. */
  srcBefore: Float64Array;
  srcRank: number[];
  srcEvStart: Uint32Array;
  srcEvIdx: Uint32Array;
  sStart: Float64Array;
  sEnd: Float64Array;
  sType: Uint16Array;
  sParent: Int32Array;
  sBeginEv: Uint32Array;
  sEndEv: Int32Array;
  sErr: Int32Array;
  srcSpanStart: Uint32Array;
  stageSpanStart: Uint32Array;
  stageSpans: Uint32Array;
  typeClass: ({ stage: number; priority: number } | null)[];
  childStart: Uint32Array;
  childIdx: Uint32Array;
  childParentEv: Int32Array;
  childChildEv: Int32Array;
  requests: Map<number, RequestInfo>;
  facts: Map<number, SourceFacts>;
  urlRequestType: number;
  badLines: number;
  truncated: boolean;
  polledData: unknown;
  parseMs: number;
}

/** A loaded capture: compact index in memory, event parameters read from the file on demand. */
export class Capture {
  /** The index itself, for the analysis modules in this folder. Treat as read-only. */
  readonly d: CaptureData;
  /** Tick time of the first event; times handed out by this class are relative to it. */
  readonly t0: number;
  private tEnd: number;
  private netErrorNames = new Map<number, string>();
  /** Source indexes of requests, ordered by start time. */
  private reqSrc: number[] = [];
  private reqRows: RequestRow[] = [];
  /** How many request trees each source appears in. */
  private srcReqCount: Uint32Array;
  /** Which requests each source appears under (CSR layout). */
  private srcReqStart = new Uint32Array(0);
  private srcReqIdx = new Uint32Array(0);
  private pairSrc: number[] = [];
  private pairReq: number[] = [];

  constructor(d: CaptureData) {
    this.d = d;
    let t0 = Infinity;
    let tEnd = -Infinity;
    for (let i = 0; i < d.n; i++) {
      const t = d.time[i];
      if (t < t0) t0 = t;
      if (t > tEnd) tEnd = t;
    }
    this.t0 = d.n ? t0 : 0;
    this.tEnd = d.n ? tEnd : 0;
    for (const [name, code] of Object.entries(d.constants.netError ?? {})) {
      this.netErrorNames.set(code, name.startsWith('ERR_') ? name : `ERR_${name}`);
    }
    this.srcReqCount = new Uint32Array(d.srcId.length);
    this.buildRequests();
  }

  eventTypeName(id: number): string {
    return this.d.eventTypeNames[id] ?? `EVENT_TYPE_${id}`;
  }

  sourceTypeName(id: number): string {
    return this.d.sourceTypeNames[id] ?? `SOURCE_TYPE_${id}`;
  }

  netErrorName(code: number): string {
    if (!code) return '';
    return this.netErrorNames.get(code) ?? `ERR_${-code}`;
  }

  get constants(): NetLogConstants {
    return this.d.constants;
  }

  get polledData(): unknown {
    return this.d.polledData;
  }

  summary(): CaptureSummary {
    const d = this.d;
    const counts = new Map<string, number>();
    for (let s = 0; s < d.srcId.length; s++) {
      if (!d.srcCount[s]) continue;
      const name = this.sourceTypeName(d.srcType[s]);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const offset = Number(d.constants.timeTickOffset);
    const mode = d.constants.logCaptureMode;
    const info = d.constants.clientInfo ?? {};
    return {
      fileSize: d.source.size,
      eventCount: d.n,
      sourceCount: counts.size ? [...counts.values()].reduce((a, b) => a + b, 0) : 0,
      requestCount: this.reqRows.length,
      spanCount: d.sStart.length,
      badLines: d.badLines,
      truncated: d.truncated,
      hasConstants: d.hasConstants,
      startWallClockMs: Number.isFinite(offset) && d.n ? offset + this.t0 : null,
      durationMs: this.tEnd - this.t0,
      clientName: info.name ?? null,
      clientVersion: info.version ?? null,
      osType: info.os_type ?? null,
      commandLine: info.command_line ?? null,
      captureMode: typeof mode === 'string' ? mode : null,
      sourcesByType: [...counts.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
      parseMs: d.parseMs,
    };
  }

  requests(): RequestRow[] {
    return this.reqRows;
  }

  // ------------------------------------------------------------------ requests

  private buildRequests(): void {
    const d = this.d;
    const list: number[] = [];
    for (let s = 0; s < d.srcId.length; s++) {
      if (d.srcType[s] === d.urlRequestType && d.srcCount[s] > 0) list.push(s);
    }
    list.sort((a, b) => d.srcFirst[a] - d.srcFirst[b] || d.srcFirstEv[a] - d.srcFirstEv[b]);
    this.reqSrc = list;

    const stamp = new Uint32Array(d.srcId.length);
    const stages = new Float64Array(NSTAGE);
    const aliveType = d.constants.logEventTypes?.REQUEST_ALIVE ?? -1;
    const stillRunning = (s: number) => {
      for (let sp = d.srcSpanStart[s]; sp < d.srcSpanStart[s + 1]; sp++) {
        if (d.sType[sp] === aliveType) return d.sEndEv[sp] === -1;
      }
      return false;
    };

    this.reqRows = list.map((s, index) => {
      const info = d.requests.get(s);
      this.computeStages(s, stamp, index + 1, stages);
      const url = info?.url || d.srcDesc[s] || '';
      let host = '';
      let path = url;
      const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/i.exec(url);
      if (m) {
        host = m[2];
        path = m[3] || '/';
      }
      const start = d.srcFirst[s] - this.t0;
      return {
        index,
        sourceId: d.srcId[s],
        url,
        host,
        path,
        method: info?.method ?? '',
        status: info?.status ?? 0,
        protocol: info?.protocol ?? '',
        error: this.netErrorName(info?.error ?? 0),
        mime: info?.mime ?? '',
        bytes: info ? info.netBytes || info.decodedBytes : 0,
        priority: info?.priority ?? '',
        start,
        duration: d.srcLast[s] - d.srcFirst[s],
        unfinished: stillRunning(s),
        beforeCapture: d.srcBefore[s],
        stages: Array.from(stages),
      };
    });
    this.buildSourceRequestIndex();
  }

  private buildSourceRequestIndex(): void {
    const nSrc = this.d.srcId.length;
    const start = new Uint32Array(nSrc + 1);
    for (const s of this.pairSrc) start[s + 1]++;
    for (let s = 0; s < nSrc; s++) start[s + 1] += start[s];
    const idx = new Uint32Array(this.pairSrc.length);
    const cur = start.slice(0, nSrc);
    for (let i = 0; i < this.pairSrc.length; i++) idx[cur[this.pairSrc[i]]++] = this.pairReq[i];
    this.srcReqStart = start;
    this.srcReqIdx = idx;
    this.pairSrc = [];
    this.pairReq = [];
  }

  /** Requests whose step tree includes this source, in start order. */
  requestsUsing(sourceIndex: number): number[] {
    const out: number[] = [];
    for (let i = this.srcReqStart[sourceIndex]; i < this.srcReqStart[sourceIndex + 1]; i++) out.push(this.srcReqIdx[i]);
    return out;
  }

  requestSourceIndex(requestIndex: number): number {
    return this.reqSrc[requestIndex];
  }

  /** Request index for a request's source index, or -1. */
  requestOfSource(sourceIndex: number): number {
    this.srcToReq ??= new Map(this.reqSrc.map((s, i) => [s, i]));
    return this.srcToReq.get(sourceIndex) ?? -1;
  }

  private srcToReq: Map<number, number> | null = null;

  /**
   * Splits a request's lifetime across stages. Every classified step in the request and
   * in the connection work done for it paints its interval; where steps overlap the most
   * specific one wins; what nothing paints is "other".
   */
  private computeStages(root: number, stamp: Uint32Array, stampValue: number, out: Float64Array): void {
    const d = this.d;
    out.fill(0);
    const rs = d.srcFirst[root];
    const re = d.srcLast[root];
    if (!(re > rs)) return;

    const ivStart: number[] = [];
    const ivEnd: number[] = [];
    const ivCell: number[] = [];
    const add = (a: number, b: number, stage: number, priority: number) => {
      if (a < rs) a = rs;
      if (b > re) b = re;
      if (b > a) {
        ivStart.push(a);
        ivEnd.push(b);
        ivCell.push(priority * NSTAGE + stage);
      }
    };

    // Windows during which the request was waiting to be handed a connection. Work done
    // by connection sources only counts inside these: a shared connection keeps doing
    // things for other requests the rest of the time.
    const winStart: number[] = [];
    const winEnd: number[] = [];
    let headersEnd = NaN;
    const waitStage = STAGE_INDEX.wait;
    const streamRequestType = d.constants.logEventTypes?.HTTP_STREAM_REQUEST ?? -1;

    for (let q = d.stageSpanStart[root]; q < d.stageSpanStart[root + 1]; q++) {
      const sp = d.stageSpans[q];
      const cls = d.typeClass[d.sType[sp]]!;
      add(d.sStart[sp], d.sEnd[sp], cls.stage, cls.priority);
      if (d.sType[sp] === streamRequestType) {
        winStart.push(d.sStart[sp]);
        winEnd.push(d.sEnd[sp]);
      }
      if (cls.stage === waitStage && d.sEndEv[sp] !== -1) headersEnd = d.sEnd[sp];
    }
    if (!Number.isNaN(headersEnd)) add(headersEnd, re, STAGE_INDEX.download, 1);

    stamp[root] = stampValue;
    if (winStart.length) {
      const todo = [root];
      let seen = 0;
      while (todo.length && seen < MAX_DESCENDANTS) {
        const s = todo.pop()!;
        for (let c = d.childStart[s]; c < d.childStart[s + 1]; c++) {
          const child = d.childIdx[c];
          if (stamp[child] === stampValue || !d.srcCount[child]) continue;
          if (d.srcFirst[child] > re || d.srcLast[child] < rs) continue;
          stamp[child] = stampValue;
          this.srcReqCount[child]++;
          this.pairSrc.push(child);
          this.pairReq.push(stampValue - 1);
          seen++;
          todo.push(child);
          for (let q = d.stageSpanStart[child]; q < d.stageSpanStart[child + 1]; q++) {
            const sp = d.stageSpans[q];
            const cls = d.typeClass[d.sType[sp]]!;
            for (let w = 0; w < winStart.length; w++) {
              const a = Math.max(d.sStart[sp], winStart[w]);
              const b = Math.min(d.sEnd[sp], winEnd[w]);
              if (b > a) add(a, b, cls.stage, cls.priority);
            }
          }
        }
      }
    }

    // Sweep: at each moment the highest-priority active cell wins.
    const m = ivStart.length;
    const bounds = new Float64Array(m * 2);
    const order = new Uint32Array(m * 2);
    for (let i = 0; i < m; i++) {
      bounds[i * 2] = ivStart[i];
      bounds[i * 2 + 1] = ivEnd[i];
      order[i * 2] = i * 2;
      order[i * 2 + 1] = i * 2 + 1;
    }
    order.sort((a, b) => bounds[a] - bounds[b]);
    const active = new Int32Array(NPRIO * NSTAGE);
    const other = STAGE_INDEX.other;
    let prev = rs;
    const flush = (to: number) => {
      if (to <= prev) return;
      let stage = other;
      for (let cell = active.length - 1; cell >= 0; cell--) {
        if (active[cell] > 0) {
          stage = cell % NSTAGE;
          break;
        }
      }
      out[stage] += to - prev;
      prev = to;
    };
    for (let j = 0; j < order.length; j++) {
      const b = order[j];
      flush(bounds[b]);
      active[ivCell[b >> 1]] += b & 1 ? -1 : 1;
    }
    flush(re);
  }

  // ------------------------------------------------------------------ step tree

  /** Everything Chrome did for one request, as a tree of sources and the steps inside them. */
  requestTree(requestIndex: number): StepNode {
    const d = this.d;
    const root = this.reqSrc[requestIndex];
    if (root === undefined) throw new Error(`No request ${requestIndex}`);
    const ws = d.srcFirst[root];
    const we = d.srcLast[root];
    const visited = new Set<number>([root]);
    const budget = { left: MAX_TREE_NODES };
    const node = this.buildSource(root, ws, we, true, visited, budget);
    this.finishNode(node);
    return node;
  }

  private buildSource(
    s: number,
    ws: number,
    we: number,
    isRoot: boolean,
    visited: Set<number>,
    budget: { left: number },
  ): StepNode {
    const d = this.d;
    const t0 = this.t0;
    const clipA = (t: number) => (isRoot ? t : Math.max(t, ws));
    const clipB = (t: number) => (isRoot ? t : Math.min(t, we));
    const first = d.srcFirst[s];
    const last = d.srcLast[s];
    const node: StepNode = {
      key: `s${s}`,
      kind: 'source',
      name: this.sourceTypeName(d.srcType[s]),
      sourceId: d.srcId[s],
      sourceIndex: s,
      start: clipA(first) - t0,
      end: clipB(last) - t0,
      duration: 0,
      self: 0,
      open: false,
      error: '',
      desc: d.srcDesc[s],
      shared: !isRoot && this.srcReqCount[s] > 1,
      preexisting: !isRoot && first < ws,
      outlives: !isRoot && last > we,
      hiddenSteps: 0,
      count: 0,
      children: [],
    };
    node.duration = Math.max(0, node.end - node.start);

    // Steps of this source. `order` remembers file position so siblings sort in the
    // order things actually happened, which timestamps alone (1 ms resolution) cannot.
    const order = new Map<StepNode, number>();
    const spanNodes = new Map<number, StepNode>();
    const spanList: number[] = [];
    for (let sp = d.srcSpanStart[s]; sp < d.srcSpanStart[s + 1]; sp++) {
      if (!isRoot && (d.sEnd[sp] < ws || d.sStart[sp] > we)) {
        node.hiddenSteps++;
        continue;
      }
      if (budget.left <= 0) {
        node.hiddenSteps++;
        continue;
      }
      budget.left--;
      const a = clipA(d.sStart[sp]) - t0;
      const b = clipB(d.sEnd[sp]) - t0;
      const child: StepNode = {
        key: `p${sp}`,
        kind: 'span',
        name: this.eventTypeName(d.sType[sp]),
        sourceId: d.srcId[s],
        sourceIndex: s,
        start: a,
        end: b,
        duration: Math.max(0, b - a),
        self: 0,
        open: d.sEndEv[sp] === -1,
        error: this.netErrorName(d.sErr[sp]),
        desc: '',
        shared: false,
        preexisting: false,
        outlives: false,
        hiddenSteps: 0,
        count: 0,
        children: [],
      };
      spanNodes.set(sp, child);
      spanList.push(sp);
      order.set(child, d.sBeginEv[sp]);
      (spanNodes.get(d.sParent[sp]) ?? node).children.push(child);
    }

    // Child sources, nearest kind first so a job nests under its controller rather than
    // directly under the request when both link to it.
    const kids: number[] = [];
    for (let c = d.childStart[s]; c < d.childStart[s + 1]; c++) kids.push(c);
    kids.sort(
      (x, y) =>
        d.srcRank[d.childIdx[x]] - d.srcRank[d.childIdx[y]] ||
        d.srcFirstEv[d.childIdx[x]] - d.srcFirstEv[d.childIdx[y]],
    );
    for (const c of kids) {
      const child = d.childIdx[c];
      if (visited.has(child) || !d.srcCount[child]) continue;
      if (d.srcFirst[child] > we || d.srcLast[child] < ws) continue;
      if (budget.left <= 0) break;
      visited.add(child);
      budget.left--;
      const childNode = this.buildSource(child, ws, we, false, visited, budget);

      // Where in this source's steps did the child come into play? Prefer the moment this
      // source logged the link; otherwise the child's first event; otherwise the moment the
      // child logged it (a reused connection predates the request).
      let anchor = d.childParentEv[c];
      if (anchor < 0) anchor = d.srcFirstEv[child] >= d.srcFirstEv[s] ? d.srcFirstEv[child] : d.childChildEv[c];
      let host: StepNode = node;
      for (const sp of spanList) {
        if (d.sBeginEv[sp] > anchor) break;
        if (d.sEndEv[sp] === -1 || d.sEndEv[sp] > anchor) host = spanNodes.get(sp)!;
      }
      order.set(childNode, anchor);
      host.children.push(childNode);
    }

    const sortRec = (nd: StepNode) => {
      if (nd.children.length > 1) nd.children.sort((x, y) => (order.get(x) ?? 0) - (order.get(y) ?? 0));
      for (const ch of nd.children) if (ch.kind === 'span') sortRec(ch);
    };
    sortRec(node);
    return node;
  }

  /**
   * Self times, then fold long runs of identical leaf steps (e.g. hundreds of body reads).
   * Returns the merged intervals covered by the node and everything below it: a child
   * source can keep working after the step it hangs under has ended (the TLS handshake
   * happens on the socket after the TCP-connect step that created it), and that time must
   * still count as accounted-for further up.
   */
  private finishNode(node: StepNode): [number, number][] {
    const below: [number, number][] = [];
    for (const ch of node.children) for (const iv of this.finishNode(ch)) below.push(iv);
    const merged = mergeIntervals(below);
    let covered = 0;
    for (const [a, b] of merged) {
      const x = Math.max(a, node.start);
      const y = Math.min(b, node.end);
      if (y > x) covered += y - x;
    }
    node.self = Math.max(0, node.duration - covered);
    this.foldRuns(node);
    if (node.end > node.start) merged.push([node.start, node.end]);
    return mergeIntervals(merged);
  }

  private foldRuns(node: StepNode): void {
    if (node.children.length >= GROUP_RUN) {
      const out: StepNode[] = [];
      let i = 0;
      const kids = node.children;
      while (i < kids.length) {
        const a = kids[i];
        let j = i + 1;
        if (a.kind === 'span' && a.children.length === 0 && !a.error) {
          while (j < kids.length && kids[j].kind === 'span' && kids[j].name === a.name && kids[j].children.length === 0 && !kids[j].error) j++;
        }
        if (j - i >= GROUP_RUN) {
          let total = 0;
          for (let q = i; q < j; q++) total += kids[q].duration;
          const lastKid = kids[j - 1];
          out.push({
            ...a,
            key: `g${a.key}`,
            kind: 'group',
            end: lastKid.end,
            duration: total,
            self: total,
            open: lastKid.open,
            count: j - i,
            children: [],
          });
        } else {
          for (let q = i; q < j; q++) out.push(kids[q]);
        }
        i = j;
      }
      node.children = out;
    }
  }

  // ------------------------------------------------------------------ helpers for analysis

  /** ms since capture start for a tick time. */
  rel(tick: number): number {
    return tick - this.t0;
  }

  typeId(eventTypeName: string): number {
    return this.d.constants.logEventTypes?.[eventTypeName] ?? -1;
  }

  sourceTypeId(sourceTypeName: string): number {
    return this.d.constants.logSourceType?.[sourceTypeName] ?? -1;
  }

  /** Event indexes for each of the named event types, from one pass over the capture. */
  collectEvents(names: string[]): Map<string, number[]> {
    const d = this.d;
    const out = new Map<string, number[]>();
    const byId = new Map<number, number[]>();
    for (const name of names) {
      const list: number[] = [];
      out.set(name, list);
      const id = this.typeId(name);
      if (id >= 0) byId.set(id, list);
    }
    if (byId.size) {
      for (let i = 0; i < d.n; i++) {
        const list = byId.get(d.type[i]);
        if (list) list.push(i);
      }
    }
    return out;
  }

  /** Span indexes for each of the named event types. */
  collectSpans(names: string[]): Map<string, number[]> {
    const d = this.d;
    const out = new Map<string, number[]>();
    const byId = new Map<number, number[]>();
    for (const name of names) {
      const list: number[] = [];
      out.set(name, list);
      const id = this.typeId(name);
      if (id >= 0) byId.set(id, list);
    }
    if (byId.size) {
      for (let sp = 0; sp < d.sStart.length; sp++) {
        const list = byId.get(d.sType[sp]);
        if (list) list.push(sp);
      }
    }
    return out;
  }

  /** The parameters of one event, read from the file. */
  async readParams(eventIndex: number): Promise<Record<string, unknown> | null> {
    const d = this.d;
    const bytes = await d.source.read(d.off[eventIndex], d.len[eventIndex]);
    try {
      return (unwrapEvent(JSON.parse(new TextDecoder().decode(bytes))).params as Record<string, unknown>) ?? null;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------ raw events

  /** Raw events of one source within a time range (ms since capture start), parameters included. */
  async events(sourceIndex: number, fromMs: number, toMs: number, limit = 2000): Promise<EventsPage> {
    const d = this.d;
    const a = fromMs + this.t0;
    const b = toMs + this.t0;
    const picked: number[] = [];
    let total = 0;
    for (let e = d.srcEvStart[sourceIndex]; e < d.srcEvStart[sourceIndex + 1]; e++) {
      const i = d.srcEvIdx[e];
      const t = d.time[i];
      if (t < a || t > b) continue;
      total++;
      if (picked.length < limit) picked.push(i);
    }

    const events: EventRow[] = [];
    const decoder = new TextDecoder();
    // Neighbouring events are read in one go; a source's events are usually interleaved
    // with others but close together in the file.
    const GAP = 64 * 1024;
    const MAX_READ = 8 * 1024 * 1024;
    let g = 0;
    while (g < picked.length) {
      let h = g;
      const startOff = d.off[picked[g]];
      let endOff = startOff + d.len[picked[g]];
      while (h + 1 < picked.length) {
        const next = picked[h + 1];
        if (d.off[next] - endOff > GAP || d.off[next] + d.len[next] - startOff > MAX_READ) break;
        endOff = d.off[next] + d.len[next];
        h++;
      }
      const bytes = await d.source.read(startOff, endOff - startOff);
      for (let q = g; q <= h; q++) {
        const i = picked[q];
        const rel = d.off[i] - startOff;
        let params: unknown = null;
        try {
          params = unwrapEvent(JSON.parse(decoder.decode(bytes.subarray(rel, rel + d.len[i])))).params ?? null;
        } catch {
          params = { _unreadable: true };
        }
        events.push({
          index: i,
          time: d.time[i] - this.t0,
          name: this.eventTypeName(d.type[i]),
          phase: d.phase[i] === d.phaseBegin ? 'begin' : d.phase[i] === d.phaseEnd ? 'end' : 'none',
          params,
        });
      }
      g = h + 1;
    }
    return { events, total };
  }
}

function mergeIntervals(list: [number, number][]): [number, number][] {
  if (list.length < 2) return list;
  list.sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [list[0]];
  for (let i = 1; i < list.length; i++) {
    const last = out[out.length - 1];
    const cur = list[i];
    if (cur[0] <= last[1]) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      out.push(cur);
    }
  }
  return out;
}

/** An event may be stored bare or inside a .jsonl record ({"type":"event","event":{...}}). */
function unwrapEvent(obj: unknown): RawEvent {
  const o = obj as { type?: unknown; event?: RawEvent };
  return typeof o.type === 'string' && o.event ? o.event : (obj as RawEvent);
}
