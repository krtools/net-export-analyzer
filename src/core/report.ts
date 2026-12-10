import type { Capture } from './capture';
import { buildConnections, type ConnectionRow } from './connections';
import { analyze, type Finding } from './findings';
import { STAGES, type RequestRow } from './types';

/**
 * Text outputs for sharing: a Markdown report for people, and a compact JSON digest
 * sized for pasting into an LLM. Both can have URLs reduced or hostnames replaced
 * first, because a capture names every site that was visited.
 */

/** none: as captured. paths: keep hostnames, drop paths and query strings. hosts: replace hostnames too. */
export type Redaction = 'none' | 'paths' | 'hosts';

const ms = (v: number) => (v >= 10_000 ? `${(v / 1000).toFixed(1)} s` : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);
const pct = (part: number, whole: number) => (whole > 0 ? `${((100 * part) / whole).toFixed(part / whole < 0.1 ? 1 : 0)}%` : '0%');

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export interface HostStats {
  host: string;
  requests: number;
  totalMs: number;
  medianMs: number;
  p90Ms: number;
  failed: number;
  /** Total ms per stage, same order as STAGES. */
  stageTotals: number[];
  /** Median ms per stage. */
  stageMedians: number[];
  /** 90th percentile ms per stage. */
  stageP90: number[];
}

