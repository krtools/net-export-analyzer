import { STAGE_INDEX, type StageId } from './types';

/**
 * How Chrome's sources relate, expressed as a depth ranking along the path a request
 * takes: request -> stream job -> connect job -> session -> socket -> DNS / certificate
 * work. NetLog links sources with `source_dependency`, but the link can be logged by
 * either end, so the ranking decides which end is the parent.
 *
 * Verified against a real capture (Edge, classic socket-pool path). The HTTP_STREAM_POOL
 * entries cover Chrome's newer connection path and are placed by analogy, not yet
 * checked against a capture that uses it.
 */
const SOURCE_RANK: Record<string, number> = {
  URL_REQUEST: 0,
  BIDIRECTIONAL_STREAM: 5,
  WEBSOCKET_CHANNEL: 5,
  HTTP_STREAM_JOB_CONTROLLER: 10,
  NETWORK_SERVICE_HOST_RESOLVER: 15,
  HTTP_STREAM_JOB: 20,
  HTTP_STREAM_POOL_JOB: 22,
  HTTP_STREAM_POOL_GROUP: 24,
  HTTP_STREAM_POOL_ATTEMPT_MANAGER: 26,
  HTTP_STREAM_POOL_QUIC_ATTEMPT: 28,
  QUIC_SESSION_POOL_DIRECT_JOB: 30,
  QUIC_SESSION_POOL_PROXY_JOB: 30,
  QUIC_SESSION_POOL_ASYNC_DNS_JOB: 30,
  HTTP_PROXY_CONNECT_JOB: 32,
  SOCKS_CONNECT_JOB: 32,
  SSL_CONNECT_JOB: 34,
  TLS_STREAM_ATTEMPT: 34,
  TRANSPORT_CONNECT_JOB: 36,
  TCP_CONNECT_JOB: 38,
  TCP_STREAM_ATTEMPT: 38,
  HTTP2_SESSION: 40,
  QUIC_SESSION: 40,
  HTTP3_SESSION: 42,
  QUIC_CONNECTION_MIGRATION: 44,
  PROXY_CLIENT_SOCKET: 46,
  PAC_FILE_DECIDER: 48,
  SOCKET: 50,
  UDP_CLIENT_SOCKET: 50,
  QUIC_PROXY_DATAGRAM_CLIENT_SOCKET: 50,
  HOST_RESOLVER_IMPL_JOB: 50,
  UDP_SOCKET: 52,
  DNS_TRANSACTION: 54,
  DNS_OVER_HTTPS: 54,
  DNS_TRANSACTION_PLATFORM_ATTEMPT: 56,
  CERT_VERIFIER_JOB: 60,
  CERT_VERIFIER_2QWAC_JOB: 60,
  CERT_VERIFIER_TASK: 62,
  DISK_CACHE_ENTRY: 70,
  MEMORY_CACHE_ENTRY: 70,
};

/** Process-wide singletons. Almost everything touches them, so they never belong in a request's tree. */
const SINGLETON_SOURCES = new Set([
  'NONE',
  'NETWORK_QUALITY_ESTIMATOR',
  'QUIC_SESSION_POOL',
  'HTTP_STREAM_POOL',
  'HTTP_SERVER_PROPERTIES',
  'COOKIE_STORE',
  'NETWORK_CHANGE_NOTIFIER',
  'HOST_CACHE_PERSISTENCE_MANAGER',
  'CERT_VERIFY_PROC_CREATED',
  'CT_TREE_STATE_TRACKER',
  'EXPONENTIAL_BACKOFF_THROTTLING',
  'CANARY_DOMAIN_SERVICE',
]);

export const UNKNOWN_RANK = 1000;
export const SINGLETON_RANK = -1;

export function sourceRank(typeName: string): number {
  if (SINGLETON_SOURCES.has(typeName)) return SINGLETON_RANK;
  return SOURCE_RANK[typeName] ?? UNKNOWN_RANK;
}

/**
 * Which stage a step's time counts towards, and how strongly. Where steps overlap, the
 * higher priority wins, so a precise step (TLS handshake on the socket) beats the
 * container it runs inside (the connect job, the stream request).
 */
