import { describe, expect, it } from 'vitest';
import { buildAggregate, ownTimes } from '../src/core/aggregate';
import { buildConnections, connectionCertificates } from '../src/core/connections';
import { compileFilter } from '../src/core/filter';
import { analyze } from '../src/core/findings';
import { textSource } from '../src/core/lineReader';
import { loadCapture } from '../src/core/parser';
import { buildDigest, hostStats, markdownReport } from '../src/core/report';
import { requestTrace } from '../src/core/trace';
import { STAGES, type RequestRow } from '../src/core/types';
import { parseCertificate } from '../src/core/x509';
import { dep, freshRequest, JOB, merge, netlogText, REQ, tlsRequest, type Ev } from './helpers';

const load = (events: Ev[], opts?: { truncated?: boolean }) => loadCapture(textSource(netlogText(events, opts)));
const ids = (list: { id: string }[]) => list.map((f) => f.id);

// ---- a hand-built certificate, so the test does not depend on a real one -------------
const tlv = (tag: number, ...parts: (number[] | Uint8Array)[]) => {
  const body = parts.flatMap((p) => [...p]);
  const len = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
  return [tag, ...len, ...body];
};
const str = (s: string) => [...new TextEncoder().encode(s)];
const rdn = (oidLast: number, value: string) => tlv(0x31, tlv(0x30, tlv(0x06, [0x55, 0x04, oidLast]), tlv(0x0c, str(value))));
function makeCertPem(subjectCn: string, issuerCn: string, issuerOrg: string): string {
  const tbs = tlv(
    0x30,
    tlv(0xa0, tlv(0x02, [2])), // version 3
    tlv(0x02, [1, 2, 3]), // serial
    tlv(0x30, tlv(0x06, [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b])), // signature algorithm
    tlv(0x30, rdn(10, issuerOrg), rdn(3, issuerCn)),
    tlv(0x30, tlv(0x17, str('260101000000Z')), tlv(0x18, str('20510615120000Z'))),
    tlv(0x30, rdn(3, subjectCn)),
    tlv(0x30, new Uint8Array(300)), // stand-in for the public key, long enough to need a 2-byte length
  );
  const cert = tlv(0x30, tbs, tlv(0x30, [5, 0]), tlv(0x03, [0, 1, 2, 3]));
  const b64 = btoa(String.fromCharCode(...cert));
  return `-----BEGIN CERTIFICATE-----\n${b64.replace(/(.{64})/g, '$1\n')}\n-----END CERTIFICATE-----\n`;
}

describe('certificate parsing', () => {
  it('reads subject, issuer and validity', () => {
    const info = parseCertificate(makeCertPem('www.example.test', 'Example Issuing CA', 'Example Trust'));
    expect(info).toMatchObject({
      subjectName: 'www.example.test',
      issuerName: 'Example Issuing CA',
      issuer: 'O=Example Trust, CN=Example Issuing CA',
      notBefore: '2026-01-01T00:00:00Z',
      notAfter: '2051-06-15T12:00:00Z',
      selfSigned: false,
    });
  });

  it('returns null for something that is not a certificate', () => {
    expect(parseCertificate('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----')).toBeNull();
    expect(parseCertificate('not even base64 !!!')).toBeNull();
  });
});

