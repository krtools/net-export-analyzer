import type { ByteSource } from '../src/core/types';

/** Small stand-in for the tables Chrome writes at the top of a capture. */
export const EVENT_TYPES = [
  'REQUEST_ALIVE',
  'URL_REQUEST_START_JOB',
  'HTTP_STREAM_REQUEST',
  'HTTP_STREAM_JOB_CONTROLLER_BOUND',
  'HTTP_STREAM_REQUEST_BOUND_TO_JOB',
  'HTTP_STREAM_JOB_CONTROLLER',
  'HTTP_STREAM_REQUEST_STARTED_JOB',
  'HTTP_STREAM_JOB',
  'SOCKET_POOL_BOUND_TO_CONNECT_JOB',
  'SOCKET_POOL_BOUND_TO_SOCKET',
  'CONNECT_JOB',
  'TRANSPORT_CONNECT_JOB_CONNECT',
  'HOST_RESOLVER_MANAGER_REQUEST',
  'TRANSPORT_CONNECT_JOB_CONNECT_ATTEMPT',
  'SOCKET_ALIVE',
  'TCP_CONNECT',
  'SSL_CONNECT',
  'HTTP_TRANSACTION_SEND_REQUEST',
  'HTTP_TRANSACTION_SEND_REQUEST_HEADERS',
  'HTTP_TRANSACTION_HTTP2_SEND_REQUEST_HEADERS',
  'HTTP_TRANSACTION_READ_HEADERS',
  'HTTP_TRANSACTION_READ_RESPONSE_HEADERS',
  'HTTP_TRANSACTION_READ_BODY',
  'URL_REQUEST_JOB_BYTES_READ',
  'CORS_REQUEST',
  'SOCKET_IN_USE',
  'NETWORK_DELEGATE_BEFORE_URL_REQUEST',
  'SSL_HANDSHAKE_MESSAGE_SENT',
  'SSL_HANDSHAKE_MESSAGE_RECEIVED',
  'SSL_CERTIFICATES_RECEIVED',
  'CERT_VERIFIER_REQUEST',
  'CERT_VERIFIER_REQUEST_BOUND_TO_JOB',
  'CERT_VERIFIER_JOB',
  'SOCKET_POOL_CONNECT_JOB_CREATED',
  'SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP',
  'TCP_CONNECT_ATTEMPT',
  'HTTP_STREAM_JOB_WAITING',
  'NETWORK_CHANGED',
] as const;

export const SOURCE_TYPES = [
  'NONE',
  'URL_REQUEST',
  'HTTP_STREAM_JOB_CONTROLLER',
  'HTTP_STREAM_JOB',
  'SSL_CONNECT_JOB',
  'SOCKET',
  'NETWORK_QUALITY_ESTIMATOR',
  'CERT_VERIFIER_JOB',
] as const;

type EventName = (typeof EVENT_TYPES)[number];
type SourceName = (typeof SOURCE_TYPES)[number];

export const constants = {
  logEventTypes: Object.fromEntries(EVENT_TYPES.map((n, i) => [n, i + 1])),
  logSourceType: Object.fromEntries(SOURCE_TYPES.map((n, i) => [n, i])),
  logEventPhase: { PHASE_BEGIN: 1, PHASE_END: 2, PHASE_NONE: 0 },
  netError: { ERR_CONNECTION_RESET: -101, ERR_ABORTED: -3 },
  timeTickOffset: 1_700_000_000_000,
  logCaptureMode: 'Default',
  clientInfo: { name: 'Test Browser', version: '1.2.3', os_type: 'TestOS' },
};

export interface Src {
  id: number;
  type: SourceName;
}

export type Ev = [time: number, phase: '+' | '-' | '.', source: Src, type: EventName, params?: Record<string, unknown>];

/** Link to another source, as Chrome writes it in params. */
export const dep = (s: Src) => ({ source_dependency: { id: s.id, type: SOURCE_TYPES.indexOf(s.type) } });

