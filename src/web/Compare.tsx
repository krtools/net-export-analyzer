import { useMemo, useRef } from 'react';
import { hostStats } from '../core/report';
import { STAGES, type LoadProgress } from '../core/types';
import { count, megabytes, ms, percent } from './format';
import type { Finding, LoadResult } from './protocol';
import { StageBar } from './StageBar';

interface Props {
  a: LoadResult;
  b: LoadResult | null;
  progress: LoadProgress | null;
  error: string;
  onPick: (file: File) => void;
  onClear: () => void;
}

const sum = (v: number[]) => v.reduce((x, y) => x + y, 0);

function stageTotals(r: LoadResult): number[] {
  const t = STAGES.map(() => 0);
  for (const row of r.requests) for (let i = 0; i < t.length; i++) t[i] += row.stages[i];
  return t;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function delta(from: number, to: number): { text: string; cls: string } {
  const d = to - from;
  if (Math.abs(d) < 1) return { text: 'same', cls: 'muted' };
  const rel = from > 0 ? ` (${d > 0 ? '+' : '−'}${Math.round((100 * Math.abs(d)) / from)}%)` : '';
  return { text: `${d > 0 ? '+' : '−'}${ms(Math.abs(d))}${rel}`, cls: d > 0 ? 'bad' : 'good' };
}

function FindingList({ title, list }: { title: string; list: Finding[] }) {
  return (
    <div className="cmpcol">
      <h3>
        {title} <span className="muted">({list.length})</span>
      </h3>
      {list.length ? (
        <ul>
          {list.map((f) => (
            <li key={f.id}>
              <span className={`sev sev-${f.severity}`}>{f.area}</span> {f.title}
            </li>
          ))}
        </ul>
      ) : (
        <div className="muted">None.</div>
      )}
    </div>
  );
}

/** Two captures side by side: a slow one against a good one, or before against after a change. */
export function Compare({ a, b, progress, error, onPick, onClear }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const data = useMemo(() => {
    if (!b) return null;
    const ta = stageTotals(a);
    const tb = stageTotals(b);
    const ha = new Map(hostStats(a.requests).map((h) => [h.host, h]));
    const hb = new Map(hostStats(b.requests).map((h) => [h.host, h]));
    const hosts = [...new Set([...ha.keys(), ...hb.keys()])]
      .map((host) => ({ host, a: ha.get(host), b: hb.get(host) }))
      .sort((x, y) => {
        const both = Number(!!(y.a && y.b)) - Number(!!(x.a && x.b));
        if (both) return both;
        const dx = Math.abs((x.b?.medianMs ?? 0) - (x.a?.medianMs ?? 0)) * Math.min(x.a?.requests ?? 1, x.b?.requests ?? 1);
        const dy = Math.abs((y.b?.medianMs ?? 0) - (y.a?.medianMs ?? 0)) * Math.min(y.a?.requests ?? 1, y.b?.requests ?? 1);
        return dy - dx;
      });
    const fa = new Map(a.findings.map((f) => [f.id, f]));
    const fb = new Map(b.findings.map((f) => [f.id, f]));
    return {
      ta,
      tb,
      hosts,
      onlyA: a.findings.filter((f) => !fb.has(f.id) && f.severity !== 'info'),
      onlyB: b.findings.filter((f) => !fa.has(f.id) && f.severity !== 'info'),
      both: a.findings.filter((f) => fb.has(f.id) && f.severity !== 'info'),
      medA: median(a.requests.map((r) => r.duration)),
      medB: median(b.requests.map((r) => r.duration)),
      tlsA: median(a.connections.filter((c) => c.kind === 'tls' && c.handshakeFinished).map((c) => c.tlsMs ?? 0)),
      tlsB: median(b.connections.filter((c) => c.kind === 'tls' && c.handshakeFinished).map((c) => c.tlsMs ?? 0)),
    };
  }, [a, b]);

  const picker = (
    <input
      ref={input}
      type="file"
      accept=".json,.jsonl,.ndjson,.gz,.log,application/json,application/jsonl,application/x-ndjson"
      hidden
      onChange={(e) => {
        const file = e.target.files?.[0];
        if (file) onPick(file);
        e.target.value = '';
      }}
    />
  );

  if (!b || !data) {
    return (
      <div className="overview">
        {picker}
        <section className="block">
          <h2>Compare with another capture</h2>
          <p>
            Load a second capture to set against <strong>{a.name}</strong>: the same pages on a day when things were fast, on another network, or after changing a setting. The
            comparison shows which stages and hosts differ and which findings appear in only one of them.
          </p>
          {progress ? (
            <p className="muted">
              Reading… {megabytes(progress.bytesRead)} of {megabytes(progress.totalBytes)} · {count(progress.events)} events
            </p>
          ) : (
            <button type="button" className="primary" onClick={() => input.current?.click()}>
              Choose the second capture
            </button>
          )}
          {error ? <p className="bad">Could not read that file: {error}</p> : null}
        </section>
      </div>
    );
  }

  const totalA = sum(data.ta);
  const totalB = sum(data.tb);
  const med = delta(data.medA, data.medB);
  const tls = delta(data.tlsA, data.tlsB);

  return (
    <div className="overview">
      {picker}
      <section className="block">
        <div className="blockhead">
          <h2>
            <span className="cmp-a">A</span> {a.name} <span className="muted">against</span> <span className="cmp-b">B</span> {b.name}
          </h2>
          <span className="spacer" />
          <button type="button" onClick={() => input.current?.click()}>
            Choose a different B
          </button>
          <button type="button" onClick={onClear}>
            Close comparison
          </button>
        </div>
        <table className="hostgrid cmp">
          <thead>
            <tr>
              <th className="left" />
              <th>
                <span className="cmp-a">A</span>
              </th>
              <th>
                <span className="cmp-b">B</span>
              </th>
              <th>B compared with A</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="left">Requests</td>
              <td>{count(a.requests.length)}</td>
              <td>{count(b.requests.length)}</td>
              <td />
            </tr>
            <tr>
              <td className="left">Typical request time</td>
              <td>{ms(data.medA)}</td>
              <td>{ms(data.medB)}</td>
              <td className={med.cls}>{med.text}</td>
            </tr>
            <tr>
              <td className="left">Typical TLS handshake</td>
              <td>{ms(data.tlsA)}</td>
              <td>{ms(data.tlsB)}</td>
              <td className={tls.cls}>{tls.text}</td>
            </tr>
            <tr>
              <td className="left">New connections</td>
              <td>{count(a.connections.length)}</td>
              <td>{count(b.connections.length)}</td>
              <td />
            </tr>
            <tr>
              <td className="left">Where the time went</td>
              <td>
                <StageBar stages={data.ta} title />
              </td>
              <td>
                <StageBar stages={data.tb} title />
              </td>
              <td />
            </tr>
          </tbody>
        </table>
      </section>

      <section className="block">
        <div className="blockhead">
          <h2>By stage</h2>
          <span className="muted">Share of all request time, so captures of different length can be compared. &quot;Per request&quot; is the stage&apos;s time divided by the number of requests.</span>
        </div>
        <table className="hostgrid cmp">
          <thead>
            <tr>
              <th className="left">Stage</th>
              <th>A share</th>
              <th>B share</th>
              <th>A per request</th>
              <th>B per request</th>
              <th>B compared with A</th>
            </tr>
          </thead>
          <tbody>
            {STAGES.map((s, i) => {
              if (data.ta[i] < 1 && data.tb[i] < 1) return null;
              const pa = data.ta[i] / Math.max(1, a.requests.length);
              const pb = data.tb[i] / Math.max(1, b.requests.length);
              const d = delta(pa, pb);
              return (
                <tr key={s.id}>
                  <td className="left" title={s.hint}>
                    <span className={`swatch stage-${s.id}`} /> {s.label}
                  </td>
                  <td>{percent(data.ta[i], totalA)}</td>
                  <td>{percent(data.tb[i], totalB)}</td>
                  <td>{ms(pa)}</td>
                  <td>{ms(pb)}</td>
                  <td className={d.cls}>{d.text}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section className="block">
        <div className="blockhead">
          <h2>Things to look into</h2>
        </div>
        <div className="cmpcols">
          <FindingList title="Only in A" list={data.onlyA} />
          <FindingList title="Only in B" list={data.onlyB} />
          <FindingList title="In both" list={data.both} />
        </div>
      </section>

      <section className="block">
        <div className="blockhead">
          <h2>By host</h2>
          <span className="muted">Hosts seen in both captures first, biggest change in typical request time at the top.</span>
        </div>
        <div className="gridwrap">
          <table className="hostgrid cmp">
            <thead>
              <tr>
                <th className="left">Host</th>
                <th>A requests</th>
                <th>B requests</th>
                <th>A typical</th>
                <th>B typical</th>
                <th>B compared with A</th>
                <th className="left">A</th>
                <th className="left">B</th>
              </tr>
            </thead>
            <tbody>
              {data.hosts.slice(0, 60).map((h) => {
                const d = h.a && h.b ? delta(h.a.medianMs, h.b.medianMs) : { text: h.a ? 'only in A' : 'only in B', cls: 'muted' };
                return (
                  <tr key={h.host}>
                    <td className="left">{h.host}</td>
                    <td>{h.a?.requests ?? ''}</td>
                    <td>{h.b?.requests ?? ''}</td>
                    <td>{h.a ? ms(h.a.medianMs) : ''}</td>
                    <td>{h.b ? ms(h.b.medianMs) : ''}</td>
                    <td className={d.cls}>{d.text}</td>
                    <td className="barcell">{h.a ? <StageBar stages={h.a.stageTotals} title /> : null}</td>
                    <td className="barcell">{h.b ? <StageBar stages={h.b.stageTotals} title /> : null}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