describe('request filter', () => {
  const row = (over: Partial<RequestRow>): RequestRow => ({
    index: 0,
    sourceId: 1,
    url: 'https://api.example.test/v1/items?page=2',
    host: 'api.example.test',
    path: '/v1/items?page=2',
    method: 'GET',
    status: 200,
    protocol: 'h2',
    error: '',
    mime: 'application/json',
    bytes: 2048,
    priority: 'MEDIUM',
    start: 12_000,
    duration: 800,
    unfinished: false,
    beforeCapture: 0,
    stages: STAGES.map((s) => (s.id === 'tls' ? 300 : s.id === 'wait' ? 400 : s.id === 'dns' ? 100 : 0)),
    ...over,
  });
  const a = row({});
  const b = row({ index: 1, url: 'http://cdn.other.test/app.js', host: 'cdn.other.test', path: '/app.js', method: 'POST', status: 503, protocol: 'http/1.1', mime: 'text/javascript', bytes: 500_000, duration: 90, start: 500, stages: STAGES.map(() => 0) });
  const c = row({ index: 2, host: 'gone.test', url: 'https://gone.test/', path: '/', status: 0, error: 'ERR_CONNECTION_RESET', duration: 30 });
  const match = (q: string) => [a, b, c].filter(compileFilter(q).test).map((r) => r.index);

  it.each([
    ['', [0, 1, 2]],
    ['example', [0]],
    ['host:other', [1]],
    ['host:"cdn.other.test"', [1]],
    ['host:"other.test"', []],
    ['host:*.test -host:gone.test', [0, 1]],
    ['status:503', [1]],
    ['status:5xx OR status:200', [0, 1]],
    ['status:>=400', [1]],
    ['method:post', [1]],
    ['proto:h2', [0, 2]],
    ['time:>500ms', [0]],
    ['time:<0.1s', [1, 2]],
    ['time:[50 TO 100]', [1]],
    ['tls:>200ms', [0, 2]],
    ['tls:250', [0, 2]],
    ['dns:<50 wait:<50', [1]],
    ['size:>100kb', [1]],
    ['start:>10', [0, 2]],
    ['is:failed', [2]],
    ['is:error', [1, 2]],
    ['NOT is:error', [0]],
    ['error:RESET', [2]],
    ['mime:json AND (method:GET OR method:POST)', [0, 2]],
    ['host:(api.example.test OR gone.test)', [0, 2]],
    ['/v\\d\\/items/', [0]],
    ['tls:>', [0, 1, 2]],
  ] as [string, number[]][])('%s', (query, expected) => {
    expect(match(query)).toEqual(expected);
  });

  it('reports what it could not understand', () => {
    expect(compileFilter('nosuchfield:1').errors).toEqual(['Unknown field "nosuchfield"']);
    expect(compileFilter('time:fast').errors[0]).toMatch(/not a valid value for time/);
    expect(compileFilter('is:wibble').errors[0]).toMatch(/takes one of/);
    expect(compileFilter('host:example').errors).toEqual([]);
    expect(compileFilter('   ').empty).toBe(true);
  });
});

describe('connections', () => {
  it('takes a TLS handshake apart', async () => {
    const pem = makeCertPem('shop.example.test', 'Example Issuing CA', 'Example Trust');
    const capture = await load(tlsRequest({ base: 100, host: 'shop.example.test', tcp: 30, tls: 200, firstReply: 120, cert: 15, certificates: [pem] }));
    const [conn, ...rest] = buildConnections(capture);
    expect(rest).toEqual([]);
    expect(conn).toMatchObject({
      kind: 'tls',
      host: 'shop.example.test',
      address: '192.0.2.9:443',
      protocol: 'h2',
      tcpMs: 30,
      tlsMs: 200,
      firstReplyMs: 120,
      certMs: 15,
      expectedRoundTrips: 1,
      excessMs: 155, // 200 - 15 (certificate) - 1 x 30 (round trip)
      handshakeFinished: true,
      tlsVersion: 'TLS 1.3',
      cipher: 'AES-128-GCM',
      keyExchange: 'X25519',
      postQuantum: false,
      resumed: false,
      publicRoot: true,
      requests: 1,
    });
    const certs = await connectionCertificates(capture, conn.sourceIndex);
    expect(certs.map((c) => [c.subjectName, c.issuerName])).toEqual([['shop.example.test', 'Example Issuing CA']]);
  });

  it('expects two round trips before TLS 1.3 and flags post-quantum key exchange', async () => {
    const capture = await load(
      merge(tlsRequest({ base: 100, host: 'old.example.test', tcp: 30, tls: 70, cert: 0, version: 'TLS 1.2' }), tlsRequest({ base: 200, host: 'pq.example.test', keyGroup: 4588, at: 5 })),
    );
    const byHost = Object.fromEntries(buildConnections(capture).map((c) => [c.host, c]));
    expect(byHost['old.example.test']).toMatchObject({ expectedRoundTrips: 2, excessMs: 10 });
    expect(byHost['pq.example.test']).toMatchObject({ keyExchange: 'X25519MLKEM768', postQuantum: true });
  });

  it('reports a handshake that never finished', async () => {
    const events = tlsRequest({ base: 100, host: 'stuck.example.test' });
    const cut = events.findIndex((e) => e[3] === 'SSL_CERTIFICATES_RECEIVED');
    const [conn] = buildConnections(await load(events.slice(0, cut)));
    expect(conn).toMatchObject({ kind: 'tls', handshakeFinished: false, excessMs: null, tlsVersion: '' });
  });
});