export function eventJson([time, phase, source, type, params]: Ev): string {
  const obj: Record<string, unknown> = {};
  if (params) obj.params = params;
  obj.phase = phase === '+' ? 1 : phase === '-' ? 2 : 0;
  obj.source = { id: source.id, start_time: String(time), type: SOURCE_TYPES.indexOf(source.type) };
  obj.time = String(time);
  obj.type = EVENT_TYPES.indexOf(type) + 1;
  return JSON.stringify(obj);
}

/** A capture laid out the way Chrome writes it. */
export function netlogText(events: Ev[], opts: { truncated?: boolean; polled?: unknown } = {}): string {
  let out = `{"constants":${JSON.stringify(constants)},\n"events": [\n`;
  events.forEach((ev, i) => {
    const last = i === events.length - 1;
    out += eventJson(ev) + (last && !opts.truncated ? '],\n' : ',\n');
  });
  if (!opts.truncated) out += `"polledData": ${JSON.stringify(opts.polled ?? {})}}\n`;
  return out;
}

/** ByteSource that hands the text out in small chunks, to exercise line splitting. */
export function chunkedSource(text: string, chunkSize: number): ByteSource {
  const bytes = new TextEncoder().encode(text);
  return {
    size: bytes.length,
    async *chunks() {
      for (let i = 0; i < bytes.length; i += chunkSize) yield bytes.subarray(i, i + chunkSize);
    },
    async read(offset, length) {
      return bytes.subarray(offset, offset + length);
    },
  };
}

export const REQ: Src = { id: 10, type: 'URL_REQUEST' };
export const CTRL: Src = { id: 11, type: 'HTTP_STREAM_JOB_CONTROLLER' };
export const JOB: Src = { id: 12, type: 'HTTP_STREAM_JOB' };
export const CONN: Src = { id: 13, type: 'SSL_CONNECT_JOB' };
export const SOCK: Src = { id: 14, type: 'SOCKET' };

/**
 * One HTTPS request on a fresh connection, shaped like a real capture:
 *   0   request starts
 *   10  starts waiting for a connection
 *   10-30  DNS, 30-70 TCP connect, 70-150 TLS
 *   150 connection handed over; 150-152 send; 152-400 waiting; 400-500 body
 */