interface StageRule {
  stage: StageId;
  priority: number;
}

const EXACT: Record<string, StageRule> = {
  // Containers: "we are getting a connection" without saying which part.
  HTTP_STREAM_REQUEST: { stage: 'queue', priority: 2 },
  HTTP_STREAM_JOB_CONTROLLER: { stage: 'queue', priority: 2 },
  HTTP_STREAM_JOB: { stage: 'queue', priority: 2 },
  HTTP_STREAM_JOB_WAITING: { stage: 'queue', priority: 2 },
  HTTP_STREAM_JOB_INIT_CONNECTION: { stage: 'queue', priority: 2 },
  SOCKET_POOL: { stage: 'queue', priority: 2 },
  CONNECT_JOB: { stage: 'queue', priority: 2 },
  SSL_CONNECT_JOB_CONNECT: { stage: 'queue', priority: 2 },
  QUIC_SESSION_POOL_JOB: { stage: 'queue', priority: 2 },

  PROXY_RESOLUTION_SERVICE: { stage: 'proxy', priority: 8 },
  HTTP_PROXY_CONNECT_JOB_CONNECT: { stage: 'proxy', priority: 4 },

  HOST_RESOLVER_MANAGER_REQUEST: { stage: 'dns', priority: 9 },
  HOST_RESOLVER_MANAGER_JOB: { stage: 'dns', priority: 9 },
  HOST_RESOLVER_SYSTEM_TASK: { stage: 'dns', priority: 9 },
  HOST_RESOLVER_DNS_TASK: { stage: 'dns', priority: 9 },
  HOST_RESOLVER_IMPL_REQUEST: { stage: 'dns', priority: 9 },
  HOST_RESOLVER_IMPL_JOB: { stage: 'dns', priority: 9 },
  TRANSPORT_CONNECT_JOB_RESOLVE_HOST: { stage: 'dns', priority: 9 },

  TCP_CONNECT: { stage: 'connect', priority: 9 },
  TCP_CONNECT_ATTEMPT: { stage: 'connect', priority: 9 },
  // Contains the DNS lookup as well as the TCP connect, so it only claims what those leave.
  TRANSPORT_CONNECT_JOB_CONNECT: { stage: 'connect', priority: 5 },

  SSL_CONNECT: { stage: 'tls', priority: 9 },
  SSL_CONNECT_JOB_SSL_CONNECT: { stage: 'tls', priority: 5 },
  SSL_PRIVATE_KEY_OP: { stage: 'tls', priority: 9 },
  CERT_VERIFIER_REQUEST: { stage: 'tls', priority: 9 },
  CERT_VERIFIER_JOB: { stage: 'tls', priority: 9 },

  HTTP_TRANSACTION_SEND_REQUEST: { stage: 'send', priority: 7 },
  HTTP_TRANSACTION_READ_HEADERS: { stage: 'wait', priority: 7 },
  HTTP_TRANSACTION_READ_BODY: { stage: 'download', priority: 6 },

  DELEGATE_INFO: { stage: 'blocked', priority: 3 },
};

const PREFIX: [string, StageRule][] = [
  ['NETWORK_DELEGATE_', { stage: 'blocked', priority: 3 }],
  ['URL_REQUEST_DELEGATE_', { stage: 'blocked', priority: 3 }],
  ['HTTP_CACHE_', { stage: 'cache', priority: 3 }],
  ['PAC_FILE_DECIDER', { stage: 'proxy', priority: 8 }],
  ['TCP_STREAM_ATTEMPT', { stage: 'connect', priority: 6 }],
  ['TLS_STREAM_ATTEMPT', { stage: 'tls', priority: 6 }],
];

export interface StageClass {
  stage: number;
  priority: number;
}

/** Stage classification for an event type name, or null when the step is not attributed. */
export function classifyEventType(name: string): StageClass | null {
  let rule = EXACT[name];
  if (!rule) {
    for (const [prefix, r] of PREFIX) {
      if (name.startsWith(prefix)) {
        rule = r;
        break;
      }
    }
  }
  return rule ? { stage: STAGE_INDEX[rule.stage], priority: rule.priority } : null;
}
