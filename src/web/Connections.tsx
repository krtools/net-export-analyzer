import { useEffect, useMemo, useState } from 'react';
import { describeError } from '../core/glossary';
import type { RequestRow } from '../core/types';
import type { CaptureClient } from './client';
import { ms } from './format';
import type { CertInfo, ConnectionRow } from './protocol';
import { SplitPane } from './SplitPane';
import { VirtualList } from './VirtualList';

type SortKey = 'start' | 'tls' | 'excess' | 'tcp' | 'host' | 'requests';

interface Props {
  connections: ConnectionRow[];
  requests: RequestRow[];
  client: CaptureClient;
  onOpenRequest: (index: number) => void;
}

const ROW_HEIGHT = 26;
const n = (v: number | null) => v ?? -1;

/** Handshake time as parts: the round trips it needs, the certificate check, and the rest. */
function parts(c: ConnectionRow) {
  const tls = c.tlsMs ?? 0;
  // A handshake that never finished cannot be divided up; it is shown as one grey block.
  if (c.kind === 'tls' && !c.handshakeFinished) return { tcp: c.tcpMs ?? 0, expected: 0, cert: 0, excess: 0, unfinished: tls, total: (c.tcpMs ?? 0) + tls };
  const cert = Math.min(c.certMs, tls);
  const excess = c.excessMs ?? 0;
  const expected = Math.max(0, tls - cert - excess);
  return { tcp: c.tcpMs ?? 0, expected, cert, excess, unfinished: 0, total: (c.tcpMs ?? 0) + tls };
}

function SplitBar({ c, scale }: { c: ConnectionRow; scale: number }) {
  const p = parts(c);
  if (!(p.total > 0)) return <span className="splitbar" />;
  const segments = [
    { cls: 'stage-connect', label: 'TCP connect', value: p.tcp },
    { cls: 'stage-tls', label: c.kind === 'quic' ? 'HTTP/3 connect' : 'Handshake round trips', value: p.expected },
    { cls: 'part-cert', label: 'Certificate check', value: p.cert },
    { cls: 'part-excess', label: 'Unexplained', value: p.excess },
    { cls: 'part-unfinished', label: 'Handshake, never finished', value: p.unfinished },
  ].filter((s) => s.value > 0);
  const line = (s: (typeof segments)[number]) => `${s.label}: ${ms(s.value)}`;
  return (
    <span className="splitbar" role="img" aria-label={segments.map(line).join(', ')}>
      <span className="splitfill" style={{ width: `${Math.max(2, (p.total / scale) * 100)}%` }}>
        {segments.map((s) => {
          const others = segments.filter((o) => o !== s);
          return <i key={s.cls} className={s.cls} style={{ flexGrow: s.value }} title={[line(s), ...(others.length ? ['', ...others.map(line)] : [])].join('\n')} />;
        })}
      </span>
    </span>
  );
}