export function freshRequest(url = 'https://example.test/a'): Ev[] {
  return [
    [0, '+', REQ, 'REQUEST_ALIVE', { url, priority: 'HIGHEST' }],
    [0, '+', REQ, 'URL_REQUEST_START_JOB', { url, method: 'GET' }],
    [10, '+', CTRL, 'HTTP_STREAM_JOB_CONTROLLER', { url }],
    [10, '+', REQ, 'HTTP_STREAM_REQUEST'],
    [10, '.', REQ, 'HTTP_STREAM_JOB_CONTROLLER_BOUND', dep(CTRL)],
    [10, '.', CTRL, 'HTTP_STREAM_JOB_CONTROLLER_BOUND', dep(REQ)],
    [10, '.', CTRL, 'HTTP_STREAM_REQUEST_STARTED_JOB', dep(JOB)],
    [10, '+', JOB, 'HTTP_STREAM_JOB', dep(CTRL)],
    [10, '+', CONN, 'CONNECT_JOB'],
    [10, '.', JOB, 'SOCKET_POOL_BOUND_TO_CONNECT_JOB', dep(CONN)],
    [10, '+', CONN, 'TRANSPORT_CONNECT_JOB_CONNECT'],
    [10, '+', CONN, 'HOST_RESOLVER_MANAGER_REQUEST', { host: 'https://example.test' }],
    [30, '-', CONN, 'HOST_RESOLVER_MANAGER_REQUEST'],
    [30, '.', CONN, 'TRANSPORT_CONNECT_JOB_CONNECT_ATTEMPT', { address: '192.0.2.1:443', ...dep(SOCK) }],
    [30, '+', SOCK, 'SOCKET_ALIVE', dep(CONN)],
    [30, '+', SOCK, 'TCP_CONNECT', { address: '192.0.2.1:443' }],
    [70, '-', SOCK, 'TCP_CONNECT'],
    [70, '-', CONN, 'TRANSPORT_CONNECT_JOB_CONNECT'],
    [70, '+', SOCK, 'SSL_CONNECT'],
    [150, '-', SOCK, 'SSL_CONNECT'],
    [150, '-', CONN, 'CONNECT_JOB'],
    [150, '.', JOB, 'SOCKET_POOL_BOUND_TO_SOCKET', dep(SOCK)],
    [150, '-', JOB, 'HTTP_STREAM_JOB'],
    [150, '.', REQ, 'HTTP_STREAM_REQUEST_BOUND_TO_JOB', dep(JOB)],
    [150, '-', REQ, 'HTTP_STREAM_REQUEST'],
    [150, '-', CTRL, 'HTTP_STREAM_JOB_CONTROLLER'],
    [150, '+', REQ, 'HTTP_TRANSACTION_SEND_REQUEST'],
    [150, '.', REQ, 'HTTP_TRANSACTION_HTTP2_SEND_REQUEST_HEADERS', { headers: [':method: GET'] }],
    [152, '-', REQ, 'HTTP_TRANSACTION_SEND_REQUEST'],
    [152, '+', REQ, 'HTTP_TRANSACTION_READ_HEADERS'],
    [400, '.', REQ, 'HTTP_TRANSACTION_READ_RESPONSE_HEADERS', { headers: ['HTTP/1.1 200', 'Content-Type: text/css; charset=utf-8'] }],
    [400, '-', REQ, 'HTTP_TRANSACTION_READ_HEADERS'],
    [400, '-', REQ, 'URL_REQUEST_START_JOB'],
    [400, '+', REQ, 'HTTP_TRANSACTION_READ_BODY'],
    [500, '-', REQ, 'HTTP_TRANSACTION_READ_BODY'],
    [500, '.', REQ, 'URL_REQUEST_JOB_BYTES_READ', { byte_count: 633 }],
    [500, '-', REQ, 'REQUEST_ALIVE'],
  ];
}

export interface TlsRequestOptions {
  /** First source id to use; the request takes six consecutive ids. */
  base: number;
  host: string;
  /** Tick time the request starts. */
  at?: number;
  tcp?: number;
  /** Whole TLS handshake, certificate check included. */
  tls?: number;
  /** Delay between sending the hello and the server's first reply. */
  firstReply?: number;
  cert?: number;
  wait?: number;
  version?: string;
  resumed?: boolean;
  publicRoot?: boolean;
  keyGroup?: number;
  path?: string;
  /** PEM certificates to log as sent by the server. */
  certificates?: string[];
}

