import { useEffect, useMemo, useState } from 'react';
import { describeEvent, describeSource } from '../core/glossary';
import { hostStats } from '../core/report';
import { STAGES, type RequestRow } from '../core/types';
import type { CaptureClient } from './client';
import { count, ms, percent, stageOf } from './format';
import type { AggregateResult, Finding } from './protocol';
import { StageBreakdown } from './StageBar';

type AggNode = AggregateResult['root'];

interface Props {
  rows: RequestRow[];
  allCount: number;
  findings: Finding[];
  client: CaptureClient;
  onShowRequests: (label: string, indices: number[]) => void;
  onFilterHost: (host: string) => void;
}

const SEVERITY_LABEL: Record<Finding['severity'], string> = { high: 'Look at first', medium: 'Worth a look', low: 'Minor', info: 'For context' };

function FindingCard({ f, onShowRequests, onFilterHost }: { f: Finding; onShowRequests: Props['onShowRequests']; onFilterHost: Props['onFilterHost'] }) {
  return (
    <article className={`finding sev-${f.severity}`}>
      <header>
        <span className={`sev sev-${f.severity}`}>{SEVERITY_LABEL[f.severity]}</span>
        <span className="chip">{f.area}</span>
        {f.impactMs ? (
          <span className="chip" title="Estimated time involved, summed over the requests or connections affected">
            about {ms(f.impactMs)}
          </span>
        ) : null}
      </header>
      <h3>{f.title}</h3>
      <p>{f.detail}</p>
      <p>
        <strong>Look into:</strong> {f.lookInto}
      </p>
      {f.facts.length ? (
        <dl className="factrow">
          {f.facts.map((x) => (
            <div key={x.label}>
              <dt>{x.label}</dt>
              <dd>{x.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <footer>
        {f.requestCount ? (
          <button type="button" onClick={() => onShowRequests(f.title, f.requests)}>
            Show {f.requestCount > f.requests.length ? `the ${f.requests.length} most affected of ${count(f.requestCount)}` : `the ${count(f.requestCount)}`} request
            {f.requestCount === 1 ? '' : 's'}
          </button>
        ) : null}
        {f.hosts.slice(0, 6).map((h) => (
          <button key={h} type="button" className="hostlink" onClick={() => onFilterHost(h)} title={`Filter the request list to ${h}`}>
            {h}
          </button>
        ))}
      </footer>
    </article>
  );
}

type Metric = 'total' | 'median' | 'p90';

function HostGrid({ rows, onFilterHost }: { rows: RequestRow[]; onFilterHost: (host: string) => void }) {
  const [metric, setMetric] = useState<Metric>('total');
  const [all, setAll] = useState(false);
  const stats = useMemo(() => hostStats(rows), [rows]);
  const value = (h: (typeof stats)[number], i: number) => (metric === 'total' ? h.stageTotals[i] : metric === 'median' ? h.stageMedians[i] : h.stageP90[i]);
  // Only stages that matter somewhere get a column.
  const cols = STAGES.map((s, i) => ({ s, i })).filter(({ i }) => stats.some((h) => h.stageTotals[i] >= 1));
  const maxima = cols.map(({ i }) => Math.max(1, ...stats.map((h) => value(h, i))));
  const shown = all ? stats : stats.slice(0, 25);

  return (
    <section className="block">
      <div className="blockhead">
        <h2>By host</h2>
        <span className="muted">
          A column that is hot for most hosts is slow everywhere: look at this machine or its network. A hot row is one slow server.
        </span>
        <span className="spacer" />
        <div className="seg" role="group" aria-label="Show">
          {(['total', 'median', 'p90'] as Metric[]).map((m) => (
            <button key={m} type="button" className={metric === m ? 'on' : ''} onClick={() => setMetric(m)}>
              {m === 'total' ? 'Total' : m === 'median' ? 'Typical' : 'Worst 10%'}
            </button>
          ))}
        </div>
      </div>
      <div className="gridwrap">
        <table className="hostgrid">
          <thead>
            <tr>
              <th className="left">Host</th>
              <th>Requests</th>
              <th>Total time</th>
              <th>Typical</th>
              {cols.map(({ s }) => (
                <th key={s.id} title={s.hint}>
                  <span className={`swatch stage-${s.id}`} /> {s.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((h) => (
              <tr key={h.host}>
                <td className="left">
                  <button type="button" className="hostlink" onClick={() => onFilterHost(h.host)} title={`Filter the request list to ${h.host}`}>
                    {h.host}
                  </button>
                  {h.failed ? <span className="tag bad">{h.failed} failed</span> : null}
                </td>
                <td>{h.requests}</td>
                <td className="strong">{ms(h.totalMs)}</td>
                <td>{ms(h.medianMs)}</td>
                {cols.map(({ s, i }, c) => {
                  const v = value(h, i);
                  const heat = v >= 1 ? Math.round(8 + 62 * Math.sqrt(v / maxima[c])) : 0;
                  return (
                    <td key={s.id} style={heat ? { background: `color-mix(in srgb, var(--st-${s.id}) ${heat}%, transparent)` } : undefined} title={`${s.label}: total ${ms(h.stageTotals[i])}, typical ${ms(h.stageMedians[i])}, worst 10% ${ms(h.stageP90[i])}`}>
                      {v >= 1 ? ms(v) : ''}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {stats.length > 25 ? (
        <button type="button" className="linkish" onClick={() => setAll((v) => !v)}>
          {all ? 'Show the top 25 only' : `Show all ${stats.length} hosts`}
        </button>
      ) : null}
    </section>
  );
}

const aggLabel = (n: AggNode) => (n.kind === 'source' ? describeSource(n.name) : describeEvent(n.name)).label;

function AggBranch({ node, floor, depth, focus, onFocus }: { node: AggNode; floor: number; depth: number; focus: AggNode | null; onFocus: (n: AggNode) => void }) {
  const kids = depth < 28 ? node.children.filter((c) => c.total >= floor) : [];
  const shownTotal = kids.reduce((a, c) => a + c.total, 0);
  const stage = node.kind === 'source' ? '' : stageOf(node.name);
  return (
    <div className="agg-node" style={{ flexGrow: node.total }}>
      <button
        type="button"
        className={`agg-bar ${node.kind === 'source' ? 'agg-source' : `stage-${stage || 'none'}`} ${focus === node ? 'on' : ''}`}
        onClick={() => onFocus(node)}
        title={`${aggLabel(node)}\n${node.name}\n${ms(node.total)} in total, ${ms(node.self)} in this step itself\n${count(node.count)} occurrences in ${count(node.requests)} requests`}
      >
        {aggLabel(node)}
      </button>
      {kids.length ? (
        <div className="agg-kids">
          {kids.map((c) => (
            <AggBranch key={`${c.kind}:${c.name}`} node={c} floor={floor} depth={depth + 1} focus={focus} onFocus={onFocus} />
          ))}
          {node.total - shownTotal > 0 ? <div style={{ flexGrow: node.total - shownTotal, flexBasis: 0 }} /> : null}
        </div>
      ) : null}
    </div>
  );
}

function MergedFlame({ rows, client }: { rows: RequestRow[]; client: CaptureClient }) {
  const [result, setResult] = useState<AggregateResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState<AggNode[]>([]);
  const [focus, setFocus] = useState<AggNode | null>(null);

  useEffect(() => {
    let live = true;
    setBusy(true);
    setError('');
    // Typing in the filter changes the rows on every keystroke; wait for it to settle.
    const timer = setTimeout(() => {
      client.aggregate(rows.map((r) => r.index)).then(
        (r) => {
          if (!live) return;
          setResult(r);
          setZoom([]);
          setFocus(null);
          setBusy(false);
        },
        (e: Error) => {
          if (!live) return;
          setError(e.message);
          setBusy(false);
        },
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, rows]);

  const top = zoom.length ? zoom[zoom.length - 1] : (result?.root ?? null);
  const shown = focus ?? top;

  return (
    <section className="block">
      <div className="blockhead">
        <h2>By step</h2>
        <span className="muted">
          Every request&apos;s steps folded together. Width is time; each millisecond is counted once, for the most specific step running at that moment. Click a block to zoom
          in.
        </span>
      </div>
      {error ? <div className="notice bad">{error}</div> : null}
      {!result && busy ? <div className="notice">Folding request trees together…</div> : null}
      {result && top ? (
        <>
          <div className="crumbs flat">
            <button type="button" className="crumb" disabled={!zoom.length} onClick={() => setZoom([])}>
              All requests
            </button>
            {zoom.map((z, i) => (
              <span key={i}>
                <span className="sep">›</span>
                <button type="button" className="crumb" disabled={i === zoom.length - 1} onClick={() => setZoom(zoom.slice(0, i + 1))} title={z.name}>
                  {aggLabel(z)}
                </button>
              </span>
            ))}
            <span className="spacer" />
            <span className="muted small">
              {result.included < result.requested ? `Built from the ${count(result.included)} slowest of ${count(result.requested)} requests` : `${count(result.included)} requests`}
              {busy ? ' · updating…' : ''}
            </span>
          </div>
          <div className="agg">
            <AggBranch
              node={top}
              floor={top.total * 0.004}
              depth={0}
              focus={focus}
              onFocus={(n) => {
                setFocus(n);
                if (n !== top && n.children.length) setZoom((z) => [...z, n]);
              }}
            />
          </div>
          {shown ? (
            <div className="agg-info">
              <strong>{aggLabel(shown)}</strong> <code className="rawname">{shown.name}</code>
              <span>
                {ms(shown.total)} <span className="muted">({percent(shown.total, result.root.total)} of all request time)</span>
              </span>
              <span>
                {ms(shown.self)} <span className="muted">in the step itself</span>
              </span>
              <span className="muted">
                {count(shown.count)} occurrences in {count(shown.requests)} requests
              </span>
              <span className="muted">{(shown.kind === 'source' ? describeSource(shown.name) : describeEvent(shown.name)).what}</span>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

/** Capture-wide view: what to look into, and where the time went by stage, host and step. */
export function Overview({ rows, allCount, findings, client, onShowRequests, onFilterHost }: Props) {
  const totals = useMemo(() => {
    const t = STAGES.map(() => 0);
    for (const r of rows) for (let i = 0; i < t.length; i++) t[i] += r.stages[i];
    return t;
  }, [rows]);
  const filtered = rows.length !== allCount;

  return (
    <div className="overview">
      <section className="block">
        <div className="blockhead">
          <h2>Things to look into</h2>
          <span className="muted">
            Worked out by fixed rules over the whole capture, most costly first. They say what the capture is consistent with; they do not prove a cause.
          </span>
        </div>
        {findings.length ? (
          <div className="findings">
            {findings.map((f) => (
              <FindingCard key={f.id} f={f} onShowRequests={onShowRequests} onFilterHost={onFilterHost} />
            ))}
          </div>
        ) : (
          <div className="notice">Nothing stood out to the built-in checks.</div>
        )}
      </section>

      <section className="block">
        <div className="blockhead">
          <h2>Where the time went</h2>
          <span className="muted">
            {count(rows.length)} request{rows.length === 1 ? '' : 's'}
            {filtered ? ` matching the filter, of ${count(allCount)}` : ''} · combined time {ms(totals.reduce((a, b) => a + b, 0))}. Requests overlap, so this exceeds the
            capture&apos;s length.
          </span>
        </div>
        <StageBreakdown stages={totals} />
      </section>

      <HostGrid rows={rows} onFilterHost={onFilterHost} />
      <MergedFlame rows={rows} client={client} />
    </div>
  );
}