function Detail({ c, requests, client, onOpenRequest }: { c: ConnectionRow; requests: RequestRow[]; client: CaptureClient; onOpenRequest: (i: number) => void }) {
  const [certs, setCerts] = useState<CertInfo[] | null>(null);
  const [users, setUsers] = useState<number[] | null>(null);

  useEffect(() => {
    let live = true;
    setCerts(null);
    setUsers(null);
    client.certificates(c.sourceIndex).then(
      (list) => live && setCerts(list),
      () => live && setCerts([]),
    );
    client.requestsUsing(c.sourceIndex).then(
      (list) => live && setUsers(list),
      () => live && setUsers([]),
    );
    return () => {
      live = false;
    };
  }, [client, c.sourceIndex]);

  const p = parts(c);
  const think = c.firstReplyMs !== null && c.tcpMs !== null ? Math.max(0, c.firstReplyMs - c.tcpMs) : null;

  return (
    <div className="conndetail">
      <h2>
        {c.host || c.address || 'Connection'} <span className="muted small">id {c.sourceId}</span>
      </h2>
      <div className="chips">
        <span className="chip">{c.kind === 'quic' ? 'HTTP/3 (QUIC)' : c.kind === 'tls' ? 'TCP + TLS' : 'TCP, not encrypted'}</span>
        {c.protocol ? <span className="chip">{c.protocol}</span> : null}
        {c.tlsVersion ? <span className="chip">{c.tlsVersion}</span> : null}
        {c.address ? <span className="chip">{c.address}</span> : null}
        <span className="chip muted">opened at {(c.start / 1000).toFixed(3)} s</span>
        <span className="chip muted">
          {c.stillOpen ? 'still open at end of capture' : `open for ${ms(c.lifetime)}`}
        </span>
      </div>

      {c.kind === 'tls' && !c.handshakeFinished ? (
        <>
          <h3>The TLS handshake never finished</h3>
          <p>
            TCP connect took {c.tcpMs === null ? 'an unknown time' : ms(c.tcpMs)}; the handshake then ran for {c.tlsMs === null ? 'an unknown time' : ms(c.tlsMs)} before the connection was
            dropped{c.error ? ` with ${c.error}` : ''}.
          </p>
          <p className="muted">
            {c.requests
              ? 'Requests were waiting on this connection, so this time was felt.'
              : 'No request ran over it. Browsers open spare connections and race attempts against each other, then abandon the losers, so an unfinished handshake nobody waited for is normal.'}
            {c.firstReplyMs !== null && c.tcpMs !== null && c.firstReplyMs > 3 * c.tcpMs + 100
              ? ` The server took ${ms(c.firstReplyMs)} to send its first handshake reply, against a round trip of about ${ms(c.tcpMs)}, which is slow in its own right.`
              : ''}
          </p>
        </>
      ) : null}

      {c.kind === 'tls' && c.handshakeFinished ? (
        <>
          <h3>Where the setup time went</h3>
          <table className="split">
            <tbody>
              <tr>
                <td>
                  <span className="swatch stage-connect" /> TCP connect
                </td>
                <td className="num">{c.tcpMs === null ? '–' : ms(c.tcpMs)}</td>
                <td className="muted">One round trip to the server. A good measure of the network latency to it.</td>
              </tr>
              <tr>
                <td>
                  <span className="swatch stage-tls" /> Handshake round trips
                </td>
                <td className="num">{ms(p.expected)}</td>
                <td className="muted">
                  {c.expectedRoundTrips === 1 ? 'One round trip' : 'Two round trips'} is what {c.resumed ? 'a resumed session' : c.tlsVersion || 'this TLS version'} needs.
                </td>
              </tr>
              <tr>
                <td>
                  <span className="swatch part-cert" /> Certificate check
                </td>
                <td className="num">{ms(c.certMs)}</td>
                <td className="muted">Building and validating the chain to a trusted root. Normally a few milliseconds.</td>
              </tr>
              <tr className={c.excessMs !== null && c.excessMs >= 100 ? 'hot' : ''}>
                <td>
                  <span className="swatch part-excess" /> Unexplained
                </td>
                <td className="num">{c.excessMs === null ? '–' : ms(c.excessMs)}</td>
                <td className="muted">
                  {c.excessMs === null
                    ? 'Cannot be judged: the TCP connect was not seen.'
                    : 'Handshake time beyond the two rows above. Server thinking time, or something in between holding the handshake.'}
                </td>
              </tr>
              <tr className="sum">
                <td>TLS handshake in total</td>
                <td className="num">{c.tlsMs === null ? '–' : ms(c.tlsMs)}</td>
                <td className="muted" />
              </tr>
            </tbody>
          </table>
          {think !== null ? (
            <p className="muted">
              The server&apos;s first reply to the hello came after {ms(c.firstReplyMs!)}, which is {ms(think)} more than one round trip. That part is the server (or a box in
              front of it) before it answered.
            </p>
          ) : null}
        </>
      ) : null}

      {c.kind === 'quic' ? (
        <p>
          HTTP/3 connects and sets up encryption in one exchange: {c.tlsMs === null ? 'the connect time was not recorded' : `${ms(c.tlsMs)} here`}. {c.requests ? '' : 'No request ran over this connection.'}
        </p>
      ) : null}

      <h3>What was negotiated</h3>
      <dl className="facts">
        {c.cipher ? (
          <>
            <dt>Cipher</dt>
            <dd>{c.cipher}</dd>
          </>
        ) : null}
        {c.keyExchange ? (
          <>
            <dt>Key exchange</dt>
            <dd>
              {c.keyExchange}
              {c.postQuantum ? <span className="muted"> · post-quantum hybrid; its hello is larger than one network packet</span> : null}
            </dd>
          </>
        ) : null}
        {c.resumed !== null ? (
          <>
            <dt>Session</dt>
            <dd>{c.resumed ? 'Resumed from an earlier connection (shorter handshake)' : 'Full handshake'}</dd>
          </>
        ) : null}
        {c.encryptedHello ? (
          <>
            <dt>Encrypted hello</dt>
            <dd>Used</dd>
          </>
        ) : null}
        {c.publicRoot !== null ? (
          <>
            <dt>Trust</dt>
            <dd className={c.publicRoot ? '' : 'bad'}>
              {c.publicRoot
                ? 'Chains to a publicly trusted root'
                : 'Chains to a root that is not publicly trusted. Normal for internal sites; for a public site it means something is decrypting and re-signing the traffic.'}
            </dd>
          </>
        ) : null}
        {c.clientCertRequested ? (
          <>
            <dt>Client certificate</dt>
            <dd>The server asked for one</dd>
          </>
        ) : null}
        {c.helloCount > 1 ? (
          <>
            <dt>Hello sent</dt>
            <dd>{c.helloCount} times: the server asked the browser to start again with different parameters, costing an extra round trip</dd>
          </>
        ) : null}
        {c.error ? (
          <>
            <dt>Error</dt>
            <dd className="bad">
              {c.error}
              {describeError(c.error) ? ` — ${describeError(c.error)}` : ''}
            </dd>
          </>
        ) : null}
        {c.closeReason ? (
          <>
            <dt>Why closed</dt>
            <dd>{c.closeReason}</dd>
          </>
        ) : null}
      </dl>

      {c.kind === 'tls' ? (
        <>
          <h3>Certificates the server sent</h3>
          {!certs ? <div className="muted">Reading…</div> : null}
          {certs && !certs.length ? <div className="muted">None recorded for this connection.</div> : null}
          {certs?.length ? (
            <ol className="certs">
              {certs.map((cert, i) => (
                <li key={i}>
                  <div>
                    <strong>{cert.subjectName || cert.subject}</strong> <span className="muted">{i === 0 ? '· the site' : '· intermediate'}</span>
                  </div>
                  <div className="muted">
                    issued by {cert.issuerName || cert.issuer} · valid {cert.notBefore.slice(0, 10)} to {cert.notAfter.slice(0, 10)}
                    {cert.selfSigned ? ' · self-signed' : ''}
                  </div>
                </li>
              ))}
            </ol>
          ) : null}
        </>
      ) : null}

      <h3>Requests that ran over it</h3>
      {!users ? <div className="muted">Reading…</div> : null}
      {users && !users.length ? <div className="muted">None. It was opened ahead of need, lost a race with another attempt, or its requests fall outside the capture.</div> : null}
      {users?.slice(0, 40).map((i) => {
        const r = requests[i];
        return r ? (
          <button key={i} type="button" className="linkrow" onClick={() => onOpenRequest(i)} title={r.url}>
            <span className="num muted">{(r.start / 1000).toFixed(2)}s</span>
            <span className="clip">
              {r.method} {r.host}
              {r.path}
            </span>
            <span className="num">{ms(r.duration)}</span>
          </button>
        ) : null;
      })}
      {users && users.length > 40 ? <div className="muted">…and {users.length - 40} more.</div> : null}
    </div>
  );
}