/** An HTTPS request that opens its own connection, with the TLS handshake logged in detail. */
export function tlsRequest(o: TlsRequestOptions): Ev[] {
  const { base, host } = o;
  const t0 = o.at ?? 0;
  const tcp = o.tcp ?? 20;
  const tls = o.tls ?? 40;
  const cert = o.cert ?? 2;
  const wait = o.wait ?? 50;
  const req: Src = { id: base, type: 'URL_REQUEST' };
  const job: Src = { id: base + 1, type: 'HTTP_STREAM_JOB' };
  const conn: Src = { id: base + 2, type: 'SSL_CONNECT_JOB' };
  const sock: Src = { id: base + 3, type: 'SOCKET' };
  const certJob: Src = { id: base + 4, type: 'CERT_VERIFIER_JOB' };
  const url = `https://${host}${o.path ?? '/'}`;
  const tcpEnd = t0 + tcp;
  const tlsEnd = tcpEnd + tls;
  const certStart = tlsEnd - cert;
  const done = tlsEnd + wait;
  return [
    [t0, '+', req, 'REQUEST_ALIVE', { url }],
    [t0, '+', req, 'HTTP_STREAM_REQUEST'],
    [t0, '+', job, 'HTTP_STREAM_JOB'],
    [t0, '.', req, 'HTTP_STREAM_REQUEST_BOUND_TO_JOB', dep(job)],
    [t0, '+', conn, 'CONNECT_JOB'],
    [t0, '.', conn, 'SOCKET_POOL_CONNECT_JOB_CREATED', { group_id: `pm/https://${host} <null>` }],
    [t0, '.', job, 'SOCKET_POOL_BOUND_TO_CONNECT_JOB', dep(conn)],
    [t0, '.', conn, 'TRANSPORT_CONNECT_JOB_CONNECT_ATTEMPT', { address: '192.0.2.9:443', ...dep(sock) }],
    [t0, '+', sock, 'SOCKET_ALIVE', dep(conn)],
    [t0, '+', sock, 'TCP_CONNECT', { address_list: ['192.0.2.9:443'] }],
    [t0, '+', sock, 'TCP_CONNECT_ATTEMPT', { address: '192.0.2.9:443' }],
    [tcpEnd, '-', sock, 'TCP_CONNECT_ATTEMPT'],
    [tcpEnd, '-', sock, 'TCP_CONNECT'],
    [tcpEnd, '+', sock, 'SSL_CONNECT'],
    [tcpEnd, '.', sock, 'SSL_HANDSHAKE_MESSAGE_SENT', { type: 1 }],
    [tcpEnd + (o.firstReply ?? tcp), '.', sock, 'SSL_HANDSHAKE_MESSAGE_RECEIVED', { type: 2 }],
    [certStart, '.', sock, 'SSL_CERTIFICATES_RECEIVED', { certificates: o.certificates ?? [] }],
    [certStart, '+', sock, 'CERT_VERIFIER_REQUEST'],
    [certStart, '+', certJob, 'CERT_VERIFIER_JOB', { host, certificates: o.certificates ?? [] }],
    [certStart, '.', sock, 'CERT_VERIFIER_REQUEST_BOUND_TO_JOB', dep(certJob)],
    [tlsEnd, '-', certJob, 'CERT_VERIFIER_JOB', { cert_status: 0, is_issued_by_known_root: o.publicRoot ?? true }],
    [tlsEnd, '-', sock, 'CERT_VERIFIER_REQUEST'],
    [tlsEnd, '-', sock, 'SSL_CONNECT', { version: o.version ?? 'TLS 1.3', cipher_suite: 4865, is_resumed: o.resumed ?? false, next_proto: 'h2', key_exchange_group: o.keyGroup ?? 29, encrypted_client_hello: false }],
    [tlsEnd, '-', conn, 'CONNECT_JOB'],
    [tlsEnd, '.', job, 'SOCKET_POOL_BOUND_TO_SOCKET', dep(sock)],
    [tlsEnd, '-', job, 'HTTP_STREAM_JOB'],
    [tlsEnd, '-', req, 'HTTP_STREAM_REQUEST'],
    [tlsEnd, '+', req, 'HTTP_TRANSACTION_READ_HEADERS'],
    [done, '.', req, 'HTTP_TRANSACTION_READ_RESPONSE_HEADERS', { headers: ['HTTP/1.1 200'] }],
    [done, '-', req, 'HTTP_TRANSACTION_READ_HEADERS'],
    [done, '-', req, 'REQUEST_ALIVE'],
  ];
}

/** Several event lists merged into file order (by time, stable). */
export function merge(...lists: Ev[][]): Ev[] {
  return lists
    .flat()
    .map((ev, i) => ({ ev, i }))
    .sort((a, b) => a.ev[0] - b.ev[0] || a.i - b.i)
    .map((x) => x.ev);
}

/** A capture in the .jsonl layout newer Chrome writes: one self-describing record per line. */
export function netlogJsonl(events: Ev[], opts: { truncated?: boolean; polled?: unknown } = {}): string {
  const lines = [JSON.stringify({ type: 'constants', constants })];
  for (const ev of events) lines.push(`{"type":"event","event":${eventJson(ev)}}`);
  if (!opts.truncated) lines.push(JSON.stringify({ type: 'polledData', polledData: opts.polled ?? {} }), '{"type":"end"}');
  return lines.join('\n') + '\n';
}
