import type { Capture } from './capture';
import { parseCertificate, type CertInfo } from './x509';

/** One new connection the browser opened during the capture, with its handshake taken apart. */
export interface ConnectionRow {
  index: number;
  sourceIndex: number;
  sourceId: number;
  /** tls: TCP + TLS. tcp: plain TCP. quic: HTTP/3, where connecting and encryption are one step. */
  kind: 'tls' | 'tcp' | 'quic';
  host: string;
  address: string;
  protocol: string;
  /** ms since capture start */
  start: number;
  /** ms the connection was open within the capture */
  lifetime: number;
  stillOpen: boolean;
  /** TCP connect time: about one network round trip. null when not seen. */
  tcpMs: number | null;
  /** Whole TLS handshake (for quic: the whole connect). null when there was none. */
  tlsMs: number | null;
  /** From sending the first hello to the first byte of the server's answer. */
  firstReplyMs: number | null;
  /** Time spent checking the server certificate. */
  certMs: number;
  /** Round trips a handshake of this kind needs. */
  expectedRoundTrips: number;
  /** Handshake time beyond what round trips and the certificate check explain. null when it cannot be judged. */
  excessMs: number | null;
  handshakeFinished: boolean;
  tlsVersion: string;
  cipher: string;
  keyExchange: string;
  postQuantum: boolean;
  resumed: boolean | null;
  encryptedHello: boolean;
  /** false = the certificate chains to a root that is not one of the publicly trusted ones. */
  publicRoot: boolean | null;
  additionalTrustAnchor: boolean | null;
  clientCertRequested: boolean;
  helloCount: number;
  error: string;
  closeReason: string;
  /** How many requests in the capture ran over this connection. */
  requests: number;
}

const CIPHERS: Record<number, string> = {
  4865: 'AES-128-GCM',
  4866: 'AES-256-GCM',
  4867: 'ChaCha20-Poly1305',
  49195: 'ECDHE-ECDSA AES-128-GCM',
  49196: 'ECDHE-ECDSA AES-256-GCM',
  49199: 'ECDHE-RSA AES-128-GCM',
  49200: 'ECDHE-RSA AES-256-GCM',
  52392: 'ECDHE-RSA ChaCha20-Poly1305',
  52393: 'ECDHE-ECDSA ChaCha20-Poly1305',
  156: 'RSA AES-128-GCM',
  157: 'RSA AES-256-GCM',
  47: 'RSA AES-128-CBC',
  53: 'RSA AES-256-CBC',
};

const GROUPS: Record<number, string> = {
  23: 'P-256',
  24: 'P-384',
  25: 'P-521',
  29: 'X25519',
  4588: 'X25519MLKEM768',
  25497: 'X25519Kyber768',
};

const POST_QUANTUM = new Set([4588, 25497]);

function hostFromGroup(desc: string): string {
  const m = /:\/\/([^/\s<>]+)/.exec(desc);
  return m ? m[1].replace(/:443$|:80$/, '') : '';
}