/** Every new connection in the capture, with its TCP and TLS setup taken apart. */
export function Connections({ connections, requests, client, onOpenRequest }: Props) {
  const [text, setText] = useState('');
  const [sort, setSort] = useState<SortKey>('excess');
  const [desc, setDesc] = useState(true);
  const [selected, setSelected] = useState<number | null>(null);
  const [onlyTls, setOnlyTls] = useState(true);

  const rows = useMemo(() => {
    const needle = text.trim().toLowerCase();
    const out = connections.filter(
      (c) => (!onlyTls || c.kind !== 'tcp') && (!needle || `${c.host} ${c.address} ${c.protocol} ${c.tlsVersion} ${c.keyExchange} ${c.error}`.toLowerCase().includes(needle)),
    );
    const key: Record<SortKey, (c: ConnectionRow) => number | string> = {
      start: (c) => c.start,
      tls: (c) => n(c.tlsMs),
      excess: (c) => n(c.excessMs),
      tcp: (c) => n(c.tcpMs),
      host: (c) => c.host,
      requests: (c) => c.requests,
    };
    const k = key[sort];
    out.sort((a, b) => {
      const x = k(a);
      const y = k(b);
      const cmp = typeof x === 'string' ? x.localeCompare(y as string) : x - (y as number);
      return desc ? -cmp : cmp;
    });
    return out;
  }, [connections, text, sort, desc, onlyTls]);

  const scale = useMemo(() => Math.max(1, ...rows.map((c) => parts(c).total)), [rows]);
  const current = selected === null ? (rows[0] ?? null) : (connections[selected] ?? null);
  const pos = current ? rows.findIndex((c) => c.index === current.index) : -1;

  const head = (k: SortKey, label: string, cls = '', title?: string) => (
    <button
      type="button"
      className={`th ${cls} ${sort === k ? 'sorted' : ''}`}
      title={title ?? `Sort by ${label.toLowerCase()}`}
      onClick={() => {
        if (sort === k) setDesc((d) => !d);
        else {
          setSort(k);
          setDesc(k !== 'host' && k !== 'start');
        }
      }}
    >
      {label}
      {sort === k ? <span className="arrow">{desc ? '▾' : '▴'}</span> : null}
    </button>
  );

  return (
    <SplitPane id="connections" as="main" className="split" label="Resize the connection list and the connection detail">
      <section className="pane left">
        <div className="filterbar">
          <input type="search" placeholder="Filter by host, address, protocol…" value={text} onChange={(e) => setText(e.target.value)} aria-label="Filter connections" />
          <label className="check" title="Hide plain http connections, which have no TLS handshake">
            <input type="checkbox" checked={onlyTls} onChange={(e) => setOnlyTls(e.target.checked)} />
            Encrypted only
          </label>
        </div>
        <div className="totals">
          <strong>{rows.length}</strong> new connection{rows.length === 1 ? '' : 's'}
          <span className="muted"> opened during the capture. Reused connections cost nothing and are not listed.</span>
          <ul className="legend">
            <li>
              <span className="swatch stage-connect" /> TCP connect
            </li>
            <li>
              <span className="swatch stage-tls" /> Handshake round trips
            </li>
            <li>
              <span className="swatch part-cert" /> Certificate check
            </li>
            <li>
              <span className="swatch part-excess" /> Unexplained
            </li>
            <li>
              <span className="swatch part-unfinished" /> Never finished
            </li>
          </ul>
        </div>
        <div className="reqtable">
          <div className="connrow reqhead">
            {head('start', 'Start', 'num')}
            {head('host', 'Host')}
            <span className="th">TLS</span>
            {head('tcp', 'TCP', 'num', 'TCP connect time: about one round trip')}
            {head('tls', 'Handshake', 'num', 'Whole TLS handshake')}
            {head('excess', 'Unexplained', 'num', 'Handshake time beyond round trips and the certificate check')}
            {head('requests', 'Reqs', 'num', 'Requests that ran over this connection')}
            <span className="th">Setup time</span>
          </div>
          <VirtualList
            className="reqbody"
            label="Connections"
            count={rows.length}
            rowHeight={ROW_HEIGHT}
            focusIndex={pos}
            onKeyDown={(e) => {
              let next = pos;
              if (e.key === 'ArrowDown') next = Math.min(rows.length - 1, pos + 1);
              else if (e.key === 'ArrowUp') next = Math.max(0, pos - 1);
              else return;
              e.preventDefault();
              if (rows[next]) setSelected(rows[next].index);
            }}
            render={(i) => {
              const c = rows[i];
              const flags = [
                c.publicRoot === false ? 'non-public root' : '',
                !c.handshakeFinished && c.kind !== 'tcp' ? 'unfinished' : '',
                c.error ? c.error.replace(/^ERR_/, '') : '',
                c.resumed ? 'resumed' : '',
              ].filter(Boolean);
              return (
                <div key={c.index} role="option" aria-selected={current?.index === c.index} className={`connrow ${current?.index === c.index ? 'selected' : ''}`} onClick={() => setSelected(c.index)}>
                  <span className="num muted">{(c.start / 1000).toFixed(2)}s</span>
                  <span className="clip" title={`${c.host} ${c.address}`}>
                    {c.host || c.address}
                    {flags.length ? <span className={`tag ${c.publicRoot === false || c.error ? 'bad' : ''}`}>{flags.join(', ')}</span> : null}
                  </span>
                  <span className="muted clip">{c.kind === 'quic' ? 'QUIC' : c.tlsVersion.replace('TLS ', '') || (c.kind === 'tcp' ? 'none' : '?')}</span>
                  <span className="num">{c.tcpMs === null ? '' : ms(c.tcpMs)}</span>
                  <span className="num strong">{c.tlsMs === null ? '' : ms(c.tlsMs)}</span>
                  <span className={`num ${c.excessMs !== null && c.excessMs >= 100 ? 'bad strong' : 'muted'}`}>{c.excessMs === null ? '' : ms(c.excessMs)}</span>
                  <span className="num muted">{c.requests || ''}</span>
                  <SplitBar c={c} scale={scale} />
                </div>
              );
            }}
          />
        </div>
      </section>
      <section className="pane right scroll">
        {current ? <Detail c={current} requests={requests} client={client} onOpenRequest={onOpenRequest} /> : <div className="notice">No connections match.</div>}
      </section>
    </SplitPane>
  );
}
