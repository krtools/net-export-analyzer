import type { Capture } from './capture';
import { buildConnections, type ConnectionRow } from './connections';
import { STAGES, STAGE_INDEX, type RequestRow } from './types';

/**
 * Things worth looking into, worked out from the capture by fixed rules.
 *
 * Each finding says what was seen, roughly how much time it cost, which requests show
 * it, and what to check. The rules narrow the search; they describe what the capture is
 * consistent with and do not prove a cause.
 */

export type Severity = 'high' | 'medium' | 'low' | 'info';

export interface Finding {
  id: string;
  area: 'TLS' | 'Connections' | 'DNS' | 'Proxy' | 'Server' | 'Browser' | 'Network' | 'Errors' | 'Capture' | 'Overview';
  severity: Severity;
  title: string;
  /** What was seen. */
  detail: string;
  /** What to check next. */
  lookInto: string;
  /** Estimated time involved, summed over requests or connections. 0 when not meaningful. */
  impactMs: number;
  /** Requests that show it, most affected first (capped). */
  requests: number[];
  requestCount: number;
  hosts: string[];
  facts: { label: string; value: string }[];
}

const MAX_REQUESTS = 500;
const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2, info: 3 };

const ms = (v: number) => (v >= 10_000 ? `${(v / 1000).toFixed(1)} s` : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);
const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((100 * part) / whole)}%` : '0%');
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
/** Verb agreement: v(1, 'is', 'are') -> 'is'. */
const v = (n: number, one: string, many: string) => (n === 1 ? one : many);

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function listHosts(hosts: string[], max = 4): string {
  if (hosts.length <= max) return hosts.join(', ');
  return `${hosts.slice(0, max).join(', ')} and ${hosts.length - max} more`;
}

/** A name that would resolve on the public internet, as far as its shape tells. */
function looksPublic(host: string): boolean {
  const h = host.replace(/:\d+$/, '').toLowerCase();
  if (!h.includes('.')) return false;
  if (/^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
  if (/^\[|^[\d.]+$/.test(h)) return false;
  return !/\.(local|localhost|internal|intranet|lan|corp|home|test|example|invalid)$/.test(h);
}

/** Hosts ordered by a per-host total, largest first. */
function topHosts(pairs: Iterable<[string, number]>): string[] {
  const totals = new Map<string, number>();
  for (const [host, v] of pairs) if (host) totals.set(host, (totals.get(host) ?? 0) + v);
  return [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([h]) => h);
}

class Collector {
  findings: Finding[] = [];
  constructor(private rows: RequestRow[]) {}

  add(f: Omit<Finding, 'requests' | 'requestCount' | 'hosts'> & { requests?: Iterable<number>; hosts?: string[]; rank?: (r: RequestRow) => number }): void {
    const unique = [...new Set(f.requests ?? [])].filter((i) => this.rows[i]);
    const rank = f.rank ?? ((r: RequestRow) => r.duration);
    unique.sort((a, b) => rank(this.rows[b]) - rank(this.rows[a]));
    const hosts = f.hosts ?? topHosts(unique.map((i) => [this.rows[i].host, rank(this.rows[i])] as [string, number]));
    this.findings.push({
      id: f.id,
      area: f.area,
      severity: f.severity,
      title: f.title,
      detail: f.detail,
      lookInto: f.lookInto,
      impactMs: Math.round(f.impactMs),
      requests: unique.slice(0, MAX_REQUESTS),
      requestCount: unique.length,
      hosts: hosts.slice(0, 12),
      facts: f.facts,
    });
  }
}

export function analyze(capture: Capture, connections: ConnectionRow[] = buildConnections(capture)): Finding[] {
  const rows = capture.requests();
  const out = new Collector(rows);
  const d = capture.d;
  const summary = capture.summary();
  const stage = (r: RequestRow, id: keyof typeof STAGE_INDEX) => r.stages[STAGE_INDEX[id]];
  let totalTime = 0;
  for (const r of rows) totalTime += r.duration;

  const requestsOfSource = (s: number): number[] => {
    const own = capture.requestOfSource(s);
    return own >= 0 ? [own] : capture.requestsUsing(s);
  };
  const requestsOfEvents = (events: number[]): number[] => events.flatMap((e) => requestsOfSource(d.src[e]));
  const spanDur = (sp: number) => d.sEnd[sp] - d.sStart[sp];

  const events = capture.collectEvents([
    'SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP',
    'SOCKET_POOL_STALLED_MAX_SOCKETS',
    'HTTP2_SESSION_STALLED_MAX_STREAMS',
    'HTTP_TRANSACTION_RESTART_AFTER_ERROR',
    'HOST_RESOLVER_DNS_TASK_TIMEOUT',
    'PROXY_LIST_FALLBACK',
    'CONNECT_JOB_TIMED_OUT',
    'TRANSPORT_CONNECT_JOB_IPV6_FALLBACK',
    'NETWORK_CHANGED',
    'NETWORK_IP_ADDRESSES_CHANGED',
    'HTTP2_SESSION_RECV_RST_STREAM',
    'HTTP2_SESSION_RECV_GOAWAY',
    'SSL_CONNECT_JOB_RESTART_WITH_ECH_CONFIG_LIST',
  ]);
  const spans = capture.collectSpans([
    'TCP_CONNECT_ATTEMPT',
    'HTTP_STREAM_JOB_WAITING',
    'HTTP_CACHE_ADD_TO_ENTRY',
    'PAC_FILE_DECIDER',
    'PROXY_RESOLUTION_SERVICE_WAITING_FOR_INIT_PAC',
    'WAITING_FOR_PROXY_RESOLVER_THREAD',
  ]);
  const ev = (name: string) => events.get(name) ?? [];
  const sp = (name: string) => spans.get(name) ?? [];

  // ------------------------------------------------------------------ overview
  if (rows.length && totalTime > 0) {
    const totals = STAGES.map((_, i) => rows.reduce((a, r) => a + r.stages[i], 0));
    const order = totals.map((v, i) => [v, i] as const).sort((a, b) => b[0] - a[0]);
    const [topValue, topIndex] = order[0];
    const byHost = new Map<string, number>();
    for (const r of rows) byHost.set(r.host, (byHost.get(r.host) ?? 0) + r.stages[topIndex]);
    const hostOrder = [...byHost.entries()].sort((a, b) => b[1] - a[1]);
    const [topHost, topHostValue] = hostOrder[0] ?? ['', 0];
    const concentrated = topValue > 0 && topHostValue / topValue >= 0.5;
    out.add({
      id: 'overview-stages',
      area: 'Overview',
      severity: 'info',
      title: `Most request time went to "${STAGES[topIndex].label}" (${pct(topValue, totalTime)})`,
      detail:
        `Across ${plural(rows.length, 'request')}, combined time was ${ms(totalTime)}. ` +
        order
          .slice(0, 3)
          .filter(([v]) => v > 0)
          .map(([v, i]) => `${STAGES[i].label}: ${ms(v)} (${pct(v, totalTime)})`)
          .join('; ') +
        '. ' +
        (concentrated
          ? `${pct(topHostValue, topValue)} of the "${STAGES[topIndex].label}" time was on ${topHost}.`
          : `The "${STAGES[topIndex].label}" time is spread over ${plural(hostOrder.filter(([, v]) => v > 0).length, 'host')}.`),
      lookInto: concentrated
        ? `Start with ${topHost}: one host dominating a stage usually means that server, or the route to it.`
        : 'A stage that is slow for many unrelated hosts points at this machine or its network rather than at any one server.',
      impactMs: 0,
      requests: [],
      hosts: hostOrder.slice(0, 8).map(([h]) => h),
      facts: order.filter(([v]) => v >= 1).map(([v, i]) => ({ label: STAGES[i].label, value: `${ms(v)} · ${pct(v, totalTime)}` })),
    });
  }

  // ------------------------------------------------------------------ TLS
  const tls = connections.filter((c) => c.kind === 'tls');
  const tlsDone = tls.filter((c) => c.handshakeFinished && c.tlsMs !== null);
  const connRequests = (list: ConnectionRow[]) => list.flatMap((c) => capture.requestsUsing(c.sourceIndex));

  const slow = tlsDone.filter((c) => c.excessMs !== null && c.excessMs >= 100 && c.tlsMs! >= 2 * (c.expectedRoundTrips * (c.tcpMs ?? 0) + c.certMs));
  if (slow.length) {
    const allHosts = new Set(tlsDone.map((c) => c.host));
    const slowHosts = topHosts(slow.map((c) => [c.host, c.excessMs!] as [string, number]));
    const spread = slowHosts.length / Math.max(1, allHosts.size);
    const widespread = spread >= 0.5 && slowHosts.length >= 3;
    const excess = slow.reduce((a, c) => a + c.excessMs!, 0);
    const lateReply = slow.filter((c) => c.firstReplyMs !== null && c.tcpMs !== null).map((c) => c.firstReplyMs! - c.tcpMs!);
    out.add({
      id: 'tls-slow',
      area: 'TLS',
      severity: widespread || excess >= 2000 ? 'high' : 'medium',
      title: widespread
        ? `TLS handshakes are slow to most sites (${slowHosts.length} of ${allHosts.size} hosts)`
        : `TLS handshakes to ${plural(slowHosts.length, 'host')} take far longer than the network explains`,
      detail:
        `${slow.length} of ${plural(tlsDone.length, 'new secure connection')} spent ${ms(excess)} in total beyond what network round trips and certificate checking account for. ` +
        `On those, opening the TCP connection took a median of ${ms(median(slow.map((c) => c.tcpMs ?? 0)))} (about one round trip) while the TLS handshake took ${ms(median(slow.map((c) => c.tlsMs!)))}.` +
        (lateReply.length ? ` The server's first handshake reply arrived a median of ${ms(Math.max(0, median(lateReply)))} later than one round trip would take.` : ''),
      lookInto: widespread
        ? 'Unrelated sites are affected, so the cause is probably on this side: security software or a proxy that decrypts HTTPS, a VPN, or a busy machine. Try the same sites with that software paused or from another network, and check the certificate issuers in the Connections view.'
        : `It is concentrated on ${listHosts(slowHosts)}, which points at those servers or their CDN. Compare from another network to confirm.`,
      impactMs: excess,
      requests: connRequests(slow),
      hosts: slowHosts,
      rank: (r) => stage(r, 'tls'),
      facts: [
        { label: 'Slow handshakes', value: `${slow.length} of ${tlsDone.length}` },
        { label: 'Hosts affected', value: `${slowHosts.length} of ${allHosts.size}` },
        { label: 'Unexplained time', value: ms(excess) },
        { label: 'Median TCP connect', value: ms(median(slow.map((c) => c.tcpMs ?? 0))) },
        { label: 'Median TLS handshake', value: ms(median(slow.map((c) => c.tlsMs!))) },
      ],
    });
  }

  const resigned = tls.filter((c) => c.publicRoot === false && looksPublic(c.host));
  const resignedHosts = [...new Set(resigned.map((c) => c.host))];
  if (resignedHosts.length >= 2) {
    const checked = tls.filter((c) => c.publicRoot !== null && looksPublic(c.host));
    out.add({
      id: 'tls-inspection',
      area: 'TLS',
      severity: resigned.length >= checked.length * 0.5 ? 'high' : 'medium',
      title: `HTTPS to ${plural(resignedHosts.length, 'public site')} is being decrypted and re-signed on the way`,
      detail:
        `${resigned.length} of ${plural(checked.length, 'connection')} to public sites presented a certificate that chains to a root which is not one of the publicly trusted ones. ` +
        'Public sites do not use such certificates, so something between the browser and the sites is terminating TLS and issuing its own: security software on this machine, or a corporate or filtering proxy.',
      lookInto:
        'Open one of these connections in the Connections view to see who issued the certificate; that names the product. Every new connection then pays two handshakes plus whatever the inspecting product does, which is a common cause of TLS being slow everywhere.',
      impactMs: resigned.reduce((a, c) => a + (c.tlsMs ?? 0), 0),
      requests: connRequests(resigned),
      hosts: resignedHosts,
      rank: (r) => stage(r, 'tls'),
      facts: [
        { label: 'Connections re-signed', value: `${resigned.length} of ${checked.length}` },
        { label: 'Sites', value: String(resignedHosts.length) },
      ],
    });
  }

  const certSlow = tlsDone.filter((c) => c.certMs >= 100);
  if (certSlow.length) {
    const total = certSlow.reduce((a, c) => a + c.certMs, 0);
    out.add({
      id: 'tls-cert-check',
      area: 'TLS',
      severity: total >= 2000 ? 'medium' : 'low',
      title: `Checking server certificates was slow on ${plural(certSlow.length, 'connection')} (${ms(total)})`,
      detail: `The certificate check normally takes a few milliseconds. Here it took a median of ${ms(median(certSlow.map((c) => c.certMs)))} on ${certSlow.length} connections.`,
      lookInto:
        'Usual reasons: the server left out an intermediate certificate, so the browser had to download it; the machine was busy; or a locally installed root is involved. Chrome does not log certificate downloads as such, so look for plain-http requests to certificate-authority addresses at the same moment.',
      impactMs: total,
      requests: connRequests(certSlow),
      hosts: topHosts(certSlow.map((c) => [c.host, c.certMs] as [string, number])),
      rank: (r) => stage(r, 'tls'),
      facts: [{ label: 'Slowest check', value: ms(Math.max(...certSlow.map((c) => c.certMs))) }],
    });
  }

  {
    // Repeated new connections to one host: each pays TCP + TLS again.
    const byHost = new Map<string, ConnectionRow[]>();
    for (const c of tlsDone) {
      const list = byHost.get(c.host);
      if (list) list.push(c);
      else byHost.set(c.host, [c]);
    }
    const churn: { host: string; count: number; allowed: number; cost: number; resumed: number }[] = [];
    for (const [host, list] of byHost) {
      if (!host) continue;
      const multiplexed = list.some((c) => c.protocol === 'h2');
      const allowed = multiplexed ? 2 : 6;
      if (list.length <= allowed) continue;
      const extra = [...list].sort((a, b) => a.start - b.start).slice(allowed);
      churn.push({
        host,
        count: list.length,
        allowed,
        cost: extra.reduce((a, c) => a + (c.tcpMs ?? 0) + (c.tlsMs ?? 0), 0),
        resumed: list.filter((c) => c.resumed).length,
      });
    }
    churn.sort((a, b) => b.cost - a.cost);
    const cost = churn.reduce((a, c) => a + c.cost, 0);
    if (churn.length && cost >= 200) {
      const hostSet = new Set(churn.map((c) => c.host));
      const neverResumed = churn.filter((c) => c.resumed === 0).length;
      out.add({
        id: 'connection-churn',
        area: 'Connections',
        severity: cost >= 3000 ? 'medium' : 'low',
        title: `${plural(churn.length, 'host')} needed new connections again and again (${ms(cost)} of repeated setup)`,
        detail:
          `Connections are meant to be kept and reused. ${churn
            .slice(0, 3)
            .map((c) => `${c.host} opened ${c.count}`)
            .join('; ')}. ` +
          (neverResumed ? `On ${neverResumed} of these hosts no handshake was a quick resumption of an earlier session, so each paid the full cost.` : ''),
        lookInto:
          'Connections that keep being closed are the usual reason: a server or middlebox with a short idle timeout, or errors forcing reconnects. Check "why closed" in the Connections view. Over a long capture some re-opening after idle periods is normal.',
        impactMs: cost,
        requests: connRequests(tlsDone.filter((c) => hostSet.has(c.host))),
        hosts: churn.map((c) => c.host),
        rank: (r) => stage(r, 'connect') + stage(r, 'tls'),
        facts: churn.slice(0, 5).map((c) => ({ label: c.host, value: `${c.count} connections, ${c.resumed} resumed` })),
      });
    }
  }

  const oldTls = tlsDone.filter((c) => c.tlsVersion && !c.tlsVersion.includes('1.3'));
  if (oldTls.length) {
    const hosts = [...new Set(oldTls.map((c) => c.host))];
    const cost = oldTls.filter((c) => !c.resumed).reduce((a, c) => a + (c.tcpMs ?? 0), 0);
    out.add({
      id: 'tls-old-version',
      area: 'TLS',
      severity: 'low',
      title: `${plural(hosts.length, 'host')} still ${v(hosts.length, 'uses', 'use')} TLS 1.2 or older`,
      detail: `A full handshake before TLS 1.3 needs two round trips instead of one. That added roughly ${ms(cost)} over ${plural(oldTls.length, 'connection')} here.`,
      lookInto: 'Only fixable on the server side. Worth knowing when one of these hosts is the slow one, and on high-latency links.',
      impactMs: cost,
      requests: connRequests(oldTls),
      hosts,
      rank: (r) => stage(r, 'tls'),
      facts: [...new Set(oldTls.map((c) => c.tlsVersion))].map((v) => ({ label: v, value: plural(oldTls.filter((c) => c.tlsVersion === v).length, 'connection') })),
    });
  }

  {
    const full = tlsDone.filter((c) => !c.resumed && c.excessMs !== null);
    const pq = full.filter((c) => c.postQuantum).map((c) => c.excessMs!);
    const classic = full.filter((c) => c.keyExchange && !c.postQuantum).map((c) => c.excessMs!);
    if (pq.length >= 4 && classic.length >= 4) {
      const a = median(pq);
      const b = median(classic);
      if (a >= b + 50 && a >= 2 * b) {
        out.add({
          id: 'tls-post-quantum',
          area: 'TLS',
          severity: 'low',
          title: 'Handshakes using the larger post-quantum key exchange are slower here',
          detail: `${pq.length} handshakes used a post-quantum hybrid key exchange and had a median of ${ms(a)} of unexplained handshake time; ${classic.length} using a classic one had ${ms(b)}.`,
          lookInto:
            'The post-quantum hello is too big for one network packet. Some firewalls and inspection products handle that badly. If the gap holds up across more captures, test with the browser\'s post-quantum key agreement setting turned off to confirm.',
          impactMs: Math.max(0, a - b) * pq.length,
          requests: connRequests(tlsDone.filter((c) => c.postQuantum)),
          rank: (r) => stage(r, 'tls'),
          facts: [
            { label: 'Post-quantum median', value: ms(a) },
            { label: 'Classic median', value: ms(b) },
          ],
        });
      }
    }
  }

  const tlsFailed = tls.filter((c) => c.error && c.error !== 'ERR_ABORTED');
  if (tlsFailed.length) {
    const byError = new Map<string, number>();
    for (const c of tlsFailed) byError.set(c.error, (byError.get(c.error) ?? 0) + 1);
    out.add({
      id: 'tls-failed',
      area: 'TLS',
      severity: 'medium',
      title: `${plural(tlsFailed.length, 'TLS handshake')} failed`,
      detail: [...byError.entries()].map(([e, n]) => `${n} × ${e}`).join(', ') + '.',
      lookInto: 'Failed handshakes are retried or surface as errors on the page. Certificate errors point at the site or at traffic inspection; protocol errors and resets often point at something in between interfering.',
      impactMs: 0,
      requests: connRequests(tlsFailed),
      hosts: [...new Set(tlsFailed.map((c) => c.host))],
      facts: [...byError.entries()].map(([e, n]) => ({ label: e, value: String(n) })),
    });
  }

  const clientCert = tls.filter((c) => c.clientCertRequested);
  if (clientCert.length) {
    out.add({
      id: 'tls-client-cert',
      area: 'TLS',
      severity: 'info',
      title: `${plural(new Set(clientCert.map((c) => c.host)).size, 'host')} asked for a client certificate`,
      detail: 'The server asked the browser to identify itself with a certificate during the handshake.',
      lookInto: 'If handshakes to these hosts are slow, the wait may be a certificate prompt, a smart card or a hardware key store.',
      impactMs: 0,
      requests: connRequests(clientCert),
      hosts: [...new Set(clientCert.map((c) => c.host))],
      facts: [],
    });
  }

  if (ev('SSL_CONNECT_JOB_RESTART_WITH_ECH_CONFIG_LIST').length) {
    const list = ev('SSL_CONNECT_JOB_RESTART_WITH_ECH_CONFIG_LIST');
    out.add({
      id: 'tls-ech-retry',
      area: 'TLS',
      severity: 'low',
      title: `${plural(list.length, 'TLS handshake')} had to be redone with new privacy settings`,
      detail: 'The server rejected the Encrypted Client Hello settings the browser had, supplied new ones, and the handshake ran a second time.',
      lookInto: 'Usually stale DNS records for the site. Each occurrence costs one extra full handshake.',
      impactMs: 0,
      requests: requestsOfEvents(list),
      facts: [],
    });
  }

  // ------------------------------------------------------------------ server wait
  {
    const byHost = new Map<string, RequestRow[]>();
    for (const r of rows) {
      if (stage(r, 'wait') < 1) continue;
      const list = byHost.get(r.host);
      if (list) list.push(r);
      else byHost.set(r.host, [r]);
    }
    const slowHosts: { host: string; median: number; total: number; rows: RequestRow[] }[] = [];
    for (const [host, list] of byHost) {
      const waits = list.map((r) => stage(r, 'wait'));
      const med = median(waits);
      if ((list.length >= 3 && med >= 500) || Math.max(...waits) >= 3000) {
        slowHosts.push({ host, median: med, total: waits.reduce((a, b) => a + b, 0), rows: list });
      }
    }
    slowHosts.sort((a, b) => b.total - a.total);
    const total = slowHosts.reduce((a, h) => a + h.total, 0);
    if (slowHosts.length) {
      out.add({
        id: 'server-wait',
        area: 'Server',
        severity: total >= 0.3 * totalTime ? 'medium' : 'low',
        title: `${plural(slowHosts.length, 'host')} ${v(slowHosts.length, 'is', 'are')} slow to start responding (${ms(total)} waiting, ${pct(total, totalTime)} of all request time)`,
        detail:
          'After the request was sent, the browser waited this long for the first byte of the response. ' +
          slowHosts
            .slice(0, 4)
            .map((h) => `${h.host}: typically ${ms(h.median)} over ${plural(h.rows.length, 'request')}`)
            .join('; ') +
          '.',
        lookInto:
          'This is time on the server side or on the way back, not connection setup. Compare the wait with the TCP connect time to the same host: a wait far above one round trip is the backend working. If every host shows it, suspect the network path or a proxy instead.',
        impactMs: total,
        requests: slowHosts.flatMap((h) => h.rows.map((r) => r.index)),
        hosts: slowHosts.map((h) => h.host),
        rank: (r) => stage(r, 'wait'),
        facts: slowHosts.slice(0, 6).map((h) => ({ label: h.host, value: `median ${ms(h.median)} × ${h.rows.length}` })),
      });
    }
  }

  // ------------------------------------------------------------------ queuing for a connection
  {
    const perHost = ev('SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP');
    const global = ev('SOCKET_POOL_STALLED_MAX_SOCKETS');
    const streams = ev('HTTP2_SESSION_STALLED_MAX_STREAMS');
    const affected = [...new Set(requestsOfEvents([...perHost, ...global, ...streams]))];
    if (affected.length) {
      const cost = affected.reduce((a, i) => a + stage(rows[i], 'queue'), 0);
      out.add({
        id: 'connection-queue',
        area: 'Connections',
        severity: cost >= 2000 ? 'medium' : 'low',
        title: `${plural(affected.length, 'request')} had to queue for a free connection`,
        detail:
          [
            perHost.length ? `${perHost.length} times all 6 connections to a host were busy` : '',
            global.length ? `${global.length} times the browser-wide connection limit was reached` : '',
            streams.length ? `${streams.length} times a server's limit on parallel HTTP/2 requests was reached` : '',
          ]
            .filter(Boolean)
            .join('; ') + `. Those requests spent ${ms(cost)} in "Getting a connection".`,
        lookInto:
          'The 6-per-host limit only applies to HTTP/1.1. Look at the Proto column for these hosts: a server that does not offer HTTP/2, or slow responses holding connections, is the usual cause.',
        impactMs: cost,
        requests: affected,
        rank: (r) => stage(r, 'queue'),
        facts: [
          { label: 'Per-host limit hits', value: String(perHost.length) },
          { label: 'Browser-wide limit hits', value: String(global.length) },
          { label: 'HTTP/2 stream limit hits', value: String(streams.length) },
        ].filter((f) => f.value !== '0'),
      });
    }
  }

  // ------------------------------------------------------------------ DNS
  {
    const looked = rows.filter((r) => stage(r, 'dns') >= 1);
    const slowDns = looked.filter((r) => stage(r, 'dns') >= 200);
    const timeouts = ev('HOST_RESOLVER_DNS_TASK_TIMEOUT').length;
    if (slowDns.length || timeouts) {
      const hostsAll = new Set(looked.map((r) => r.host));
      const hostsSlow = topHosts(slowDns.map((r) => [r.host, stage(r, 'dns')] as [string, number]));
      const total = slowDns.reduce((a, r) => a + stage(r, 'dns'), 0);
      const widespread = hostsSlow.length >= 3 && hostsSlow.length / Math.max(1, hostsAll.size) >= 0.5;
      out.add({
        id: 'dns-slow',
        area: 'DNS',
        severity: total >= 3000 || timeouts ? 'medium' : 'low',
        title: slowDns.length ? `DNS lookups were slow for ${plural(hostsSlow.length, 'hostname')} (${ms(total)} across ${plural(slowDns.length, 'request')})` : `${plural(timeouts, 'DNS query', 'DNS queries')} timed out`,
        detail:
          `A lookup that is not already cached normally takes tens of milliseconds. ${slowDns.length} requests waited 200 ms or more, with a median of ${ms(median(slowDns.map((r) => stage(r, 'dns'))))}.` +
          (timeouts ? ` ${plural(timeouts, 'query', 'queries')} timed out outright.` : ''),
        lookInto: widespread
          ? 'Most names were slow, so the resolver itself is: check which DNS server this machine uses, whether a VPN redirects DNS, and whether secure DNS (DNS-over-HTTPS) is timing out before falling back.'
          : `Only some names were slow (${listHosts(hostsSlow)}), which points at those domains' DNS rather than at the resolver.`,
        impactMs: total,
        requests: slowDns.map((r) => r.index),
        hosts: hostsSlow,
        rank: (r) => stage(r, 'dns'),
        facts: [
          { label: 'Names slow', value: `${hostsSlow.length} of ${hostsAll.size} looked up` },
          { label: 'Timeouts', value: String(timeouts) },
        ],
      });
    }
  }

  // ------------------------------------------------------------------ proxy
  {
    const slowProxy = rows.filter((r) => stage(r, 'proxy') >= 100);
    const total = rows.reduce((a, r) => a + stage(r, 'proxy'), 0);
    const pac = [...sp('PAC_FILE_DECIDER'), ...sp('PROXY_RESOLUTION_SERVICE_WAITING_FOR_INIT_PAC'), ...sp('WAITING_FOR_PROXY_RESOLVER_THREAD')].filter((s) => spanDur(s) >= 100);
    const fallbacks = ev('PROXY_LIST_FALLBACK').length;
    if (slowProxy.length || pac.length || fallbacks) {
      const pacTime = pac.reduce((a, s) => a + spanDur(s), 0);
      out.add({
        id: 'proxy-slow',
        area: 'Proxy',
        severity: total >= 2000 || pacTime >= 2000 ? 'medium' : 'low',
        title: `Working out the proxy was slow (${ms(Math.max(total, pacTime))})`,
        detail:
          [
            slowProxy.length ? `${plural(slowProxy.length, 'request')} spent 100 ms or more choosing a proxy` : '',
            pac.length ? `the proxy auto-config script took ${ms(pacTime)} to find, load or run` : '',
            fallbacks ? `${plural(fallbacks, 'time')} a proxy failed and the next one was tried` : '',
          ]
            .filter(Boolean)
            .join('; ') + '.',
        lookInto:
          'Check the machine\'s proxy settings. "Automatically detect settings" makes the browser search the network for a config script and wait when there is none. A script that is slow to download, or that does DNS lookups, delays every request.',
        impactMs: Math.max(total, pacTime),
        requests: slowProxy.map((r) => r.index),
        rank: (r) => stage(r, 'proxy'),
        facts: [
          { label: 'Time choosing proxy', value: ms(total) },
          { label: 'Proxy fallbacks', value: String(fallbacks) },
        ],
      });
    }
  }

  // ------------------------------------------------------------------ TCP connect
  {
    const slowAttempts = sp('TCP_CONNECT_ATTEMPT').filter((s) => spanDur(s) >= 900);
    const timedOut = ev('CONNECT_JOB_TIMED_OUT');
    const v6 = ev('TRANSPORT_CONNECT_JOB_IPV6_FALLBACK');
    const slowReqs = rows.filter((r) => stage(r, 'connect') >= 500);
    if (slowAttempts.length || timedOut.length || v6.length || slowReqs.length) {
      const durations = slowAttempts.map(spanDur);
      const nearRetry = durations.filter((v) => Math.abs(v - 1000) <= 200 || Math.abs(v - 3000) <= 300 || Math.abs(v - 7000) <= 500).length;
      const affected = [...new Set([...slowReqs.map((r) => r.index), ...slowAttempts.flatMap((s) => capture.requestsUsing(d.src[d.sBeginEv[s]])), ...requestsOfEvents(timedOut)])];
      const cost = affected.reduce((a, i) => a + stage(rows[i], 'connect'), 0);
      out.add({
        id: 'tcp-slow',
        area: 'Network',
        severity: cost >= 3000 || timedOut.length ? 'medium' : 'low',
        title: `Opening connections was slow: ${[
          slowAttempts.length ? `${plural(slowAttempts.length, 'attempt')} took about a second or more` : '',
          timedOut.length ? `${timedOut.length} timed out` : '',
          v6.length ? `${v6.length} fell back from IPv6 to IPv4` : '',
        ]
          .filter(Boolean)
          .join(', ') || `${plural(slowReqs.length, 'request')} waited 500 ms or more`}`,
        detail:
          'A TCP connect is one round trip and normally takes well under 100 ms. ' +
          (nearRetry
            ? `${nearRetry} of the slow attempts took close to 1, 3 or 7 seconds. Those are the points at which a lost first packet is re-sent, so they suggest the first packet was dropped rather than a slow link.`
            : '') +
          (v6.length ? ' IPv6 addresses not answering in time made the browser start IPv4 attempts alongside.' : '') +
          ` Requests affected spent ${ms(cost)} connecting.`,
        lookInto:
          'Dropped connection packets point at packet loss, an overloaded server, or a firewall discarding them silently. If it is always the same addresses, see the Connections view for which. IPv6 fallbacks mean IPv6 is advertised but does not work on this network.',
        impactMs: cost,
        requests: affected,
        rank: (r) => stage(r, 'connect'),
        facts: [
          { label: 'Attempts of 0.9 s or more', value: String(slowAttempts.length) },
          { label: 'Near 1 s / 3 s / 7 s', value: String(nearRetry) },
          { label: 'Timed out', value: String(timedOut.length) },
          { label: 'IPv6 fallbacks', value: String(v6.length) },
        ],
      });
    }
  }

  // ------------------------------------------------------------------ HTTP/3 attempts
  {
    const held = sp('HTTP_STREAM_JOB_WAITING').filter((s) => spanDur(s) >= 200);
    if (held.length) {
      const total = held.reduce((a, s) => a + spanDur(s), 0);
      out.add({
        id: 'h3-wait',
        area: 'Connections',
        severity: total >= 2000 ? 'medium' : 'low',
        title: `Requests waited ${ms(total)} on other connection attempts before going ahead`,
        detail: `${plural(held.length, 'connection attempt')} ${v(held.length, 'was', 'were')} held back for 200 ms or more while another attempt, normally HTTP/3, got a head start.`,
        lookInto:
          'If the HTTP/3 attempts then fail, UDP is probably blocked or dropped on this network, and every new connection pays this wait before falling back. Check the Connections view for h3 connections that never carried a request.',
        impactMs: total,
        requests: held.flatMap((s) => capture.requestsUsing(d.src[d.sBeginEv[s]])),
        rank: (r) => stage(r, 'queue'),
        facts: [{ label: 'Longest hold', value: ms(Math.max(...held.map(spanDur))) }],
      });
    }
  }

  // ------------------------------------------------------------------ browser side
  {
    const blocked = rows.filter((r) => stage(r, 'blocked') >= 100);
    if (blocked.length) {
      const total = blocked.reduce((a, r) => a + stage(r, 'blocked'), 0);
      out.add({
        id: 'browser-held',
        area: 'Browser',
        severity: total >= 2000 ? 'medium' : 'low',
        title: `${plural(blocked.length, 'request')} ${v(blocked.length, 'was', 'were')} held up inside the browser (${ms(total)})`,
        detail: 'Before and after the network part, each request is shown to extensions, policy checks and the page. These requests spent 100 ms or more there.',
        lookInto: 'An extension that inspects or rewrites requests is the usual cause. Try a window with extensions disabled. Open a request and look at which "Checks by…" or "Handing…" step took the time.',
        impactMs: total,
        requests: blocked.map((r) => r.index),
        rank: (r) => stage(r, 'blocked'),
        facts: [],
      });
    }
    const locked = sp('HTTP_CACHE_ADD_TO_ENTRY').filter((s) => spanDur(s) >= 500);
    if (locked.length) {
      const total = locked.reduce((a, s) => a + spanDur(s), 0);
      out.add({
        id: 'cache-lock',
        area: 'Browser',
        severity: total >= 3000 ? 'medium' : 'low',
        title: `${plural(locked.length, 'request')} waited for another request for the same URL (${ms(total)})`,
        detail: 'Only one request at a time may write a given cache entry, so a second request for the same URL waits for the first. These waited half a second or more.',
        lookInto: 'Find the earlier request for the same URL: that one is slow or stuck, and this is a knock-on effect. The browser gives up waiting after 20 seconds.',
        impactMs: total,
        requests: locked.flatMap((s) => requestsOfSource(d.src[d.sBeginEv[s]])),
        rank: (r) => stage(r, 'cache'),
        facts: [],
      });
    }
  }

  // ------------------------------------------------------------------ retries, resets
  {
    const retries = ev('HTTP_TRANSACTION_RESTART_AFTER_ERROR');
    if (retries.length) {
      out.add({
        id: 'retries',
        area: 'Connections',
        severity: retries.length >= 10 ? 'medium' : 'low',
        title: `${plural(retries.length, 'request')} had to be retried after the connection failed`,
        detail: 'The connection broke before any response arrived, and the browser quietly sent the request again on another one.',
        lookInto: 'Typically a reused connection that the server or a middlebox had already closed. Frequent retries suggest an idle timeout somewhere shorter than the browser expects. Each costs the failed attempt plus a new connection.',
        impactMs: 0,
        requests: requestsOfEvents(retries),
        facts: [],
      });
    }
    const resets = ev('HTTP2_SESSION_RECV_RST_STREAM').length;
    if (resets >= 5) {
      out.add({
        id: 'h2-resets',
        area: 'Connections',
        severity: 'info',
        title: `Servers cancelled ${plural(resets, 'HTTP/2 request')} mid-flight`,
        detail: `${resets} stream resets were received, and ${ev('HTTP2_SESSION_RECV_GOAWAY').length} connections were retired by the server.`,
        lookInto: 'A few are routine. Many from one host suggest that server is refusing or shedding requests.',
        impactMs: 0,
        requests: [],
        facts: [],
      });
    }
  }

  // ------------------------------------------------------------------ network changes
  {
    const changes = [...ev('NETWORK_CHANGED'), ...ev('NETWORK_IP_ADDRESSES_CHANGED')];
    const casualties = rows.filter((r) => r.error === 'ERR_NETWORK_CHANGED' || r.error === 'ERR_INTERNET_DISCONNECTED');
    // Events in the first second are the browser discovering its network at start-up.
    const mid = changes.filter((e) => capture.rel(d.time[e]) > 1000);
    if (casualties.length || mid.length) {
      out.add({
        id: 'network-change',
        area: 'Network',
        severity: casualties.length ? 'medium' : 'info',
        title: casualties.length ? `The network changed mid-capture and ${plural(casualties.length, 'request')} failed because of it` : `The network changed ${plural(mid.length, 'time')} during the capture`,
        detail: `Change events at ${[...new Set(mid.map((e) => `${(capture.rel(d.time[e]) / 1000).toFixed(1)} s`))].slice(0, 8).join(', ') || 'start-up only'}. On a change the browser drops its connections; requests in flight fail and everything reconnects.`,
        lookInto: 'Wi-Fi roaming, a VPN connecting or dropping, a docking station, or a flaky adapter. Slowness right after each change is reconnection cost.',
        impactMs: 0,
        requests: casualties.map((r) => r.index),
        facts: [{ label: 'Change events', value: String(mid.length) }],
      });
    }
  }

  // ------------------------------------------------------------------ errors
  {
    const failed = rows.filter((r) => r.error && r.error !== 'ERR_ABORTED');
    const serverErrors = rows.filter((r) => r.status >= 500);
    if (failed.length || serverErrors.length) {
      const byError = new Map<string, number>();
      for (const r of failed) byError.set(r.error, (byError.get(r.error) ?? 0) + 1);
      const order = [...byError.entries()].sort((a, b) => b[1] - a[1]);
      out.add({
        id: 'errors',
        area: 'Errors',
        severity: failed.length >= Math.max(3, rows.length * 0.05) ? 'medium' : 'low',
        title: [failed.length ? `${plural(failed.length, 'request')} failed at the network level` : '', serverErrors.length ? `${plural(serverErrors.length, 'request')} got a 5xx server error` : '']
          .filter(Boolean)
          .join('; '),
        detail: order.length ? order.slice(0, 6).map(([e, n]) => `${n} × ${e}`).join(', ') + '.' : 'No network-level failures; the server answered with an error status.',
        lookInto: 'Filter the request list with is:failed or status:5xx. One host failing is that host; the same error across many hosts is this machine or its network.',
        impactMs: 0,
        requests: [...failed, ...serverErrors].map((r) => r.index),
        facts: order.slice(0, 6).map(([e, n]) => ({ label: e, value: String(n) })),
      });
    }
  }

  // ------------------------------------------------------------------ capture quality
  {
    const unfinished = rows.filter((r) => r.unfinished).length;
    const notes: string[] = [];
    if (summary.truncated) notes.push('The file stops mid-capture, usually because the browser closed or crashed before finishing it. Whatever happened after that point is missing.');
    if (!summary.hasConstants) notes.push('The file has no table of names, so steps cannot be identified and most analysis is unavailable.');
    if (unfinished) notes.push(`${plural(unfinished, 'request')} ${v(unfinished, 'was', 'were')} still running when the capture ended, so timings there are incomplete.`);
    const earlier = rows.filter((r) => r.beforeCapture > 0).length;
    if (earlier) notes.push(`${plural(earlier, 'request')} ${v(earlier, 'was', 'were')} already under way when the capture began; what happened to ${v(earlier, 'it', 'them')} before that, including connection setup, is not in the capture.`);
    if (summary.durationMs < 5000 && rows.length < 20) notes.push('The capture is very short. A problem that comes and goes may not be in it.');
    if (summary.badLines) notes.push(`${plural(summary.badLines, 'line')} could not be read and ${v(summary.badLines, 'was', 'were')} skipped.`);
    if (notes.length) {
      out.add({
        id: 'capture-quality',
        area: 'Capture',
        severity: summary.truncated || !summary.hasConstants ? 'low' : 'info',
        title: 'How far to trust this capture',
        detail: notes.join(' '),
        lookInto: 'For slowness that comes and goes, start capturing, reproduce the problem, then stop: the capture should cover a slow period from before it starts.',
        impactMs: 0,
        requests: rows.filter((r) => r.unfinished).map((r) => r.index),
        facts: [],
      });
    }
  }

  return out.findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.impactMs - a.impactMs);
}