describe('findings', () => {
  it('finds nothing alarming in a healthy capture', async () => {
    const hosts = ['a.example.com', 'b.example.net', 'c.example.org'];
    const capture = await load(merge(...hosts.map((host, i) => tlsRequest({ base: 100 * (i + 1), host, at: i * 3 }))));
    const found = analyze(capture);
    // The fixture is three requests long, which the capture-quality note rightly points out.
    expect(ids(found)).toEqual(['overview-stages', 'capture-quality']);
    expect(found[1].detail).toBe('The capture is very short. A problem that comes and goes may not be in it.');
    expect(found[0].title).toBe('Most request time went to "Waiting for server" (45%)');
  });

  it('says so when TLS is slow to most sites, and points at this side of the connection', async () => {
    const hosts = ['a.example.com', 'b.example.net', 'c.example.org', 'd.example.io'];
    const capture = await load(merge(...hosts.map((host, i) => tlsRequest({ base: 100 * (i + 1), host, at: i * 3, tcp: 20, tls: 600, firstReply: 500 }))));
    const tls = analyze(capture).find((f) => f.id === 'tls-slow')!;
    expect(tls.severity).toBe('high');
    expect(tls.title).toBe('TLS handshakes are slow to most sites (4 of 4 hosts)');
    expect(tls.impactMs).toBe(4 * (600 - 2 - 20));
    expect(tls.requestCount).toBe(4);
    expect(tls.lookInto).toMatch(/on this side/);
    expect(tls.detail).toMatch(/first handshake reply arrived a median of 480 ms later/);
  });

  it('points at the server when only one host has slow handshakes', async () => {
    const capture = await load(
      merge(
        tlsRequest({ base: 100, host: 'slow.example.com', tls: 900 }),
        tlsRequest({ base: 200, host: 'b.example.net', at: 2 }),
        tlsRequest({ base: 300, host: 'c.example.org', at: 4 }),
        tlsRequest({ base: 400, host: 'd.example.io', at: 6 }),
      ),
    );
    const tls = analyze(capture).find((f) => f.id === 'tls-slow')!;
    expect(tls.severity).toBe('medium');
    expect(tls.title).toBe('TLS handshakes to 1 host take far longer than the network explains');
    expect(tls.hosts).toEqual(['slow.example.com']);
    expect(tls.lookInto).toMatch(/slow\.example\.com/);
  });

  it('notices public sites served with a certificate from a non-public root', async () => {
    const hosts = ['a.example.com', 'b.example.net', 'c.example.org'];
    const inspected = await load(merge(...hosts.map((host, i) => tlsRequest({ base: 100 * (i + 1), host, at: i * 3, publicRoot: false }))));
    const f = analyze(inspected).find((x) => x.id === 'tls-inspection')!;
    expect(f.severity).toBe('high');
    expect(f.title).toBe('HTTPS to 3 public sites is being decrypted and re-signed on the way');
    expect(f.hosts.sort()).toEqual(hosts);

    // A private root on internal names is ordinary, not interception.
    const internal = await load(merge(tlsRequest({ base: 100, host: 'wiki.corp', publicRoot: false }), tlsRequest({ base: 200, host: 'build.internal', publicRoot: false, at: 3 })));
    expect(ids(analyze(internal))).not.toContain('tls-inspection');
  });

  it('reports slow certificate checks, old TLS versions and repeated connections', async () => {
    const capture = await load(
      merge(
        tlsRequest({ base: 100, host: 'a.example.com', tls: 400, cert: 350 }),
        tlsRequest({ base: 200, host: 'legacy.example.net', version: 'TLS 1.2', tcp: 50, tls: 110, at: 2 }),
        ...[0, 1, 2, 3].map((i) => tlsRequest({ base: 300 + i * 10, host: 'chatty.example.org', tcp: 100, tls: 150, at: 1000 * (i + 1) })),
      ),
    );
    const found = Object.fromEntries(analyze(capture).map((f) => [f.id, f]));
    expect(found['tls-cert-check'].title).toBe('Checking server certificates was slow on 1 connection (350 ms)');
    expect(found['tls-old-version'].title).toBe('1 host still uses TLS 1.2 or older');
    expect(found['tls-old-version'].impactMs).toBe(50);
    // HTTP/2 needs one connection; two are tolerated, the rest are repeated setup.
    expect(found['connection-churn'].title).toBe('1 host needed new connections again and again (500 ms of repeated setup)');
    expect(found['connection-churn'].hosts).toEqual(['chatty.example.org']);
    expect(found['tls-slow']).toBeUndefined();
  });

  it('reports requests queued behind the per-host connection limit', async () => {
    const events = freshRequest();
    const at = events.findIndex((e) => e[3] === 'SOCKET_POOL_BOUND_TO_CONNECT_JOB');
    events.splice(at, 0, [10, '.', JOB, 'SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP']);
    const f = analyze(await load(events)).find((x) => x.id === 'connection-queue')!;
    expect(f.title).toBe('1 request had to queue for a free connection');
    expect(f.requests).toEqual([0]);
  });

  it('reports slow DNS, slow server responses and connect attempts that look like packet loss', async () => {
    const slowDns = freshRequest('https://one.example.com/').map((e): Ev => [e[0] >= 30 ? e[0] + 400 : e[0], e[1], e[2], e[3], e[4]]);
    const dns = analyze(await load(slowDns)).find((f) => f.id === 'dns-slow')!;
    expect(dns.title).toBe('DNS lookups were slow for 1 hostname (420 ms across 1 request)');

    const wait = analyze(await load(tlsRequest({ base: 100, host: 'api.example.com', wait: 4000 }))).find((f) => f.id === 'server-wait')!;
    expect(wait.title).toBe('1 host is slow to start responding (4.00 s waiting, 99% of all request time)');

    const tcp = analyze(await load(tlsRequest({ base: 100, host: 'far.example.com', tcp: 1020 }))).find((f) => f.id === 'tcp-slow')!;
    expect(tcp.title).toBe('Opening connections was slow: 1 attempt took about a second or more');
    expect(tcp.detail).toMatch(/1 of the slow attempts took close to 1, 3 or 7 seconds/);
    expect(tcp.impactMs).toBe(1020);
  });

  it('reports failures, network changes and a capture that was cut short', async () => {
    const events: Ev[] = [
      [0, '+', REQ, 'REQUEST_ALIVE', { url: 'https://a.example.com/' }],
      // A request logs more than its "alive" marker as soon as it starts; a lone marker
      // followed by silence is how the browser lists requests that pre-date the capture.
      [0, '+', REQ, 'HTTP_TRANSACTION_READ_HEADERS'],
      [2000, '.', { id: 1, type: 'NONE' }, 'NETWORK_CHANGED'],
      [2001, '-', REQ, 'REQUEST_ALIVE', { net_error: -101 }],
      [2002, '+', { id: 50, type: 'URL_REQUEST' }, 'REQUEST_ALIVE', { url: 'https://b.example.com/' }],
    ];
    const found = Object.fromEntries(analyze(await load(events, { truncated: true })).map((f) => [f.id, f]));
    expect(found.errors.title).toBe('1 request failed at the network level');
    expect(found.errors.detail).toBe('1 × ERR_CONNECTION_RESET.');
    expect(found['network-change'].title).toBe('The network changed 1 time during the capture');
    expect(found['capture-quality'].detail).toMatch(/stops mid-capture/);
    expect(found['capture-quality'].detail).toMatch(/1 request was still running/);
  });

  it('orders findings by severity, then by time involved', async () => {
    const hosts = ['a.example.com', 'b.example.net', 'c.example.org'];
    const capture = await load(merge(...hosts.map((host, i) => tlsRequest({ base: 100 * (i + 1), host, at: i * 3, tls: 700, wait: 3500, version: 'TLS 1.2' }))));
    const found = analyze(capture);
    const rank = { high: 0, medium: 1, low: 2, info: 3 };
    for (let i = 1; i < found.length; i++) {
      const a = found[i - 1];
      const b = found[i];
      expect(rank[a.severity] < rank[b.severity] || (a.severity === b.severity && a.impactMs >= b.impactMs)).toBe(true);
    }
    expect(found[0].id).toBe('tls-slow');
  });
});

