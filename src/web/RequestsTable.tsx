import { useMemo, type KeyboardEvent } from 'react';
import type { RequestRow } from '../core/types';
import { describeEvent } from '../core/glossary';
import { bytes, ms } from './format';
import type { Marker } from './protocol';
import { StageBar } from './StageBar';
import { VirtualList } from './VirtualList';

export type SortKey = 'start' | 'duration' | 'host' | 'status' | 'bytes';
/** share: each bar shows how one request's time divides. timeline: bars sit where the request happened. */
export type BarMode = 'share' | 'timeline';

interface Props {
  rows: RequestRow[];
  selected: number | null;
  onSelect: (index: number) => void;
  sort: SortKey;
  descending: boolean;
  onSort: (key: SortKey) => void;
  mode: BarMode;
  onMode: (mode: BarMode) => void;
  markers: Marker[];
}

const ROW_HEIGHT = 26;

function statusText(r: RequestRow): { text: string; cls: string; title: string } {
  if (r.error && r.error !== 'ERR_ABORTED' && !r.status) return { text: r.error.replace(/^ERR_/, ''), cls: 'bad', title: r.error };
  if (r.error === 'ERR_ABORTED') return { text: r.status ? `${r.status}` : 'cancelled', cls: 'muted', title: 'Cancelled by whoever made the request (ERR_ABORTED)' };
  if (r.error) return { text: `${r.status}`, cls: 'bad', title: r.error };
  if (r.unfinished) return { text: r.status ? `${r.status}…` : '…', cls: 'muted', title: 'Still in progress when the capture ended' };
  if (!r.status) return { text: '–', cls: 'muted', title: 'No response recorded' };
  return { text: `${r.status}`, cls: r.status >= 400 ? 'bad' : r.status >= 300 ? 'redirect' : '', title: '' };
}

export function RequestsTable({ rows, selected, onSelect, sort, descending, onSort, mode, onMode, markers }: Props) {
  const selectedPos = selected === null ? -1 : rows.findIndex((r) => r.index === selected);
  // The stretch of the capture the listed requests cover.
  const range = useMemo(() => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const r of rows) {
      if (r.start < lo) lo = r.start;
      if (r.start + r.duration > hi) hi = r.start + r.duration;
    }
    return rows.length ? { lo, span: Math.max(1, hi - lo) } : { lo: 0, span: 1 };
  }, [rows]);
  const marks = useMemo(
    () => (mode === 'timeline' ? markers.filter((m) => m.time >= range.lo && m.time <= range.lo + range.span).map((m) => ({ ...m, left: ((m.time - range.lo) / range.span) * 100 })) : []),
    [markers, mode, range],
  );

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!rows.length) return;
    let next = selectedPos;
    if (e.key === 'ArrowDown') next = Math.min(rows.length - 1, selectedPos + 1);
    else if (e.key === 'ArrowUp') next = Math.max(0, selectedPos - 1);
    else if (e.key === 'PageDown') next = Math.min(rows.length - 1, selectedPos + 20);
    else if (e.key === 'PageUp') next = Math.max(0, selectedPos - 20);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = rows.length - 1;
    else return;
    e.preventDefault();
    if (next !== selectedPos && rows[next]) onSelect(rows[next].index);
  };

  const head = (key: SortKey, label: string, cls = '') => (
    <button
      type="button"
      className={`th ${cls} ${sort === key ? 'sorted' : ''}`}
      onClick={() => onSort(key)}
      title={`Sort by ${label.toLowerCase()}`}
    >
      {label}
      {sort === key ? <span className="arrow">{descending ? '▾' : '▴'}</span> : null}
    </button>
  );

  return (
    <div className="reqtable">
      <div className="reqrow reqhead">
        {head('start', 'Start', 'num')}
        {head('status', 'Status')}
        <span className="th">Method</span>
        {head('host', 'Host')}
        <span className="th">Path</span>
        <span className="th">Proto</span>
        {head('bytes', 'Size', 'num')}
        {head('duration', 'Time', 'num')}
        <span className="th barhead">
          <span className="seg" role="group" aria-label="Bars show">
            <button type="button" className={mode === 'share' ? 'on' : ''} onClick={() => onMode('share')} title="Each bar shows how that request's time divides across stages">
              Split
            </button>
            <button
              type="button"
              className={mode === 'timeline' ? 'on' : ''}
              onClick={() => onMode('timeline')}
              title="Waterfall: each bar sits where the request happened in time, over the stretch the listed requests cover"
            >
              Waterfall
            </button>
          </span>
          {mode === 'timeline' ? (
            <span className="faint">
              {(range.lo / 1000).toFixed(1)}s – {((range.lo + range.span) / 1000).toFixed(1)}s
            </span>
          ) : null}
        </span>
      </div>
      <VirtualList
        className="reqbody"
        label="Requests"
        count={rows.length}
        rowHeight={ROW_HEIGHT}
        focusIndex={selectedPos}
        onKeyDown={onKeyDown}
        render={(i) => {
          const r = rows[i];
          const st = statusText(r);
          return (
            <div
              key={r.index}
              role="option"
              aria-selected={r.index === selected}
              className={`reqrow ${r.index === selected ? 'selected' : ''}`}
              onClick={() => onSelect(r.index)}
            >
              <span className="num muted" title={r.beforeCapture ? `Already running for ${ms(r.beforeCapture)} when the capture began` : undefined}>
                {r.beforeCapture ? 'earlier' : `${(r.start / 1000).toFixed(2)}s`}
              </span>
              <span className={st.cls} title={st.title}>
                {st.text}
              </span>
              <span className="muted">{r.method}</span>
              <span className="clip" title={r.host}>
                {r.host}
              </span>
              <span className="clip muted" title={r.url}>
                {r.path}
              </span>
              <span className="muted">{r.protocol}</span>
              <span className="num muted">{bytes(r.bytes)}</span>
              <span className="num strong">{ms(r.duration)}</span>
              {mode === 'share' ? (
                <StageBar stages={r.stages} title />
              ) : (
                <span className="wf">
                  {marks.map((m, k) => (
                    <i key={k} className="wf-mark" style={{ left: `${m.left}%` }} title={`${describeEvent(m.name).label} at ${(m.time / 1000).toFixed(2)} s`} />
                  ))}
                  <span className="wf-bar" style={{ left: `${((r.start - range.lo) / range.span) * 100}%`, width: `max(2px, ${(r.duration / range.span) * 100}%)` }}>
                    <StageBar stages={r.stages} title />
                  </span>
                </span>
              )}
            </div>
          );
        }}
      />
    </div>
  );
}