export function hostStats(rows: RequestRow[]): HostStats[] {
  const groups = new Map<string, RequestRow[]>();
  for (const r of rows) {
    const key = r.host || '(no host)';
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  const out: HostStats[] = [];
  for (const [host, list] of groups) {
    const durations = list.map((r) => r.duration).sort((a, b) => a - b);
    const perStage = STAGES.map((_, i) => list.map((r) => r.stages[i]).sort((a, b) => a - b));
    out.push({
      host,
      requests: list.length,
      totalMs: durations.reduce((a, b) => a + b, 0),
      medianMs: quantile(durations, 0.5),
      p90Ms: quantile(durations, 0.9),
      failed: list.filter((r) => r.status >= 400 || (r.error && r.error !== 'ERR_ABORTED')).length,
      stageTotals: perStage.map((v) => v.reduce((a, b) => a + b, 0)),
      stageMedians: perStage.map((v) => quantile(v, 0.5)),
      stageP90: perStage.map((v) => quantile(v, 0.9)),
    });
  }
  return out.sort((a, b) => b.totalMs - a.totalMs);
}

class Redactor {
  private names = new Map<string, string>();
  constructor(private mode: Redaction) {}

  host(h: string): string {
    if (this.mode !== 'hosts' || !h) return h;
    let alias = this.names.get(h);
    if (!alias) {
      alias = `host-${this.names.size + 1}`;
      this.names.set(h, alias);
    }
    return alias;
  }

  url(r: RequestRow): string {
    if (this.mode === 'none') return r.url;
    const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(r.url)?.[0] ?? '';
    return `${scheme}${this.host(r.host)}/…`;
  }

  /** Free text that may name hosts (finding titles and details). */
  text(s: string): string {
    if (this.mode !== 'hosts') return s;
    let out = s;
    // Longest first so a.example.com is replaced before example.com.
    for (const [real, alias] of [...this.names.entries()].sort((a, b) => b[0].length - a[0].length)) out = out.split(real).join(alias);
    return out;
  }

  /** Register every host up front so text() can replace names it meets later. */
  prime(hosts: Iterable<string>): void {
    for (const h of hosts) this.host(h);
  }
}

function stageLine(stages: number[]): string {
  return (
    STAGES.map((s, i) => (stages[i] >= 1 ? `${s.label} ${ms(stages[i])}` : ''))
      .filter(Boolean)
      .join(', ') || 'no time recorded'
  );
}

export interface ReportOptions {
  redact?: Redaction;
  fileName?: string;
  slowest?: number;
}

export function markdownReport(capture: Capture, options: ReportOptions = {}): string {
  const red = new Redactor(options.redact ?? 'none');
  const s = capture.summary();
  const rows = capture.requests();
  const connections = buildConnections(capture);
  const findings = analyze(capture, connections);
  red.prime(rows.map((r) => r.host));
  red.prime(connections.map((c) => c.host));
  const total = rows.reduce((a, r) => a + r.duration, 0);
  const totals = STAGES.map((_, i) => rows.reduce((a, r) => a + r.stages[i], 0));
  const lines: string[] = [];

  lines.push(`# Network capture report${options.fileName ? `: ${options.fileName}` : ''}`, '');
  lines.push(
    `- ${s.clientName ?? 'Unknown browser'} ${s.clientVersion ?? ''} on ${s.osType ?? 'unknown OS'}`.trimEnd(),
    `- ${s.startWallClockMs ? `Started ${new Date(s.startWallClockMs).toISOString()}, ` : ''}${ms(s.durationMs)} captured`,
    `- ${rows.length} requests, ${connections.length} new connections, ${s.eventCount.toLocaleString('en-US')} events`,
    `- Capture mode: ${s.captureMode ?? 'unknown'}${s.truncated ? '. **The file was cut short.**' : ''}`,
  );
  if ((options.redact ?? 'none') !== 'none') lines.push(`- Redaction: ${options.redact === 'hosts' ? 'hostnames replaced, paths removed' : 'paths and query strings removed'}`);
  lines.push('');

  lines.push('## Things to look into', '');
  const notable = findings.filter((f) => f.id !== 'overview-stages');
  if (!notable.length) lines.push('Nothing stood out to the built-in checks.', '');
  for (const f of notable) {
    lines.push(`### ${red.text(f.title)}`, '');
    lines.push(`*${f.area} · ${f.severity}${f.impactMs ? ` · about ${ms(f.impactMs)}` : ''}${f.requestCount ? ` · ${f.requestCount} requests` : ''}*`, '');
    lines.push(red.text(f.detail), '');
    lines.push(`**Look into:** ${red.text(f.lookInto)}`, '');
    if (f.hosts.length) lines.push(`Hosts: ${f.hosts.map((h) => red.host(h)).join(', ')}`, '');
  }

  lines.push('## Where the time went', '');
  lines.push('| Stage | Time | Share |', '|---|---:|---:|');
  STAGES.forEach((st, i) => {
    if (totals[i] >= 1) lines.push(`| ${st.label} | ${ms(totals[i])} | ${pct(totals[i], total)} |`);
  });
  lines.push('', `Combined time of all requests: ${ms(total)}. Requests overlap, so this is more than the capture's length.`, '');

  lines.push('## Hosts', '');
  lines.push('| Host | Requests | Total | Median | 90th pct | Failed | Biggest stage |', '|---|---:|---:|---:|---:|---:|---|');
  for (const h of hostStats(rows).slice(0, 25)) {
    let top = 0;
    for (let i = 1; i < h.stageTotals.length; i++) if (h.stageTotals[i] > h.stageTotals[top]) top = i;
    lines.push(`| ${red.host(h.host)} | ${h.requests} | ${ms(h.totalMs)} | ${ms(h.medianMs)} | ${ms(h.p90Ms)} | ${h.failed || ''} | ${STAGES[top].label} (${pct(h.stageTotals[top], h.totalMs)}) |`);
  }
  lines.push('');

  const tls = connections.filter((c) => c.kind === 'tls' && c.handshakeFinished);
  if (tls.length) {
    lines.push('## TLS handshakes', '');
    lines.push('| Host | TLS | TCP connect | Handshake | Cert check | Unexplained | Resumed | Public root |', '|---|---|---:|---:|---:|---:|---|---|');
    for (const c of [...tls].sort((a, b) => (b.tlsMs ?? 0) - (a.tlsMs ?? 0)).slice(0, 25)) {
      lines.push(
        `| ${red.host(c.host)} | ${c.tlsVersion} | ${c.tcpMs === null ? '' : ms(c.tcpMs)} | ${ms(c.tlsMs ?? 0)} | ${ms(c.certMs)} | ${c.excessMs === null ? '' : ms(c.excessMs)} | ${c.resumed === null ? '' : c.resumed ? 'yes' : 'no'} | ${c.publicRoot === null ? '' : c.publicRoot ? 'yes' : '**no**'} |`,
      );
    }
    lines.push('', '"Unexplained" is handshake time beyond the round trips the TLS version needs (estimated from the TCP connect) and the certificate check.', '');
  }

  lines.push(`## Slowest requests`, '');
  for (const r of [...rows].sort((a, b) => b.duration - a.duration).slice(0, options.slowest ?? 15)) {
    lines.push(`- **${ms(r.duration)}** ${r.method} ${red.url(r)} — ${r.status || r.error || 'no response'}${r.protocol ? `, ${r.protocol}` : ''}  `, `  ${stageLine(r.stages)}`);
  }
  lines.push('');
  return lines.join('\n');
}

export interface Digest {
  about: string;
  capture: Record<string, unknown>;
  stageTotalsMs: Record<string, number>;
  findings: Pick<Finding, 'id' | 'area' | 'severity' | 'title' | 'detail' | 'impactMs' | 'requestCount' | 'hosts' | 'facts'>[];
  hosts: Record<string, unknown>[];
  tls: Record<string, unknown>;
  slowestRequests: Record<string, unknown>[];
}

/**
 * A compact, self-describing summary of the capture for handing to an LLM. It contains
 * aggregates and the worst examples, never raw events, headers or cookies.
 */
export function buildDigest(capture: Capture, options: ReportOptions = {}): Digest {
  const red = new Redactor(options.redact ?? 'paths');
  const s = capture.summary();
  const rows = capture.requests();
  const connections = buildConnections(capture);
  const findings = analyze(capture, connections);
  red.prime(rows.map((r) => r.host));
  red.prime(connections.map((c) => c.host));
  const round = (v: number | null) => (v === null ? null : Math.round(v));
  const stages = (values: number[]) => Object.fromEntries(STAGES.map((st, i) => [st.id, Math.round(values[i])]).filter(([, v]) => (v as number) >= 1));
  const tls = connections.filter((c) => c.kind === 'tls');
  const done = tls.filter((c) => c.handshakeFinished);
  const sorted = (pick: (c: ConnectionRow) => number | null) =>
    done
      .map(pick)
      .filter((v): v is number => v !== null)
      .sort((a, b) => a - b);

  return {
    about:
      'Summary of a Chrome/Edge net-export capture, produced by net-export-analyzer. Times are milliseconds. ' +
      'Each request\'s time is split into stages; "queue" means waiting to be given a connection, "wait" means request sent and waiting for the first response byte. ' +
      'TLS "excessMs" is handshake time beyond the round trips the TLS version needs (estimated from the TCP connect time) and the certificate check. ' +
      'Findings come from fixed rules and describe what the capture is consistent with, not proven causes.',
    capture: {
      browser: `${s.clientName ?? ''} ${s.clientVersion ?? ''}`.trim(),
      os: s.osType,
      durationMs: Math.round(s.durationMs),
      requests: rows.length,
      newConnections: connections.length,
      captureMode: s.captureMode,
      truncated: s.truncated,
      redaction: options.redact ?? 'paths',
    },
    stageTotalsMs: stages(STAGES.map((_, i) => rows.reduce((a, r) => a + r.stages[i], 0))),
    findings: findings.map((f) => ({
      id: f.id,
      area: f.area,
      severity: f.severity,
      title: red.text(f.title),
      detail: red.text(f.detail),
      impactMs: f.impactMs,
      requestCount: f.requestCount,
      hosts: f.hosts.map((h) => red.host(h)),
      facts: f.facts.map((x) => ({ label: red.text(x.label), value: x.value })),
    })),
    hosts: hostStats(rows)
      .slice(0, 30)
      .map((h) => ({
        host: red.host(h.host),
        requests: h.requests,
        failed: h.failed,
        totalMs: Math.round(h.totalMs),
        medianMs: Math.round(h.medianMs),
        p90Ms: Math.round(h.p90Ms),
        medianStageMs: stages(h.stageMedians),
        p90StageMs: stages(h.stageP90),
      })),
    tls: {
      handshakes: tls.length,
      finished: done.length,
      resumed: done.filter((c) => c.resumed).length,
      versions: Object.fromEntries([...new Set(done.map((c) => c.tlsVersion))].map((v) => [v || 'unknown', done.filter((c) => c.tlsVersion === v).length])),
      keyExchange: Object.fromEntries([...new Set(done.map((c) => c.keyExchange))].map((v) => [v || 'unknown', done.filter((c) => c.keyExchange === v).length])),
      notPublicRoot: done.filter((c) => c.publicRoot === false).length,
      medianTcpConnectMs: round(quantile(sorted((c) => c.tcpMs), 0.5)),
      medianHandshakeMs: round(quantile(sorted((c) => c.tlsMs), 0.5)),
      p90HandshakeMs: round(quantile(sorted((c) => c.tlsMs), 0.9)),
      medianExcessMs: round(quantile(sorted((c) => c.excessMs), 0.5)),
      p90ExcessMs: round(quantile(sorted((c) => c.excessMs), 0.9)),
      slowest: [...done]
        .sort((a, b) => (b.tlsMs ?? 0) - (a.tlsMs ?? 0))
        .slice(0, 12)
        .map((c) => ({
          host: red.host(c.host),
          version: c.tlsVersion,
          keyExchange: c.keyExchange,
          resumed: c.resumed,
          publicRoot: c.publicRoot,
          tcpConnectMs: round(c.tcpMs),
          handshakeMs: round(c.tlsMs),
          firstReplyMs: round(c.firstReplyMs),
          certCheckMs: round(c.certMs),
          excessMs: round(c.excessMs),
        })),
    },
    slowestRequests: [...rows]
      .sort((a, b) => b.duration - a.duration)
      .slice(0, options.slowest ?? 30)
      .map((r) => ({
        url: red.url(r),
        method: r.method,
        status: r.status || null,
        error: r.error || null,
        protocol: r.protocol || null,
        startMs: Math.round(r.start),
        durationMs: Math.round(r.duration),
        stagesMs: stages(r.stages),
      })),
  };
}