describe('merged flame data', () => {
  it('gives every millisecond of a request to exactly one step', async () => {
    const capture = await load(freshRequest());
    const tree = capture.requestTree(0);
    const own = ownTimes(tree);
    expect([...own.values()].reduce((a, b) => a + b, 0)).toBe(tree.duration);
    const byName = Object.fromEntries([...own.entries()].map(([n, v]) => [n.name, v]));
    expect(byName).toMatchObject({
      HOST_RESOLVER_MANAGER_REQUEST: 20,
      TCP_CONNECT: 40,
      SSL_CONNECT: 80,
      HTTP_TRANSACTION_SEND_REQUEST: 2,
      HTTP_TRANSACTION_READ_HEADERS: 248,
      HTTP_TRANSACTION_READ_BODY: 100,
    });
    // Keeping a socket open is not work, however long it lasts.
    expect(byName.SOCKET_ALIVE).toBeUndefined();
  });

  it('adds up to the combined duration of the requests folded in', async () => {
    const capture = await load(merge(tlsRequest({ base: 100, host: 'a.example.com' }), tlsRequest({ base: 200, host: 'b.example.net', at: 7, tls: 90 })));
    const rows = capture.requests();
    const agg = buildAggregate(capture, rows.map((r) => r.index));
    expect(agg.root.total).toBe(rows.reduce((a, r) => a + r.duration, 0));
    expect(agg.included).toBe(2);
    const request = agg.root.children[0];
    expect(request).toMatchObject({ name: 'URL_REQUEST', count: 2, requests: 2 });
    const limited = buildAggregate(capture, rows.map((r) => r.index), 1);
    expect(limited).toMatchObject({ included: 1, requested: 2 });
    expect(limited.root.total).toBe(Math.max(...rows.map((r) => r.duration)));
  });
});

