import { useEffect, useState } from 'react';
import {
  chromiumSearchUrl,
  describeError,
  describeEvent,
  describeSource,
  loadChromiumDocs,
  type ChromiumDoc,
} from '../core/glossary';
import type { EventsPage, RequestRow, StepNode } from '../core/types';
import type { CaptureClient } from './client';
import { ms, percent } from './format';

const EVENT_LIMIT = 400;
const PREVIEW_CHARS = 140;
const PRETTY_CHARS = 20_000;

function preview(params: unknown): string {
  if (params === null || params === undefined) return '';
  const text = JSON.stringify(params);
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

function pretty(params: unknown): string {
  const text = JSON.stringify(params, null, 2);
  return text.length > PRETTY_CHARS ? `${text.slice(0, PRETTY_CHARS)}\n… (${text.length - PRETTY_CHARS} more characters)` : text;
}

interface Props {
  node: StepNode;
  parent: StepNode | null;
  root: StepNode;
  client: CaptureClient;
  requests: RequestRow[];
  currentRequest: number;
  onOpenRequest: (index: number) => void;
}

const MAX_OTHERS = 12;

/** Explanation, timings and raw events for the selected step. */
export function StepDetail({ node, parent, root, client, requests, currentRequest, onOpenRequest }: Props) {
  const isSource = node.kind === 'source';
  const info = isSource ? describeSource(node.name) : describeEvent(node.name);
  const [docs, setDocs] = useState<Record<string, ChromiumDoc> | null>(null);
  const [page, setPage] = useState<EventsPage | null>(null);
  const [eventsError, setEventsError] = useState('');
  const [others, setOthers] = useState<number[] | null>(null);
  const wantsOthers = node.kind === 'source' && node !== root && (node.shared || node.preexisting);

  useEffect(() => {
    let live = true;
    setOthers(null);
    if (wantsOthers) {
      client.requestsUsing(node.sourceIndex).then(
        (list) => live && setOthers(list.filter((i) => i !== currentRequest)),
        () => live && setOthers([]),
      );
    }
    return () => {
      live = false;
    };
  }, [client, node.sourceIndex, wantsOthers, currentRequest]);

  useEffect(() => {
    let live = true;
    loadChromiumDocs().then((d) => live && setDocs(d));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    setPage(null);
    setEventsError('');
    client.events(node.sourceIndex, node.start, node.end, EVENT_LIMIT).then(
      (p) => live && setPage(p),
      (e: Error) => live && setEventsError(e.message),
    );
    return () => {
      live = false;
    };
  }, [client, node.key, node.sourceIndex, node.start, node.end]);

  const doc = !isSource ? docs?.[node.name] : undefined;
  const errorHelp = node.error ? describeError(node.error) : '';

  return (
    <div className="detail">
      <div className="detail-head">
        <h2>
          {info.label}
          {node.kind === 'group' ? ` × ${node.count}` : ''}
        </h2>
        <code className="rawname" title="The name Chrome uses for this in the capture">
          {node.name}
        </code>
        <a href={chromiumSearchUrl(node.name)} target="_blank" rel="noreferrer" className="small">
          find in Chromium source ↗
        </a>
      </div>

      <div className="detail-grid">
        <div className="detail-text">
          {info.what ? <p>{info.what}</p> : null}
          {!info.what && doc?.summary ? (
            <p>
              <span className="muted">Chromium describes it as:</span> {doc.summary}
            </p>
          ) : null}
          {!info.what && !doc?.summary && docs ? (
            <p className="muted">No description is available for this {isSource ? 'kind of source' : 'step'} yet.</p>
          ) : null}
          {info.slow ? (
            <p>
              <strong>When it is slow:</strong> {info.slow}
            </p>
          ) : null}
          {node.error ? (
            <p className="bad">
              <strong>{node.error}</strong>
              {errorHelp ? ` — ${errorHelp}` : ''}
            </p>
          ) : null}
          {isSource && node.preexisting ? (
            <p>
              This already existed when the request started, so the request reused it instead of paying to set it up.
              {node.hiddenSteps ? ` ${node.hiddenSteps} earlier step${node.hiddenSteps === 1 ? '' : 's'} (the original setup) happened before this request and are not shown.` : ''}
            </p>
          ) : null}
          {isSource && !node.preexisting && node.hiddenSteps ? (
            <p className="muted">
              {node.hiddenSteps} step{node.hiddenSteps === 1 ? '' : 's'} of this source fall outside this request&apos;s lifetime and are not shown.
            </p>
          ) : null}
          {isSource && node.shared ? <p className="muted">Other requests in this capture use this too, so some of what it does here may be for them.</p> : null}
          {isSource && node.outlives ? <p className="muted">It carried on after this request finished; durations here count only the part within the request.</p> : null}
          {others && others.length ? (
            <div className="others">
              <div className="muted">
                Also used by {others.length} other request{others.length === 1 ? '' : 's'}
                {others.length > MAX_OTHERS ? `, first ${MAX_OTHERS} shown` : ''}:
              </div>
              {others.slice(0, MAX_OTHERS).map((i) => {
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
            </div>
          ) : null}
          {node.kind === 'group' ? (
            <p className="muted">
              {node.count} consecutive identical steps shown as one row. Total is their combined duration.
            </p>
          ) : null}
          {info.links.length ? (
            <p className="links">
              Read more:{' '}
              {info.links.map((l, i) => (
                <span key={l.url}>
                  {i ? ' · ' : ''}
                  <a href={l.url} target="_blank" rel="noreferrer">
                    {l.title}
                  </a>
                </span>
              ))}
            </p>
          ) : null}
          {doc?.doc && (info.what || doc.doc.length > doc.summary.length + 5) ? (
            <details>
              <summary>Chromium&apos;s own description and logged parameters</summary>
              <pre className="chromiumdoc">{doc.doc}</pre>
            </details>
          ) : null}
        </div>

        <dl className="facts">
          <dt>Starts</dt>
          <dd>{ms(node.start - root.start)} into the request</dd>
          <dt>Total</dt>
          <dd>
            {ms(node.duration)} <span className="muted">({percent(node.duration, root.duration)} of the request)</span>
          </dd>
          <dt>Self</dt>
          <dd>
            {ms(node.self)} <span className="muted">not covered by steps underneath</span>
          </dd>
          {parent ? (
            <>
              <dt>Inside</dt>
              <dd>{(parent.kind === 'source' ? describeSource(parent.name) : describeEvent(parent.name)).label}</dd>
            </>
          ) : null}
          <dt>{isSource ? 'Source' : 'Logged by'}</dt>
          <dd>
            {describeSource(isSource ? node.name : sourceTypeOf(node, root)).label}{' '}
            <span className="muted">id {node.sourceId}</span>
          </dd>
          {isSource && node.desc ? (
            <>
              <dt>For</dt>
              <dd className="wrap">{node.desc}</dd>
            </>
          ) : null}
        </dl>
      </div>

      <h3>
        Raw events{' '}
        <span className="muted small">
          {page ? `${page.total} logged by this source during this step${page.total > page.events.length ? `, first ${page.events.length} shown` : ''}` : ''}
        </span>
      </h3>
      {eventsError ? <div className="notice bad">{eventsError}</div> : null}
      {!page && !eventsError ? <div className="notice">Reading events from the file…</div> : null}
      {page ? (
        <div className="events">
          {page.events.map((ev, i) => {
            const prev = i > 0 ? page.events[i - 1].time : ev.time;
            const gap = ev.time - prev;
            const label = describeEvent(ev.name).label;
            return (
              <div key={ev.index} className={`event ${gap >= 100 ? 'after-gap' : ''}`}>
                <span className="num muted" title="Time since the request started">
                  +{ms(ev.time - root.start)}
                </span>
                <span className={`num ${gap >= 100 ? 'warn' : 'faint'}`} title="Time since the previous event in this list">
                  {gap >= 1 ? `Δ ${ms(gap)}` : ''}
                </span>
                <span className={`phase phase-${ev.phase}`} title={ev.phase === 'begin' ? 'Step begins' : ev.phase === 'end' ? 'Step ends' : 'Moment'}>
                  {ev.phase === 'begin' ? '▶' : ev.phase === 'end' ? '◀' : '•'}
                </span>
                <span className="event-main">
                  <span className="plain">{label}</span> <span className="raw">{ev.name}</span>
                  {ev.params ? (
                    <details className="params">
                      <summary>{preview(ev.params)}</summary>
                      <pre>{pretty(ev.params)}</pre>
                    </details>
                  ) : null}
                </span>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/** A step is logged by the nearest source above it in the tree. */
function sourceTypeOf(node: StepNode, root: StepNode): string {
  let found = root.name;
  const walk = (n: StepNode, current: string): boolean => {
    const here = n.kind === 'source' ? n.name : current;
    if (n === node) {
      found = here;
      return true;
    }
    return n.children.some((ch) => walk(ch, here));
  };
  walk(root, root.name);
  return found;
}