export function buildConnections(capture: Capture): ConnectionRow[] {
  const d = capture.d;
  const T = (n: string) => capture.typeId(n);
  const S = (n: string) => capture.sourceTypeId(n);
  const socketType = S('SOCKET');
  const quicType = S('QUIC_SESSION');
  const certJobType = S('CERT_VERIFIER_JOB');
  const h2Type = S('HTTP2_SESSION');
  const tTcp = T('TCP_CONNECT');
  const tSsl = T('SSL_CONNECT');
  const tCertReq = T('CERT_VERIFIER_REQUEST');
  const tAlive = T('SOCKET_ALIVE');
  const tQuicConnect = T('QUIC_SESSION_POOL_JOB_CONNECT');
  const tQuicSession = T('QUIC_SESSION');

  // Who created each socket, and which session runs over it.
  const nSrc = d.srcId.length;
  const connectJobOf = new Int32Array(nSrc).fill(-1);
  const sessionOf = new Int32Array(nSrc).fill(-1);
  const quicJobOf = new Int32Array(nSrc).fill(-1);
  for (let p = 0; p < nSrc; p++) {
    const pName = capture.sourceTypeName(d.srcType[p]);
    const isConnectJob = pName.endsWith('CONNECT_JOB');
    const isSession = d.srcType[p] === h2Type;
    const isQuicJob = pName.startsWith('QUIC_SESSION_POOL_') && pName.endsWith('JOB');
    if (!isConnectJob && !isSession && !isQuicJob) continue;
    for (let c = d.childStart[p]; c < d.childStart[p + 1]; c++) {
      const child = d.childIdx[c];
      if (d.srcType[child] === socketType) {
        if (isConnectJob && connectJobOf[child] < 0) connectJobOf[child] = p;
        if (isSession && sessionOf[child] < 0) sessionOf[child] = p;
      } else if (d.srcType[child] === quicType && isQuicJob && quicJobOf[child] < 0) {
        quicJobOf[child] = p;
      }
    }
  }

  const rows: ConnectionRow[] = [];
  for (let s = 0; s < nSrc; s++) {
    if (!d.srcCount[s]) continue;
    const isSocket = d.srcType[s] === socketType;
    const isQuic = d.srcType[s] === quicType;
    if (!isSocket && !isQuic) continue;

    const facts = d.facts.get(s) ?? {};
    let tcp: number | null = null;
    let tls: number | null = null;
    let tlsDone = false;
    let certMs = 0;
    let sslStart = NaN;
    let sslEnd = NaN;
    let stillOpen = false;
    let sawSetup = false;
    for (let sp = d.srcSpanStart[s]; sp < d.srcSpanStart[s + 1]; sp++) {
      const type = d.sType[sp];
      const dur = d.sEnd[sp] - d.sStart[sp];
      if (type === tTcp && tcp === null) {
        sawSetup = true;
        if (d.sEndEv[sp] !== -1 && !d.sErr[sp]) tcp = dur;
      } else if (type === tSsl && tls === null) {
        sawSetup = true;
        tls = dur;
        tlsDone = d.sEndEv[sp] !== -1 && !d.sErr[sp];
        sslStart = d.sStart[sp];
        sslEnd = d.sEnd[sp];
      } else if (type === tCertReq && d.sStart[sp] >= sslStart && d.sEnd[sp] <= sslEnd) {
        certMs += dur;
      } else if ((type === tAlive || type === tQuicSession) && d.sEndEv[sp] === -1) {
        stillOpen = true;
      }
    }
    // Sockets with no connect step are not connections to a server (e.g. internal pipes).
    if (isSocket && !sawSetup) continue;

    // Certificate verdict lives on the certificate-check source hanging off this one.
    let publicRoot: boolean | null = null;
    let anchor: boolean | null = null;
    let certHost = '';
    let certError = 0;
    for (let c = d.childStart[s]; c < d.childStart[s + 1]; c++) {
      const child = d.childIdx[c];
      if (d.srcType[child] !== certJobType) continue;
      const cf = d.facts.get(child);
      if (!cf) continue;
      if (cf.knownRoot !== undefined) publicRoot = cf.knownRoot;
      if (cf.additionalTrustAnchor !== undefined) anchor = cf.additionalTrustAnchor;
      if (cf.certHost) certHost = cf.certHost;
      if (cf.certError) certError = cf.certError;
    }

    let host = certHost || facts.host || '';
    if (!host && connectJobOf[s] >= 0) host = hostFromGroup(d.srcDesc[connectJobOf[s]]);
    if (!host && sessionOf[s] >= 0) host = (d.facts.get(sessionOf[s])?.host ?? '').replace(/:443$/, '');

    const kind: ConnectionRow['kind'] = isQuic ? 'quic' : tls !== null ? 'tls' : 'tcp';
    if (isQuic && quicJobOf[s] >= 0) {
      const job = quicJobOf[s];
      for (let sp = d.srcSpanStart[job]; sp < d.srcSpanStart[job + 1]; sp++) {
        if (d.sType[sp] === tQuicConnect && d.sEndEv[sp] !== -1) {
          tls = d.sEnd[sp] - d.sStart[sp];
          tlsDone = !d.sErr[sp];
          break;
        }
      }
    }

    const version = isQuic ? 'TLS 1.3 (QUIC)' : (facts.tlsVersion ?? '');
    const resumed = facts.resumed ?? null;
    const expectedRoundTrips = kind === 'tls' ? (version.includes('1.3') || resumed ? 1 : 2) : kind === 'quic' ? 1 : 0;
    const excess = kind === 'tls' && tlsDone && tls !== null && tcp !== null ? Math.max(0, tls - certMs - expectedRoundTrips * tcp) : null;
    const firstReply = facts.helloSent !== undefined && facts.firstReply !== undefined ? facts.firstReply - facts.helloSent : null;
    const sessionFacts = sessionOf[s] >= 0 ? d.facts.get(sessionOf[s]) : undefined;
    const errorCode = facts.handshakeError ?? certError ?? 0;

    rows.push({
      index: rows.length,
      sourceIndex: s,
      sourceId: d.srcId[s],
      kind,
      host,
      address: isQuic ? '' : d.srcDesc[s],
      protocol: isQuic ? 'h3' : (facts.nextProto || (kind === 'tls' ? 'http/1.1' : 'http/1.1 (not encrypted)')),
      start: capture.rel(d.srcFirst[s]),
      lifetime: d.srcLast[s] - d.srcFirst[s],
      stillOpen,
      tcpMs: tcp,
      tlsMs: tls,
      firstReplyMs: firstReply,
      certMs,
      expectedRoundTrips,
      excessMs: excess,
      handshakeFinished: kind === 'tcp' ? tcp !== null : tlsDone,
      tlsVersion: version,
      cipher: facts.cipherSuite !== undefined ? (CIPHERS[facts.cipherSuite] ?? `0x${facts.cipherSuite.toString(16)}`) : '',
      keyExchange: facts.keyGroup !== undefined ? (GROUPS[facts.keyGroup] ?? `group ${facts.keyGroup}`) : '',
      postQuantum: facts.keyGroup !== undefined && POST_QUANTUM.has(facts.keyGroup),
      resumed,
      encryptedHello: facts.ech ?? false,
      publicRoot,
      additionalTrustAnchor: anchor,
      clientCertRequested: facts.clientCertRequested ?? false,
      helloCount: facts.clientHellos ?? 0,
      error: capture.netErrorName(errorCode),
      closeReason: facts.closeReason ?? sessionFacts?.closeReason ?? '',
      requests: capture.requestsUsing(s).length,
    });
  }
  rows.sort((a, b) => a.start - b.start);
  rows.forEach((r, i) => (r.index = i));
  return rows;
}

/** The certificate chain the server presented on a connection, decoded. */
export async function connectionCertificates(capture: Capture, sourceIndex: number): Promise<CertInfo[]> {
  const d = capture.d;
  let eventIndex = d.facts.get(sourceIndex)?.certsEvent;
  if (eventIndex === undefined) {
    // A resumed session sends no certificates; the certificate check still carries the chain.
    const certJobType = capture.sourceTypeId('CERT_VERIFIER_JOB');
    for (let c = d.childStart[sourceIndex]; c < d.childStart[sourceIndex + 1]; c++) {
      const child = d.childIdx[c];
      if (d.srcType[child] === certJobType) eventIndex = d.facts.get(child)?.certJobEvent;
      if (eventIndex !== undefined) break;
    }
  }
  if (eventIndex === undefined) return [];
  const params = await capture.readParams(eventIndex);
  const pems = params?.certificates;
  if (!Array.isArray(pems)) return [];
  const out: CertInfo[] = [];
  for (const pem of pems) {
    if (typeof pem !== 'string') continue;
    const info = parseCertificate(pem);
    if (info) out.push(info);
  }
  return out;
}