describe('reports', () => {
  const twoHosts = () => load(merge(tlsRequest({ base: 100, host: 'shop.example.com', path: '/basket?user=42', tls: 700 }), tlsRequest({ base: 200, host: 'api.example.net', at: 5 })));

  it('summarises hosts', async () => {
    const stats = hostStats((await twoHosts()).requests());
    expect(stats.map((h) => [h.host, h.requests, h.totalMs])).toEqual([
      ['shop.example.com', 1, 770],
      ['api.example.net', 1, 110],
    ]);
  });

  it('writes a Markdown report with the findings and the numbers behind them', async () => {
    const md = markdownReport(await twoHosts(), { fileName: 'x.json' });
    expect(md).toMatch(/^# Network capture report: x\.json/);
    expect(md).toMatch(/### TLS handshakes to 1 host take far longer than the network explains/);
    expect(md).toMatch(/\| TLS handshake \| 740 ms \| 84% \|/);
    expect(md).toMatch(/https:\/\/shop\.example\.com\/basket\?user=42/);
  });

  it('can leave out paths, or hostnames as well', async () => {
    const capture = await twoHosts();
    const paths = markdownReport(capture, { redact: 'paths' });
    expect(paths).not.toMatch(/basket|user=42/);
    expect(paths).toMatch(/shop\.example\.com/);

    const hosts = markdownReport(capture, { redact: 'hosts' });
    expect(hosts).not.toMatch(/example\.com|example\.net|basket/);
    expect(hosts).toMatch(/host-1/);

    const digest = JSON.stringify(buildDigest(capture, { redact: 'hosts' }));
    expect(digest).not.toMatch(/example\.com|example\.net|basket/);
    expect(JSON.parse(digest).tls).toMatchObject({ handshakes: 2, finished: 2, medianTcpConnectMs: 20 });
  });

  it('exports one request as a trace Perfetto can open', async () => {
    const capture = await load(freshRequest());
    const trace = JSON.parse(requestTrace(capture, 0)) as { traceEvents: { ph: string; name: string; ts: number; dur: number; tid: number }[] };
    const slices = trace.traceEvents.filter((e) => e.ph === 'X');
    expect(slices.find((e) => e.name === 'SSL_CONNECT')).toMatchObject({ ts: 70_000, dur: 80_000 });
    expect(new Set(slices.map((e) => e.tid)).size).toBe(5); // request, controller, job, connect job, socket
    expect(trace.traceEvents.filter((e) => e.name === 'thread_name')).toHaveLength(5);
    void dep;
  });
});
